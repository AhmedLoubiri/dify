import type { Node } from '@/app/components/workflow/types'
import type { ExternalAgentWorkflowPreviewNodeData } from '@/features/agent-v2/external-agent/workflow-preview/types'
import { BlockEnum, NodeRunningStatus } from '@/app/components/workflow/types'
import { isExternalAgentWorkflowPreviewData } from '@/features/agent-v2/external-agent/workflow-preview/types'
import { webSocketClient } from '../websocket-manager'
import {
  createCollaborationTestEnvironment,
  createEdge,
  createNode,
  createServerDoc,
  graphSync,
} from './test-collaboration-session'
import { createSocket } from './test-socket'

const { createSession, connect, transports, setup, cleanup } = createCollaborationTestEnvironment()
beforeEach(setup)
afterEach(cleanup)

it('seeds the HTTP graph and requests canonical history before enabling edits', async () => {
  const node = createNode('http')
  const server = createServerDoc([createNode('server')])
  const { manager, state, emit, join, acknowledge } = await createSession({
    joined: false,
    nodes: [node],
    server,
    preserveEmits: true,
    bootstrap: { nodes: [node], edges: [], epoch: 8, version: 'AA==' },
  })
  expect(emit).toHaveBeenCalledExactlyOnceWith(
    'user_connect',
    { workflow_id: 'app-1', protocol_version: 2, epoch: 8 },
    expect.any(Function),
  )
  expect(manager.getNodes()).toMatchObject([node])
  expect(state.getNodes()).toEqual([node])
  acknowledge('user_connect', { msg: 'connected' })
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  join(graphSync(server, 9))

  expect(manager.canApplyLocalGraphMutation()).toBe(true)
  expect(state.getNodes()).toMatchObject([{ id: 'server' }])
  expect(manager.canUndo()).toBe(false)
})

it('reconnects with its imported version and applies server deltas without clearing local undo', async () => {
  const original = createNode('initial')
  const { manager, state, server, receive, emit, ackCallback, join } = await createSession({
    nodes: [original],
    preserveEmits: true,
  })
  const oldJoin = ackCallback('user_connect')
  manager.setNodes([original], [createNode('initial', 'local edit')])
  const version = server.oplogVersion()
  receive('disconnect', 'transport close')
  receive('connect')
  expect(emit.mock.calls.filter(([event]) => event === 'user_connect').at(-1)?.[1]).toEqual({
    workflow_id: 'app-1',
    protocol_version: 2,
    epoch: 1,
    clientVersion: version.encode(),
  })
  oldJoin(null, { msg: 'unauthorized' }, 401)
  expect(manager.canApplyLocalGraphMutation()).toBe(true)
  await expect(manager.waitForPendingAcks()).rejects.toMatchObject({ code: 'offline' })

  server.getMap('edges').set('edge', createEdge('edge', original.id, original.id))
  const delta = server.export({ mode: 'update', from: version })
  join({
    resetRequired: false,
    epoch: 1,
    seq: 3,
    serverVersion: server.oplogVersion().encode(),
    serverDelta: delta,
  })
  expect(state.getEdges()).toHaveLength(1)
  expect(manager.undo()).toBe(true)
  expect(state.getNodes()).toMatchObject([original])
})

it('classifies a graph acknowledgement timeout so draft consumers can report it', async () => {
  const { manager, ackCallback } = await createSession({ autoAck: false })
  manager.setNodes([], [createNode('pending')])
  const barrier = manager.waitForDraftWrites('app-1')

  const timeout = new Error('operation has timed out')
  ackCallback('graph_event')(timeout)

  await expect(barrier).rejects.toMatchObject({ code: 'timeout', cause: timeout })
})

