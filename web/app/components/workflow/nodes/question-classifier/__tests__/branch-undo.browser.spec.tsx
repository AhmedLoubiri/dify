import type { QuestionClassifierNodeType } from '../types'
import * as browserLoro from 'loro-crdt/browser'
import { useLayoutEffect, useState } from 'react'
import { useNodes, useStoreApi } from 'reactflow'
import { page } from 'vite-plus/test/browser'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../../__tests__/collaborative-canvas'
import { createEdge, createNode } from '../../../__tests__/fixtures'
import { renderWorkflowBrowserComponent } from '../../../__tests__/workflow-browser-test-env'
import { collaborationManager } from '../../../collaboration/core/collaboration-manager'
import { useWorkflowHistory } from '../../../hooks/use-workflow-history'
import { BlockEnum } from '../../../types'
import BranchList from '../../_base/components/branch-list/class-list'
import classifierDefault from '../default'
import useConfig from '../use-config'

vi.mock('loro-crdt', () => browserLoro)
// boundary: let connectCollaborativeCanvas supply an in-memory socket for branch undo and redo.
vi.mock('../../../collaboration/core/websocket-manager', { spy: true })

const classes = [
  { id: 'billing', label: 'Billing', name: 'A billing question' },
  { id: 'other', label: 'Other', name: 'Any other question' },
]
const nodes = [
  createNode({
    id: 'classifier',
    data: {
      ...classifierDefault.defaultValue,
      type: BlockEnum.QuestionClassifier,
      query_variable_selector: ['start', 'query'],
      model: { provider: 'test-provider', name: 'model', mode: 'chat', completion_params: {} },
      classes,
      _targetBranches: classes.map(({ id, name }) => ({ id, name })),
      _connectedSourceHandleIds: ['billing'],
    },
  }),
  createNode({ id: 'consumer', data: { _connectedTargetHandleIds: ['target'] } }),
]
const edges = [
  createEdge({
    source: 'classifier',
    sourceHandle: 'billing',
    target: 'consumer',
    targetHandle: 'target',
  }),
]

function ClassifierPanel() {
  const node = useNodes<QuestionClassifierNodeType>().find(({ id }) => id === 'classifier')!
  const { inputs, handleTopicsChange } = useConfig(node.id, node.data)
  const history = useWorkflowHistory()
  return (
    <>
      <BranchList
        nodeId={node.id}
        list={inputs.classes}
        minItems={1}
        filterVar={() => true}
        onChange={handleTopicsChange}
      />
      <button type="button" onClick={history.undo}>
        Undo class change
      </button>
      <button type="button" onClick={history.redo}>
        Redo class change
      </button>
    </>
  )
}

function Fixture({
  onCanvasReady,
}: {
  onCanvasReady: (canvas: ReturnType<typeof useStoreApi>) => void
}) {
  const store = useStoreApi()
  useLayoutEffect(() => onCanvasReady(store), [onCanvasReady, store])
  const [seeded] = useState(() => {
    store.getState().setNodes(nodes)
    store.getState().setEdges(edges)
    return true
  })
  return seeded && <ClassifierPanel />
}

it('restores the removed question class and its connection with a single undo', async () => {
  await page.viewport(700, 700)
  let canvas: ReturnType<typeof useStoreApi> | undefined
  const screen = await renderWorkflowBrowserComponent(
    <Fixture
      onCanvasReady={(store) => {
        canvas = store
      }}
    />,
    {
      resource: collaborativeResource,
    },
  )
  await connectCollaborativeCanvas(canvas!)
  const billing = screen.getByRole('group', { name: 'Billing' })
  await billing.getByRole('button', { name: 'common.operation.remove' }).click()
  await expect.element(billing).not.toBeInTheDocument()
  expect(collaborationManager.getEdges()).toEqual([])

  await screen.getByRole('button', { name: 'Undo class change' }).click()
  await expect.element(billing).toBeVisible()
  expect(collaborationManager.getEdges()).toEqual(edges)
  expect(collaborationManager.canUndo()).toBe(false)

  await screen.getByRole('button', { name: 'Redo class change' }).click()
  await expect.element(billing).not.toBeInTheDocument()
  expect(collaborationManager.getEdges()).toEqual([])
})
