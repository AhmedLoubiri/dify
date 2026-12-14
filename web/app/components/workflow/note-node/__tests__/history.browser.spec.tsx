import type { Node } from '../../types'
import * as browserLoro from 'loro-crdt/browser'
import { useLayoutEffect } from 'react'
import { useStoreApi } from 'reactflow'
import { page, userEvent } from 'vite-plus/test/browser'
import { seedAccountProfileQuery } from '@/test/console/account-profile'
import { createConsoleQueryWrapper } from '@/test/console/query-data'
import { createTestNavigation } from '@/test/next-navigation'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../__tests__/collaborative-canvas'
import { renderWorkflowBrowserComponent } from '../../__tests__/workflow-browser-test-env'
import CandidateNodeMain from '../../candidate-node-main'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { useNodesInteractions } from '../../hooks/use-nodes-interactions'
import { useOperator } from '../../operator/hooks'
import { redo, undo } from '../../shortcuts/__tests__/workflow-canvas-test-env'
import { WorkflowCanvas } from '../../shortcuts/workflow-canvas'
import { useStore } from '../../store/workflow'
import { CUSTOM_NOTE_NODE } from '../constants'
import NoteNode from '../index'
import 'reactflow/dist/style.css'

vi.mock('loro-crdt', () => browserLoro)
// boundary: let connectCollaborativeCanvas supply an in-memory socket for note history.
vi.mock('../../collaboration/core/websocket-manager', { spy: true })

const nodeTypes = { [CUSTOM_NOTE_NODE]: NoteNode }
const initialNodes: Node[] = []

function NoteCanvas({
  onCanvasReady,
}: {
  onCanvasReady: (canvas: ReturnType<typeof useStoreApi>) => void
}) {
  const canvas = useStoreApi()
  useLayoutEffect(() => onCanvasReady(canvas), [onCanvasReady, canvas])
  const { handleAddNote } = useOperator()
  const { handleNodeSelect, handleHistoryBack, handleHistoryForward } = useNodesInteractions()
  const candidate = useStore((state) => state.candidateNode)
  const setMousePosition = useStore((state) => state.setMousePosition)
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          handleAddNote()
        }}
      >
        Add note
      </button>
      <button type="button" onClick={handleHistoryBack}>
        Undo canvas change
      </button>
      <button type="button" onClick={handleHistoryForward}>
        Redo canvas change
      </button>
      <div style={{ width: 800, height: 500 }}>
        <WorkflowCanvas
          defaultNodes={initialNodes}
          nodeTypes={nodeTypes}
          onNodeClick={(_, node) => handleNodeSelect(node.id)}
          deleteKeyCode={null}
          onMouseMove={(event) => {
            const { left, top } = event.currentTarget.getBoundingClientRect()
            setMousePosition({
              pageX: event.clientX,
              pageY: event.clientY,
              elementX: event.clientX - left,
              elementY: event.clientY - top,
            })
          }}
        >
          {candidate && <CandidateNodeMain candidateNode={candidate} />}
        </WorkflowCanvas>
      </div>
    </>
  )
}

async function addNoteToCanvas() {
  await page.viewport(1000, 700)
  const { queryClient } = createConsoleQueryWrapper({ appDslVersion: '0.6.0' })
  seedAccountProfileQuery(queryClient)
  const { NavigationProvider } = createTestNavigation({ url: '/app/app-1/workflow' })
  let canvas: ReturnType<typeof useStoreApi> | undefined
  const screen = await renderWorkflowBrowserComponent(
    <NavigationProvider>
      <NoteCanvas
        onCanvasReady={(store) => {
          canvas = store
        }}
      />
    </NavigationProvider>,
    { resource: collaborativeResource, queryClient },
  )
  await connectCollaborativeCanvas(canvas!)
  await screen.getByRole('button', { name: 'Add note' }).click()
  await screen
    .getByRole('region', { name: 'app.types.workflow' })
    .click({ position: { x: 200, y: 200 } })
  const editor = screen.getByRole('textbox', { name: 'workflow.nodes.note.editor.label' })
  await expect.element(editor).toBeVisible()
  return { screen, editor }
}

it('undoes Note insertion, keyboard resize and deletion as separate collaborative changes', async () => {
  const { screen, editor } = await addNoteToCanvas()
  const undoCanvas = screen.getByRole('button', { name: 'Undo canvas change' })
  const redoCanvas = screen.getByRole('button', { name: 'Redo canvas change' })
  await undoCanvas.click()
  await expect.element(editor).not.toBeInTheDocument()
  expect(collaborationManager.canUndo()).toBe(false)
  await redoCanvas.click()
  await expect.element(editor).toBeVisible()

  await editor.click()
  const resizer = screen.getByRole('button', { name: 'common.resize.node' })
  await expect.element(resizer).toBeVisible()
  const width = () => collaborationManager.getNodes()[0]?.data.width
  const before = width()!
  resizer.element().focus()
  await userEvent.keyboard('{ArrowRight}')
  const expanded = width()!
  expect(expanded).toBeGreaterThan(before)
  await undoCanvas.click()
  await expect.poll(width).toBe(before)
  await expect.element(editor).toBeVisible()
  await redoCanvas.click()
  await expect.poll(width).toBe(expanded)

  await editor.click()
  await screen.getByRole('button', { name: 'common.operation.more' }).click()
  await screen.getByRole('menuitem', { name: /common.operation.delete/ }).click()
  await expect.element(editor).not.toBeInTheDocument()
  await undoCanvas.click()
  await expect.element(editor).toBeVisible()
  expect(width()).toBe(expanded)
})

it('gives Note text undo and redo to Lexical while the editor has focus', async () => {
  const { editor } = await addNoteToCanvas()
  await editor.click()
  await userEvent.keyboard('Note text')
  await expect.element(editor).toHaveTextContent('Note text')
  await undo()
  await expect.element(editor).toBeEmptyDOMElement()
  await expect.element(editor).toHaveFocus()
  expect(collaborationManager.canUndo()).toBe(true)
  await redo()
  await expect.element(editor).toHaveTextContent('Note text')
  await expect.element(editor).toHaveFocus()
})
