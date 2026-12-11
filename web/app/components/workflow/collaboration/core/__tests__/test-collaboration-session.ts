import type { GraphSync, GraphUpdate } from '../../types/collaboration'
import type { Edge, Node } from '@/app/components/workflow/types'
import { LoroDoc, LoroList, LoroMap } from 'loro-crdt'
import { createWorkflowStore } from '@/app/components/workflow/store/workflow'
import { BlockEnum } from '@/app/components/workflow/types'
import { CollaborationManager } from '../collaboration-manager'
import * as websocketManager from '../websocket-manager'
import { createSocket } from './test-socket'

const { webSocketClient } = websocketManager

export const createNode = (id: string, title = `Node-${id}`): Node => ({
  id,
  type: 'custom',
  position: { x: 0, y: 0 },
  data: { type: BlockEnum.Start, title, desc: '' },
})
export const createEdge = (id: string, source: string, target: string): Edge => ({
  id,
  source,
  target,
  type: 'custom',
  data: { sourceType: BlockEnum.Start, targetType: BlockEnum.End },
})

export const createServerDoc = (nodes: Node[] = [], edges: Edge[] = []) => {
  const doc = new LoroDoc()
  const nodeMap = doc.getMap('nodes')
  for (const { id, data, ...props } of nodes) {
    const node = nodeMap.setContainer(id, new LoroMap())
    for (const [key, value] of Object.entries({ id, ...props })) node.set(key, value)
    const nodeData = node.setContainer('data', new LoroMap())
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value) && ['variables', 'parameters', 'prompt_template'].includes(key)) {
        const list = nodeData.setContainer(key, new LoroList())
        for (const entry of value) list.push(entry)
      } else if (key === '_children' || (key !== 'selected' && !key.startsWith('_'))) {
        nodeData.set(key, value)
      }
    }
  }
  const edgeMap = doc.getMap('edges')
  for (const edge of edges) edgeMap.set(edge.id, edge)
  doc.commit()
  return doc
}

export const graphSync = (doc: LoroDoc, epoch = 1): GraphSync => ({
  resetRequired: true,
  epoch,
  seq: 0,
  serverVersion: doc.oplogVersion().encode(),
  snapshot: doc.export({ mode: 'snapshot' }),
})

export const createCollaborationTestEnvironment = () => {
  const transports = new Map<string, ReturnType<typeof createSocket>>()
  const releases: (() => void)[] = []
  const connect = async (
    manager: CollaborationManager,
    ...args: Parameters<CollaborationManager['connect']>
  ) => {
    const connectionId = await manager.connect(...args)
    releases.push(() => manager.disconnect(connectionId))
    return connectionId
  }

  const createSession = async ({
    appId = `app-${transports.size + 1}`,
    connected = true,
    joined = connected,
    nodes = [],
    edges = [],
    preserveEmits = false,
    autoAck = true,
    server = createServerDoc(nodes, edges),
    manager = new CollaborationManager(),
    reactFlowStore,
    workflowStore = createWorkflowStore({}),
    bootstrap,
    docKey,
  }: {
    appId?: string
    connected?: boolean
    joined?: boolean
    nodes?: Node[]
    edges?: Edge[]
    preserveEmits?: boolean
    autoAck?: boolean
    server?: LoroDoc
    manager?: CollaborationManager
    reactFlowStore?: Parameters<CollaborationManager['connect']>[1]
    workflowStore?: ReturnType<typeof createWorkflowStore>
    bootstrap?: Parameters<CollaborationManager['connect']>[3]
    docKey?: string
  } = {}) => {
    const transport = createSocket(`socket-${appId}`, connected)
    transports.set(appId, transport)
    let seq = 0
    if (autoAck)
      transport.emit.mockImplementation((name, payload, ack) => {
        if (name === 'graph_event') {
          const { epoch, delta } = payload as Omit<GraphUpdate, 'seq'>
          server.import(delta)
          ack(null, { ok: true, epoch, seq: ++seq }, 200)
        }
        return transport.socket
      })
    const state = {
      getNodes: () => nodes,
      setNodes: (next: Node[]) => {
        nodes = next
      },
      getEdges: () => edges,
      setEdges: (next: Edge[]) => {
        edges = next
      },
    }
    const store = { getState: () => state }
    const connectionId = await connect(
      manager,
      appId,
      reactFlowStore ?? store,
      workflowStore,
      bootstrap,
      docKey,
    )
    const join = (payload = graphSync(server)) => {
      transport.receive('graph_sync', payload)
      transport.receive('status', { protocolVersion: 2 })
      transport.acknowledge('user_connect', {
        msg: 'connected',
        user_id: 'user-1',
        sid: transport.socket.id,
      })
    }
    if (joined) join()
    if (!preserveEmits) transport.emit.mockClear()
    return { manager, server, store, state, workflowStore, connectionId, join, ...transport }
  }

  const setup = () => {
    vi.spyOn(websocketManager, 'isDefaultSocketUrl').mockReturnValue(true)
    vi.spyOn(webSocketClient, 'connect').mockImplementation((appId) => {
      const transport = transports.get(appId)
      if (!transport) throw new Error(`Missing test transport for ${appId}`)
      return transport.socket
    })
    vi.spyOn(webSocketClient, 'getSocket').mockImplementation(
      (appId) => transports.get(appId)?.socket ?? null,
    )
    vi.spyOn(webSocketClient, 'isConnected').mockImplementation(
      (appId) => transports.get(appId)?.socket.connected ?? false,
    )
    vi.spyOn(webSocketClient, 'disconnect').mockImplementation((appId) => {
      const transport = appId ? transports.get(appId) : undefined
      if (transport) {
        transport.socket.connected = false
        transport.socket.removeAllListeners()
      }
    })
  }

  const cleanup = () => {
    for (const release of releases.splice(0).reverse()) release()
    transports.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  }

  return { createSession, connect, transports, setup, cleanup }
}
