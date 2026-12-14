import type { Features as FeaturesData } from '@/app/components/base/features/types'
import type { WorkflowProps } from '@/app/components/workflow'
import type { JoinFailure } from '@/app/components/workflow/collaboration/types/collaboration'
import type { Shape as HooksStoreShape } from '@/app/components/workflow/hooks-store/store'
import type { FetchWorkflowDraftResponse } from '@/types/workflow'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { ORPCError } from '@orpc/client'
import { useSuspenseQuery } from '@tanstack/react-query'
import { useAtomValue } from 'jotai'
import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useReactFlow, useStoreApi } from 'reactflow'
import { useFeatures, useFeaturesStore } from '@/app/components/base/features/hooks'
import { FILE_EXTS } from '@/app/components/base/prompt-editor/constants'
import { Workflow } from '@/app/components/workflow'
import {
  useWorkflowAppSelector,
  useWorkflowAppStore as useWorkflowStore,
} from '@/app/components/workflow-app/store/workflow'
import { selectCanvasSyncMode } from '@/app/components/workflow/collaboration/core/canvas-sync-mode'
import { collaborationManager } from '@/app/components/workflow/collaboration/core/collaboration-manager'
import { workflowCrdtDocKey } from '@/app/components/workflow/collaboration/core/local-crdt-storage'
import { useCollaboration } from '@/app/components/workflow/collaboration/hooks/use-collaboration'
import { workflowAppIdentityAtom } from '@/app/components/workflow/editor-resource/state'
import { HooksStoreContextProvider } from '@/app/components/workflow/hooks-store/provider'
import { useSetWorkflowVarsWithValue } from '@/app/components/workflow/hooks/use-fetch-workflow-inspect-vars'
import { useInspectVarsCrudCommon as useInspectVarsCrud } from '@/app/components/workflow/hooks/use-inspect-vars-crud-common'
import { useWorkflowNodeCatalog } from '@/app/components/workflow/node-catalog'
import HumanInputMigrationProvider from '@/app/components/workflow/nodes/human-input-v2/migration/provider'
import { useStore } from '@/app/components/workflow/store/workflow'
import { BlockEnum, SupportUploadFileTypes } from '@/app/components/workflow/types'
import { workspacePermissionKeysAtom } from '@/context/permission-state'
import { currentWorkspaceIdAtom } from '@/context/workspace-state'
import { userProfileQueryOptions } from '@/features/account-profile/client'
import { DifyBuilderProvider } from '@/features/dify-builder/editor'
import { DifyBuilderNodeDecoration } from '@/features/dify-builder/editor/node-decoration'
import { useWorkflowDifyBuilderEnabled } from '@/features/dify-builder/editor/use-enabled'
import { useDifyBuilderViewportInteraction } from '@/features/dify-builder/editor/use-viewport-interaction'
import { consoleQuery } from '@/service/console'
import { fetchAppWorkflowDraft } from '@/service/workflow'
import { getAppACLCapabilities } from '@/utils/permission'
import { basePath } from '@/utils/var'
import { useDSLByCanEdit } from '../hooks/use-DSL'
import { useNodesSyncDraftByCanEdit } from '../hooks/use-nodes-sync-draft'
import { useWorkflowDraftGraphForCanvas } from '../hooks/use-workflow-draft-graph-for-canvas'
import { useWorkflowRefreshDraft } from '../hooks/use-workflow-refresh-draft'
import { useWorkflowRunByCanEdit } from '../hooks/use-workflow-run'
import { useWorkflowStartRun } from '../hooks/use-workflow-start-run'
import WorkflowChildren from './workflow-children'
import { WorkflowEditorLayout } from './workflow-editor-layout'
import { WorkflowEpochConflictDialog } from './workflow-epoch-conflict-dialog'
import WorkflowPanel from './workflow-panel'

const DifyBuilderPanel = dynamic(() => import('@/features/dify-builder/panel'), { ssr: false })

