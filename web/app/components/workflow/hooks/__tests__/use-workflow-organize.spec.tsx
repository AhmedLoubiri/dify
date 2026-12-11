import type { Shape as HooksStoreShape } from '../../hooks-store/store'
import { act, waitFor } from '@testing-library/react'
import { useReactFlow, useStoreApi } from 'reactflow'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../__tests__/collaborative-canvas'
import { createIterationNode, createLoopNode, createNode } from '../../__tests__/fixtures'
import { renderWorkflowCanvasHook, renderWorkflowFlowHook } from '../../__tests__/workflow-test-env'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { useNodeIterationInteractions } from '../../nodes/iteration/use-interactions'
import { useNodeLoopInteractions } from '../../nodes/loop/use-interactions'
import { useCollaborativeWorkflow } from '../use-collaborative-workflow'
import { useWorkflowOrganize } from '../use-workflow-organize'

const { getLayoutForChildNodes, getLayoutByELK } = vi.hoisted(() => ({
  getLayoutForChildNodes: vi.fn(),
  getLayoutByELK: vi.fn(),
}))

// ELK owns layout calculation; applying its result, permissions and persistence stay real.
vi.mock('../../utils/elk-layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/elk-layout')>()),
  getLayoutForChildNodes,
  getLayoutByELK,
}))

const renderOrganize = (readOnly = false, collaborative = false) => {
  const nodes = [
    createLoopNode({ id: 'loop-node', width: 200, height: 160 }),
    createNode({
      id: 'loop-child',
      parentId: 'loop-node',
      position: { x: 20, y: 20 },
      width: 100,
      height: 60,
    }),
    createNode({ id: 'top-node', position: { x: 400, y: 0 }, width: 240, height: 100 }),
  ]
  const doSyncWorkflowDraft = vi
    .fn<HooksStoreShape['doSyncWorkflowDraft']>()
    .mockResolvedValue(undefined)
  const view = renderWorkflowFlowHook(
    () => ({ ...useWorkflowOrganize(), flow: useReactFlow(), canvas: useStoreApi() }),
    {
      nodes,
      resource: collaborative ? collaborativeResource : undefined,
      historyStore: { nodes, edges: [] },
      initialStoreState: { canvasReadOnly: readOnly },
      hooksStoreProps: { doSyncWorkflowDraft },
      reactFlowProps: { fitView: false, defaultViewport: { x: 40, y: 60, zoom: 1.2 } },
    },
  )
  return { ...view, doSyncWorkflowDraft }
}

describe('useWorkflowOrganize', () => {
  beforeEach(() => {
    getLayoutForChildNodes.mockResolvedValue({
      bounds: { minX: 0, minY: 0, maxX: 320, maxY: 220 },
      nodes: new Map([['loop-child', { x: 40, y: 60, width: 100, height: 60 }]]),
    })
    getLayoutByELK.mockResolvedValue({
      nodes: new Map([
        ['loop-node', { x: 10, y: 20, width: 360, height: 260, layer: 0 }],
        ['top-node', { x: 500, y: 30, width: 240, height: 100, layer: 0 }],
      ]),
    })
  })

  it('applies layout and container bounds to the canvas and records the resulting graph', async () => {
    const { result, store, doSyncWorkflowDraft } = renderOrganize()
    await act(async () => result.current.handleLayout())

    expect(result.current.flow.getNode('loop-node')).toMatchObject({
      width: 440,
      height: 340,
      position: { x: 10, y: 20 },
      data: { width: 440, height: 340 },
    })
    expect(result.current.flow.getNode('loop-child')).toMatchObject({
      position: { x: 100, y: 120 },
    })
    expect(result.current.flow.getNode('top-node')).toMatchObject({ position: { x: 500, y: 100 } })
    expect(result.current.flow.getViewport()).toEqual({ x: 0, y: 0, zoom: 0.7 })
    await waitFor(() =>
      expect(store.getState().workflowHistory.workflowHistoryEvent).toBe('LayoutOrganize'),
    )
    expect(store.getState().workflowHistory.nodes).toMatchObject(result.current.flow.getNodes())
    act(() => store.getState().flushPendingSync())
    expect(doSyncWorkflowDraft).toHaveBeenCalledTimes(1)
  })

  it('preserves the graph, viewport, history and draft when read only', async () => {
    const { result, store, doSyncWorkflowDraft } = renderOrganize(true)
    const before = result.current.flow.getNodes()
    const history = store.getState().workflowHistory
    await act(async () => result.current.handleLayout())
    act(() => store.getState().flushPendingSync())

    expect(result.current.flow.getNodes()).toEqual(before)
    expect(result.current.flow.getViewport()).toEqual({ x: 40, y: 60, zoom: 1.2 })
    expect(store.getState().workflowHistory).toEqual(history)
    expect(doSyncWorkflowDraft).not.toHaveBeenCalled()
  })

  it('restores every position changed by collaborative organize in one undo', async () => {
    const { result } = renderOrganize(false, true)
    await act(async () => {
      await connectCollaborativeCanvas(result.current.canvas)
    })
    const positions = () =>
      Object.fromEntries(result.current.flow.getNodes().map(({ id, position }) => [id, position]))
    const before = positions()
    await act(async () => result.current.handleLayout())
    expect(positions()).toEqual({
      'loop-node': { x: 10, y: 20 },
      'loop-child': { x: 100, y: 120 },
      'top-node': { x: 500, y: 100 },
    })
    act(() => {
      expect(collaborationManager.undo()).toBe(true)
    })
    expect(positions()).toEqual(before)
    expect(collaborationManager.canUndo()).toBe(false)
  })
})

