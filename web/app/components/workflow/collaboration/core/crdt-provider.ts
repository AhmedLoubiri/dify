'use client'

import type { Socket } from 'socket.io-client'
import type { GraphUpdate } from '../types/collaboration'
import type {
  LocalCrdtLog,
  LocalCrdtStorage,
  LocalCrdtUpdate,
  LocalCrdtWalEntry,
} from './local-crdt-storage'
import { decodeImportBlobMeta, LoroDoc, VersionVector } from 'loro-crdt'
import { DraftSyncError } from './draft-sync-error'
import { openWorkflowCrdtChannel } from './local-crdt-storage'

const GRAPH_ACK_TIMEOUT = 10_000

type PendingAck = {
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
}

type GraphAck = { ok: true; epoch: number; seq: number } | { msg: string; currentEpoch?: number }

type TabDelta = {
  type: 'delta'
  docKey: string
  epoch: number
  walId: number
  sourceTabId: string
  delta: Uint8Array
}

type Persistence = {
  storage: LocalCrdtStorage
  docKey: string
  sourceTabId: string
  epoch: number
  onUnavailable: () => void
  unavailable?: boolean
}

type PendingUpdate = { id?: number; end: VersionVector }

const covers = (version: VersionVector, end: VersionVector) => {
  const comparison = version.compare(end)
  return comparison === 0 || comparison === 1
}

export class CRDTProvider {
  private epoch: number | undefined
  private lastSentVersion: VersionVector | undefined
  private lastAckedSeq = 0
  private pendingAck: PendingAck | undefined
  private pendingUpdates = new Map<string, PendingUpdate>()
  private volatileId = 0
  private seenUpdates = new Set<string>()
  private writes = new Set<Promise<void>>()
  private channel: BroadcastChannel | undefined
  private cancelMaintenance: (() => void) | undefined
  private persistenceUnavailable = false
  private destroyed = false
  private unsubscribeDoc: () => void
  private readonly socket: Socket
  private readonly doc: LoroDoc
  private readonly onSendFailure: (status: number | undefined, error: Error) => void
  private readonly persistence: Persistence | undefined

  constructor(
    socket: Socket,
    doc: LoroDoc,
    onSendFailure: (status: number | undefined, error: Error) => void,
    persistence?: Persistence,
  ) {
    this.socket = socket
    this.doc = doc
    this.onSendFailure = onSendFailure
    this.persistence = persistence
    this.persistenceUnavailable = persistence?.unavailable ?? false
    this.epoch = persistence?.epoch
    this.unsubscribeDoc = doc.subscribeLocalUpdates(this.recordLocalUpdate)
    socket.on('graph_update', this.onGraphUpdate)
    if (!persistence) return

    this.channel = openWorkflowCrdtChannel(persistence.docKey)
    if (this.channel) this.channel.onmessage = this.onTabDelta
    window.addEventListener('pagehide', this.flushOnHide)
    document.addEventListener('visibilitychange', this.onVisibilityChange)
  }

  resetCursor(epoch: number, serverVersion?: Uint8Array, seq = 0): void {
    this.pause()
    this.epoch = epoch
    this.lastSentVersion = serverVersion
      ? VersionVector.decode(new Uint8Array(serverVersion))
      : this.doc.oplogVersion()
    this.lastAckedSeq = seq
    this.scheduleMaintenance()
    void this.sendPendingUpdate()
  }

  getLastAckedSeq(): number {
    return this.lastAckedSeq
  }

  hasPendingLocalEdits(): boolean {
    return this.pendingUpdates.size > 0
  }

  hasVolatileLocalEdits(): boolean {
    return [...this.pendingUpdates.values()].some(
      (entry) => this.persistenceUnavailable || entry.id === undefined,
    )
  }

  mergeLocalLog({ checkpoint, updates }: LocalCrdtLog): void {
    const rows = updates.filter((entry) => entry.epoch === this.epoch)
    const deltas = rows.map((entry) => entry.delta)
    if (checkpoint && checkpoint.epoch === this.epoch) deltas.unshift(checkpoint.snapshot)
    this.doc.importBatch(deltas)
    for (const row of rows) {
      if (row.origin !== 'local') continue
      const key = this.updateKey(row.sourceTabId, row.id)
      if (row.acknowledged) this.pendingUpdates.delete(key)
      else this.trackWalEntry(row.sourceTabId, row.id, row.delta)
    }
  }

