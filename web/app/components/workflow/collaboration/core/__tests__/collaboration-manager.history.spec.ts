import type { Edge, Node } from '../../../types'
import { BlockEnum } from '../../../types'
import {
  createCollaborationTestEnvironment,
  createEdge,
  createNode,
  createServerDoc,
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
  updates.forEach(([, payload], seq) => target.receive('graph_update', { ...payload, seq }))
  source.emit.mockClear()
}

const replicas = async (nodes: Node[], edges: Edge[] = []) => {
  const a = await createSession({ nodes, edges })
  const b = await createSession({ server: a.server })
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

it.each(['a', 'b'] as const)(
  'converges on a concurrent title write and on peer %s undoing it',
  async (peer) => {
    const node = createNode('node', 'Original')
    const { a, b } = await replicas([node])
    editGraph(a, [createNode(node.id, 'A')])
    editGraph(b, [createNode(node.id, 'B')])
    relay(a, b)
    relay(b, a)
    await vi.runAllTimersAsync()

    const title = (session: Session) => session.state.getNodes()[0]?.data.title
    expect(['A', 'B']).toContain(title(a))
    expect(title(b)).toBe(title(a))
    const [actor, observer] = peer === 'a' ? [a, b] : [b, a]
    // Undo writes the previous value of this register. The inverse also converges.
    expect(actor.manager.undo()).toBe(true)
    relay(actor, observer)
    await vi.runAllTimersAsync()
    expect(title(actor)).toBe('Original')
    expect(title(observer)).toBe('Original')
    expect(actor.manager.canUndo()).toBe(false)
    expect(observer.manager.canUndo()).toBe(true)
  },
)

it('undoes an edge addition across replicas while preserving the target edit', async () => {
  const source = createNode('source')
  const target = createNode('target')
  const edge = createEdge('connection', source.id, target.id)
  const renamed = createNode(target.id, 'Edited by B')
  const { a, b } = await replicas([source, target])
  editGraph(a, [source, target], [edge])
  editGraph(b, [source, renamed])
  relay(a, b)
  relay(b, a)
  await vi.runAllTimersAsync()
  expect(b.state.getEdges()).toEqual([edge])

  expect(a.manager.undo()).toBe(true)
  relay(a, b)
  await vi.runAllTimersAsync()
  for (const replica of [a, b]) {
    expect(replica.state.getEdges()).toEqual([])
    expect(replica.state.getNodes().find(({ id }) => id === target.id)).toMatchObject(renamed)
  }
  expect(b.manager.canUndo()).toBe(true)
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

it('ignores selection from an old snapshot even on later projections', async () => {
  const node = createNode('node')
  const server = createServerDoc([{ ...node, selected: true }])
  const { manager, state } = await createSession({ server })

  expect(manager.getNodes()[0]).not.toHaveProperty('selected')
  expect(state.getNodes()[0]).not.toHaveProperty('selected')
  manager.refreshGraphSynchronously()
  expect(state.getNodes()[0]?.data).not.toHaveProperty('selected')
})

it('keeps drag selection and open panels local across remote frames, undo and redo', async () => {
  const node = createNode('dragged')
  const other = createNode('other')
  const { a, b } = await replicas([node, other])
  const inspected = { ...other, selected: true, data: { ...other.data, selected: true } }
  b.state.setNodes([node, inspected])

  const endDrag = a.manager.startUndoGroup()
  for (const x of [20, 40]) {
    const moved = { ...node, selected: true, position: { x, y: 0 } }
    a.manager.setNodes(a.state.getNodes(), [moved, other])
    a.state.setNodes([moved, other])
    relay(a, b)
    await vi.runAllTimersAsync()
    expect(a.server.toJSON().nodes.dragged).not.toHaveProperty('selected')
    expect(b.state.getNodes()).toMatchObject([{ position: moved.position }, inspected])
    expect(b.state.getNodes()[0]).not.toHaveProperty('selected')
    expect(b.state.getNodes()[0]?.data).not.toHaveProperty('selected')
  }
  endDrag?.()

  for (const action of ['undo', 'redo'] as const) {
    expect(a.manager[action]()).toBe(true)
    expect(a.state.getNodes()[0]?.selected).toBe(true)
    expect(a.state.getNodes()[0]?.data).not.toHaveProperty('selected')
    relay(a, b)
    await vi.runAllTimersAsync()
    expect(b.state.getNodes()[0]?.position.x).toBe(action === 'undo' ? 0 : 40)
    expect(b.state.getNodes()[0]?.data).not.toHaveProperty('selected')
    expect(b.state.getNodes()[1]).toMatchObject(inspected)
  }
})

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

function editTitleInBurst(session: Session, title: string) {
  const nodes = session.state.getNodes()
  const next = nodes.map((node) =>
    node.id === 'node' ? { ...node, data: { ...node.data, title } } : node,
  )
  session.manager.setNodes(nodes, next, { undoGroupKey: 'title' })
  session.state.setNodes(next)
}

it.each(['setGraph', 'setNodes', 'setEdges', 'startUndoGroup'] as const)(
  'seals a burst before a discrete %s action',
  async (operation) => {
    const node = createNode('node', 'Original')
    const target = createNode('target')
    const session = await createSession({ nodes: [node, target] })
    const { manager, state } = session
    const position = { x: 40, y: 30 }
    editTitleInBurst(session, 'Typed')
    const nodes = state.getNodes()
    const moved = nodes.map((item) => (item.id === node.id ? { ...item, position } : item))
    const edge = createEdge('edge', node.id, target.id)
    if (operation === 'setEdges') {
      manager.setEdges([], [edge])
      state.setEdges([edge])
    } else if (operation === 'setNodes') {
      manager.setNodes(nodes, moved)
      state.setNodes(moved)
    } else if (operation === 'setGraph') {
      editGraph(session, moved)
    } else {
      const end = manager.startUndoGroup()
      editGraph(session, moved)
      manager.setEdges([], [edge])
      state.setEdges([edge])
      end?.()
    }

    expect(manager.undo()).toBe(true)
    expect(state.getNodes().find(({ id }) => id === node.id)).toMatchObject({
      position: node.position,
      data: { title: 'Typed' },
    })
    expect(state.getEdges()).toEqual([])
    expect(manager.undo()).toBe(true)
    expect(state.getNodes()).toMatchObject([node, target])
    expect(manager.canUndo()).toBe(false)
  },
)

it.each(['sys:layout', 'sys:hydrate'])(
  'seals a burst around %s without adding a system undo step',
  async (origin) => {
    const node = createNode('node', 'Original')
    const container = createNode('container')
    const session = await createSession({ nodes: [node, container] })
    const { manager, state } = session
    editTitleInBurst(session, 'A')
    const nodes = state.getNodes()
    const resized = nodes.map((item) => (item.id === container.id ? { ...item, width: 400 } : item))
    manager.setNodes(nodes, resized, { origin, undoGroupKey: 'title' })
    state.setNodes(resized)
    editTitleInBurst(session, 'AB')
    editTitleInBurst(session, 'ABC')

    expect(manager.undo()).toBe(true)
    expect(state.getNodes().find(({ id }) => id === node.id)?.data.title).toBe('A')
    expect(manager.undo()).toBe(true)
    expect(state.getNodes().find(({ id }) => id === node.id)?.data.title).toBe('Original')
    expect(state.getNodes().find(({ id }) => id === container.id)?.width).toBe(400)
    expect(manager.canUndo()).toBe(false)
  },
)

it('starts a fresh burst after a remote import and preserves the imported edit', async () => {
  const node = createNode('node', 'Original')
  const other = createNode('other')
  const { a, b } = await replicas([node, other])
  editTitleInBurst(a, 'A')
  editGraph(b, [node, createNode(other.id, 'Remote')])
  relay(b, a)
  await vi.advanceTimersByTimeAsync(20)
  editTitleInBurst(a, 'AB')
  editTitleInBurst(a, 'ABC')

  expect(a.manager.undo()).toBe(true)
  expect(a.state.getNodes()).toMatchObject([
    createNode(node.id, 'A'),
    createNode(other.id, 'Remote'),
  ])
  expect(a.manager.undo()).toBe(true)
  expect(a.state.getNodes()).toMatchObject([node, createNode(other.id, 'Remote')])
  expect(a.manager.canUndo()).toBe(false)
})

it('clears the pending burst timer when clearing history', async () => {
  const node = createNode('node', 'Original')
  const session = await createSession({ nodes: [node] })
  const { manager, state } = session
  editTitleInBurst(session, 'Before clear')
  vi.advanceTimersByTime(350)
  manager.clearUndoStack()
  expect(manager.canUndo()).toBe(false)

  editTitleInBurst(session, 'After clear')
  vi.advanceTimersByTime(100)
  editTitleInBurst(session, 'Latest')
  expect(manager.undo()).toBe(true)
  expect(state.getNodes()[0]?.data.title).toBe('Before clear')
  expect(manager.canUndo()).toBe(false)
})

it('seals a burst on transport disconnect and groups subsequent edits while offline', async () => {
  const session = await createSession({ nodes: [createNode('node', 'Original')] })
  const { manager, state, receive } = session
  editTitleInBurst(session, 'Online')
  vi.advanceTimersByTime(350)
  receive('disconnect', 'transport close')

  editTitleInBurst(session, 'Offline')
  vi.advanceTimersByTime(100)
  editTitleInBurst(session, 'Offline again')
  expect(manager.undo()).toBe(true)
  expect(state.getNodes()[0]?.data.title).toBe('Online')
  expect(manager.undo()).toBe(true)
  expect(state.getNodes()[0]?.data.title).toBe('Original')
  expect(manager.canUndo()).toBe(false)
})
