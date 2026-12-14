import type { GraphMutationOptions } from '../collaboration/core/collaboration-manager'
import type { SyncDraftCallback } from '@/app/components/workflow/hooks-store/store'
import { produce } from 'immer'
import { useCallback } from 'react'
import { useCollaborativeWorkflow } from './use-collaborative-workflow'
import { useNodesSyncDraft } from './use-nodes-sync-draft'
import { useNodesReadOnly } from './use-workflow'

type NodeDataUpdatePayload = {
  id: string
  data: Record<string, unknown>
}

export const useNodeDataUpdate = () => {
  const { handleSyncWorkflowDraft } = useNodesSyncDraft()
  const { getNodesReadOnly } = useNodesReadOnly()
  const collaborativeWorkflow = useCollaborativeWorkflow()

  const handleNodeDataUpdate = useCallback(
    ({ id, data }: NodeDataUpdatePayload, options?: GraphMutationOptions) => {
      const { nodes, setNodes } = collaborativeWorkflow.getState()
      const index = nodes.findIndex((node) => node.id === id)
      if (index < 0) return

      const previousData: Record<string, unknown> = nodes[index]!.data
      const changedKeys = Object.keys(data).filter(
        (key) => !Object.is(data[key], previousData[key]),
      )
      if (changedKeys.length === 0) return

      const newNodes = produce(nodes, (draft) => {
        const currentNode = draft[index]!
        currentNode.data = { ...currentNode.data, ...data }
      })
      setNodes(newNodes, true, {
        undoGroupKey: `node-data:${JSON.stringify([id, ...changedKeys.sort()])}`,
        ...options,
      })
    },
    [collaborativeWorkflow],
  )

  const handleNodeDataUpdateWithSyncDraft = useCallback(
    (
      payload: NodeDataUpdatePayload,
      options?: GraphMutationOptions & {
        sync?: boolean
        notRefreshWhenSyncError?: boolean
        callback?: SyncDraftCallback
      },
    ) => {
      if (getNodesReadOnly()) return

      handleNodeDataUpdate(payload, options)
      void handleSyncWorkflowDraft(
        options?.sync,
        options?.notRefreshWhenSyncError,
        options?.callback,
      )
    },
    [handleSyncWorkflowDraft, handleNodeDataUpdate, getNodesReadOnly],
  )

  return {
    handleNodeDataUpdate,
    handleNodeDataUpdateWithSyncDraft,
  }
}
