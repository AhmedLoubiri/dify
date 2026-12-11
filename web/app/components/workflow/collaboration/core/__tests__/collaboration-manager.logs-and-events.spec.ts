import { LoroMap } from 'loro-crdt'
import { WorkflowVersion } from '@/app/components/workflow/types'
import { captureDownloads } from '@/test/download'
import { createWorkflowResponseFixture } from '@/test/fixtures/workflow-response'
import { selectCanvasSyncMode } from '../canvas-sync-mode'
import {
  createCollaborationTestEnvironment,
  createEdge,
  createNode,
  createServerDoc,
} from './test-collaboration-session'

const { createSession, setup, cleanup } = createCollaborationTestEnvironment()
beforeEach(setup)
afterEach(cleanup)

it('refreshes the graph synchronously while preserving local selection', async () => {
  const node = createNode('n-1')
  const target = createNode('n-2')
  const edge = createEdge('e-1', node.id, target.id)
  const { manager, state } = await createSession({ nodes: [node, target], edges: [edge] })
  state.setNodes([{ ...node, data: { ...node.data, selected: true } }, target])
  const imported = vi.fn()
  manager.onGraphImport(imported)
  manager.refreshGraphSynchronously()
  expect(imported).toHaveBeenCalledExactlyOnceWith({
    nodes: [
      expect.objectContaining({ id: node.id, data: { ...node.data, selected: true } }),
      expect.objectContaining(target),
    ],
    edges: [edge],
  })
})

it('keeps the HTTP Agent projection when importing the matching server checkpoint', async () => {
  const node = {
    ...createNode('agent'),
    data: {
      ...createNode('agent').data,
      type: 'agent' as const,
      agent_node_kind: 'dify_agent',
      version: '2',
    },
  }
  const projected = { ...node, data: { ...node.data, agent_task: 'Projected task' } }
  const server = createServerDoc([node])
  const { state, manager } = await createSession({
    server,
    nodes: [projected],
    bootstrap: {
      nodes: [projected],
      edges: [],
      epoch: 1,
      version: btoa(String.fromCharCode(...server.oplogVersion().encode())),
    },
  })
  expect(state.getNodes()).toHaveLength(1)
  expect(state.getNodes()[0]?.data).toHaveProperty('agent_task', 'Projected task')
  expect(manager.getNodes()[0]?.data).not.toHaveProperty('agent_task')
})

it('applies a newer graph reset, clears history, and publishes the saved revision', async () => {
  const original = createNode('original')
  const { manager, state, receive, emit } = await createSession({ nodes: [original] })
  manager.setNodes([original], [createNode('original', 'Local edit')])
  expect(manager.canUndo()).toBe(true)
  const saved = vi.fn()
  manager.onDraftSaved(saved)
  const snapshot = createServerDoc([createNode('restored')]).export({ mode: 'snapshot' })
  receive('graph_reset', { epoch: 2, snapshot, hash: 'reset-hash', updatedAt: 100 })
  receive('draft_saved', { epoch: 1, seq: 2, hash: 'stale', updatedAt: 90 })
  receive('draft_saved', { epoch: 2, seq: 3, hash: 'new-hash', updatedAt: 101 })
  receive('draft_saved', { epoch: 2, seq: 2, hash: 'old-hash', updatedAt: 100 })
  expect(state.getNodes()).toMatchObject([{ id: 'restored' }])
  expect(manager.canUndo()).toBe(false)
  expect(manager.canRedo()).toBe(false)
  expect(saved.mock.calls.map(([event]) => event.hash)).toEqual(['reset-hash', 'new-hash'])
  expect(emit.mock.calls.filter(([event]) => event === 'graph_event')).toHaveLength(1)
})

