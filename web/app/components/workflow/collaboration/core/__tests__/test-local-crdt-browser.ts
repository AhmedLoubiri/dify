import { randomUUID } from 'node:crypto'
import { BroadcastChannel } from 'node:worker_threads'
import { IDBFactory } from 'fake-indexeddb'
import 'fake-indexeddb/auto'

export function installLocalCrdtTestBrowser() {
  const origin = randomUUID()
  class TestBroadcastChannel extends BroadcastChannel {
    constructor(name: string) {
      super(`${origin}:${name}`)
    }
  }
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('BroadcastChannel', TestBroadcastChannel)
  return TestBroadcastChannel
}