it('rejoins after a 409 and keeps unsent edits until the epoch conflict is resolved', async () => {
  const { manager, state, emit, acknowledge, join } = await createSession({ autoAck: false })
  manager.setNodes([], [createNode('stale')])
  const barrier = manager.waitForPendingAcks()
  acknowledge('graph_event', { msg: 'epoch_mismatch', currentEpoch: 2 }, 409)
  await expect(barrier).rejects.toThrow('epoch_mismatch')
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  manager.setNodes([], [createNode('also-stale')])
  expect(emit.mock.calls.filter(([event]) => event === 'graph_event')).toHaveLength(1)
  expect(emit.mock.calls.at(-1)?.[1]).toEqual({
    workflow_id: 'app-1',
    protocol_version: 2,
    epoch: 1,
  })
  join(graphSync(createServerDoc([createNode('restored')]), 2))
  expect(manager.exportConflictLocalGraph()?.nodes).toMatchObject([{ id: 'stale' }])
  await expect(manager.resolveEpochConflict('accept-server')).resolves.toBe(true)
  expect(state.getNodes()).toMatchObject([{ id: 'restored' }])
  expect(manager.canUndo()).toBe(false)
})

it.each([
  [401, 'unauthorized', 'unauthorized'],
  [403, 'not_entitled', 'denied'],
  [404, 'app_deleted', 'deleted'],
  [426, 'client_upgrade_required', 'upgrade_required'],
  [503, 'collaboration_unavailable', 'unavailable'],
] as const)('halts the session on a %s join response', async (status, msg, failure) => {
  const cached = createNode('cached')
  const { manager, state, acknowledge } = await createSession({
    joined: false,
    nodes: [cached],
    preserveEmits: true,
  })
  const failures = vi.fn()
  manager.onJoinFailure(failures)
  acknowledge('user_connect', { msg }, status)
  expect(failures).toHaveBeenLastCalledWith(failure)
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  expect(manager.usesServerDraft('app-1')).toBe(true)
  expect(webSocketClient.disconnect).toHaveBeenCalledExactlyOnceWith('app-1')
  expect(state.getNodes()).toEqual(status === 426 || status === 503 ? [cached] : [])
})

it.each(['access_revoked', 'app_deleted'] as const)(
  'clears the cached draft on %s',
  async (event) => {
    const { manager, state, receive, workflowStore } = await createSession({
      nodes: [createNode('draft')],
    })
    const failures = vi.fn()
    manager.onJoinFailure(failures)
    workflowStore.getState().setHistoryWorkflowData({ id: 'run', status: 'succeeded' })
    state.setNodes([createNode('preview')])
    receive(event, { workflow_id: 'another-app' })
    expect(manager.isConnected()).toBe(true)
    receive(event, { workflow_id: 'app-1' })

    expect(state.getNodes()).toEqual([])
    expect(manager.getNodes()).toEqual([])
    expect(workflowStore.getState().historyWorkflowData).toBeUndefined()
    expect(manager.isDraftAccessBlocked('app-1')).toBe(true)
    expect(failures).toHaveBeenLastCalledWith(event === 'access_revoked' ? 'denied' : 'deleted')
    await expect(manager.waitForPendingAcks()).rejects.toThrow()
  },
)

it('keeps the HTTP preview read-only after a connection error until the room synchronizes', async () => {
  const initial = createNode('initial')
  const { manager, receive, join, state } = await createSession({
    connected: false,
    nodes: [initial],
    server: createServerDoc([createNode('server')]),
  })
  receive('connect_error', new Error('Connection refused'))
  expect(state.getNodes()).toEqual([initial])
  expect(manager.usesServerDraft('app-1')).toBe(true)
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  await expect(manager.waitForDraftWrites('app-1')).rejects.toMatchObject({ code: 'offline' })

  receive('connect')
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  join()
  expect(state.getNodes()).toMatchObject([{ id: 'server' }])
  expect(manager.canApplyLocalGraphMutation()).toBe(true)
})

it('blocks edits and reports an unavailable room on the first join timeout', async () => {
  const { manager, ackCallback } = await createSession({ joined: false, preserveEmits: true })
  const failures = vi.fn()
  manager.onJoinFailure(failures)
  ackCallback('user_connect')(new Error('operation has timed out'))
  expect(failures).toHaveBeenLastCalledWith('unavailable')
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  expect(manager.usesServerDraft('app-1')).toBe(true)
})

it('keeps editing blocked when a previously connected room becomes unavailable', async () => {
  const { manager, receive, acknowledge } = await createSession()
  receive('disconnect', 'transport close')
  receive('connect')
  acknowledge('user_connect', { msg: 'collaboration_unavailable' }, 503)
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  expect(manager.usesServerDraft('app-1')).toBe(true)
})