it('rechecks the preview mode at frame time and shows the current draft when leaving the preview', async () => {
  vi.useFakeTimers()
  const draft = createNode('draft', 'Before')
  const { manager, state, workflowStore, server, receive, emit } = await createSession({
    nodes: [draft],
  })
  const getMode = () => selectCanvasSyncMode(workflowStore.getState())
  expect(getMode()).toBe('live-edit')

  const node = server.getMap('nodes').get(draft.id)
  if (!(node instanceof LoroMap)) throw new TypeError('Missing node')
  const data = node.get('data')
  if (!(data instanceof LoroMap)) throw new TypeError('Missing node data')
  const remoteEdit = (title: string, seq: number) => {
    const from = server.oplogVersion()
    data.set('title', title)
    receive('graph_update', { epoch: 1, seq, delta: server.export({ mode: 'update', from }) })
  }

  remoteEdit('Before animation frame', 1)
  workflowStore.setState({
    isRestoring: true,
    currentVersion: createWorkflowResponseFixture({ version: 'published' }),
  })
  const preview = createNode('history')
  state.setNodes([preview])
  expect(getMode()).toBe('frozen-preview')
  await vi.runAllTimersAsync()
  expect(state.getNodes()).toEqual([preview])

  remoteEdit('While frozen', 2)
  await vi.runAllTimersAsync()
  expect(state.getNodes()).toEqual([preview])
  expect(manager.getNodes()[0]?.data.title).toBe('While frozen')
  manager.setGraph([preview], [])
  expect(emit).not.toHaveBeenCalled()

  workflowStore
    .getState()
    .setCurrentVersion(createWorkflowResponseFixture({ version: WorkflowVersion.Draft }))
  expect(getMode()).toBe('live-readonly')
  expect(manager.canApplyLocalGraphMutation()).toBe(false)
  expect(state.getNodes()[0]?.data.title).toBe('While frozen')
  remoteEdit('While read-only', 3)
  await vi.runAllTimersAsync()
  expect(state.getNodes()[0]?.data.title).toBe('While read-only')

  workflowStore.setState({ isRestoring: false })
  expect(getMode()).toBe('live-edit')
  expect(manager.canApplyLocalGraphMutation()).toBe(true)
})

it('keeps a run preview frozen through a whole draft reset', async () => {
  const { manager, state, workflowStore, receive } = await createSession({
    nodes: [createNode('draft')],
  })
  const preview = createNode('run-preview')
  workflowStore.getState().setHistoryWorkflowData({ id: 'run', status: 'succeeded' })
  state.setNodes([preview])
  const snapshot = createServerDoc([createNode('reset-draft')]).export({ mode: 'snapshot' })
  receive('graph_reset', { epoch: 2, snapshot, hash: 'reset', updatedAt: 500 })
  expect(state.getNodes()).toEqual([preview])
  expect(manager.getNodes()).toMatchObject([{ id: 'reset-draft' }])
  workflowStore.getState().setHistoryWorkflowData(undefined)
  expect(state.getNodes()).toMatchObject([{ id: 'reset-draft' }])
})

it('discards a queued projection on disconnect', async () => {
  vi.useFakeTimers()
  const draft = createNode('draft')
  const { manager, state, server, receive, connectionId } = await createSession({ nodes: [draft] })
  const from = server.oplogVersion()
  server.getMap('nodes').delete(draft.id)
  receive('graph_update', { epoch: 1, seq: 1, delta: server.export({ mode: 'update', from }) })
  manager.disconnect(connectionId)
  await vi.runAllTimersAsync()
  expect(state.getNodes()).toMatchObject([draft])
})

it('downloads synchronization metadata without serializing the canvas', async () => {
  const { manager, receive } = await createSession({ nodes: [createNode('private-node')] })
  const downloads = captureDownloads()
  manager.downloadGraphImportLog()
  expect(downloads[0]?.filename).toBe('workflow-graph-sync.json')
  expect(JSON.parse(await downloads[0]!.blob.text())).toEqual({
    appId: 'app-1',
    epoch: 1,
    lastAckedSeq: 0,
    lastSavedSeq: -1,
    connected: true,
    canvasSyncMode: 'live-edit',
  })

  receive('access_revoked', { workflow_id: 'app-1' })
  manager.downloadGraphImportLog()
  expect(downloads).toHaveLength(1)
})

it('moves a remote client between panels and removes it when the panel closes', async () => {
  const { manager, update } = await createSession()
  const presence = vi.fn()
  manager.onNodePanelPresenceUpdate(presence)
  const viewer = {
    user: { userId: 'user-1', username: 'Dana' },
    clientId: 'client-1',
    timestamp: 1000,
  }
  update('node_panel_presence', { ...viewer, nodeId: 'node-a', action: 'open' })
  update('node_panel_presence', { ...viewer, nodeId: 'node-b', action: 'open' })
  expect(presence).toHaveBeenLastCalledWith({
    'node-b': { 'client-1': { ...viewer.user, clientId: viewer.clientId, timestamp: 1000 } },
  })
  update('node_panel_presence', { ...viewer, nodeId: 'node-b', action: 'close' })
  expect(presence).toHaveBeenLastCalledWith({})
})
