import type { ContextMenuActions } from '@langgenius/dify-ui/context-menu'
import type { ReactNode } from 'react'
import type { AvailableNodesMetaData } from '../../hooks-store/store'
import { ContextMenu, ContextMenuTrigger } from '@langgenius/dify-ui/context-menu'
import * as browserLoro from 'loro-crdt/browser'
import { NuqsTestingAdapter } from 'nuqs/adapters/testing'
import { useLayoutEffect, useMemo, useRef } from 'react'
import ReactFlow, { ReactFlowProvider, useStoreApi } from 'reactflow'
import { page, userEvent } from 'vite-plus/test/browser'
import { render } from 'vitest-browser-react'
import { consoleQuery } from '@/service/console'
import { seedModelProviderQueries } from '@/test/console/model-provider'
import { createConsoleQueryWrapper } from '@/test/console/query-data'
import { seedToolProviders } from '@/test/console/tool-providers'
import { createAppDetailFixture } from '@/test/fixtures/app'
import { createTestNavigation } from '@/test/next-navigation'
import { connectCollaborativeCanvas } from '../../__tests__/collaborative-canvas'
import { createEdge, createNode } from '../../__tests__/fixtures'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { EditorResourceScope } from '../../editor-resource/provider'
import { HooksStoreContextProvider } from '../../hooks-store/provider'
import { useWorkflowNodeCatalog } from '../../node-catalog'
import codeDefault from '../../nodes/code/default'
import { SelectionContextmenu } from '../../selection-contextmenu'
import { createWorkflowStore, WorkflowContext } from '../../store/workflow'
import { BlockEnum } from '../../types'
import { parseWorkflowClipboardText } from '../../utils/clipboard'
import { useNodesInteractions } from '../use-nodes-interactions'
import { useSelectionInteractions } from '../use-selection-interactions'
import 'reactflow/dist/style.css'

vi.mock('loro-crdt', () => browserLoro)
// boundary: use an in-memory socket to test undo after moving or deleting a selection.
vi.mock('../../collaboration/core/websocket-manager', { spy: true })

const nodes = [
  createNode({
    id: 'one',
    type: 'default',
    position: { x: 100, y: 100 },
    data: { ...codeDefault.defaultValue, type: BlockEnum.Code, title: 'First', label: 'First' },
  }),
  createNode({
    id: 'two',
    type: 'default',
    position: { x: 300, y: 200 },
    data: { ...codeDefault.defaultValue, type: BlockEnum.Code, title: 'Second', label: 'Second' },
  }),
  createNode({
    id: 'outside',
    type: 'default',
    position: { x: 600, y: 350 },
    data: { ...codeDefault.defaultValue, type: BlockEnum.Code, title: 'Outside', label: 'Outside' },
  }),
]
const edges = [createEdge({ id: 'between', type: 'default', source: 'one', target: 'two' })]
// Feed the real node catalog through the hooks store provider, as the workflow editor does.
function CatalogHooksStore({ children }: { children: ReactNode }) {
  const catalog = useWorkflowNodeCatalog()
  const availableNodesMetaData = useMemo(() => {
    // The editor's legacy store type requires a complete map.
    const nodesMap = catalog.nodesMap as NonNullable<AvailableNodesMetaData['nodesMap']>
    return { nodes: catalog.nodes.map((node) => nodesMap[node.metaData.type]), nodesMap }
  }, [catalog])
  return (
    <HooksStoreContextProvider availableNodesMetaData={availableNodesMetaData}>
      {children}
    </HooksStoreContextProvider>
  )
}
function SelectionCanvas({
  onCanvasReady,
  collaborative,
}: {
  onCanvasReady: (canvas: ReturnType<typeof useStoreApi>) => void
  collaborative: boolean
}) {
  const canvas = useStoreApi()
  useLayoutEffect(() => onCanvasReady(canvas), [onCanvasReady, canvas])
  const menuRef = useRef<ContextMenuActions>(null)
  const selection = useSelectionInteractions()
  const {
    handleNodesCopy,
    handleNodesDelete,
    handleHistoryBack,
    handleNodeDragStart,
    handleNodeDrag,
    handleNodeDragStop,
  } = useNodesInteractions()
  return (
    <>
      <button type="button" onClick={() => handleNodesCopy()}>
        Copy selection
      </button>
      <button type="button" onClick={selection.handleSelectionCancel}>
        Cancel selection
      </button>
      {collaborative && (
        <>
          <button type="button" onClick={handleNodesDelete}>
            Delete selection
          </button>
          <button type="button" onClick={handleHistoryBack}>
            Undo canvas change
          </button>
        </>
      )}
      <ContextMenu actionsRef={menuRef}>
        <ContextMenuTrigger render={<div style={{ width: 900, height: 550 }} />}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            role="region"
            aria-label="Workflow selection"
            selectionOnDrag
            panOnDrag={false}
            defaultViewport={{ x: 0, y: 0, zoom: 1 }}
            onNodeDragStart={handleNodeDragStart}
            onNodeDrag={handleNodeDrag}
            onNodeDragStop={handleNodeDragStop}
            onSelectionStart={selection.handleSelectionStart}
            onSelectionChange={selection.handleSelectionChange}
            onSelectionDrag={selection.handleSelectionDrag}
            onSelectionDragStart={selection.handleSelectionDragStart}
            onSelectionDragStop={selection.handleSelectionDragStop}
            onSelectionContextMenu={selection.handleSelectionContextMenu}
          />
        </ContextMenuTrigger>
        <SelectionContextmenu onClose={() => menuRef.current?.close()} />
      </ContextMenu>
    </>
  )
}