it('resolves avatar URLs over the active room socket without sending file or account IDs', async () => {
  const { manager, emit } = await createSession({ appId: 'editor' })
  const pending = manager.getOnlineUserAvatars('editor')
  const ack = emit.mock.calls.find(([event]) => event === 'get_online_user_avatars')?.[1]
  expect(emit).toHaveBeenCalledWith('get_online_user_avatars', expect.any(Function))
  if (typeof ack !== 'function') throw new TypeError('Missing avatar acknowledgement')

  const avatars = { 'other-sid': 'https://example.com/signed-avatar.png' }
  ack(null, avatars)
  await expect(pending).resolves.toEqual(avatars)
  await expect(manager.getOnlineUserAvatars('another-editor')).resolves.toEqual({})
  expect(emit).toHaveBeenCalledTimes(1)
})

it('resolves a successful empty avatar acknowledgement without treating it as a failure', async () => {
  const { manager, emit } = await createSession({ appId: 'editor' })
  const pending = manager.getOnlineUserAvatars('editor')
  const ack = emit.mock.calls.find(([event]) => event === 'get_online_user_avatars')?.[1]
  if (typeof ack !== 'function') throw new TypeError('Missing avatar acknowledgement')

  ack(null, {})
  await expect(pending).resolves.toEqual({})
})

it('rejects an avatar request when the active socket acknowledgement fails', async () => {
  const { manager, emit } = await createSession({ appId: 'editor' })
  const pending = manager.getOnlineUserAvatars('editor')
  const ack = emit.mock.calls.find(([event]) => event === 'get_online_user_avatars')?.[1]
  if (typeof ack !== 'function') throw new TypeError('Missing avatar acknowledgement')

  ack(new Error('avatar acknowledgement timed out'))
  await expect(pending).rejects.toThrow('avatar acknowledgement timed out')
})

it('drops an avatar acknowledgement that completes after the active room switches', async () => {
  const { manager, store, emit } = await createSession({ appId: 'editor' })
  const pending = manager.getOnlineUserAvatars('editor')
  const ack = emit.mock.calls.find(([event]) => event === 'get_online_user_avatars')?.[1]
  if (typeof ack !== 'function') throw new TypeError('Missing avatar acknowledgement')

  const next = createSocket('socket-other-editor')
  transports.set('other-editor', next)
  await connect(manager, 'other-editor', store)
  ack(null, { 'old-room-sid': 'https://example.com/old-room-avatar.png' })

  await expect(pending).resolves.toEqual({})
})

it.each([
  {
    type: 'vars_and_features_update',
    subscribe: 'onVarsAndFeaturesUpdate',
    data: { variables: [] },
    wholeUpdate: true,
  },
  {
    type: 'app_meta_update',
    subscribe: 'onAppMetaUpdate',
    data: { name: 'Renamed app' },
    wholeUpdate: true,
  },
  {
    type: 'app_publish_update',
    subscribe: 'onAppPublishUpdate',
    data: { published_at: 1000 },
    wholeUpdate: true,
  },
  {
    type: 'workflow_update',
    subscribe: 'onWorkflowUpdate',
    data: { appId: 'app-1', timestamp: 1000 },
  },
  {
    type: 'comments_update',
    subscribe: 'onCommentsUpdate',
    data: { appId: 'app-1', timestamp: 1000 },
  },
  {
    type: 'workflow_restore_intent',
    subscribe: 'onRestoreIntent',
    data: { versionId: 'v1', initiatorUserId: 'user-1', initiatorName: 'Alice' },
  },
  {
    type: 'workflow_restore_complete',
    subscribe: 'onRestoreComplete',
    data: { versionId: 'v1', success: true },
  },
] as const)(
  'delivers $type through its public subscription and respects unsubscribe',
  async ({ type, subscribe, data, ...options }) => {
    const { manager, update } = await createSession()
    const handler = vi.fn()
    const unsubscribe = manager[subscribe](handler)
    update(type, data)
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      'wholeUpdate' in options ? { type, data, userId: 'user-1', timestamp: 1000 } : data,
    )
    unsubscribe()
    update(type, data)
    expect(handler).toHaveBeenCalledOnce()
  },
)

