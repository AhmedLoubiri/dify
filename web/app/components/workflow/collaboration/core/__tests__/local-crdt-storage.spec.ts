import type { LocalCrdtUpdate } from '../local-crdt-storage'
import { BroadcastChannel } from 'node:worker_threads'
import { openDB } from 'idb'
import { LoroDoc } from 'loro-crdt'
import { LocalCrdtStorage, workflowCrdtDocKey } from '../local-crdt-storage'
import { installLocalCrdtTestBrowser } from './test-local-crdt-browser'
import 'fake-indexeddb/auto'

const docKey = workflowCrdtDocKey('tenant', 'user', 'app')
const week = 7 * 24 * 60 * 60 * 1000

let tabA: LocalCrdtStorage
let tabB: LocalCrdtStorage

beforeEach(() => {
  installLocalCrdtTestBrowser()
  tabA = new LocalCrdtStorage()
  tabB = new LocalCrdtStorage()
})

afterEach(async () => {
  await tabA.wipeAllLocalDocs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function checkpoint(epoch = 1, updatedAt = Date.now(), key = docKey) {
  const doc = new LoroDoc()
  return { docKey: key, epoch, updatedAt, snapshot: doc.export({ mode: 'snapshot' }) }
}

function change(
  doc: LoroDoc,
  key: string,
  options: Partial<LocalCrdtUpdate> = {},
): LocalCrdtUpdate {
  const from = doc.oplogVersion()
  doc.getMap('nodes').set(key, true)
  const delta = doc.export({ mode: 'update', from })
  return {
    docKey,
    epoch: 1,
    delta,
    sourceTabId: 'tab-a',
    origin: 'local',
    acknowledged: false,
    createdAt: Date.now(),
    ...options,
  }
}

it('acknowledges only the exact WAL IDs and blocks reset and expiry while a sibling edit is pending', async () => {
  const base = checkpoint(1, Date.now() - week * 2)
  await tabA.replaceSnapshot(base, undefined)
  const a = LoroDoc.fromSnapshot(base.snapshot)
  const b = LoroDoc.fromSnapshot(base.snapshot)
  const recover = () => base.snapshot

  const first = await tabA.appendUpdate(change(a, 'first'), recover)
  const second = await tabB.appendUpdate(change(b, 'second', { sourceTabId: 'tab-b' }), recover)
  expect(first?.id).toBeLessThan(second?.id ?? 0)
  await tabA.markUpdatesAcknowledged(docKey, 1, [first!.id])
  expect((await tabB.readDoc(docKey)).updates).toMatchObject([
    { id: first!.id, acknowledged: true },
    { id: second!.id, acknowledged: false },
  ])

  expect((await tabA.replaceSnapshot(checkpoint(2), 1)).conflicts).toMatchObject([
    { id: second!.id },
  ])
  await tabA.pruneDocs(Date.now() + week * 2)
  expect(await tabA.hasUnacknowledgedLocalEdits(docKey, 1)).toBe(true)

  const third = await tabB.appendUpdate(change(b, 'third', { sourceTabId: 'tab-b' }), recover)
  expect((await tabA.replaceSnapshot(checkpoint(2), 1, second?.id)).conflicts).toMatchObject([
    { id: third!.id },
  ])
  await tabA.replaceSnapshot(checkpoint(2), 1, third?.id)
  expect(await tabB.readDoc(docKey)).toMatchObject({ checkpoint: { epoch: 2 }, updates: [] })
})

it('compacts only covered acknowledged rows and retains an append queued during compaction', async () => {
  const base = checkpoint()
  await tabA.replaceSnapshot(base, undefined)
  const doc = LoroDoc.fromSnapshot(base.snapshot)
  const recover = () => doc.export({ mode: 'snapshot' })
  for (let i = 0; i < 50; i += 1)
    await tabA.appendUpdate(
      change(doc, `saved-${i}`, { origin: 'remote', acknowledged: true }),
      recover,
    )
  const unsent = await tabA.appendUpdate(change(doc, 'unsent'), recover)
  let newer: ReturnType<LocalCrdtStorage['appendUpdate']> | undefined

  await tabA.compactDoc(docKey, (snapshot, deltas) => {
    newer = tabB.appendUpdate(
      change(doc, 'newer', { origin: 'remote', acknowledged: true }),
      recover,
    )
    const next = LoroDoc.fromSnapshot(snapshot)
    next.importBatch(deltas)
    return next.export({ mode: 'snapshot' })
  })

  const appended = await newer
  const { checkpoint: compacted, updates } = await tabA.readDoc(docKey)
  expect(updates).toMatchObject([
    { id: unsent!.id, acknowledged: false },
    { id: appended!.id, acknowledged: true },
  ])
  const restored = LoroDoc.fromSnapshot(compacted!.snapshot)
  expect(restored.getMap('nodes').get('saved-49')).toBe(true)
  expect(restored.getMap('nodes').get('newer')).toBeUndefined()
  restored.importBatch(updates.map((row) => row.delta))
  expect(restored.getMap('nodes').toJSON()).toMatchObject({ unsent: true, newer: true })
})

it('evicts expired and excess checkpoints while retaining an expired document with unsent edits', async () => {
  const now = Date.now()
  const key = (index: number) => workflowCrdtDocKey('tenant', 'user', `app-${index}`)
  for (let i = 0; i < 22; i += 1)
    await tabA.replaceSnapshot(checkpoint(1, now - i, key(i)), undefined)

  const expired = checkpoint(1, now - week * 2, key(22))
  const dirty = checkpoint(1, now - week * 2, key(23))
  await tabA.replaceSnapshot(expired, undefined)
  await tabA.replaceSnapshot(dirty, undefined)
  const doc = LoroDoc.fromSnapshot(dirty.snapshot)
  await tabA.appendUpdate(
    change(doc, 'offline', { docKey: dirty.docKey, createdAt: dirty.updatedAt }),
    () => dirty.snapshot,
  )

  await tabB.pruneDocs(now)
  const documents = await Promise.all(Array.from({ length: 24 }, (_, i) => tabA.readDoc(key(i))))
  expect(documents.flatMap(({ checkpoint }) => checkpoint?.docKey ?? [])).toEqual([
    ...Array.from({ length: 20 }, (_, i) => key(i)),
    dirty.docKey,
  ])
})

it('closes active handles across tabs and deletes the database on session change', async () => {
  const stop = vi.fn()
  const stopSibling = vi.fn()
  tabA.watchDoc(docKey, stop)
  tabB.watchDoc(docKey, stopSibling)
  await tabA.replaceSnapshot(checkpoint(), undefined)
  await tabB.readDoc(docKey)
  const messages = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

  await expect(tabA.wipeAllLocalDocs()).resolves.toBe(true)
  expect(messages).toHaveBeenCalledWith({ type: 'close-db' })
  expect(stop).toHaveBeenCalledOnce()
  expect(stopSibling).toHaveBeenCalledOnce()
  expect(await indexedDB.databases()).toEqual([])
  await expect(tabB.readDoc(docKey)).rejects.toThrow('closed')
})

it('returns promptly if an uncoordinated IndexedDB handle blocks deletion', async () => {
  await tabA.replaceSnapshot(checkpoint(), undefined)
  const external = await openDB('dify-workflow-crdt')
  try {
    await expect(tabA.wipeAllLocalDocs()).resolves.toBe(false)
    await expect(tabA.readDoc(docKey)).rejects.toThrow('closed')
  } finally {
    external.close()
  }
  await vi.waitFor(async () => expect(await indexedDB.databases()).toEqual([]))
})