async function setup(collaborative = false) {
  await page.viewport(1100, 750)
  const { queryClient, wrapper: Wrapper } = createConsoleQueryWrapper({
    workspacePermissionKeys: [],
    appDslVersion: '0.6.0',
    features: {},
  })
  seedModelProviderQueries(queryClient)
  seedToolProviders(queryClient, {
    builtInTools: [],
    customTools: [],
    workflowTools: [],
    mcpTools: [],
  })
  queryClient.setQueryData(
    consoleQuery.apps.byAppId.get.queryKey({ input: { params: { app_id: 'app-1' } } }),
    createAppDetailFixture({ mode: 'workflow' }),
  )
  queryClient.setQueryData(consoleQuery.spec.schemaDefinitions.get.queryKey(), [])
  const appInput = { input: { params: { app_id: 'app-1' } } }
  queryClient.setQueryData(
    consoleQuery.apps.byAppId.workflows.draft.conversationVariables.get.queryKey(appInput),
    { items: [] },
  )
  queryClient.setQueryData(
    consoleQuery.apps.byAppId.workflows.draft.systemVariables.get.queryKey(appInput),
    { items: [] },
  )
  // boundary: the system clipboard is shared by spec files running in parallel, so the written payload is captured at the API.
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const { NavigationProvider } = createTestNavigation({ url: '/app/app-1/workflow' })
  let canvas: ReturnType<typeof useStoreApi> | undefined
  const screen = await render(
    <NavigationProvider>
      <NuqsTestingAdapter>
        <Wrapper>
          <EditorResourceScope
            resource={{
              kind: 'app',
              collaborationEnabled: collaborative,
              appId: 'app-1',
              mode: 'workflow',
            }}
          >
            <WorkflowContext value={createWorkflowStore({})}>
              <ReactFlowProvider>
                <CatalogHooksStore>
                  <SelectionCanvas
                    onCanvasReady={(store) => {
                      canvas = store
                    }}
                    collaborative={collaborative}
                  />
                </CatalogHooksStore>
              </ReactFlowProvider>
            </WorkflowContext>
          </EditorResourceScope>
        </Wrapper>
      </NuqsTestingAdapter>
    </NavigationProvider>,
  )
  const session = collaborative ? await connectCollaborativeCanvas(canvas!) : undefined
  return { screen, write, session }
}
afterEach(() => vi.restoreAllMocks())

