import type { CollaborationState } from '../../types/collaboration'
import { BroadcastChannel } from 'node:worker_threads'
import { LoroDoc } from 'loro-crdt'
import { CollaborationManager } from '../collaboration-manager'
import { CRDTProvider } from '../crdt-provider'
import { LocalCrdtStorage, workflowCrdtDocKey } from '../local-crdt-storage'
import {
  createCollaborationTestEnvironment,
  createNode,
  createServerDoc,
  graphSync,
} from './test-collaboration-session'
import { installLocalCrdtTestBrowser } from './test-local-crdt-browser'
import { createSocket } from './test-socket'
import 'fake-indexeddb/auto'

const docKey = workflowCrdtDocKey('tenant', 'user', 'app-1')
const start = createNode('start')
const { createSession, setup, cleanup } = createCollaborationTestEnvironment()
let storage: LocalCrdtStorage

beforeEach(() => {
  installLocalCrdtTestBrowser()
  storage = new LocalCrdtStorage()
  setup()
})

afterEach(async () => {
  cleanup()
  await storage.wipeAllLocalDocs()
  vi.unstubAllGlobals()
})

const createStoredSession = (options: Parameters<typeof createSession>[0] = {}) =>
  createSession({
    appId: 'app-1',
    docKey,
    manager: new CollaborationManager(storage),
    nodes: [start],
    ...options,
  })

const awaitJoined = (manager: CollaborationManager) =>
  vi.waitFor(() => expect(manager.isConnected()).toBe(true))

async function reconnect({ receive, emit }: Awaited<ReturnType<typeof createStoredSession>>) {
  receive('disconnect', 'transport close')
  emit.mockClear()
  receive('connect')
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith('user_connect', expect.any(Object), expect.any(Function)),
  )
}