type WorkflowMainProps = Pick<WorkflowProps, 'nodes' | 'edges' | 'viewport'> & {
  crdtEpoch?: number
  crdtVersion?: string
  draftHash?: string
  draftUpdatedAt?: number
}
type WorkflowDataUpdatePayload = Pick<
  FetchWorkflowDraftResponse,
  'features' | 'conversation_variables' | 'environment_variables'
>
const HIDDEN_SECRET_VALUE = '[__HIDDEN__]'

const WorkflowMain = ({
  nodes,
  edges,
  viewport,
  crdtEpoch,
  crdtVersion,
  draftHash,
  draftUpdatedAt,
}: WorkflowMainProps) => {
  const { t } = useTranslation(['workflow', 'app'] as const)
  const featuresStore = useFeaturesStore()
  const workflowStore = useWorkflowStore()
  const { appId } = useAtomValue(workflowAppIdentityAtom)
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom)
  const builderEnabled = useWorkflowDifyBuilderEnabled()
  const showBuilder =
    useWorkflowAppSelector((state) => state.showDifyBuilderPanel) && builderEnabled
  const onViewportInteraction = useDifyBuilderViewportInteraction()
  const renderNodeDecoration = useCallback(
    (nodeId: string) => <DifyBuilderNodeDecoration nodeId={nodeId} />,
    [],
  )
  const onWorkflowHistoryOpen = useCallback(() => {
    workflowStore.getState().setShowDifyBuilderPanel(false)
  }, [workflowStore])
  const { data: appDetail } = useSuspenseQuery(
    consoleQuery.apps.byAppId.get.queryOptions({ input: { params: { app_id: appId } } }),
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const [collaborationGraphState, setCollaborationGraphState] = useState({
    appId: null as string | null,
    isReady: false,
  })
  const [joinFailure, setJoinFailure] = useState<JoinFailure | null>(null)
  const reactFlow = useReactFlow()
  const flowStore = useStoreApi()
  const { getWorkflowDraftGraphForCanvas } = useWorkflowDraftGraphForCanvas(appDetail.mode)

  const reactFlowStore = useMemo(
    () => ({
      prepareGraph: (graph: Pick<WorkflowProps, 'nodes' | 'edges'>) =>
        getWorkflowDraftGraphForCanvas(graph, {
          localStartPlaceholderNodes: flowStore
            .getState()
            .getNodes()
            .filter((node) => node.data.type === BlockEnum.StartPlaceholder),
        }),
      getState: () => {
        const state = flowStore.getState()
        return {
          getNodes: state.getNodes,
          // oxlint-disable-next-line dify/no-raw-reactflow-graph-write -- The manager projects committed CRDT state to the canvas through this adapter.
          setNodes: state.setNodes,
          getEdges: () => state.edges,
          // oxlint-disable-next-line dify/no-raw-reactflow-graph-write -- The manager projects committed CRDT state to the canvas through this adapter.
          setEdges: state.setEdges,
        }
      },
    }),
    [flowStore, getWorkflowDraftGraphForCanvas],
  )
  const bootstrap = useMemo(
    () => ({
      nodes,
      edges,
      epoch: crdtEpoch,
      version: crdtVersion,
      hash: draftHash,
      updatedAt: draftUpdatedAt,
    }),
    [nodes, edges, crdtEpoch, crdtVersion, draftHash, draftUpdatedAt],
  )
  const { data: currentUserId } = useSuspenseQuery({
    ...userProfileQueryOptions(),
    select: (data) => data.profile.id,
  })
  const workspacePermissionKeys = useAtomValue(workspacePermissionKeysAtom)
  const appACLCapabilities = useMemo(
    () =>
      getAppACLCapabilities(appDetail.permission_keys, {
        currentUserId,
        resourceMaintainer: appDetail.maintainer,
        workspacePermissionKeys,
      }),
    [appDetail.maintainer, appDetail.permission_keys, currentUserId, workspacePermissionKeys],
  )
  const {
    startCursorTracking,
    stopCursorTracking,
    onlineUsers,
    cursors,
    isConnected,
    isOffline,
    localPersistenceUnavailable,
    epochConflict,
    isEnabled: isCollaborationEnabled,
  } = useCollaboration(
    appId,
    appACLCapabilities.canEdit,
    reactFlowStore,
    workflowStore,
    bootstrap,
    currentWorkspaceId && currentUserId
      ? workflowCrdtDocKey(currentWorkspaceId, currentUserId, appId)
      : undefined,
  )
  const isCollaborationGraphLoading =
    isCollaborationEnabled &&
    (collaborationGraphState.appId !== appId || !collaborationGraphState.isReady)
  const isWorkflowDataLoaded = useStore((state) => state.isWorkflowDataLoaded)
  const loadingPanelInset = useStore((state) =>
    isCollaborationGraphLoading ? state.rightPanelWidth : undefined,
  )
  const myUserId = useMemo(
    () => (isCollaborationEnabled && isConnected ? 'current-user' : null),
    [isCollaborationEnabled, isConnected],
  )

  const filteredCursors = Object.fromEntries(
    Object.entries(cursors).filter(([userId]) => userId !== myUserId),
  )

  useEffect(() => {
    if (!isCollaborationEnabled) return

    if (containerRef.current)
      startCursorTracking(containerRef as React.RefObject<HTMLElement>, reactFlow)

    return () => {
      stopCursorTracking()
    }
  }, [startCursorTracking, stopCursorTracking, reactFlow, isCollaborationEnabled])

  useEffect(() => {
    if (!appId || !isCollaborationEnabled) return

    return collaborationManager.onGraphReadyChange((isReady) => {
      setCollaborationGraphState({ appId, isReady: isReady || collaborationManager.isGraphReady() })
    })
  }, [appId, isCollaborationEnabled])

  useEffect(() => {
    if (!appId || !isCollaborationEnabled) return
    return collaborationManager.onJoinFailure((failure) => {
      setJoinFailure(failure)
      if (failure === 'unauthorized') window.location.assign(`${basePath}/signin`)
    })
  }, [appId, isCollaborationEnabled])

  const handleWorkflowDataUpdate = useCallback(
    (payload: WorkflowDataUpdatePayload) => {
      const { features, conversation_variables, environment_variables } = payload
      const state = workflowStore.getState()
      const backupDraft = selectCanvasSyncMode(state) === 'frozen-preview' && state.backupDraft
      const updates = backupDraft ? { ...backupDraft } : undefined
      if (features && featuresStore) {
        const { setFeatures } = featuresStore.getState()

        const transformedFeatures: FeaturesData = {
          file: {
            image: {
              enabled: !!features.file_upload?.image?.enabled,
              number_limits: features.file_upload?.image?.number_limits || 3,
              transfer_methods: features.file_upload?.image?.transfer_methods || [
                'local_file',
                'remote_url',
              ],
            },
            enabled: !!(features.file_upload?.enabled || features.file_upload?.image?.enabled),
            allowed_file_types: features.file_upload?.allowed_file_types || [
              SupportUploadFileTypes.image,
            ],
            allowed_file_extensions:
              features.file_upload?.allowed_file_extensions ||
              FILE_EXTS[SupportUploadFileTypes.image]!.map((ext) => `.${ext}`),
            allowed_file_upload_methods: features.file_upload?.allowed_file_upload_methods ||
              features.file_upload?.image?.transfer_methods || ['local_file', 'remote_url'],
            number_limits:
              features.file_upload?.number_limits ||
              features.file_upload?.image?.number_limits ||
              3,
          },
          opening: {
            enabled: !!features.opening_statement,
            opening_statement: features.opening_statement,
            suggested_questions: features.suggested_questions,
          },
          suggested: features.suggested_questions_after_answer || { enabled: false },
          speech2text: features.speech_to_text || { enabled: false },
          text2speech: features.text_to_speech || { enabled: false },
          citation: features.retriever_resource || { enabled: false },
          moderation: features.sensitive_word_avoidance || { enabled: false },
          annotationReply: features.annotation_reply || { enabled: false },
        }

        if (updates) updates.features = transformedFeatures
        else setFeatures(transformedFeatures)
      }
      if (conversation_variables) {
        const { setConversationVariables } = workflowStore.getState()
        setConversationVariables(conversation_variables)
      }
      if (environment_variables) {
        const { envSecrets, setEnvironmentVariables, setEnvSecrets } = workflowStore.getState()
        const nextEnvSecrets: Record<string, string> = {}
        const normalizedEnvironmentVariables = environment_variables.map((environmentVariable) => {
          if (environmentVariable.value_type !== 'secret') return environmentVariable

          nextEnvSecrets[environmentVariable.id] =
            environmentVariable.value === HIDDEN_SECRET_VALUE
              ? envSecrets[environmentVariable.id] || HIDDEN_SECRET_VALUE
              : typeof environmentVariable.value === 'string' ||
                  typeof environmentVariable.value === 'number' ||
                  typeof environmentVariable.value === 'boolean'
                ? String(environmentVariable.value)
                : JSON.stringify(environmentVariable.value)
          return { ...environmentVariable, value: HIDDEN_SECRET_VALUE }
        })
        setEnvSecrets(nextEnvSecrets)
        if (updates) updates.environmentVariables = normalizedEnvironmentVariables
        else setEnvironmentVariables(normalizedEnvironmentVariables)
      }
      if (updates) state.setBackupDraft(updates)
    },
    [featuresStore, workflowStore],
  )

  const { doSyncWorkflowDraft, syncWorkflowDraftWhenPageClose } = useNodesSyncDraftByCanEdit(
    appACLCapabilities.canEdit,
  )
  const { handleRefreshWorkflowDraft } = useWorkflowRefreshDraft()
  const {
    handleBackupDraft,
    handleLoadBackupDraft,
    handleRestoreFromPublishedWorkflow,
    handleRun,
    prepareWorkflowRun,
    handleStopRun,
  } = useWorkflowRunByCanEdit(appACLCapabilities.canEdit)

  useEffect(() => {
    if (!appId || !isCollaborationEnabled) return

    let disposed = false
    let requested = 0
    let applied = 0
    let latestFailure = 0
    let latestSuccess:
      | {
          request: number
          response: Awaited<ReturnType<typeof fetchAppWorkflowDraft>>
          previousHash: string
        }
      | undefined
    const applySettings = () => {
      if (!latestSuccess || latestSuccess.request <= applied) return
      const { request, response, previousHash } = latestSuccess
      applied = request
      if (workflowStore.getState().syncWorkflowDraftHash === previousHash)
        workflowStore.getState().setSyncWorkflowDraftHash(response.hash, response.graph)
      collaborationManager.updateEpochConflictRevision(
        appId,
        response.crdt_epoch,
        response.hash,
        response.updated_at,
      )
      collaborationManager.resyncDraftIfEpochChanged(appId, response.crdt_epoch)
      handleWorkflowDataUpdate(response)
    }
    const refreshDraftSettings = async () => {
      const request = ++requested
      const previousHash = workflowStore.getState().syncWorkflowDraftHash
      try {
        const response = await fetchAppWorkflowDraft(appId)
        if (disposed || collaborationManager.isDraftAccessBlocked(appId)) return
        if (!latestSuccess || request > latestSuccess.request)
          latestSuccess = { request, response, previousHash }
        if (request === requested || latestFailure === requested) applySettings()
      } catch (error) {
        if (disposed || request !== requested) return
        if (error instanceof ORPCError)
          collaborationManager.handleDraftRequestFailure(appId, error.status)
        if (collaborationManager.isDraftAccessBlocked(appId)) return
        latestFailure = request
        applySettings()
        console.error('Failed to refresh workflow settings:', error)
      }
    }

    const unsubscribeVars = collaborationManager.onVarsAndFeaturesUpdate(refreshDraftSettings)
    const unsubscribeWorkflow = collaborationManager.onWorkflowUpdate(refreshDraftSettings)
    const unsubscribeSaved = collaborationManager.onDraftSaved(({ hash, updatedAt, seq }) => {
      const state = workflowStore.getState()
      if (seq === 0) {
        state.setSyncWorkflowDraftHash(hash, {
          nodes: collaborationManager.getNodes(),
          edges: collaborationManager.getEdges(),
        })
        void refreshDraftSettings()
      } else {
        workflowStore.setState({ syncWorkflowDraftHash: hash })
      }
      state.setDraftUpdatedAt(updatedAt)
    })

    return () => {
      disposed = true
      unsubscribeVars()
      unsubscribeWorkflow()
      unsubscribeSaved()
    }
  }, [appId, handleWorkflowDataUpdate, isCollaborationEnabled, workflowStore])

  const {
    handleStartWorkflowRun,
    handleWorkflowStartRunInChatflow,
    handleWorkflowStartRunInWorkflow,
    handleWorkflowTriggerScheduleRunInWorkflow,
    handleWorkflowTriggerWebhookRunInWorkflow,
    handleWorkflowTriggerPluginRunInWorkflow,
    handleWorkflowRunAllTriggersInWorkflow,
  } = useWorkflowStartRun(prepareWorkflowRun)
  const availableNodesMetaData = useWorkflowNodeCatalog()
  const { exportCheck, handleExportDSL, isExporting } = useDSLByCanEdit(appACLCapabilities.canEdit)

  const fileSettings = useFeatures((state) => state.features.file)

  const { fetchInspectVars } = useSetWorkflowVarsWithValue()
  const {
    hasNodeInspectVars,
    hasSetInspectVar,
    fetchInspectVarValue,
    editInspectVarValue,
    renameInspectVarName,
    appendNodeInspectVars,
    deleteInspectVar,
    deleteNodeInspectorVars,
    deleteAllInspectorVars,
    isInspectVarEdited,
    resetToLastRunVar,
    invalidateSysVarValues,
    resetConversationVar,
    invalidateConversationVarValues,
  } = useInspectVarsCrud()

  const hooksStore = useMemo(() => {
    return {
      onViewportInteraction,
      renderNodeDecoration,
      onWorkflowHistoryOpen,
      syncWorkflowDraftWhenPageClose,
      doSyncWorkflowDraft,
      handleRefreshWorkflowDraft,
      handleBackupDraft,
      handleLoadBackupDraft,
      handleRestoreFromPublishedWorkflow,
      handleRun,
      handleStopRun,
      handleStartWorkflowRun,
      handleWorkflowStartRunInChatflow,
      handleWorkflowStartRunInWorkflow,
      handleWorkflowTriggerScheduleRunInWorkflow,
      handleWorkflowTriggerWebhookRunInWorkflow,
      handleWorkflowTriggerPluginRunInWorkflow,
      handleWorkflowRunAllTriggersInWorkflow,
      availableNodesMetaData,
      exportCheck,
      handleExportDSL,
      isExporting,
      fetchInspectVars,
      hasNodeInspectVars,
      hasSetInspectVar,
      fetchInspectVarValue,
      editInspectVarValue,
      renameInspectVarName,
      appendNodeInspectVars,
      deleteInspectVar,
      deleteNodeInspectorVars,
      deleteAllInspectorVars,
      isInspectVarEdited,
      resetToLastRunVar,
      invalidateSysVarValues,
      resetConversationVar,
      invalidateConversationVarValues,
      accessControl: {
        canEdit: appACLCapabilities.canEdit,
        canRun: appACLCapabilities.canTestAndRun,
        canImportExportDSL: appACLCapabilities.canImportExportDSL,
        canReleaseAndVersion: appACLCapabilities.canReleaseAndVersion,
      },
      fileSettings,
    }
  }, [
    onViewportInteraction,
    renderNodeDecoration,
    onWorkflowHistoryOpen,
    syncWorkflowDraftWhenPageClose,
    doSyncWorkflowDraft,
    handleRefreshWorkflowDraft,
    handleBackupDraft,
    handleLoadBackupDraft,
    handleRestoreFromPublishedWorkflow,
    handleRun,
    handleStopRun,
    handleStartWorkflowRun,
    handleWorkflowStartRunInChatflow,
    handleWorkflowStartRunInWorkflow,
    handleWorkflowTriggerScheduleRunInWorkflow,
    handleWorkflowTriggerWebhookRunInWorkflow,
    handleWorkflowTriggerPluginRunInWorkflow,
    handleWorkflowRunAllTriggersInWorkflow,
    availableNodesMetaData,
    exportCheck,
    handleExportDSL,
    isExporting,
    fetchInspectVars,
    hasNodeInspectVars,
    hasSetInspectVar,
    fetchInspectVarValue,
    editInspectVarValue,
    renameInspectVarName,
    appendNodeInspectVars,
    deleteInspectVar,
    deleteNodeInspectorVars,
    deleteAllInspectorVars,
    isInspectVarEdited,
    resetToLastRunVar,
    invalidateSysVarValues,
    resetConversationVar,
    invalidateConversationVarValues,
    appACLCapabilities,
    fileSettings,
  ])

  const getCanvasSnapshot = useCallback(
    () => ({
      nodes: reactFlow.getNodes(),
      edges: reactFlow.getEdges(),
      isChatflow: appDetail.mode === 'advanced-chat',
    }),
    [appDetail.mode, reactFlow],
  )
  const prepareBuilderDraft = useCallback(
    async (saveDraft: boolean, signal: AbortSignal) => {
      signal.throwIfAborted()
      const state = workflowStore.getState()
      state.debouncedSyncWorkflowDraft.cancel?.()
      if (saveDraft) {
        const saved = await doSyncWorkflowDraft(
          true,
          { onError: () => {} },
          { confirmPersistence: true },
        )
        signal.throwIfAborted()
        if (!saved) throw new Error(t(($) => $['common.draftSaveFailed']))
      }
      state.setWorkflowDraftSyncPhase('builder')
    },
    [doSyncWorkflowDraft, t, workflowStore],
  )
  const refreshBuilderCanvas = useCallback(
    async (shouldApply: () => boolean) => {
      const previousHash = workflowStore.getState().syncWorkflowDraftHash
      const refreshed = await handleRefreshWorkflowDraft(false, {
        shouldApply,
        preserveViewport: true,
      })
      if (!shouldApply()) return 'superseded'
      if (!refreshed) return 'failed'
      const state = workflowStore.getState()
      if (isCollaborationEnabled && state.syncWorkflowDraftHash !== previousHash)
        collaborationManager.emitWorkflowUpdate(appId)
      state.setWorkflowDraftSyncPhase('idle')
      return 'refreshed'
    },
    [appId, handleRefreshWorkflowDraft, isCollaborationEnabled, workflowStore],
  )

  if (joinFailure === 'session_changed') {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-4 system-sm-regular text-text-tertiary">
        <p role="alert">{t(($) => $['collaboration.sessionChanged'])}</p>
        <Button size="small" variant="secondary" onClick={() => window.location.reload()}>
          {t(($) => $['collaboration.reloadPage'])}
        </Button>
      </div>
    )
  }

  if (joinFailure === 'denied' || joinFailure === 'deleted' || joinFailure === 'unauthorized') {
    return (
      <div
        role="alert"
        className="flex size-full items-center justify-center system-sm-regular text-text-tertiary"
      >
        {joinFailure === 'deleted'
          ? t(($) => $.appDeleted, { ns: 'app' })
          : t(($) => $['collaboration.joinDenied'])}
      </div>
    )
  }

  return (
    <DifyBuilderProvider
      appId={appId}
      canEdit={appACLCapabilities.canEdit}
      creationReady={
        isWorkflowDataLoaded && (!isCollaborationEnabled || !isCollaborationGraphLoading)
      }
      getCanvasSnapshot={getCanvasSnapshot}
      onSyncDraft={prepareBuilderDraft}
      onRefreshCanvas={refreshBuilderCanvas}
      tenantId={currentWorkspaceId}
      userId={currentUserId}
    >
      <WorkflowEditorLayout builderPanel={showBuilder ? DifyBuilderPanel : undefined}>
        <HooksStoreContextProvider {...(hooksStore as unknown as Partial<HooksStoreShape>)}>
          <HumanInputMigrationProvider canEdit={appACLCapabilities.canEdit}>
            <div ref={containerRef} className="relative size-full min-h-0 flex-1">
              <Workflow
                nodes={nodes}
                edges={edges}
                viewport={viewport}
                onWorkflowDataUpdate={handleWorkflowDataUpdate}
                isCollaborationEnabled={isCollaborationEnabled}
                cursors={filteredCursors}
                myUserId={myUserId}
                onlineUsers={onlineUsers}
                sidePanel={<WorkflowPanel />}
              >
                <WorkflowChildren />
                {isCollaborationEnabled &&
                  !isCollaborationGraphLoading &&
                  (isOffline || localPersistenceUnavailable) && (
                    <div
                      role="status"
                      className="pointer-events-none absolute start-1/2 top-16 flex -translate-x-1/2 flex-col gap-1 rounded-lg border border-components-panel-border bg-components-panel-bg px-3 py-2 system-xs-medium text-text-warning shadow-md"
                    >
                      {isOffline && <p>{t(($) => $['collaboration.offlineEditing'])}</p>}
                      {localPersistenceUnavailable && (
                        <p>{t(($) => $['collaboration.localPersistenceUnavailable'])}</p>
                      )}
                    </div>
                  )}
                <WorkflowEpochConflictDialog
                  appId={appId}
                  appName={appDetail.name}
                  canExport={appACLCapabilities.canImportExportDSL}
                  open={isCollaborationEnabled && !!epochConflict}
                />
                {isCollaborationGraphLoading && (
                  <div
                    data-testid="collaboration-graph-loading"
                    className={cn(
                      'absolute inset-0 flex items-start justify-center pt-16 transition-[opacity,visibility] delay-300 duration-150 motion-reduce:duration-0 starting:invisible starting:opacity-0',
                      !joinFailure && 'cursor-wait',
                    )}
                    style={{ paddingInlineEnd: loadingPanelInset }}
                  >
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex items-center gap-1.5 rounded-lg border-[0.5px] border-components-panel-border bg-components-panel-bg-blur px-3 py-2 system-xs-medium text-text-secondary shadow-lg backdrop-blur-[5px]"
                    >
                      {joinFailure ? (
                        <>
                          {joinFailure === 'unavailable' && (
                            <span>
                              {t(($) => $['collaboration.joinUnavailable'], { ns: 'workflow' })}
                            </span>
                          )}
                          <Button
                            size="small"
                            variant="secondary"
                            onClick={() => window.location.reload()}
                          >
                            {t(($) => $['collaboration.reloadPage'], { ns: 'workflow' })}
                          </Button>
                        </>
                      ) : (
                        <>
                          <span
                            aria-hidden="true"
                            className="i-ri-loader-4-line size-4 animate-spin text-text-accent motion-reduce:animate-none"
                          />
                          <span>{t(($) => $['common.syncingData'], { ns: 'workflow' })}</span>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </Workflow>
            </div>
          </HumanInputMigrationProvider>
        </HooksStoreContextProvider>
      </WorkflowEditorLayout>
    </DifyBuilderProvider>
  )
}

export default WorkflowMain
