import { decodeImportBlobMeta, LoroDoc } from 'loro-crdt'
import { CRDTProvider } from '../crdt-provider'
import { createSocket } from './test-socket'

const setup = () => {
  const transport = createSocket('socket')
  const server = new LoroDoc()
  server.getMap('graph').set('original', true)
  server.commit()
  const doc = new LoroDoc()
  doc.import(server.export({ mode: 'snapshot' }))
  const onFailure = vi.fn()
  const provider = new CRDTProvider(transport.socket, doc, onFailure)
  provider.resetCursor(4, server.oplogVersion().encode())
  const edit = (key: string) => {
    doc.getMap('graph').set(key, true)
    doc.commit()
  }
  return { ...transport, doc, edit, server, provider, onFailure }
}

it('sends only updates from the acknowledged version and waits for queued writes', async () => {
  const { edit, server, provider, emit, acknowledge, doc } = setup()
  const checkpoint = server.oplogVersion()
  edit('first')
  edit('second')

  const settled = vi.fn()
  const pending = provider.waitForPendingAcks().then(settled)
  expect(emit).toHaveBeenCalledTimes(1)
  const [event, first] = emit.mock.calls[0]!
  expect(event).toBe('graph_event')
  expect(first).toEqual({ epoch: 4, delta: expect.any(Uint8Array) })
  const metadata = decodeImportBlobMeta(first.delta, true)
  expect(metadata.mode).toBe('update')
  expect(metadata.partialEndVersionVector.get(server.peerId)).toBeUndefined()
  expect(first.delta).not.toEqual(doc.export({ mode: 'snapshot' }))
  server.import(first.delta)
  expect(server.oplogVersion().compare(checkpoint)).toBe(1)
  expect(server.getMap('graph').toJSON()).toEqual({ original: true, first: true })

  acknowledge('graph_event', { ok: true, epoch: 4, seq: 9 }, 200)
  await Promise.resolve()
  expect(settled).not.toHaveBeenCalled()
  expect(provider.getLastAckedSeq()).toBe(9)
  const second = emit.mock.calls[1]![1]
  expect(decodeImportBlobMeta(second.delta, true).partialStartVersionVector.get(doc.peerId)).toBe(1)
  server.import(second.delta)
  expect(server.getMap('graph').toJSON()).toEqual({ original: true, first: true, second: true })
  acknowledge('graph_event', { ok: true, epoch: 4, seq: 10 }, 200)
  await pending
  expect(provider.getLastAckedSeq()).toBe(10)
  expect(emit).toHaveBeenCalledTimes(2)
})

it.each([
  [409, 'epoch_mismatch'],
  [403, 'access_revoked'],
  [401, 'unauthorized'],
] as const)('blocks queued updates after the server returns %s', async (status, msg) => {
  const { edit, emit, provider, onFailure, acknowledge } = setup()
  edit('first')
  edit('second')
  const pending = provider.waitForPendingAcks()
  acknowledge('graph_event', { msg, currentEpoch: 5 }, status)
  await expect(pending).rejects.toThrow(msg)
  edit('third')
  expect(emit).toHaveBeenCalledTimes(1)
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(status, expect.any(Error))
})

it('ignores updates from other epochs and never echoes an import', () => {
  const { doc, server, receive, emit } = setup()
  const from = server.oplogVersion()
  server.getMap('graph').set('remote', true)
  const delta = server.export({ mode: 'update', from })
  receive('graph_update', { epoch: 3, seq: 1, delta })
  expect(doc.getMap('graph').get('remote')).toBeUndefined()
  receive('graph_update', { epoch: 4, seq: 2, delta })
  expect(doc.getMap('graph').get('remote')).toBe(true)
  expect(emit).not.toHaveBeenCalled()
})

it('resends interrupted edits from the server cursor on reconnect', async () => {
  const { edit, emit, provider, acknowledge, server } = setup()
  edit('first')
  const pending = provider.waitForPendingAcks()
  provider.pause()
  await expect(pending).rejects.toMatchObject({ code: 'offline' })

  provider.resetCursor(4, server.oplogVersion().encode())
  expect(emit).toHaveBeenCalledTimes(2)
  expect(emit.mock.calls[0]![1]).toEqual(emit.mock.calls[1]![1])
  acknowledge('graph_event', { ok: true, epoch: 4, seq: 11 }, 200)
  await expect(provider.waitForPendingAcks()).resolves.toBeUndefined()
})

it('stops synchronizing both ways when destroyed', () => {
  const { edit, doc, emit, provider, receive, server } = setup()
  provider.destroy()
  edit('after-destroy')
  const from = server.oplogVersion()
  server.getMap('graph').set('remote', true)
  receive('graph_update', { epoch: 4, seq: 1, delta: server.export({ mode: 'update', from }) })
  expect(doc.getMap('graph').get('remote')).toBeUndefined()
  expect(emit).not.toHaveBeenCalled()
})

it('continues to import valid updates after receiving a corrupt message', () => {
  const { server, doc, receive } = setup()
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    receive('graph_update', { epoch: 4, seq: 1, delta: new Uint8Array([0]) })
    const from = server.oplogVersion()
    server.getMap('graph').set('valid', true)
    receive('graph_update', { epoch: 4, seq: 2, delta: server.export({ mode: 'update', from }) })
    expect(doc.getMap('graph').get('valid')).toBe(true)
    expect(error).toHaveBeenCalledOnce()
  } finally {
    error.mockRestore()
  }
})
