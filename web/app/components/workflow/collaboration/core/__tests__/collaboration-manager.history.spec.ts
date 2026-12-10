import type { Edge, Node } from '../../../types'
import { BlockEnum } from '../../../types'
import {
  createCollaborationTestEnvironment,
  createEdge,
  createNode,
} from './test-collaboration-session'

const { createSession, setup, cleanup } = createCollaborationTestEnvironment()
type Session = Awaited<ReturnType<typeof createSession>>

beforeEach(() => {
  setup()
  vi.useFakeTimers()
})
afterEach(cleanup)

const relay = (source: Session, target: Session) => {
  const updates = source.emit.mock.calls.filter(([event]) => event === 'graph_event')
  expect(updates.length).toBeGreaterThan(0)
  for (const [, bytes] of updates) target.receive('graph_update', bytes)
  source.emit.mockClear()
}

const replicas = async (nodes: Node[], edges: Edge[] = []) => {
  const a = await createSession({ nodes, edges })
  const b = await createSession({ role: 'follower' })
  b.receive('graph_update', a.snapshot())
  a.emit.mockClear()
  await vi.runAllTimersAsync()
  return { a, b }
}

const editGraph = (session: Session, nodes: Node[], edges = session.state.getEdges()) => {
  session.manager.setGraph(nodes, edges)
  session.state.setNodes(nodes)
  session.state.setEdges(edges)
}

const ids = (nodes: Node[]) => nodes.map(({ id }) => id).sort()

it('undoes the local addition across replicas while preserving a remote addition and rename', async () => {
  const original = createNode('node-A')
  const { a, b } = await replicas([original])
  const renamed = createNode('node-A', 'Renamed by B')
  editGraph(a, [original, createNode('node-B')])
  editGraph(b, [renamed, createNode('node-C')])
  relay(a, b)
  relay(b, a)

  expect(a.manager.undo()).toBe(true)
  expect(ids(a.state.getNodes())).toEqual(['node-A', 'node-C'])
  expect(a.state.getNodes().find(({ id }) => id === 'node-A')?.data.title).toBe('Renamed by B')
  relay(a, b)
  await vi.runAllTimersAsync()
  expect(ids(b.state.getNodes())).toEqual(['node-A', 'node-C'])
})

it.each([BlockEnum.Iteration, BlockEnum.Loop])(
  'restores a collaborator’s hidden descendants and connections after redoing a %s container',
  async (type) => {
    const root = createNode('root')
    const { a, b } = await replicas([root])
    const staleReference = { nodeId: 'missing-child', nodeType: BlockEnum.Start }
    const container: Node = {
      ...createNode('container'),
      data: { ...root.data, type, _children: [staleReference] },
    }
    const child = { ...createNode('child', 'B’s child'), parentId: container.id }
    const grandchild = { ...createNode('grandchild'), parentId: child.id }
    const edge = createEdge('edge-to-child', root.id, child.id)
    editGraph(a, [root, container])
    relay(a, b)
    await vi.runAllTimersAsync()
    const visibleParent = b.state.getNodes().find(({ id }) => id === container.id)!
    expect(visibleParent.data._children).toEqual([])
    expect(b.manager.getNodes().find(({ id }) => id === container.id)?.data._children).toEqual([
      staleReference,
    ])
    const parentWithChild = {
      ...visibleParent,
      data: { ...visibleParent.data, _children: [{ nodeId: child.id, nodeType: child.data.type }] },
    }
    editGraph(b, [root, parentWithChild, child, grandchild], [edge])
    relay(b, a)
    await vi.runAllTimersAsync()

    expect(a.manager.undo()).toBe(true)
    expect(ids(a.state.getNodes())).toEqual(['root'])
    expect(a.state.getEdges()).toEqual([])
    expect(ids(a.manager.getNodes())).toEqual(['child', 'grandchild', 'root'])
    expect(a.manager.getEdges()).toEqual([edge])
    expect(a.emit.mock.calls.filter(([event]) => event === 'graph_event')).toHaveLength(1)
    relay(a, b)
    await vi.runAllTimersAsync()
    expect(ids(b.state.getNodes())).toEqual(['root'])
    expect(ids(b.manager.getNodes())).toEqual(['child', 'grandchild', 'root'])
    expect(b.state.getEdges()).toEqual([])
    expect(b.emit.mock.calls.filter(([event]) => event === 'graph_event')).toHaveLength(0)

    expect(a.manager.redo()).toBe(true)
    relay(a, b)
    await vi.runAllTimersAsync()
    for (const peer of [a, b]) {
      const visible = peer.state.getNodes()
      const order = visible.map(({ id }) => id)
      expect(ids(visible)).toEqual(['child', 'container', 'grandchild', 'root'])
      expect(order.indexOf('container')).toBeLessThan(order.indexOf('child'))
      expect(order.indexOf('child')).toBeLessThan(order.indexOf('grandchild'))
      expect(peer.state.getNodes().find(({ id }) => id === child.id)?.data.title).toBe('B’s child')
      expect(peer.state.getNodes().find(({ id }) => id === container.id)?.data._children).toEqual([
        { nodeId: child.id, nodeType: child.data.type },
      ])
      expect(peer.state.getEdges()).toEqual([edge])
    }
  },
)