it('persists graph events before emitting and flushes local changes on pagehide and visibilitychange', async () => {
  const transport = createSocket('tab')
  const doc = createServerDoc()
  const snapshot = doc.export({ mode: 'snapshot' })
  await storage.replaceSnapshot({ docKey, epoch: 1, snapshot, updatedAt: Date.now() }, undefined)

  const provider = new CRDTProvider(transport.socket, doc, vi.fn(), {
    storage,
    docKey,
    sourceTabId: 'tab-a',
    epoch: 1,
    onUnavailable: vi.fn(),
  })
  try {
    provider.resetCursor(1, doc.oplogVersion().encode())
    doc.getMap('nodes').set('on-hide', true)
    window.dispatchEvent(new Event('pagehide'))
    expect(transport.emit).not.toHaveBeenCalled()
    await vi.waitFor(() =>
      expect(transport.emit).toHaveBeenCalledWith(
        'graph_event',
        { epoch: 1, delta: expect.any(Uint8Array) },
        expect.any(Function),
      ),
    )
    expect((await storage.readDoc(docKey)).updates).toMatchObject([
      { origin: 'local', acknowledged: false },
    ])

    transport.acknowledge('graph_event', { ok: true, epoch: 1, seq: 1 }, 200)
    await provider.waitForPendingAcks()
    expect((await storage.readDoc(docKey)).updates).toMatchObject([{ acknowledged: true }])

    transport.receive('disconnect', 'transport close')
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    doc.getMap('nodes').set('when-hidden', true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(async () => expect((await storage.readDoc(docKey)).updates).toHaveLength(2))
    expect(transport.emit).toHaveBeenCalledTimes(1)
  } finally {
    provider.destroy()
  }
})

it('shares a WAL delta with an offline sibling tab and deduplicates repeated delivery', async () => {
  const server = createServerDoc([start])
  const a = await createStoredSession({ server })
  await awaitJoined(a.manager)
  const b = await createStoredSession({
    server,
    manager: new CollaborationManager(new LocalCrdtStorage()),
    joined: false,
    preserveEmits: true,
  })
  b.join({
    resetRequired: false,
    epoch: 1,
    seq: 0,
    serverVersion: server.oplogVersion().encode(),
  })
  await awaitJoined(b.manager)
  a.receive('disconnect', 'transport close')
  b.receive('disconnect', 'transport close')

  const messages = vi.spyOn(BroadcastChannel.prototype, 'postMessage')
  const imports = vi.fn()
  const unsubscribe = b.manager.onGraphImport(imports)
  a.manager.setNodes([start], [createNode('start', 'Edited offline')])
  await vi.waitFor(() => expect(b.state.getNodes()[0]?.data.title).toBe('Edited offline'))
  expect(imports).toHaveBeenCalledOnce()
  const [packet] = messages.mock.calls[0]!
  const duplicate = new BroadcastChannel(`dify-workflow-crdt:${docKey}`)
  try {
    const roundTrip = new Promise<void>((resolve) => {
      const observer = new BroadcastChannel(`dify-workflow-crdt:${docKey}`)
      observer.onmessage = () => {
        observer.close()
        resolve()
      }
    })
    duplicate.postMessage(packet)
    await roundTrip
    expect(imports).toHaveBeenCalledOnce()
    expect((await storage.readDoc(docKey)).updates).toHaveLength(1)
    expect(b.manager.canUndo()).toBe(false)
    expect(a.emit.mock.calls.filter(([name]) => name === 'graph_event')).toHaveLength(0)
    expect(b.emit.mock.calls.filter(([name]) => name === 'graph_event')).toHaveLength(0)
  } finally {
    duplicate.close()
    unsubscribe()
  }
})

it('keeps same-user tabs’ undo history isolated while sharing edits and undo over the WAL', async () => {
  const server = createServerDoc([start])
  const a = await createStoredSession({ server })
  await awaitJoined(a.manager)
  const b = await createStoredSession({
    server,
    manager: new CollaborationManager(new LocalCrdtStorage()),
    joined: false,
    preserveEmits: true,
  })
  b.join({ resetRequired: false, epoch: 1, seq: 0, serverVersion: server.oplogVersion().encode() })
  await awaitJoined(b.manager)
  a.receive('disconnect', 'transport close')
  b.receive('disconnect', 'transport close')

  const titleEdit = createNode(start.id, 'Edited by tab A')
  a.manager.setNodes([start], [titleEdit])
  await vi.waitFor(() => expect(b.state.getNodes()).toMatchObject([titleEdit]))
  expect(b.manager.canUndo()).toBe(false)

  const descriptionEdit = { ...titleEdit, data: { ...titleEdit.data, desc: 'Edited by tab B' } }
  b.manager.setNodes([titleEdit], [descriptionEdit])
  await vi.waitFor(() => expect(a.state.getNodes()).toMatchObject([descriptionEdit]))
  expect(b.manager.undo()).toBe(true)
  expect(b.state.getNodes()).toMatchObject([titleEdit])
  expect(b.manager.canUndo()).toBe(false)
  await vi.waitFor(() => expect(a.state.getNodes()).toMatchObject([titleEdit]))

  expect(b.manager.redo()).toBe(true)
  await vi.waitFor(() => expect(a.state.getNodes()).toMatchObject([descriptionEdit]))
  expect(a.manager.undo()).toBe(true)
  const onlyDescription = { ...start, data: { ...start.data, desc: descriptionEdit.data.desc } }
  expect(a.state.getNodes()).toMatchObject([onlyDescription])
  expect(a.manager.canUndo()).toBe(false)
  await vi.waitFor(() => expect(b.state.getNodes()).toMatchObject([onlyDescription]))
})

it('keeps Loro Undo available offline and merges local and remote edits on reconnect', async () => {
  const { manager, state, server, receive, emit, join } = await createStoredSession()
  await awaitJoined(manager)
  receive('disconnect', 'transport close')
  expect(manager.canApplyLocalGraphMutation()).toBe(true)
  await expect(manager.waitForDraftWrites('app-1')).rejects.toThrow('offline')

  const edit = createNode('start', 'Offline title')
  manager.setNodes([start], [edit])
  expect(manager.undo()).toBe(true)
  expect(state.getNodes()[0]?.data.title).toBe(start.data.title)
  expect(manager.redo()).toBe(true)
  expect(state.getNodes()[0]?.data.title).toBe('Offline title')

  const cursor = server.oplogVersion()
  const remote = createNode('remote', 'Cloud node')
  server.getMap('nodes').set(remote.id, remote)
  const serverDelta = server.export({ mode: 'update', from: cursor })
  const serverVersion = server.oplogVersion().encode()
  expect(await storage.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true)
  receive('connect')
  await vi.waitFor(() =>
    expect(emit.mock.calls.filter(([name]) => name === 'user_connect')).toHaveLength(1),
  )
  const payload = emit.mock.calls.find(([name]) => name === 'user_connect')?.[1]
  expect(payload).toMatchObject({
    workflow_id: 'app-1',
    protocol_version: 2,
    epoch: 1,
    clientVersion: expect.any(Uint8Array),
  })
  expect(payload.clientVersion).not.toEqual(cursor.encode())

  join({ resetRequired: false, epoch: 1, seq: 1, serverVersion, serverDelta })
  await awaitJoined(manager)
  await manager.waitForDraftWrites('app-1')
  expect(state.getNodes().map((node) => node.data.title)).toEqual(
    expect.arrayContaining(['Offline title', 'Cloud node']),
  )
  expect(server.getMap('nodes').toJSON()).toMatchObject({
    start: { data: { title: 'Offline title' } },
    remote,
  })
  const { updates } = await storage.readDoc(docKey)
  expect(updates).toHaveLength(4)
  expect(updates.every((update) => update.acknowledged)).toBe(true)
  expect(updates.at(-1)?.origin).toBe('remote')
  expect(manager.canUndo()).toBe(true)
})

it('hydrates its cache in memory without exposing the cached graph until both join messages arrive', async () => {
  const previous = await createStoredSession()
  await awaitJoined(previous.manager)
  previous.receive('disconnect', 'transport close')
  previous.manager.setNodes([start], [createNode('start', 'Cached offline edit')])
  await vi.waitFor(async () =>
    expect(await storage.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true),
  )
  previous.manager.disconnect()

  const admitted = await createStoredSession({
    joined: false,
    server: previous.server,
    preserveEmits: true,
  })
  expect(admitted.emit.mock.calls[0]?.[1]).toMatchObject({
    epoch: 1,
    clientVersion: expect.any(Uint8Array),
  })
  admitted.receive('graph_sync', {
    resetRequired: false,
    epoch: 1,
    seq: 0,
    serverVersion: previous.server.oplogVersion().encode(),
  })
  expect(admitted.manager.getNodes()).toEqual([])
  expect(admitted.state.getNodes()).toEqual([start])
  expect(admitted.manager.canApplyLocalGraphMutation()).toBe(false)
  admitted.acknowledge('user_connect', { msg: 'connected' })
  await awaitJoined(admitted.manager)
  expect(admitted.state.getNodes()[0]?.data.title).toBe('Cached offline edit')
  await admitted.manager.waitForPendingAcks()
})

it.each(['live', 'reconnect'] as const)(
  'uses the same %s reset flow for clean and conflicting epochs',
  async (mode) => {
    const session = await createStoredSession({ autoAck: false })
    await awaitJoined(session.manager)
    const { manager, receive, join, state } = session
    const pushReset = async (epoch: number, label: string) => {
      const next = createServerDoc([createNode('start', label)])
      if (mode === 'live') {
        receive('graph_reset', {
          epoch,
          snapshot: next.export({ mode: 'snapshot' }),
          hash: label,
          updatedAt: 100,
        })
      } else {
        await reconnect(session)
        join(graphSync(next, epoch))
      }
    }

    await pushReset(2, 'First cloud version')
    await vi.waitFor(() => expect(state.getNodes()[0]?.data.title).toBe('First cloud version'))
    expect(manager.exportConflictLocalGraph()).toBeUndefined()
    manager.setNodes(state.getNodes(), [createNode('start', 'Unsynced local edit')])
    await vi.waitFor(async () =>
      expect(await storage.hasUnacknowledgedLocalEdits(docKey, 2)).toBe(true),
    )
    await pushReset(3, 'Second cloud version')

    await vi.waitFor(() =>
      expect(manager.exportConflictLocalGraph()?.nodes[0]?.data.title).toBe('Unsynced local edit'),
    )
    expect(manager.canApplyLocalGraphMutation()).toBe(false)
    const persisted = await storage.readDoc(docKey)
    expect(persisted.checkpoint?.epoch).toBe(2)
    expect(persisted.updates).toMatchObject([{ epoch: 2, origin: 'local', acknowledged: false }])
    await expect(manager.resolveEpochConflict('accept-server')).resolves.toBe(true)
    expect(state.getNodes()[0]?.data.title).toBe('Second cloud version')
    expect(manager.canUndo()).toBe(false)
    expect(await storage.readDoc(docKey)).toMatchObject({ checkpoint: { epoch: 3 }, updates: [] })
  },
)

it.each([
  ['access_revoked', true],
  ['app_deleted', true],
  ['unauthorized', false],
] as const)('clears rendering and forbids offline export on %s', async (event, deleted) => {
  const session = await createStoredSession({ autoAck: false })
  const { manager, state, receive, acknowledge } = session
  await awaitJoined(manager)
  manager.setNodes([start], [createNode('start', 'Private edit')])
  await vi.waitFor(async () =>
    expect(await storage.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true),
  )
  receive('graph_reset', {
    epoch: 2,
    snapshot: createServerDoc().export({ mode: 'snapshot' }),
    hash: 'new',
    updatedAt: 100,
  })
  await vi.waitFor(() => expect(manager.exportConflictLocalGraph()).toBeDefined())

  if (event === 'unauthorized') {
    await reconnect(session)
    acknowledge('user_connect', { msg: 'unauthorized' }, 401)
  } else {
    receive(event, { workflow_id: 'app-1' })
  }
  expect(state.getNodes()).toEqual([])
  expect(state.getEdges()).toEqual([])
  expect(manager.getNodes()).toEqual([])
  expect(manager.exportConflictLocalGraph()).toBeUndefined()
  expect(manager.isDraftAccessBlocked('app-1')).toBe(true)
  await vi.waitFor(async () =>
    expect(Boolean((await storage.readDoc(docKey)).checkpoint)).toBe(!deleted),
  )
})

it('falls back to memory with a visible status when IndexedDB cannot be opened', async () => {
  const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
    throw new DOMException('Storage denied', 'SecurityError')
  })
  const { manager, server, receive } = await createStoredSession()
  await awaitJoined(manager)
  const status = vi.fn<(state: Partial<CollaborationState>) => void>()
  const unsubscribe = manager.onStateChange(status)
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ localPersistenceUnavailable: true }),
  )
  open.mockRestore()
  receive('disconnect', 'transport close')
  manager.setNodes([start], [createNode('start', 'Memory-only edit')])
  expect(manager.getNodes()[0]?.data.title).toBe('Memory-only edit')
  expect(manager.undo()).toBe(true)
  expect(server.getMap('nodes').toJSON()).toMatchObject({
    start: { data: { title: start.data.title } },
  })
  unsubscribe()
})