it.each([
  { type: 'Iteration', createContainer: createIterationNode, entering: true },
  { type: 'Iteration', createContainer: createIterationNode, entering: false },
  { type: 'Loop', createContainer: createLoopNode, entering: true },
  { type: 'Loop', createContainer: createLoopNode, entering: false },
])(
  'restores parent and position after a $type reparent (entering=$entering) and automatic resize',
  async ({ type, createContainer, entering }) => {
    const container = createContainer({
      id: 'container',
      position: { x: 300, y: 250 },
      width: 220,
      height: 160,
    })
    const nestedPosition = { x: 180, y: 110 }
    const rootPosition = { x: 480, y: 360 }
    const child = createNode({
      id: 'child',
      ...(entering ? {} : { parentId: container.id }),
      position: entering ? rootPosition : nestedPosition,
      width: 180,
      height: 80,
    })
    const otherChild = createNode({
      id: 'other',
      parentId: container.id,
      position: entering ? { x: 20, y: 60 } : nestedPosition,
      width: 180,
      height: 80,
    })
    const { result } = renderWorkflowCanvasHook(
      () => ({
        ...useCollaborativeWorkflow(),
        ...useNodeIterationInteractions(),
        ...useNodeLoopInteractions(),
        canvas: useStoreApi(),
      }),
      { nodes: [container, child, otherChild], resource: collaborativeResource },
    )
    await act(async () => {
      await connectCollaborativeCanvas(result.current.canvas)
    })
    const current = () => result.current.getState().nodes.find(({ id }) => id === child.id)
    const moved = {
      ...child,
      parentId: entering ? container.id : undefined,
      position: entering ? nestedPosition : rootPosition,
    }
    act(() => {
      result.current.setGraph([container, moved, otherChild], [])
      if (type === 'Iteration') result.current.handleNodeIterationRerender(container.id)
      else result.current.handleNodeLoopRerender(container.id)
    })
    expect(current()?.parentId).toBe(moved.parentId)
    expect(current()?.position).toEqual(moved.position)
    const width = () => result.current.getState().nodes.find(({ id }) => id === container.id)?.width
    const resizedWidth = width()!
    expect(resizedWidth).toBeGreaterThan(container.width!)

    act(() => {
      expect(collaborationManager.undo()).toBe(true)
    })
    expect(current()?.parentId).toBe(child.parentId)
    expect(current()?.position).toEqual(child.position)
    expect(width()).toBe(resizedWidth)
    expect(collaborationManager.canUndo()).toBe(false)
  },
)
