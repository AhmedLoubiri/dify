import type { WorkflowFeaturesConfigPayload } from '@dify/contracts/api/console/apps/types.gen'
import type {
  SyncDraftCallback,
  SyncDraftOptions,
  SyncDraftResult,
} from '@/app/components/workflow/hooks-store/store'
import type { Node } from '@/app/components/workflow/types'
import { ORPCError, safe } from '@orpc/client'
import { skipToken, useQuery } from '@tanstack/react-query'
import { produce } from 'immer'
import { useAtomValue } from 'jotai'
import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useStoreApi } from 'reactflow'
import { useFeaturesStore } from '@/app/components/base/features/hooks'
import { collaborationManager } from '@/app/components/workflow/collaboration/core/collaboration-manager'
import { DraftSyncError } from '@/app/components/workflow/collaboration/core/draft-sync-error'
import { getDraftSyncErrorMessage } from '@/app/components/workflow/collaboration/draft-sync-error-message'
import {
  editorCollaborationEnabledAtom,
  workflowAppIdentityAtom,
} from '@/app/components/workflow/editor-resource/state'
import { useCollaborativeWorkflow } from '@/app/components/workflow/hooks/use-collaborative-workflow'
import {
  useNodesReadOnly,
  useNodesReadOnlyByCanEdit,
} from '@/app/components/workflow/hooks/use-workflow'
import {
  isAgentV2NodeData,
  needsInlineAgentBindingCreation,
} from '@/app/components/workflow/nodes/agent-v2/types'
import { useWorkflowStore } from '@/app/components/workflow/store/workflow'
import { BlockEnum } from '@/app/components/workflow/types'
import { normalizeWorkflowNodes } from '@/app/components/workflow/utils/normalize-workflow-nodes'
import { reportRequestError } from '@/app/query-error-toast'
import { hydratePendingExternalAgentBindings } from '@/features/agent-v2/workflow-bindings'
import { useSerialAsyncCallback } from '@/hooks/use-serial-async-callback'
import { isAppDeletingOrDeleted } from '@/service/app-deletion'
import { consoleClient, consoleQuery } from '@/service/console'
import { fetchAppWorkflowDraft, updateEnvironmentVariables } from '@/service/workflow'
import { useWorkflowRefreshDraft } from './use-workflow-refresh-draft'

const shouldSkipDraftSync = (appId: string | undefined, isWorkflowDataLoaded: boolean) =>
  !appId || !isWorkflowDataLoaded || isAppDeletingOrDeleted(appId)

const isEmptyGraph = (graph: { nodes: unknown[]; edges: unknown[] }) =>
  graph.nodes.length === 0 && graph.edges.length === 0

const isDraftNode = (node: Node) => {
  if (node.data?.type === BlockEnum.StartPlaceholder) return false
  return (
    !node.data?._isTempNode ||
    (isAgentV2NodeData(node.data) && needsInlineAgentBindingCreation(node.data))
  )
}

