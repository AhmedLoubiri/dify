import type { DBSchema, IDBPDatabase, IDBPTransaction } from 'idb'
import { deleteDB, openDB } from 'idb'

const DATABASE = 'dify-workflow-crdt'
const SNAPSHOTS = 'crdt-snapshots'
const UPDATES = 'crdt-updates'
const STORES = [SNAPSHOTS, UPDATES] as const
const MAX_CACHED_DOCS = 20
const MAX_CACHE_AGE = 7 * 24 * 60 * 60 * 1000
const MAX_WAL_ENTRIES = 50
const MAX_WAL_BYTES = 256 * 1024

export type LocalCrdtSnapshot = {
  docKey: string
  epoch: number
  snapshot: Uint8Array
  updatedAt: number
}

export type LocalCrdtUpdate = {
  docKey: string
  epoch: number
  delta: Uint8Array
  sourceTabId: string
  origin: 'local' | 'remote'
  acknowledged: boolean
  createdAt: number
}

export type LocalCrdtWalEntry = LocalCrdtUpdate & { id: number }

type WorkflowCrdtDatabase = {
  [SNAPSHOTS]: {
    key: string
    value: LocalCrdtSnapshot
    indexes: { 'by-updated-at': number }
  }
  [UPDATES]: {
    key: number
    value: LocalCrdtUpdate & { id?: number }
    indexes: { 'by-doc-key': string }
  }
} & DBSchema

export type LocalCrdtLog = {
  checkpoint: LocalCrdtSnapshot | undefined
  updates: LocalCrdtWalEntry[]
}

type ControlMessage =
  | { type: 'close-db' }
  | { type: 'delete-doc'; docKey: string; status: 403 | 404 }

type StopSession = (status?: 403 | 404) => void
type Database = IDBPDatabase<WorkflowCrdtDatabase>

const pendingLocal = (entry: LocalCrdtUpdate) => entry.origin === 'local' && !entry.acknowledged

export function workflowCrdtDocKey(tenantId: string, userId: string, appId: string): string {
  return `wf:${tenantId}:${userId}:${appId}`
}

export function openWorkflowCrdtChannel(scope: string): BroadcastChannel | undefined {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      return new BroadcastChannel(`${DATABASE}:${scope}`)
    } catch {
      return undefined
    }
  }
}

export class LocalCrdtStorage {
  private database: Database | undefined
  private opening: Promise<Database> | undefined
  private control: BroadcastChannel | undefined
  private sessions = new Map<StopSession, string>()
  private wipe: Promise<boolean> | undefined
  private stopped = false

  get isStopped(): boolean {
    return this.stopped
  }

  watchDoc(docKey: string, stop: StopSession): () => void {
    this.getControlChannel()
    this.sessions.set(stop, docKey)
    return () => this.sessions.delete(stop)
  }

  private getControlChannel(): BroadcastChannel | undefined {
    if (this.control) return this.control
    this.control = openWorkflowCrdtChannel('control')
    if (this.control) {
      this.control.onmessage = ({ data }: MessageEvent<ControlMessage>) => {
        if (data.type === 'close-db') this.stop()
        else if (data.type === 'delete-doc') {
          this.stopDoc(data.docKey, data.status)
          void this.removeDoc(data.docKey).catch(() => {})
        }
      }
    }
    return this.control
  }

  private stopDoc(docKey: string, status: 403 | 404): void {
    for (const [stop, key] of this.sessions) {
      if (key === docKey) stop(status)
    }
  }

  private stop(): void {
    this.stopped = true
    for (const stop of this.sessions.keys()) stop()
    this.sessions.clear()
    this.closeDatabase()
    this.control?.close()
    this.control = undefined
  }

  private closeDatabase(): void {
    this.database?.close()
    this.database = undefined
    this.opening = undefined
  }

  private open(): Promise<Database> {
    this.getControlChannel()
    if (this.opening) return this.opening

    const request = new Promise<Database>((resolve, reject) => {
      openDB<WorkflowCrdtDatabase>(DATABASE, 1, {
        upgrade(db) {
          db.createObjectStore(SNAPSHOTS, { keyPath: 'docKey' }).createIndex(
            'by-updated-at',
            'updatedAt',
          )
          db.createObjectStore(UPDATES, { keyPath: 'id', autoIncrement: true }).createIndex(
            'by-doc-key',
            'docKey',
          )
        },
        blocked: () => reject(new Error('Workflow storage is blocked.')),
        blocking: (_currentVersion, nextVersion) => {
          if (nextVersion === null) this.stop()
          else this.closeDatabase()
        },
        terminated: () => this.closeDatabase(),
      }).then((db) => {
        if (this.stopped || this.opening !== request) {
          db.close()
          reject(new Error('Workflow storage was closed.'))
          return
        }
        this.database = db
        resolve(db)
      }, reject)
    })
    this.opening = request
    void request.catch(() => {
      if (this.opening === request) this.opening = undefined
    })
    return request
  }

