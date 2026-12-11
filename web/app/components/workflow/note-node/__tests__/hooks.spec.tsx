import type { NoteNodeType } from '../types'
import { act, waitFor } from '@testing-library/react'
import { $createParagraphNode, $createTextNode, $getRoot, createEditor } from 'lexical'
import { useNodes, useStoreApi } from 'reactflow'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../__tests__/collaborative-canvas'
import { createNode } from '../../__tests__/fixtures'
import { renderWorkflowCanvasHook } from '../../__tests__/workflow-test-env'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { CUSTOM_NOTE_NODE } from '../constants'
import { useNote } from '../hooks'
import { NoteTheme } from '../types'

const renderNote = (collaborative = false) =>
  renderWorkflowCanvasHook(
    () => ({ note: useNote('note-1'), nodes: useNodes<NoteNodeType>(), canvas: useStoreApi() }),
    {
      resource: collaborative ? collaborativeResource : undefined,
      nodes: [
        createNode({
          id: 'note-1',
          type: CUSTOM_NOTE_NODE,
          data: { text: '', theme: NoteTheme.blue, author: 'Alice', showAuthor: true },
        }),
      ],
      historyStore: { nodes: [], edges: [] },
    },
  )

const noteData = (result: ReturnType<typeof renderNote>['result']) =>
  result.current.nodes.find((node) => node.id === 'note-1')!.data

describe('useNote', () => {
  it('undoes and redoes a collaborative Note recolor', async () => {
    const { result } = renderNote(true)
    await act(async () => {
      await connectCollaborativeCanvas(result.current.canvas)
    })
    act(() => result.current.note.handleThemeChange(NoteTheme.violet))
    expect(noteData(result).theme).toBe(NoteTheme.violet)
    act(() => {
      expect(collaborationManager.undo()).toBe(true)
    })
    expect(noteData(result).theme).toBe(NoteTheme.blue)
    expect(collaborationManager.canUndo()).toBe(false)
    act(() => {
      expect(collaborationManager.redo()).toBe(true)
    })
    expect(noteData(result).theme).toBe(NoteTheme.violet)
  })

  it('changes the note theme and records it in workflow history', async () => {
    const { result, store } = renderNote()

    act(() => {
      result.current.note.handleThemeChange(NoteTheme.violet)
    })

    expect(noteData(result)).toMatchObject({ theme: NoteTheme.violet })
    await waitFor(() =>
      expect(store.getState().workflowHistory).toMatchObject({
        workflowHistoryEvent: 'NoteChange',
        workflowHistoryEventMeta: { nodeId: 'note-1' },
      }),
    )
  })

  it('serializes non-empty editor state and clears empty editor state', () => {
    const { result } = renderNote()
    const editor = createEditor({
      onError: (error) => {
        throw error
      },
    })
    const emptyEditorState = editor.getEditorState()
    editor.update(
      () => {
        $getRoot().append($createParagraphNode().append($createTextNode('Remember this decision')))
      },
      { discrete: true },
    )

    act(() => {
      result.current.note.handleEditorChange(editor.getEditorState())
    })

    const restored = editor.parseEditorState(noteData(result).text)
    expect(restored.read(() => $getRoot().getTextContent())).toBe('Remember this decision')

    act(() => {
      result.current.note.handleEditorChange(emptyEditorState)
    })

    expect(noteData(result)).toMatchObject({ text: '' })
  })
})
