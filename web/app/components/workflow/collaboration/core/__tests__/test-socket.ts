import type { CollaborationUpdate } from '../../types/collaboration'
import { Manager } from 'socket.io-client'

export const createSocket = (id: string, connected = true) => {
  const socket = new Manager('http://localhost', {
    autoConnect: false,
    reconnection: false,
  }).socket('/')
  socket.id = id
  socket.connected = connected
  const emit = vi.spyOn(socket, 'emit').mockReturnValue(socket)
  const receive = (event: string, ...args: unknown[]) => {
    if (event === 'connect') socket.connected = true
    if (event === 'disconnect') socket.connected = false
    for (const listener of socket.listeners(event)) listener(...args)
  }
  const update = (type: CollaborationUpdate['type'], data: CollaborationUpdate['data']) => {
    receive('collaboration_update', {
      type,
      data,
      userId: 'user-1',
      timestamp: 1000,
    } satisfies CollaborationUpdate)
  }
  const messages = (type: CollaborationUpdate['type']) =>
    emit.mock.calls.filter(
      ([event, payload]) => event === 'collaboration_event' && payload?.type === type,
    )
  const ackCallback = (event: string) => {
    const callback = emit.mock.calls.filter(([name]) => name === event).at(-1)?.[2]
    if (typeof callback !== 'function') throw new TypeError('No acknowledgement callback')
    return callback
  }
  const acknowledge = (event: string, body: unknown, status?: number) => {
    ackCallback(event)(null, body, status)
  }
  return { socket, emit, receive, update, messages, acknowledge, ackCallback }
}