  private async write<T>(
    apply: (tx: IDBPTransaction<WorkflowCrdtDatabase, typeof STORES, 'readwrite'>) => Promise<T>,
  ): Promise<T> {
    if (this.stopped) throw new Error('Workflow storage was closed.')
    const db = this.database ?? (await this.open())
    if (this.stopped) throw new Error('Workflow storage was closed.')
    const tx = db.transaction(STORES, 'readwrite')
    const completion = tx.done
    void completion.catch(() => {})
    try {
      const result = await apply(tx)
      await completion
      return result
    } catch (error) {
      try {
        tx.abort()
      } catch {}
      throw error
    }
  }

  readDoc(docKey: string, touch = false): Promise<LocalCrdtLog> {
    return this.write(async (tx) => {
      const snapshots = tx.objectStore(SNAPSHOTS)
      const [checkpoint, updates] = await Promise.all([
        snapshots.get(docKey),
        tx.objectStore(UPDATES).index('by-doc-key').getAll(docKey),
      ])
      if (touch && checkpoint) await snapshots.put({ ...checkpoint, updatedAt: Date.now() })
      return { checkpoint, updates: updates as LocalCrdtWalEntry[] }
    })
  }

  // A stale tab retains enough Loro history to reopen a local edit after its checkpoint is gone.
  appendUpdate(
    update: LocalCrdtUpdate,
    recoverSnapshot: () => Uint8Array,
  ): Promise<LocalCrdtWalEntry | undefined> {
    return this.write(async (tx) => {
      const updates = tx.objectStore(UPDATES)
      const snapshots = tx.objectStore(SNAPSHOTS)
      const [id, checkpoint] = await Promise.all([
        updates.add(update),
        snapshots.get(update.docKey),
      ])
      if (checkpoint?.epoch === update.epoch) {
        await snapshots.put({
          ...checkpoint,
          updatedAt: Math.max(checkpoint.updatedAt, update.createdAt),
        })
      } else if (checkpoint && update.origin === 'remote') {
        await updates.delete(id)
        return
      } else {
        const snapshot = recoverSnapshot()
        if (update.origin === 'local') {
          update = { ...update, delta: snapshot }
          await updates.put({ ...update, id })
        }
        if (!checkpoint)
          await snapshots.put({
            docKey: update.docKey,
            epoch: update.epoch,
            snapshot,
            updatedAt: update.createdAt,
          })
      }
      return { ...update, id }
    })
  }

  markUpdatesAcknowledged(docKey: string, epoch: number, walIds: number[]): Promise<void> {
    return this.write(async (tx) => {
      const updates = tx.objectStore(UPDATES)
      for (const id of walIds) {
        const entry = await updates.get(id)
        if (entry?.docKey === docKey && entry.epoch === epoch && pendingLocal(entry))
          await updates.put({ ...entry, acknowledged: true })
      }
      const snapshots = tx.objectStore(SNAPSHOTS)
      const checkpoint = await snapshots.get(docKey)
      if (checkpoint?.epoch === epoch) await snapshots.put({ ...checkpoint, updatedAt: Date.now() })
    })
  }

  async hasUnacknowledgedLocalEdits(docKey: string, epoch: number): Promise<boolean> {
    const { updates } = await this.readDoc(docKey)
    return updates.some((entry) => entry.epoch === epoch && pendingLocal(entry))
  }

  // Preserve unreviewed edits and any checkpoint a sibling already installed for the target epoch.
  replaceSnapshot(
    next: LocalCrdtSnapshot,
    previousEpoch: number | undefined,
    discardThrough?: number,
    protectLocalEdits = false,
  ): Promise<LocalCrdtLog & { conflicts: LocalCrdtWalEntry[] }> {
    return this.write(async (tx) => {
      const snapshots = tx.objectStore(SNAPSHOTS)
      const updates = tx.objectStore(UPDATES)
      const [checkpoint, rows] = await Promise.all([
        snapshots.get(next.docKey),
        updates.index('by-doc-key').getAll(next.docKey) as Promise<LocalCrdtWalEntry[]>,
      ])
      const pending = rows.filter(
        (entry) =>
          pendingLocal(entry) && (entry.epoch === previousEpoch || entry.epoch < next.epoch),
      )
      const conflicts = pending.filter(
        (entry) =>
          entry.epoch !== previousEpoch ||
          discardThrough === undefined ||
          entry.id > discardThrough,
      )
      if (protectLocalEdits || conflicts.length) {
        if (!protectLocalEdits && !conflicts.some((entry) => entry.epoch === previousEpoch)) {
          const discarded = new Set(
            pending.filter((entry) => entry.epoch === previousEpoch).map((entry) => entry.id),
          )
          for (const id of discarded) await updates.delete(id)
          return {
            conflicts,
            checkpoint,
            updates: rows.filter((entry) => !discarded.has(entry.id)),
          }
        }
        return { conflicts, checkpoint, updates: rows }
      }

      const alreadyInstalled =
        checkpoint &&
        (checkpoint.epoch > next.epoch ||
          (checkpoint.epoch === next.epoch && previousEpoch !== next.epoch))
      if (!alreadyInstalled) await snapshots.put(next)
      const retained = []
      for (const row of rows) {
        if (
          (row.epoch === previousEpoch && row.epoch <= next.epoch) ||
          (row.epoch < next.epoch && row.acknowledged)
        )
          await updates.delete(row.id)
        else retained.push(row)
      }
      return { conflicts, checkpoint: alreadyInstalled ? checkpoint : next, updates: retained }
    })
  }