it('removes offline cursors and panel viewers while retaining another tab of the same user', async () => {
  const { manager, receive, update } = await createSession()
  const cursors = vi.fn()
  const presence = vi.fn()
  const onlineUsers = vi.fn()
  manager.onCursorUpdate(cursors)
  manager.onNodePanelPresenceUpdate(presence)
  manager.onOnlineUsersUpdate(onlineUsers)
  receive('collaboration_update', {
    type: 'mouse_move',
    userId: 'offline-user',
    data: { x: 1, y: 2 },
    timestamp: 1000,
  })
  for (const clientId of ['tab-a', 'tab-b']) {
    update('node_panel_presence', {
      nodeId: 'n-1',
      action: 'open',
      user: { userId: 'user-1', username: 'Alice' },
      clientId,
      timestamp: 1000,
    })
  }
  expect(cursors).toHaveBeenLastCalledWith({
    'offline-user': { x: 1, y: 2, userId: 'offline-user', timestamp: 1000 },
  })
  const users = [{ user_id: 'user-1', username: 'Alice', avatar: '', sid: 'tab-b' }]
  receive('online_users', { users })
  expect(onlineUsers).toHaveBeenLastCalledWith(users)
  expect(cursors).toHaveBeenLastCalledWith({})
  expect(presence).toHaveBeenLastCalledWith({
    'n-1': { 'tab-b': { userId: 'user-1', username: 'Alice', clientId: 'tab-b', timestamp: 1000 } },
  })
})

it('imports remote edits while retaining local selection and editor metadata', async () => {
  vi.useFakeTimers()
  const node = createNode('n-1', 'Initial')
  const second = createNode('n-2')
  const remote = await createSession({ appId: 'remote', nodes: [node, second] })
  const selectedNode: Node<{ _localMeta: string }> = {
    ...node,
    data: { ...node.data, selected: true, _localMeta: 'keep-me' },
  }
  const local = await createSession({
    server: remote.server,
    nodes: [selectedNode, second],
  })
  const from = remote.server.oplogVersion()
  const imported = vi.fn()
  local.manager.onGraphImport(imported)
  remote.manager.setNodes(remote.manager.getNodes(), [
    { ...node, data: { ...node.data, title: 'Remote title' } },
    second,
  ])
  const edge = createEdge('e-1', 'n-1', 'n-2')
  remote.manager.setEdges([], [edge])
  local.receive('graph_update', {
    epoch: 1,
    seq: 2,
    delta: remote.server.export({ mode: 'update', from }),
  })
  await vi.runAllTimersAsync()
  expect(local.state.getNodes()[0]?.data).toMatchObject({
    title: 'Remote title',
    selected: true,
    _localMeta: 'keep-me',
  })
  expect(local.state.getEdges()).toEqual([edge])
  expect(imported).toHaveBeenLastCalledWith({ nodes: local.state.getNodes(), edges: [edge] })
})

