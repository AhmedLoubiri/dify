import { act, waitFor } from '@testing-library/react'
import { useNodes, useStoreApi } from 'reactflow'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../__tests__/collaborative-canvas'
import { createNode, createWorkflowRunningData } from '../../__tests__/fixtures'
import { renderWorkflowCanvasHook } from '../../__tests__/workflow-test-env'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { useNodeDataUpdate } from '../use-node-data-update'

const setup = (readonly = false, collaborative = false) => {
  const sync = vi.fn().mockResolvedValue(undefined)
  const rendered = renderWorkflowCanvasHook(
    () => ({
      ...useNodeDataUpdate(),
      nodes: useNodes<{ value: string; title: string }>(),
      canvas: useStoreApi(),
    }),
    {
      nodes: [
        createNode({ id: 'node-1', data: { title: 'Node 1', value: 'original' } }),
        createNode({ id: 'node-2', data: { title: 'Node 2', value: 'untouched' } }),
      ],
      hooksStoreProps: { doSyncWorkflowDraft: sync },
      initialStoreState: readonly ? { workflowRunningData: createWorkflowRunningData() } : {},
      resource: collaborative ? collaborativeResource : undefined,
    },
  )
  return { ...rendered, sync }
}

it('merges edits into the target node and saves only when draft synchronization is requested', async () => {
  const { result, store, sync } = setup()
  await waitFor(() => expect(result.current.nodes).toHaveLength(2))
  act(() =>
    result.current.handleNodeDataUpdate({ id: 'node-1', data: { value: 'updated', extra: true } }),
  )
  await waitFor(() =>
    expect(result.current.nodes.find((node) => node.id === 'node-1')?.data).toMatchObject({
      title: 'Node 1',
      value: 'updated',
      extra: true,
    }),
  )
  expect(result.current.nodes.find((node) => node.id === 'node-2')?.data).toMatchObject({
    title: 'Node 2',
    value: 'untouched',
  })
  expect(sync).not.toHaveBeenCalled()
  act(() =>
    result.current.handleNodeDataUpdateWithSyncDraft({ id: 'node-1', data: { value: 'saved' } }),
  )
  expect(sync).not.toHaveBeenCalled()
  act(() => store.getState().flushPendingSync())
  expect(sync).toHaveBeenCalledOnce()
  expect(result.current.nodes.find((node) => node.id === 'node-1')?.data).toMatchObject({
    value: 'saved',
    extra: true,
  })
})

async function startCollaborativeEditing() {
  const { result } = setup(false, true)
  await act(async () => {
    await connectCollaborativeCanvas(result.current.canvas)
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  return {
    editTitle: (id: string, title: string) =>
      act(() => result.current.handleNodeDataUpdate({ id, data: { title } })),
    titles: () => result.current.nodes.map(({ data }) => data.title),
  }
}

it('reverts ten successive title edits with one undo and reapplies them with one redo', async () => {
  const { editTitle, titles } = await startCollaborativeEditing()
  const title = 'New title!'
  for (let i = 1; i <= title.length; i++) {
    editTitle('node-1', title.slice(0, i))
    vi.advanceTimersByTime(50)
  }
  expect(titles()).toEqual([title, 'Node 2'])
  act(() => {
    expect(collaborationManager.undo()).toBe(true)
  })
  expect(titles()).toEqual(['Node 1', 'Node 2'])
  expect(collaborationManager.canUndo()).toBe(false)
  act(() => {
    expect(collaborationManager.redo()).toBe(true)
  })
  expect(titles()).toEqual([title, 'Node 2'])
})

it.each([
  { nextId: 'node-2', delay: 50, intermediate: ['First', 'Node 2'], reason: 'switching nodes' },
  {
    nextId: 'node-1',
    delay: 401,
    intermediate: ['First', 'Node 2'],
    reason: 'pausing on one node',
  },
])('starts a separate undo step after $reason', async ({ nextId, delay, intermediate }) => {
  const { editTitle, titles } = await startCollaborativeEditing()
  editTitle('node-1', 'First')
  vi.advanceTimersByTime(delay)
  editTitle(nextId, 'Second')

  act(() => {
    expect(collaborationManager.undo()).toBe(true)
  })
  expect(titles()).toEqual(intermediate)
  act(() => {
    expect(collaborationManager.undo()).toBe(true)
  })
  expect(titles()).toEqual(['Node 1', 'Node 2'])
  expect(collaborationManager.canUndo()).toBe(false)
})

it('updates the graph and immediately saves with the requested error policy and callback', async () => {
  const { result, sync } = setup()
  const callback = { onSuccess: vi.fn() }
  await waitFor(() => expect(result.current.nodes).toHaveLength(2))
  act(() =>
    result.current.handleNodeDataUpdateWithSyncDraft(
      { id: 'node-1', data: { value: 'saved' } },
      { sync: true, notRefreshWhenSyncError: true, callback },
    ),
  )
  expect(result.current.nodes.find((node) => node.id === 'node-1')?.data.value).toBe('saved')
  expect(sync).toHaveBeenCalledExactlyOnceWith(true, callback)
})

it('preserves graph data and does not schedule a save while the workflow is running', async () => {
  const { result, store, sync } = setup(true)
  await waitFor(() => expect(result.current.nodes).toHaveLength(2))
  act(() =>
    result.current.handleNodeDataUpdateWithSyncDraft({ id: 'node-1', data: { value: 'blocked' } }),
  )
  act(() => store.getState().flushPendingSync())
  expect(result.current.nodes.find((node) => node.id === 'node-1')?.data.value).toBe('original')
  expect(sync).not.toHaveBeenCalled()
})