it('switches to memory-only editing after a quota error during an offline write', async () => {
  const session = await createStoredSession()
  const { manager, receive, join, server } = session
  await awaitJoined(manager)
  receive('disconnect', 'transport close')

  vi.spyOn(storage, 'appendUpdate').mockRejectedValueOnce(
    new DOMException('Quota exceeded', 'QuotaExceededError'),
  )
  const status = vi.fn<(state: Partial<CollaborationState>) => void>()
  const unsubscribe = manager.onStateChange(status)
  manager.setNodes([start], [createNode('start', 'Retained in memory')])
  await vi.waitFor(() => expect(status).toHaveBeenCalledWith({ localPersistenceUnavailable: true }))
  expect((await storage.readDoc(docKey)).updates).toEqual([])
  await reconnect(session)
  join({ resetRequired: false, epoch: 1, seq: 0, serverVersion: server.oplogVersion().encode() })
  await awaitJoined(manager)
  await manager.waitForPendingAcks()
  expect(server.getMap('nodes').toJSON()).toMatchObject({
    start: { data: { title: 'Retained in memory' } },
  })
  unsubscribe()
})

it('halts the active editor before a sibling wipes IndexedDB', async () => {
  const { manager, receive, state } = await createStoredSession()
  await awaitJoined(manager)
  receive('disconnect', 'transport close')
  manager.setNodes([start], [createNode('start', 'Offline edit')])
  await vi.waitFor(async () =>
    expect(await storage.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true),
  )

  const sibling = new LocalCrdtStorage()
  await expect(sibling.wipeAllLocalDocs()).resolves.toBe(true)
  expect(state.getNodes()).toEqual([])
  expect(manager.isDraftAccessBlocked('app-1')).toBe(true)
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  manager.setNodes([], [start])
  expect(await indexedDB.databases()).toEqual([])
})

