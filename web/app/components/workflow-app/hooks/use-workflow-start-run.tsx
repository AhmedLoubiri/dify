import type { useWorkflowRun } from './use-workflow-run'
import { useAtomValue } from 'jotai'
import { useCallback } from 'react'
import { useStoreApi } from 'reactflow'
import { useFeaturesStore } from '@/app/components/base/features/hooks'
import { isChatflowAtom } from '@/app/components/workflow/editor-resource/state'
import { TriggerType } from '@/app/components/workflow/header/test-run-menu.types'
import { useWorkflowInteractions } from '@/app/components/workflow/hooks/use-workflow-panel-interactions'
import { getTestCredentialNodes } from '@/app/components/workflow/nodes/tool/authorization'
import { useWorkflowStore } from '@/app/components/workflow/store/workflow'
import { BlockEnum, WorkflowRunningStatus } from '@/app/components/workflow/types'

type PrepareWorkflowRun = ReturnType<typeof useWorkflowRun>['prepareWorkflowRun']

export const useWorkflowStartRun = (prepareWorkflowRun: PrepareWorkflowRun) => {
  const store = useStoreApi()
  const workflowStore = useWorkflowStore()
  const featuresStore = useFeaturesStore()
  const isChatflow = useAtomValue(isChatflowAtom)
  const { handleCancelDebugAndPreviewPanel } = useWorkflowInteractions()

  const handleWorkflowStartRunInWorkflow = useCallback(async () => {
    const { workflowRunningData } = workflowStore.getState()

    if (workflowRunningData?.result.status === WorkflowRunningStatus.Running) return

    const { getNodes } = store.getState()
    const nodes = getNodes()
    const startNode = nodes.find((node) => node.data.type === BlockEnum.Start)
    if (!startNode) return

    const startVariables = startNode?.data.variables || []
    const fileSettings = featuresStore!.getState().features.file
    const {
      showDebugAndPreviewPanel,
      setShowDebugAndPreviewPanel,
      setShowInputsPanel,
      setShowEnvPanel,
      setShowGlobalVariablePanel,
    } = workflowStore.getState()

    setShowEnvPanel(false)
    setShowGlobalVariablePanel(false)

    if (showDebugAndPreviewPanel) {
      handleCancelDebugAndPreviewPanel()
      return
    }

    if (
      !startVariables.length &&
      !fileSettings?.image?.enabled &&
      !getTestCredentialNodes(nodes).length
    ) {
      const handleRun = await prepareWorkflowRun()
      if (!handleRun) return
      setShowDebugAndPreviewPanel(true)
      setShowInputsPanel(false)
      handleRun({ inputs: {}, files: [] })
    } else {
      setShowDebugAndPreviewPanel(true)
      setShowInputsPanel(true)
    }
  }, [store, workflowStore, featuresStore, handleCancelDebugAndPreviewPanel, prepareWorkflowRun])

  const handleWorkflowTriggerScheduleRunInWorkflow = useCallback(
    async (nodeId?: string) => {
      if (!nodeId) return

      const {
        workflowRunningData,
        showDebugAndPreviewPanel,
        setShowDebugAndPreviewPanel,
        setShowInputsPanel,
        setShowEnvPanel,
        setShowGlobalVariablePanel,
        setListeningTriggerType,
        setListeningTriggerNodeId,
        setListeningTriggerNodeIds,
        setListeningTriggerIsAll,
      } = workflowStore.getState()

      if (workflowRunningData?.result.status === WorkflowRunningStatus.Running) return

      const { getNodes } = store.getState()
      const nodes = getNodes()
      const scheduleNode = nodes.find(
        (node) => node.id === nodeId && node.data.type === BlockEnum.TriggerSchedule,
      )

      if (!scheduleNode) {
        console.warn('handleWorkflowTriggerScheduleRunInWorkflow: schedule node not found', nodeId)
        return
      }

      setShowEnvPanel(false)
      setShowGlobalVariablePanel(false)

      if (showDebugAndPreviewPanel) {
        handleCancelDebugAndPreviewPanel()
        return
      }

      const handleRun = await prepareWorkflowRun()
      if (!handleRun) return

      setListeningTriggerType(BlockEnum.TriggerSchedule)
      setListeningTriggerNodeId(nodeId)
      setListeningTriggerNodeIds([nodeId])
      setListeningTriggerIsAll(false)

      setShowDebugAndPreviewPanel(true)
      setShowInputsPanel(false)
      handleRun({}, undefined, {
        mode: TriggerType.Schedule,
        scheduleNodeId: nodeId,
      })
    },
    [store, workflowStore, handleCancelDebugAndPreviewPanel, prepareWorkflowRun],
  )

  const handleWorkflowTriggerWebhookRunInWorkflow = useCallback(
    async ({ nodeId }: { nodeId: string }) => {
      if (!nodeId) return

      const {
        workflowRunningData,
        showDebugAndPreviewPanel,
        setShowDebugAndPreviewPanel,
        setShowInputsPanel,
        setShowEnvPanel,
        setShowGlobalVariablePanel,
        setListeningTriggerType,
        setListeningTriggerNodeId,
        setListeningTriggerNodeIds,
        setListeningTriggerIsAll,
      } = workflowStore.getState()

      if (workflowRunningData?.result.status === WorkflowRunningStatus.Running) return

      const { getNodes } = store.getState()
      const nodes = getNodes()
      const webhookNode = nodes.find(
        (node) => node.id === nodeId && node.data.type === BlockEnum.TriggerWebhook,
      )

      if (!webhookNode) {
        console.warn('handleWorkflowTriggerWebhookRunInWorkflow: webhook node not found', nodeId)
        return
      }

      const handleRun = await prepareWorkflowRun()
      if (!handleRun) return

      setShowEnvPanel(false)
      setShowGlobalVariablePanel(false)

      if (!showDebugAndPreviewPanel) setShowDebugAndPreviewPanel(true)

      setShowInputsPanel(false)
      setListeningTriggerType(BlockEnum.TriggerWebhook)
      setListeningTriggerNodeId(nodeId)
      setListeningTriggerNodeIds([nodeId])
      setListeningTriggerIsAll(false)

      handleRun({ node_id: nodeId }, undefined, {
        mode: TriggerType.Webhook,
        webhookNodeId: nodeId,
      })
    },
    [store, workflowStore, prepareWorkflowRun],
  )

  const handleWorkflowTriggerPluginRunInWorkflow = useCallback(
    async (nodeId?: string) => {
      if (!nodeId) return
      const {
        workflowRunningData,
        showDebugAndPreviewPanel,
        setShowDebugAndPreviewPanel,
        setShowInputsPanel,
        setShowEnvPanel,
        setShowGlobalVariablePanel,
        setListeningTriggerType,
        setListeningTriggerNodeId,
        setListeningTriggerNodeIds,
        setListeningTriggerIsAll,
      } = workflowStore.getState()

      if (workflowRunningData?.result.status === WorkflowRunningStatus.Running) return

      const { getNodes } = store.getState()
      const nodes = getNodes()
      const pluginNode = nodes.find(
        (node) => node.id === nodeId && node.data.type === BlockEnum.TriggerPlugin,
      )

      if (!pluginNode) {
        console.warn('handleWorkflowTriggerPluginRunInWorkflow: plugin node not found', nodeId)
        return
      }

      const handleRun = await prepareWorkflowRun()
      if (!handleRun) return

      setShowEnvPanel(false)
      setShowGlobalVariablePanel(false)

      if (!showDebugAndPreviewPanel) setShowDebugAndPreviewPanel(true)

      setShowInputsPanel(false)
      setListeningTriggerType(BlockEnum.TriggerPlugin)
      setListeningTriggerNodeId(nodeId)
      setListeningTriggerNodeIds([nodeId])
      setListeningTriggerIsAll(false)

      handleRun({ node_id: nodeId }, undefined, {
        mode: TriggerType.Plugin,
        pluginNodeId: nodeId,
      })
    },
    [store, workflowStore, prepareWorkflowRun],
  )

  const handleWorkflowRunAllTriggersInWorkflow = useCallback(
    async (nodeIds: string[]) => {
      if (!nodeIds.length) return
      const {
        workflowRunningData,
        showDebugAndPreviewPanel,
        setShowDebugAndPreviewPanel,
        setShowInputsPanel,
        setShowEnvPanel,
        setShowGlobalVariablePanel,
        setListeningTriggerIsAll,
        setListeningTriggerNodeIds,
        setListeningTriggerNodeId,
      } = workflowStore.getState()

      if (workflowRunningData?.result.status === WorkflowRunningStatus.Running) return

      const handleRun = await prepareWorkflowRun()
      if (!handleRun) return

      setShowEnvPanel(false)
      setShowGlobalVariablePanel(false)
      setShowInputsPanel(false)
      setListeningTriggerIsAll(true)
      setListeningTriggerNodeIds(nodeIds)
      setListeningTriggerNodeId(null)

      if (!showDebugAndPreviewPanel) setShowDebugAndPreviewPanel(true)

      handleRun({ node_ids: nodeIds }, undefined, {
        mode: TriggerType.All,
        allNodeIds: nodeIds,
      })
    },
    [workflowStore, prepareWorkflowRun],
  )

  const handleWorkflowStartRunInChatflow = useCallback(async () => {
    const {
      showDebugAndPreviewPanel,
      checklistItems,
      setChecklistOpen,
      setShowDebugAndPreviewPanel,
      setHistoryWorkflowData,
      setShowEnvPanel,
      setShowChatVariablePanel,
      setShowGlobalVariablePanel,
    } = workflowStore.getState()

    if (!showDebugAndPreviewPanel && checklistItems.length > 0) {
      setChecklistOpen(true)
      return
    }

    setShowEnvPanel(false)
    setShowChatVariablePanel(false)
    setShowGlobalVariablePanel(false)

    if (showDebugAndPreviewPanel) handleCancelDebugAndPreviewPanel()
    else setShowDebugAndPreviewPanel(true)

    setHistoryWorkflowData(undefined)
  }, [workflowStore, handleCancelDebugAndPreviewPanel])

  const handleStartWorkflowRun = useCallback(() => {
    if (!isChatflow) handleWorkflowStartRunInWorkflow()
    else handleWorkflowStartRunInChatflow()
  }, [isChatflow, handleWorkflowStartRunInWorkflow, handleWorkflowStartRunInChatflow])

  return {
    handleStartWorkflowRun,
    handleWorkflowStartRunInWorkflow,
    handleWorkflowStartRunInChatflow,
    handleWorkflowTriggerScheduleRunInWorkflow,
    handleWorkflowTriggerWebhookRunInWorkflow,
    handleWorkflowTriggerPluginRunInWorkflow,
    handleWorkflowRunAllTriggersInWorkflow,
  }
}
