import { act } from '@testing-library/react'
import { useStoreApi } from 'reactflow'
import { createEdge, createNode } from '../../__tests__/fixtures'
import { renderWorkflowFlowHook } from '../../__tests__/workflow-test-env'
import { createCollaborationTestEnvironment } from '../../collaboration/core/__tests__/test-collaboration-session'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { BlockEnum } from '../../types'
import {
  useWorkflowHistory,
  useWorkflowHistoryStatus,
  WorkflowHistoryEvent,
} from '../use-workflow-history'

const nodes = [
  createNode({ id: 'start', data: { type: BlockEnum.Start, title: 'Start', selected: true } }),
  createNode({ id: 'end', data: { type: BlockEnum.End, title: 'End' } }),
]
const edges = [createEdge({ id: 'connection', source: 'start', target: 'end', selected: true })]

it('coalesces saves across rerenders and supports undo, redo and callback removal for the saved graph', () => {
  vi.useFakeTimers()
  try {
    const { result, rerender } = renderWorkflowFlowHook(
      () => ({
        ...useWorkflowHistory(),
        graph: useStoreApi(),
      }),
      { nodes, edges, historyStore: { nodes, edges } },
    )
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    let unsubscribeUndo = () => {}
    let unsubscribeRedo = () => {}
    act(() => {
      unsubscribeUndo = result.current.onUndo(onUndo)
      unsubscribeRedo = result.current.onRedo(onRedo)
      result.current.saveStateToHistory(WorkflowHistoryEvent.NodeDragStop)
      vi.advanceTimersByTime(200)
    })
    rerender()
    act(() => {
      result.current.graph
        .getState()
        .setNodes(
          nodes.map((node) =>
            node.id === 'start' ? { ...node, data: { ...node.data, title: 'Updated' } } : node,
          ),
        )
      result.current.saveStateToHistory(WorkflowHistoryEvent.NodeTitleChange, { nodeId: 'start' })
      vi.advanceTimersByTime(499)
    })
    expect(result.current.store.getState().workflowHistoryEvent).toBeUndefined()
    act(() => vi.advanceTimersByTime(1))
    const saved = result.current.store.getState()
    expect(saved.workflowHistoryEvent).toBe(WorkflowHistoryEvent.NodeTitleChange)
    expect(saved.workflowHistoryEventMeta).toEqual({ nodeId: 'start' })
    expect(saved.nodes[0]?.data).toMatchObject({ title: 'Updated', selected: false })
    expect(saved.edges).toEqual([expect.objectContaining({ id: 'connection', selected: false })])

    act(() => {
      result.current.undo()
    })
    expect(result.current.store.getState().nodes[0]?.data.title).toBe('Start')
    expect(onUndo).toHaveBeenCalledTimes(1)
    act(() => {
      result.current.redo()
    })
    expect(result.current.store.getState()).toEqual(saved)
    expect(onRedo).toHaveBeenCalledTimes(1)
    act(() => {
      unsubscribeUndo()
      unsubscribeRedo()
    })
    act(() => {
      result.current.undo()
    })
    expect(result.current.store.getState().nodes[0]?.data.title).toBe('Start')
    act(() => {
      result.current.redo()
    })
    expect(result.current.store.getState()).toEqual(saved)
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).toHaveBeenCalledTimes(1)
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

describe('draft session history', () => {
  const { createSession, setup, cleanup } = createCollaborationTestEnvironment()
  const resource = {
    kind: 'app',
    appId: 'history-app',
    mode: 'advanced-chat',
    collaborationEnabled: true,
  } as const
  const renderHistory = () =>
    renderWorkflowFlowHook(
      () => ({ ...useWorkflowHistory(), status: useWorkflowHistoryStatus() }),
      { resource, historyStore: {} },
    )

  beforeEach(setup)
  afterEach(cleanup)

  it('keeps routing to Loro during a transport disconnect even with local history available', async () => {
    const original = createNode({ id: 'first' })
    const session = await createSession({
      manager: collaborationManager,
      appId: resource.appId,
      nodes: [original],
    })
    const { result } = renderHistory()
    const undo = vi.spyOn(collaborationManager, 'undo')
    act(() => {
      result.current.store.setState({
        nodes: [createNode({ id: 'local-snapshot' })],
        edges: [],
        workflowHistoryEvent: WorkflowHistoryEvent.NodeAdd,
      })
      collaborationManager.setNodes([original], [createNode({ id: 'loro-edit' })])
      session.receive('disconnect', 'transport close')
    })

    expect(collaborationManager.isConnected()).toBe(false)
    expect(result.current.status).toEqual({ isCollaborative: true, canUndo: true, canRedo: false })
    act(() => {
      result.current.undo()
    })
    expect(undo).toHaveBeenCalledOnce()
    expect(result.current.store.getState().nodes.map(({ id }) => id)).toEqual(['local-snapshot'])
  })

  it('keeps local history untouched when the initial connection fails', async () => {
    const session = await createSession({
      manager: collaborationManager,
      appId: resource.appId,
      connected: false,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    session.receive('connect_error', new Error('Socket unavailable'))
    const { result } = renderHistory()
    vi.useFakeTimers()
    act(() => {
      result.current.store.setState({
        nodes: [createNode({ id: 'local-snapshot' })],
        edges: [],
        workflowHistoryEvent: WorkflowHistoryEvent.NodeAdd,
      })
    })
    expect(result.current.status).toEqual({ isCollaborative: true, canUndo: false, canRedo: false })
    act(() => {
      expect(result.current.undo()).toBe(false)
      result.current.saveStateToHistory(WorkflowHistoryEvent.NodeDragStop)
      vi.advanceTimersByTime(500)
    })
    expect(result.current.store.getState().nodes.map(({ id }) => id)).toEqual(['local-snapshot'])
    expect(result.current.status.canRedo).toBe(false)
  })
})