it('preserves a late local edit from a tab whose checkpoint was replaced by a sibling', async () => {
  const original = createServerDoc([start])
  const stale = LoroDoc.fromSnapshot(original.export({ mode: 'snapshot' }))
  const newServer = createServerDoc([createNode('start', 'Different epoch')])
  await storage.replaceSnapshot(
    {
      docKey,
      epoch: 2,
      snapshot: newServer.export({ mode: 'snapshot' }),
      updatedAt: Date.now(),
    },
    undefined,
  )
  const oldVersion = stale.oplogVersion()
  stale.getMap('nodes').set('late', createNode('late', 'Late offline change'))
  await storage.appendUpdate(
    {
      docKey,
      epoch: 1,
      delta: stale.export({ mode: 'update', from: oldVersion }),
      sourceTabId: 'stale-tab',
      origin: 'local',
      acknowledged: false,
      createdAt: Date.now(),
    },
    () => stale.export({ mode: 'snapshot' }),
  )

  const { manager } = await createStoredSession({
    joined: false,
    server: newServer,
    preserveEmits: true,
  }).then((session) => {
    session.join(graphSync(newServer, 2))
    return session
  })
  await vi.waitFor(() =>
    expect(manager.exportConflictLocalGraph()?.nodes).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'late' })]),
    ),
  )
})

it('protects a sibling edit written before the first checkpoint is installed', async () => {
  const incoming = await createStoredSession({ joined: false, preserveEmits: true })
  const sibling = await createStoredSession({
    autoAck: false,
    manager: new CollaborationManager(new LocalCrdtStorage()),
  })
  await awaitJoined(sibling.manager)
  sibling.receive('disconnect', 'transport close')
  sibling.manager.setNodes([start], [createNode('start', 'Sibling offline change')])
  await vi.waitFor(async () =>
    expect(await storage.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true),
  )

  incoming.join(graphSync(createServerDoc([createNode('start', 'New cloud version')]), 2))
  await vi.waitFor(() =>
    expect(incoming.manager.exportConflictLocalGraph()?.nodes[0]?.data.title).toEqual(
      'Sibling offline change',
    ),
  )
  expect((await storage.readDoc(docKey)).checkpoint?.epoch).toBe(1)
})