  flushLocalWrites(): Promise<void> | undefined {
    this.doc.commit()
    if (this.writes.size) return Promise.all(this.writes).then(() => {})
  }

  async waitForPendingAcks(): Promise<void> {
    this.doc.commit()
    while (this.lastSentVersion && this.socket.connected) {
      const pending = this.sendPendingUpdate()
      if (pending) await pending
      else if (this.writes.size) await Promise.all(this.writes)
      else if (this.pendingUpdates.size) throw new Error('Workflow edits are missing dependencies.')
      else return
    }
    throw new DraftSyncError('offline')
  }

  pause(error: Error = new DraftSyncError('offline')): void {
    this.lastSentVersion = undefined
    this.pendingAck?.reject(error)
    this.pendingAck = undefined
  }

  private onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') this.flushOnHide()
  }

  // The local-update subscriber opens its WAL transaction on every Loro commit.
  private flushOnHide = (): void => {
    void this.flushLocalWrites()
  }

  private updateKey(sourceTabId: string, walId: number): string {
    return `${sourceTabId}:${walId}`
  }

  private trackWalEntry(sourceTabId: string, walId: number, delta: Uint8Array): void {
    const key = this.updateKey(sourceTabId, walId)
    this.seenUpdates.add(key)
    this.pendingUpdates.set(key, {
      id: walId,
      end: decodeImportBlobMeta(delta, false).partialEndVersionVector,
    })
  }

  private recordLocalUpdate = (delta: Uint8Array): void => {
    if (this.destroyed || this.epoch === undefined) return
    const persistence = this.persistence
    if (!persistence || this.persistenceUnavailable) {
      this.trackVolatileUpdate(delta)
      void this.sendPendingUpdate()
      return
    }

    const write = this.appendUpdate(persistence, 'local', delta).then((entry) => {
      if (this.destroyed) return
      if (!entry) {
        this.trackVolatileUpdate(delta)
        return
      }
      const { docKey, epoch, sourceTabId, id, delta: savedDelta } = entry
      this.trackWalEntry(sourceTabId, id, savedDelta)
      this.channel?.postMessage({
        type: 'delta',
        docKey,
        epoch,
        walId: id,
        sourceTabId,
        delta: savedDelta,
      } satisfies TabDelta)
    })
    this.trackWrite(write)
  }

  private trackVolatileUpdate(delta: Uint8Array): void {
    this.pendingUpdates.set(`memory:${++this.volatileId}`, {
      end: decodeImportBlobMeta(delta, false).partialEndVersionVector,
    })
  }

  private onTabDelta = ({ data }: MessageEvent<TabDelta>): void => {
    if (
      data.type !== 'delta' ||
      data.docKey !== this.persistence?.docKey ||
      data.epoch !== this.epoch ||
      data.sourceTabId === this.persistence.sourceTabId ||
      this.seenUpdates.has(this.updateKey(data.sourceTabId, data.walId))
    )
      return

    try {
      this.doc.import(data.delta)
      this.trackWalEntry(data.sourceTabId, data.walId, data.delta)
      void this.sendPendingUpdate()
    } catch (error) {
      console.error('Error importing workflow tab update:', error)
    }
  }

  private async appendUpdate(
    { storage, docKey, epoch, sourceTabId }: Persistence,
    origin: LocalCrdtUpdate['origin'],
    delta: Uint8Array,
  ): Promise<LocalCrdtWalEntry | undefined> {
    try {
      return await storage.appendUpdate(
        {
          docKey,
          epoch,
          delta,
          sourceTabId,
          origin,
          acknowledged: origin === 'remote',
          createdAt: Date.now(),
        },
        () => this.doc.export({ mode: 'snapshot' }),
      )
    } catch {
      this.disablePersistence()
    }
  }

  private disablePersistence(): void {
    this.persistenceUnavailable = true
    if (!this.destroyed) this.persistence?.onUnavailable()
  }

  private trackWrite(write: Promise<void>): void {
    const tracked = write.catch(() => this.disablePersistence())
    this.writes.add(tracked)
    void tracked.then(() => {
      this.writes.delete(tracked)
      if (this.destroyed) return
      this.scheduleMaintenance()
      void this.sendPendingUpdate()
    })
  }

  private acknowledge(entries: [string, PendingUpdate][], epoch: number): void {
    const ids: number[] = []
    for (const [key, entry] of entries) {
      this.pendingUpdates.delete(key)
      if (entry.id !== undefined) ids.push(entry.id)
    }
    const persistence = this.persistence
    if (ids.length && persistence && !this.persistenceUnavailable)
      this.trackWrite(persistence.storage.markUpdatesAcknowledged(persistence.docKey, epoch, ids))
  }

  // The admitted server cursor can confirm a write whose socket ACK was lost.
  private sendPendingUpdate(): Promise<void> | undefined {
    if (this.pendingAck) return this.pendingAck.promise

    const { epoch, lastSentVersion, doc, socket } = this
    if (
      epoch === undefined ||
      !lastSentVersion ||
      !socket.connected ||
      this.writes.size ||
      !this.pendingUpdates.size
    )
      return

    const version = doc.oplogVersion()
    const entries = [...this.pendingUpdates].filter(([, entry]) => covers(version, entry.end))
    if (!entries.length) return
    if (entries.every(([, entry]) => covers(lastSentVersion, entry.end))) {
      this.acknowledge(entries, epoch)
      return
    }

    const delta = doc.export({ mode: 'update', from: lastSentVersion })
    let resolve!: PendingAck['resolve']
    let reject!: PendingAck['reject']
    const promise = new Promise<void>((resolveAck, rejectAck) => {
      resolve = resolveAck
      reject = rejectAck
    })
    const pending = { promise, resolve, reject }
    this.pendingAck = pending
    void promise.catch(() => {})

    socket
      .timeout(GRAPH_ACK_TIMEOUT)
      .emit(
        'graph_event',
        { epoch, delta },
        (transportError: Error | null, ack?: GraphAck, status?: number) => {
          if (this.pendingAck !== pending) return

          this.pendingAck = undefined
          if (
            !transportError &&
            ack &&
            'ok' in ack &&
            ack.ok &&
            ack.epoch === epoch &&
            status === 200
          ) {
            this.lastSentVersion = version
            this.lastAckedSeq = ack.seq
            this.acknowledge(entries, epoch)
            resolve()
            void this.sendPendingUpdate()
            return
          }

          const error = transportError
            ? new DraftSyncError(socket.connected ? 'timeout' : 'offline', {
                cause: transportError,
              })
            : new Error(ack && 'msg' in ack ? ack.msg : 'Workflow update failed.')
          this.pause(error)
          reject(error)
          this.onSendFailure(status, error)
        },
      )
    return promise
  }

  private onGraphUpdate = (update: GraphUpdate): void => {
    if (this.lastSentVersion) this.importGraphUpdate(update)
  }

  importGraphUpdate = ({ epoch, delta }: GraphUpdate): void => {
    if (epoch !== this.epoch || !delta.byteLength) return
    try {
      const bytes = new Uint8Array(delta)
      this.doc.import(bytes)
      if (this.persistence && !this.persistenceUnavailable)
        this.trackWrite(this.appendUpdate(this.persistence, 'remote', bytes).then(() => {}))
      else void this.sendPendingUpdate()
    } catch (error) {
      console.error('Error importing workflow update:', error)
    }
  }

  private scheduleMaintenance(): void {
    const persistence = this.persistence
    if (!persistence || this.persistenceUnavailable || this.cancelMaintenance) return
    const run = () => {
      this.cancelMaintenance = undefined
      void persistence.storage
        .compactDoc(persistence.docKey, (checkpoint, deltas) => {
          const scratch = new LoroDoc()
          if (scratch.importBatch([checkpoint, ...deltas]).pending?.size) return
          return scratch.export({ mode: 'snapshot' })
        })
        .then(() => persistence.storage.pruneDocs())
        .catch(() => this.disablePersistence())
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run, { timeout: 5_000 })
      this.cancelMaintenance = () => window.cancelIdleCallback(id)
    } else {
      const id = setTimeout(run, 1_000)
      this.cancelMaintenance = () => clearTimeout(id)
    }
  }

  destroy(): void {
    this.destroyed = true
    this.pause()
    this.unsubscribeDoc()
    this.socket.off('graph_update', this.onGraphUpdate)
    this.channel?.close()
    this.cancelMaintenance?.()
    if (!this.persistence) return
    window.removeEventListener('pagehide', this.flushOnHide)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
  }
}