it('copies only the boxed nodes and connecting edge, moves the group, and clears the copy selection on cancel', async () => {
  // Native selection creates the React Flow rectangle and drag callbacks; manually
  // assigning its internal store cannot prove that Dify bundles the actual graph.
  const { screen, write } = await setup()
  const canvas = screen.getByRole('region', { name: 'Workflow selection' })
  const first = screen.getByRole('button', { name: 'First' })
  const second = screen.getByRole('button', { name: 'Second' })
  const outside = screen.getByRole('button', { name: 'Outside' })
  await expect.element(first).toBeVisible()
  await expect.element(second).toBeVisible()
  await expect.element(outside).toBeVisible()
  await userEvent.dragAndDrop(canvas, canvas, {
    sourcePosition: { x: 60, y: 60 },
    targetPosition: { x: 500, y: 280 },
    steps: 8,
  })
  await screen.getByRole('button', { name: 'Copy selection' }).click()
  await expect.poll(() => write.mock.calls.length).toBe(1)
  const copied = parseWorkflowClipboardText(write.mock.calls[0]![0], '0.6.0')
  expect(copied.nodes.map((node) => node.id).sort()).toEqual(['one', 'two'])
  expect(copied.edges.map((edge) => edge.id)).toEqual(['between'])
  const before = [first, second, outside].map((node) => node.element().getBoundingClientRect())
  await userEvent.dragAndDrop(canvas, canvas, {
    sourcePosition: { x: 260, y: 170 },
    targetPosition: { x: 310, y: 210 },
    steps: 8,
  })
  await expect
    .poll(() => first.element().getBoundingClientRect().x - before[0]!.x)
    .toBeCloseTo(50, 0)
  expect(second.element().getBoundingClientRect().x - before[1]!.x).toBeCloseTo(50, 0)
  expect(first.element().getBoundingClientRect().y - before[0]!.y).toBeCloseTo(40, 0)
  expect(outside.element().getBoundingClientRect().x).toBeCloseTo(before[2]!.x, 0)
  await canvas.click({ button: 'right', position: { x: 310, y: 210 } })
  await expect.element(screen.getByRole('menuitem', { name: /workflow.common.copy/ })).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await userEvent.dragAndDrop(canvas, canvas, {
    sourcePosition: { x: 560, y: 320 },
    targetPosition: { x: 800, y: 450 },
    steps: 8,
  })
  await screen.getByRole('button', { name: 'Copy selection' }).click()
  await expect.poll(() => write.mock.calls.length).toBe(2)
  const replacement = parseWorkflowClipboardText(write.mock.calls[1]![0], '0.6.0')
  expect(replacement.nodes.map((node) => node.id)).toEqual(['outside'])
  expect(replacement.edges).toEqual([])
  await screen.getByRole('button', { name: 'Cancel selection' }).click()
  await screen.getByRole('button', { name: 'Copy selection' }).click()
  expect(write).toHaveBeenCalledTimes(2)
})

it('shares positions without the selection React Flow creates during repeated drags', async () => {
  const { screen, session } = await setup(true)
  const canvas = screen.getByRole('region', { name: 'Workflow selection' })
  const first = screen.getByRole('button', { name: 'First' })
  await expect.element(first).toBeVisible()
  const sharedNode = () => session!.server.toJSON().nodes.one

  for (const x of [100, 160]) {
    await userEvent.dragAndDrop(canvas, canvas, {
      sourcePosition: { x: x + 30, y: 115 },
      targetPosition: { x: x + 90, y: 115 },
      steps: 8,
    })
    await expect.poll(() => sharedNode().position.x).toBeCloseTo(x + 60, 0)
    expect(sharedNode()).not.toHaveProperty('selected')
    expect(sharedNode().data).not.toHaveProperty('selected')
  }
})

it('undoes a native group drag and batch deletion one action at a time', async () => {
  const { screen, session } = await setup(true)
  const canvas = screen.getByRole('region', { name: 'Workflow selection' })
  const first = screen.getByRole('button', { name: 'First' })
  const second = screen.getByRole('button', { name: 'Second' })
  const undo = screen.getByRole('button', { name: 'Undo canvas change' })
  await expect.element(first).toBeVisible()
  await expect.element(second).toBeVisible()
  const positions = () =>
    [first, second].map((node) => {
      const { x, y } = node.element().getBoundingClientRect()
      return { x, y }
    })
  const before = positions()
  await userEvent.dragAndDrop(canvas, canvas, {
    sourcePosition: { x: 60, y: 60 },
    targetPosition: { x: 500, y: 280 },
    steps: 8,
  })
  await userEvent.dragAndDrop(canvas, canvas, {
    sourcePosition: { x: 260, y: 170 },
    targetPosition: { x: 310, y: 210 },
    steps: 8,
  })
  await expect.poll(() => positions()[0]!.x - before[0]!.x).toBeCloseTo(50, 0)
  await expect.poll(() => session!.server.toJSON().nodes.one.position.x).toBeCloseTo(150, 0)
  const shared = session!.server.toJSON().nodes
  expect(shared.one).not.toHaveProperty('selected')
  expect(shared.two).not.toHaveProperty('selected')
  await undo.click()
  await expect.poll(positions).toEqual(before)
  expect(collaborationManager.canUndo()).toBe(false)

  await screen.getByRole('button', { name: 'Delete selection' }).click()
  await expect.element(first).not.toBeInTheDocument()
  await expect.element(second).not.toBeInTheDocument()
  expect(collaborationManager.getEdges()).toEqual([])
  await undo.click()
  await expect.element(first).toBeVisible()
  await expect.element(second).toBeVisible()
  expect(collaborationManager.getEdges().map(({ id }) => id)).toEqual(['between'])
  expect(collaborationManager.canUndo()).toBe(false)
})