  // The single transaction holds the checkpoint, epoch and WAL range stable during compaction.
  compactDoc(
    docKey: string,
    buildSnapshot: (checkpoint: Uint8Array, deltas: Uint8Array[]) => Uint8Array | undefined,
  ): Promise<void> {
    return this.write(async (tx) => {
      const snapshots = tx.objectStore(SNAPSHOTS)
      const updates = tx.objectStore(UPDATES)
      const checkpoint = await snapshots.get(docKey)
      if (!checkpoint) return
      const rows = (
        (await updates.index('by-doc-key').getAll(docKey)) as LocalCrdtWalEntry[]
      ).filter((entry) => entry.epoch === checkpoint.epoch)
      const maxCompactedWalId = rows.at(-1)?.id
      if (maxCompactedWalId === undefined || !rows.some((entry) => entry.acknowledged)) return
      if (
        rows.length <= MAX_WAL_ENTRIES &&
        rows.reduce((size, row) => size + row.delta.byteLength, 0) <= MAX_WAL_BYTES
      )
        return

      const snapshot = buildSnapshot(
        checkpoint.snapshot,
        rows.map((entry) => entry.delta),
      )
      if (!snapshot) return

      await snapshots.put({ ...checkpoint, snapshot })
      for (const entry of rows) {
        if (entry.acknowledged && entry.id <= maxCompactedWalId) await updates.delete(entry.id)
      }
    })
  }

  pruneDocs(now = Date.now()): Promise<void> {
    return this.write(async (tx) => {
      const updates = tx.objectStore(UPDATES).index('by-doc-key')
      let kept = 0
      for await (const cursor of tx
        .objectStore(SNAPSHOTS)
        .index('by-updated-at')
        .iterate(null, 'prev')) {
        const expired = cursor.key < now - MAX_CACHE_AGE
        if (!expired && kept < MAX_CACHED_DOCS) {
          kept += 1
          continue
        }
        const rows = (await updates.getAll(cursor.primaryKey)) as LocalCrdtWalEntry[]
        if (rows.some(pendingLocal)) {
          kept += 1
          continue
        }
        for (const row of rows) await updates.objectStore.delete(row.id)
        await cursor.delete()
      }
    })
  }

  deleteLocalDoc(docKey: string, status: 403 | 404): Promise<void> {
    this.stopDoc(docKey, status)
    this.getControlChannel()?.postMessage({
      type: 'delete-doc',
      docKey,
      status,
    } satisfies ControlMessage)
    return this.removeDoc(docKey)
  }

  private removeDoc(docKey: string): Promise<void> {
    return this.write(async (tx) => {
      await tx.objectStore(SNAPSHOTS).delete(docKey)
      const updates = tx.objectStore(UPDATES)
      for (const id of await updates.index('by-doc-key').getAllKeys(docKey))
        await updates.delete(id)
    })
  }

  wipeAllLocalDocs(): Promise<boolean> {
    if (this.wipe) return this.wipe
    this.getControlChannel()?.postMessage({ type: 'close-db' } satisfies ControlMessage)
    this.stop()
    this.wipe = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      try {
        const outcome = await new Promise<boolean>((resolve, reject) => {
          deleteDB(DATABASE, { blocked: () => resolve(false) }).then(() => resolve(true), reject)
        })
        return outcome
      } catch {
        return false
      }
    })()
    return this.wipe
  }
}

export const localWorkflowCrdtStorage = new LocalCrdtStorage()

export function wipeAllLocalWorkflowCrdtDocs(): Promise<boolean> {
  return localWorkflowCrdtStorage.wipeAllLocalDocs()
}