it('filters a restored dangling edge from both canvases while leaving it in each document', async () => {
  const root = createNode('root')
  const target = createNode('target')
  const edge = createEdge('edge', root.id, target.id)
  const { a, b } = await replicas([root, target], [edge])
  editGraph(a, [root, target], [])
  editGraph(b, [root])
  relay(a, b)
  relay(b, a)

  expect(a.manager.undo()).toBe(true)
  relay(a, b)
  await vi.runAllTimersAsync()
  for (const peer of [a, b]) {
    expect(peer.manager.getEdges()).toEqual([edge])
    expect(peer.state.getEdges()).toEqual([])
  }
})

it.each(['sys:seed', 'sys:reload', 'sys:hydrate', 'sys:migrate', 'sys:layout', 'sys:reset'])(
  'applies %s changes without adding an undo step',
  async (origin) => {
    const original = createNode('node')
    const target = createNode('target')
    const { manager } = await createSession({ nodes: [original, target] })
    expect(manager.canUndo()).toBe(false)
    manager.setNodes([original, target], [createNode('node', origin), target], { origin })
    const edge = createEdge('edge', original.id, target.id)
    manager.setEdges([], [edge], { origin })
    expect(manager.getNodes().find(({ id }) => id === original.id)?.data.title).toBe(origin)
    expect(manager.getEdges()).toEqual([edge])
    expect(manager.canUndo()).toBe(false)
  },
)

it('skips a remotely deleted target before undoing an earlier edit', async () => {
  const first = createNode('first')
  const second = createNode('second')
  const { a, b } = await replicas([first, second])
  const renamedFirst = createNode(first.id, 'First edit')
  editGraph(a, [renamedFirst, second])
  editGraph(a, [renamedFirst, createNode(second.id, 'Second edit')])
  editGraph(b, [first])
  relay(b, a)

  expect(a.manager.undo()).toBe(true)
  expect(a.state.getNodes()).toMatchObject([first])
  expect(a.manager.canUndo()).toBe(false)
})

it.each(['undo', 'redo'] as const)(
  'publishes final availability after an empty %s step exhausts history',
  async (action) => {
    const node = createNode('node')
    const { a, b } = await replicas([node])
    editGraph(a, [createNode(node.id, 'Edited')])
    if (action === 'redo') a.manager.undo()
    expect(action === 'redo' ? a.manager.canRedo() : a.manager.canUndo()).toBe(true)
    editGraph(b, [])
    relay(b, a)
    await vi.runAllTimersAsync()

    const changed = vi.fn()
    a.manager.onUndoRedoStateChange(changed)
    expect(a.manager[action]()).toBe(false)
    expect(changed).toHaveBeenCalledExactlyOnceWith({ canUndo: false, canRedo: false })
    expect(a.state.getNodes()).toEqual([])
    editGraph(a, [createNode('next')])
    expect(a.manager.canUndo()).toBe(true)
  },
)

it('undoes grouped drag and resize gestures one gesture at a time', async () => {
  const origin = { ...createNode('node'), width: 280, height: 160 }
  const session = await createSession({ nodes: [origin] })
  const { manager } = session
  const endDrag = manager.startUndoGroup()
  expect(manager.startUndoGroup()).toBeUndefined()
  editGraph(session, [{ ...origin, position: { x: 10, y: 20 } }])
  const moved = { ...origin, position: { x: 30, y: 40 } }
  editGraph(session, [moved])
  endDrag?.()

  manager.startUndoGroup()
  endDrag?.()
  editGraph(session, [{ ...moved, width: 300, height: 180 }])
  editGraph(session, [{ ...moved, width: 360, height: 200 }])
  manager.endUndoGroup()

  expect(manager.undo()).toBe(true)
  expect(session.state.getNodes()).toMatchObject([moved])
  expect(manager.undo()).toBe(true)
  expect(session.state.getNodes()).toMatchObject([origin])
  expect(manager.canUndo()).toBe(false)
})

it('restores a deleted node and its connected edge in one undo step', async () => {
  const first = createNode('first')
  const second = createNode('second')
  const edge = createEdge('edge', first.id, second.id)
  const session = await createSession({ nodes: [first, second], edges: [edge] })
  editGraph(session, [first], [])

  expect(session.manager.undo()).toBe(true)
  expect(ids(session.state.getNodes())).toEqual(['first', 'second'])
  expect(session.state.getEdges()).toEqual([edge])
  expect(session.manager.canUndo()).toBe(false)
})

it('undoes manual credential changes back to the hydrated reference', async () => {
  const tool = createNode('tool')
  const session = await createSession({ nodes: [tool] })
  const hydrated = { ...tool, data: { ...tool.data, credential_id: 'formerly-available' } }
  session.manager.setNodes([tool], [hydrated], { origin: 'sys:hydrate' })
  session.state.setNodes([hydrated])
  expect(session.manager.canUndo()).toBe(false)

  editGraph(session, [{ ...tool, data: { ...tool.data, credential_id: 'manual-selection' } }])
  expect(session.manager.undo()).toBe(true)
  expect(session.state.getNodes()[0]?.data).toHaveProperty('credential_id', 'formerly-available')
  expect(session.manager.canUndo()).toBe(false)
})