const useNodesSyncDraftBase = (getNodesReadOnly: () => boolean) => {
  const { t } = useTranslation(['workflow'] as const)
  const store = useStoreApi()
  const workflowStore = useWorkflowStore()
  const collaborativeWorkflow = useCollaborativeWorkflow()
  const featuresStore = useFeaturesStore()
  const appId = useAtomValue(workflowAppIdentityAtom).appId
  const { data: appMode } = useQuery(
    consoleQuery.apps.byAppId.get.queryOptions({
      input: appId ? { params: { app_id: appId } } : skipToken,
      select: (app) => app.mode,
    }),
  )
  const { handleRefreshWorkflowDraft } = useWorkflowRefreshDraft()
  const isCollaborationEnabled = useAtomValue(editorCollaborationEnabledAtom)
  const isMountedRef = useRef(false)
  const emptySyncPendingRef = useRef(false)
  const cancelConfirmationRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      cancelConfirmationRef.current?.()
    }
  }, [])

  const getPostParams = useCallback(() => {
    const { getNodes, edges, transform } = store.getState()
    const allNodes = getNodes()
    const nodes = allNodes.filter(isDraftNode)
    const skippedNodeIds = new Set(
      allNodes.filter((node) => !isDraftNode(node)).map((node) => node.id),
    )
    const [x, y, zoom] = transform
    const { conversationVariables, syncWorkflowDraftHash, isWorkflowDataLoaded } =
      workflowStore.getState()

    if (!appId || shouldSkipDraftSync(appId, isWorkflowDataLoaded)) return null

    const features = featuresStore!.getState().features
    const producedNodes = produce(nodes, (draft) => {
      draft.forEach((node) => {
        Object.keys(node.data).forEach((key) => {
          if (key.startsWith('_')) delete node.data[key]
        })
      })
    })
    const producedEdges = produce(
      edges.filter(
        (edge) =>
          !edge.data?._isTemp &&
          !skippedNodeIds.has(edge.source) &&
          !skippedNodeIds.has(edge.target),
      ),
      (draft) => {
        draft.forEach((edge) => {
          Object.keys(edge.data).forEach((key) => {
            if (key.startsWith('_')) delete edge.data[key]
          })
        })
      },
    )
    const featuresPayload: WorkflowFeaturesConfigPayload = {
      opening_statement: features.opening?.enabled ? features.opening?.opening_statement || '' : '',
      suggested_questions: features.opening?.enabled
        ? features.opening?.suggested_questions || []
        : [],
      suggested_questions_after_answer: features.suggested,
      text_to_speech: features.text2speech,
      speech_to_text: features.speech2text,
      retriever_resource: features.citation,
      sensitive_word_avoidance: features.moderation,
      file_upload: features.file,
    }

    return {
      appId,
      params: {
        graph: {
          nodes: normalizeWorkflowNodes(producedNodes, appMode),
          edges: producedEdges,
          viewport: {
            x,
            y,
            zoom,
          },
        },
        features: featuresPayload,
        conversation_variables: conversationVariables,
        hash: syncWorkflowDraftHash,
      },
    }
  }, [store, featuresStore, workflowStore, appMode, appId])

  const syncWorkflowDraftWhenPageClose = useCallback(() => {
    if (getNodesReadOnly()) return

    if (isCollaborationEnabled && !workflowStore.getState().localDraftFallbackActive) return

    const postParams = getPostParams()

    // Page-close saves cannot wait for the user's consent to clear the canvas.
    if (postParams && !isEmptyGraph(postParams.params.graph))
      void safe(
        consoleClient.apps.byAppId.workflows.draft.post(
          {
            params: { app_id: postParams.appId },
            body: postParams.params,
          },
          { context: { keepalive: true } },
        ),
      )
  }, [getPostParams, getNodesReadOnly, isCollaborationEnabled, workflowStore])

  const reportSyncError = useCallback(
    (error: unknown, callback?: SyncDraftCallback) => {
      if (callback?.onError) callback.onError(error)
      else reportRequestError(error, getDraftSyncErrorMessage(error, t))
    },
    [t],
  )

  const performLocalSync = useCallback(
    async (
      baseParams: NonNullable<ReturnType<typeof getPostParams>>,
      notRefreshWhenSyncError?: boolean,
      callback?: SyncDraftCallback,
      options?: SyncDraftOptions,
      serverDraft = false,
    ): Promise<SyncDraftResult | null> => {
      if (getNodesReadOnly()) return null
      const { isWorkflowDataLoaded } = workflowStore.getState()
      if (shouldSkipDraftSync(appId, isWorkflowDataLoaded)) {
        callback?.onSettled?.()
        return null
      }

      const emptyGraph = isEmptyGraph(baseParams.params.graph)
      const canSaveEmptyGraph = () => {
        const currentParams = getPostParams()
        return (
          isMountedRef.current &&
          !getNodesReadOnly() &&
          (!serverDraft || collaborationManager.canApplyLocalGraphMutation()) &&
          currentParams?.appId === baseParams.appId &&
          isEmptyGraph(currentParams.params.graph)
        )
      }
      if (emptyGraph && !canSaveEmptyGraph()) {
        callback?.onSettled?.()
        return null
      }

      const { setSyncWorkflowDraftHash, setDraftUpdatedAt } = workflowStore.getState()

      try {
        let epochBeforeClear: number | null | undefined
        if (serverDraft) {
          await collaborationManager.waitForDraftWrites(baseParams.appId)
          const hashBeforeRefresh = workflowStore.getState().syncWorkflowDraftHash
          const draft = await fetchAppWorkflowDraft(baseParams.appId)
          if (!canSaveEmptyGraph()) return null

          epochBeforeClear = draft.crdt_epoch
          collaborationManager.resyncDraftIfEpochChanged(baseParams.appId, epochBeforeClear)
          if (!canSaveEmptyGraph()) return null
          const current = workflowStore.getState()
          if (current.syncWorkflowDraftHash === hashBeforeRefresh) {
            setSyncWorkflowDraftHash(draft.hash, draft.graph)
            if (isEmptyGraph(draft.graph)) {
              setDraftUpdatedAt(draft.updated_at)
              callback?.onSuccess?.()
              return { hash: draft.hash, updatedAt: draft.updated_at }
            }
          } else if (current.syncWorkflowDraftIsEmpty) {
            callback?.onSuccess?.()
            return { hash: current.syncWorkflowDraftHash, updatedAt: current.draftUpdatedAt / 1000 }
          }
        }

        // Check after queued saves finish so a newly persisted nonempty draft is protected too.
        if (emptyGraph && workflowStore.getState().syncWorkflowDraftIsEmpty !== true) {
          const { showConfirm, setShowConfirm } = workflowStore.getState()
          if (!isMountedRef.current || showConfirm) {
            return null
          }

          const confirmed = await new Promise<boolean>((resolve) => {
            let settled = false
            const finish = (confirmed: boolean) => {
              if (settled) return
              settled = true
              cancelConfirmationRef.current = undefined
              setShowConfirm(undefined)
              resolve(confirmed)
            }
            cancelConfirmationRef.current = () => finish(false)
            setShowConfirm({
              title: t(($) => $['common.clearCanvasConfirmTitle'], { ns: 'workflow' }),
              desc: t(($) => $['common.clearCanvasConfirmDescription'], { ns: 'workflow' }),
              onConfirm: () => finish(true),
              onCancel: () => finish(false),
            })
          })

          if (!confirmed || !canSaveEmptyGraph()) {
            return null
          }
        }

        if (serverDraft) {
          await collaborationManager.waitForDraftWrites(baseParams.appId)
          if (!canSaveEmptyGraph()) return null
        }
        const latestHash = workflowStore.getState().syncWorkflowDraftHash

        const body = {
          ...baseParams.params,
          hash: latestHash || null,
          ...(emptyGraph ? { force: true } : {}),
          ...(serverDraft ? { _is_collaborative: true } : {}),
          ...(options?.environmentVariablePatch
            ? {
                environment_variable_patch: {
                  environment_variables: options.environmentVariablePatch.environmentVariables,
                  deleted_environment_variable_ids:
                    options.environmentVariablePatch.deletedEnvironmentVariableIds,
                },
              }
            : {}),
        }

        const [error, res, isDefined] = await safe(
          consoleClient.apps.byAppId.workflows.draft.post({
            params: { app_id: baseParams.appId },
            body,
          }),
        )
        if (error) {
          if (isCollaborationEnabled && error instanceof ORPCError)
            collaborationManager.handleDraftRequestFailure(baseParams.appId, error.status)
          const { isWorkflowDataLoaded } = workflowStore.getState()
          if (shouldSkipDraftSync(appId, isWorkflowDataLoaded)) return null

          const isDraftNotSync = isDefined && error.code === 'draft_workflow_not_sync'
          if (isDraftNotSync && !notRefreshWhenSyncError) handleRefreshWorkflowDraft(true)
          // A conflict reloads the draft; a caller that passes `onError` presents other failures.
          if (!isDraftNotSync && !callback?.onError) reportRequestError(error)
          callback?.onError?.(error)
          return null
        }

        if (collaborationManager.isDraftAccessBlocked(baseParams.appId)) return null
        setSyncWorkflowDraftHash(res.hash, baseParams.params.graph)
        setDraftUpdatedAt(res.updated_at)
        if (serverDraft && epochBeforeClear != null)
          collaborationManager.resyncDraftIfEpochChanged(baseParams.appId, epochBeforeClear + 1)
        await hydratePendingExternalAgentBindings(
          baseParams.appId,
          baseParams.params.graph.nodes,
          () => {
            if (!isMountedRef.current) return
            const { nodes, setNodes } = collaborativeWorkflow.getState()
            return { nodes, setNodes: (nodes) => setNodes(nodes, true, { origin: 'sys:hydrate' }) }
          },
        )
        callback?.onSuccess?.()
        return { hash: res.hash, updatedAt: res.updated_at }
      } catch (error) {
        if (serverDraft && error instanceof ORPCError)
          collaborationManager.handleDraftRequestFailure(baseParams.appId, error.status)
        reportSyncError(error, callback)
        return null
      } finally {
        callback?.onSettled?.()
      }
    },
    [
      workflowStore,
      getNodesReadOnly,
      getPostParams,
      handleRefreshWorkflowDraft,
      isCollaborationEnabled,
      reportSyncError,
      t,
      appId,
      collaborativeWorkflow,
    ],
  )

  const doSyncWorkflowDraftLocally = useSerialAsyncCallback(performLocalSync, getNodesReadOnly)
  const doSyncWorkflowDraft = useCallback(
    async (
      notRefreshWhenSyncError?: boolean,
      callback?: SyncDraftCallback,
      options?: SyncDraftOptions,
    ): Promise<SyncDraftResult | null> => {
      const state = workflowStore.getState()
      if (!appId || getNodesReadOnly() || shouldSkipDraftSync(appId, state.isWorkflowDataLoaded)) {
        callback?.onSettled?.()
        return null
      }

      const serverDraft = isCollaborationEnabled && !state.localDraftFallbackActive
      const hasDraftNodes = store.getState().getNodes().some(isDraftNode)
      if (serverDraft && (hasDraftNodes || options?.environmentVariablePatch)) {
        try {
          await collaborationManager.waitForDraftWrites(appId)
          if (options?.environmentVariablePatch)
            await updateEnvironmentVariables({ appId, ...options.environmentVariablePatch })

          if (options?.confirmPersistence) {
            const draft = await fetchAppWorkflowDraft(appId)
            if (!isMountedRef.current || collaborationManager.isDraftAccessBlocked(appId))
              return null
            workflowStore.getState().setSyncWorkflowDraftHash(draft.hash, draft.graph)
            workflowStore.getState().setDraftUpdatedAt(draft.updated_at)
          }

          const { syncWorkflowDraftHash, draftUpdatedAt } = workflowStore.getState()
          callback?.onSuccess?.()
          return { hash: syncWorkflowDraftHash, updatedAt: draftUpdatedAt / 1000 }
        } catch (error) {
          if (error instanceof ORPCError)
            collaborationManager.handleDraftRequestFailure(appId, error.status)
          reportSyncError(error, callback)
          return null
        } finally {
          callback?.onSettled?.()
        }
      }

      const baseParams = getPostParams()
      if (!baseParams) {
        callback?.onSettled?.()
        return null
      }

      const emptyGraph = isEmptyGraph(baseParams.params.graph)
      if (
        emptyGraph &&
        (!isMountedRef.current || emptySyncPendingRef.current || state.showConfirm)
      ) {
        callback?.onSettled?.()
        return null
      }

      if (serverDraft && (!emptyGraph || !collaborationManager.canApplyLocalGraphMutation())) {
        reportSyncError(new DraftSyncError('clear-not-ready'), callback)
        callback?.onSettled?.()
        return null
      }

      if (emptyGraph) emptySyncPendingRef.current = true
      try {
        return await doSyncWorkflowDraftLocally(
          baseParams,
          notRefreshWhenSyncError,
          callback,
          options,
          serverDraft,
        )
      } finally {
        if (emptyGraph) emptySyncPendingRef.current = false
      }
    },
    [
      doSyncWorkflowDraftLocally,
      getNodesReadOnly,
      getPostParams,
      isCollaborationEnabled,
      reportSyncError,
      store,
      workflowStore,
      appId,
    ],
  )

  const syncWorkflowDraftForRun = useCallback(async () => {
    if (getNodesReadOnly()) return !collaborationManager.usesServerDraft(appId)

    const serverDraft = isCollaborationEnabled && !workflowStore.getState().localDraftFallbackActive
    const saved = await doSyncWorkflowDraft()
    return !serverDraft || saved !== null
  }, [appId, doSyncWorkflowDraft, getNodesReadOnly, isCollaborationEnabled, workflowStore])

  return {
    doSyncWorkflowDraft,
    syncWorkflowDraftForRun,
    syncWorkflowDraftWhenPageClose,
  }
}

export const useNodesSyncDraftByCanEdit = (canEdit: boolean) => {
  const { getNodesReadOnly } = useNodesReadOnlyByCanEdit(canEdit)

  return useNodesSyncDraftBase(getNodesReadOnly)
}

export const useNodesSyncDraft = () => {
  const { getNodesReadOnly } = useNodesReadOnly()

  return useNodesSyncDraftBase(getNodesReadOnly)
}