it.each([
  { change: 'a different agent', agentId: 'agent-2' },
  { change: 'a new binding to the same agent', agentId: 'agent-1' },
])(
  'keeps a pending external run across task edits and clears it after switching to $change',
  async ({ agentId }) => {
    vi.useFakeTimers()
    const start = createNode('start')
    const node: Node<ExternalAgentWorkflowPreviewNodeData> = {
      ...createNode('external-agent'),
      data: {
        type: BlockEnum.Agent,
        title: 'External Agent',
        desc: '',
        version: '2',
        agent_node_kind: 'external_a2a',
        agent_task: 'Initial task',
        agent_binding: {
          binding_type: 'roster_agent',
          agent_id: 'agent-1',
          binding_epoch: 'epoch-1',
        },
      },
    }
    const pendingRun = {
      _singleRunningStatus: NodeRunningStatus.Paused,
      _isSingleRun: false,
      _externalSingleRunExecutionId: 'execution-1',
      _externalSingleRunCreatedAt: 1,
    }
    const remote = await createSession({ nodes: [start, node] })
    const local = await createSession({
      server: remote.server,
      nodes: [start, { ...node, data: { ...node.data, ...pendingRun, selected: true } }],
    })
    const readExternalNode = () => {
      const data = local.state.getNodes().find(({ id }) => id === node.id)?.data
      if (!data || !isExternalAgentWorkflowPreviewData(data))
        throw new Error('Expected the external agent node to remain in the workflow')
      return data
    }

    const from = remote.server.oplogVersion()
    const edited = { ...node, data: { ...node.data, agent_task: 'Revised task' } }
    remote.manager.setNodes(remote.manager.getNodes(), [start, edited])
    local.receive('graph_update', {
      epoch: 1,
      seq: 1,
      delta: remote.server.export({ mode: 'update', from }),
    })
    await vi.runAllTimersAsync()
    expect(readExternalNode()).toMatchObject({ ...pendingRun, agent_task: 'Revised task' })

    const binding = {
      binding_type: 'roster_agent' as const,
      agent_id: agentId,
      binding_epoch: 'epoch-2',
    }
    const beforeRebind = remote.server.oplogVersion()
    const reboundNode = { ...edited, data: { ...edited.data, agent_binding: binding } }
    remote.manager.setNodes(remote.manager.getNodes(), [start, reboundNode])
    local.receive('graph_update', {
      epoch: 1,
      seq: 2,
      delta: remote.server.export({ mode: 'update', from: beforeRebind }),
    })
    await vi.runAllTimersAsync()
    const rebound = readExternalNode()
    expect(rebound).toMatchObject({ agent_binding: binding, selected: true })
    expect(rebound._singleRunningStatus).toBeUndefined()
    expect(rebound._isSingleRun).toBeUndefined()
    expect(rebound._externalSingleRunExecutionId).toBeUndefined()
    expect(rebound._externalSingleRunCreatedAt).toBeUndefined()
  },
)

it('updates panel presence locally and sends open and close events', async () => {
  const { manager, messages, socket } = await createSession()
  const presence = vi.fn()
  manager.onNodePanelPresenceUpdate(presence)
  const user = { userId: 'user-1', username: 'Alice' }
  manager.emitNodePanelPresence('node-1', true, user)
  expect(presence).toHaveBeenLastCalledWith({
    'node-1': { [socket.id!]: expect.objectContaining(user) },
  })
  manager.emitNodePanelPresence('node-1', false, user)
  expect(presence).toHaveBeenLastCalledWith({})
  expect(messages('node_panel_presence').map(([, payload]) => payload.data.action)).toEqual([
    'open',
    'close',
  ])
})

it('restores graph nodes and selection with real undo and redo, ignoring reentrant mutations', async () => {
  const node = createNode('n-1', 'Original')
  const other = createNode('n-2')
  const { manager, state } = await createSession({
    nodes: [{ ...node, data: { ...node.data, selected: true } }, other],
  })
  manager.clearUndoStack()
  const edited = state
    .getNodes()
    .map((item) =>
      item.id === node.id ? { ...item, data: { ...item.data, title: 'Edited' } } : item,
    )
  manager.setNodes(state.getNodes(), edited)
  state.setNodes(
    edited.map((item) => ({ ...item, data: { ...item.data, selected: item.id === other.id } })),
  )
  const undoStates = vi.fn()
  manager.onUndoRedoStateChange(undoStates)
  const setNodes = state.setNodes
  const echo = vi.spyOn(state, 'setNodes').mockImplementation((nodes) => {
    manager.setNodes(manager.getNodes(), [])
    setNodes(nodes)
  })
  expect(manager.undo()).toBe(true)
  expect(state.getNodes().find(({ id }) => id === node.id)?.data).toMatchObject({
    title: 'Original',
    selected: true,
  })
  expect(state.getNodes().find((item) => item.data.selected)?.id).toBe(node.id)
  expect(undoStates).toHaveBeenLastCalledWith({ canUndo: false, canRedo: true })
  expect(manager.redo()).toBe(true)
  expect(state.getNodes().find(({ id }) => id === node.id)?.data).toMatchObject({
    title: 'Edited',
    selected: false,
  })
  expect(state.getNodes().find((item) => item.data.selected)?.id).toBe(other.id)
  expect(undoStates).toHaveBeenLastCalledWith({ canUndo: true, canRedo: false })
  expect(echo).toHaveBeenCalledTimes(2)
  manager.setNodes(manager.getNodes(), [])
  expect(manager.getNodes()).toEqual([])
})
