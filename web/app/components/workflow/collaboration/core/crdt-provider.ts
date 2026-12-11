'use client'

import type { LoroDoc } from 'loro-crdt'
import type { Socket } from 'socket.io-client'
import type { GraphUpdate } from '../types/collaboration'
import { VersionVector } from 'loro-crdt'

const GRAPH_ACK_TIMEOUT = 10_000

type PendingAck = {
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
}

type GraphAck = { ok: true; epoch: number; seq: number } | { msg: string; currentEpoch?: number }

export class CRDTProvider {
  private socket: Socket
  private doc: LoroDoc
  private onSendFailure: (status: number | undefined, error: Error) => void
  private epoch: number | undefined
  private lastSentVersion: VersionVector | undefined
  private lastAckedSeq = 0
  private pendingAck: PendingAck | undefined
  private unsubscribeDoc: () => void

  constructor(
    socket: Socket,
    doc: LoroDoc,
    onSendFailure: (status: number | undefined, error: Error) => void,
  ) {
    this.socket = socket
    this.doc = doc
    this.onSendFailure = onSendFailure
    this.unsubscribeDoc = doc.subscribe((event) => {
      if (event.by === 'local') void this.sendPendingUpdate()
    })
    socket.on('graph_update', this.importGraphUpdate)
  }

  resetCursor(epoch: number, serverVersion?: Uint8Array, seq = 0): void {
    this.pause()
    this.epoch = epoch
    this.lastSentVersion = serverVersion
      ? VersionVector.decode(new Uint8Array(serverVersion))
      : this.doc.oplogVersion()
    this.lastAckedSeq = seq
    void this.sendPendingUpdate()
  }

  getLastAckedSeq(): number {
    return this.lastAckedSeq
  }

  async waitForPendingAcks(): Promise<void> {
    let pending = this.sendPendingUpdate()
    while (pending) {
      await pending
      pending = this.sendPendingUpdate()
    }
    if (this.epoch === undefined || !this.socket.connected)
      throw new Error('Workflow collaboration is disconnected.')
  }

  pause(error = new Error('Workflow collaboration was interrupted.')): void {
    this.epoch = undefined
    this.pendingAck?.reject(error)
    this.pendingAck = undefined
  }

  private sendPendingUpdate(): Promise<void> | undefined {
    if (this.pendingAck) return this.pendingAck.promise

    const { epoch, lastSentVersion, doc, socket } = this
    if (epoch === undefined || !lastSentVersion || !socket.connected) return

    const version = doc.oplogVersion()
    if ((version.get(doc.peerId) ?? 0) <= (lastSentVersion.get(doc.peerId) ?? 0)) return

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
        (timeout: Error | null, ack?: GraphAck, status?: number) => {
          if (this.pendingAck !== pending) return

          this.pendingAck = undefined
          if (!timeout && ack && 'ok' in ack && ack.ok && ack.epoch === epoch && status === 200) {
            this.lastSentVersion = version
            this.lastAckedSeq = ack.seq
            resolve()
            void this.sendPendingUpdate()
            return
          }

          const error =
            timeout ?? new Error(ack && 'msg' in ack ? ack.msg : 'Workflow update failed.')
          this.pause(error)
          reject(error)
          this.onSendFailure(status, error)
        },
      )
    return promise
  }

  importGraphUpdate = ({ epoch, delta }: GraphUpdate): void => {
    if (this.epoch === undefined || epoch !== this.epoch) return
    try {
      this.doc.import(new Uint8Array(delta))
    } catch (error) {
      console.error('Error importing workflow update:', error)
    }
  }

  destroy(): void {
    this.pause()
    this.unsubscribeDoc()
    this.socket.off('graph_update', this.importGraphUpdate)
  }
}
