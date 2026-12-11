import type { ReactFlowInstance } from 'reactflow'
import type {
  CollaborationState,
  CursorPosition,
  NodePanelPresenceMap,
  OnlineUser,
} from '../types/collaboration'
import { useAtomValue } from 'jotai'
import { useCallback, useEffect, useRef, useState } from 'react'
import { editorCollaborationEnabledAtom } from '@/app/components/workflow/editor-resource/state'
import { collaborationManager } from '../core/collaboration-manager'
import { CursorService } from '../services/cursor-service'

type CollaborationViewState = Pick<
  CollaborationState,
  | 'isConnected'
  | 'isOffline'
  | 'localPersistenceUnavailable'
  | 'epochConflict'
  | 'onlineUsers'
  | 'cursors'
  | 'nodePanelPresence'
>

type ConnectionParams = Parameters<typeof collaborationManager.connect>

const initialState: CollaborationViewState = {
  isConnected: false,
  isOffline: false,
  localPersistenceUnavailable: false,
  epochConflict: null,
  onlineUsers: [],
  cursors: {},
  nodePanelPresence: {},
}

export function useCollaboration(
  appId: string | undefined,
  canEdit: boolean,
  reactFlowStore?: ConnectionParams[1],
  workflowStore?: ConnectionParams[2],
  bootstrap?: ConnectionParams[3],
  docKey?: ConnectionParams[4],
) {
  const [state, setState] = useState<CollaborationViewState>(initialState)

  const cursorServiceRef = useRef<CursorService | null>(null)
  const lastDisconnectReasonRef = useRef<string | null>(null)
  const isCollaborationEnabled = useAtomValue(editorCollaborationEnabledAtom)

  useEffect(() => {
    if (!appId || !isCollaborationEnabled || !canEdit) {
      Promise.resolve().then(() => {
        setState(initialState)
      })
      return
    }

    let connectionId: string | null = null
    let isUnmounted = false

    if (reactFlowStore && !cursorServiceRef.current) cursorServiceRef.current = new CursorService()

    const initCollaboration = async () => {
      try {
        const id = await collaborationManager.connect(
          appId,
          reactFlowStore,
          workflowStore,
          bootstrap,
          docKey,
        )
        if (isUnmounted) {
          collaborationManager.disconnect(id)
          return
        }
        connectionId = id
        setState((prev) => ({ ...prev, isConnected: collaborationManager.isConnected() }))
      } catch (error) {
        console.error('Failed to initialize collaboration:', error)
      }
    }

    const unsubscribeStateChange = collaborationManager.onStateChange(
      ({
        isConnected,
        disconnectReason,
        error,
        isOffline,
        localPersistenceUnavailable,
        epochConflict,
      }) => {
        if (isConnected === false)
          lastDisconnectReasonRef.current = disconnectReason || error || null
        if (isConnected === true) lastDisconnectReasonRef.current = null

        setState((prev) => ({
          ...prev,
          isConnected: isConnected ?? prev.isConnected,
          isOffline: isOffline ?? prev.isOffline,
          localPersistenceUnavailable:
            localPersistenceUnavailable ?? prev.localPersistenceUnavailable,
          epochConflict: epochConflict === undefined ? prev.epochConflict : epochConflict,
        }))
      },
    )

    const unsubscribeCursors = collaborationManager.onCursorUpdate(
      (cursors: Record<string, CursorPosition>) => {
        setState((prev) => ({ ...prev, cursors }))
      },
    )

    const unsubscribeUsers = collaborationManager.onOnlineUsersUpdate((users: OnlineUser[]) => {
      setState((prev) => ({ ...prev, onlineUsers: users }))
    })

    const unsubscribeNodePanelPresence = collaborationManager.onNodePanelPresenceUpdate(
      (presence: NodePanelPresenceMap) => {
        setState((prev) => ({ ...prev, nodePanelPresence: presence }))
      },
    )

    if (reactFlowStore) void initCollaboration()

    return () => {
      isUnmounted = true
      unsubscribeStateChange()
      unsubscribeCursors()
      unsubscribeUsers()
      unsubscribeNodePanelPresence()
      cursorServiceRef.current?.stopTracking()
      if (connectionId) collaborationManager.disconnect(connectionId)
    }
  }, [appId, bootstrap, canEdit, docKey, reactFlowStore, workflowStore, isCollaborationEnabled])

  const prevIsConnectedRef = useRef(false)
  useEffect(() => {
    if (prevIsConnectedRef.current && !state.isConnected) {
      const reason = lastDisconnectReasonRef.current
      if (reason) console.warn('WebSocket disconnected:', reason)
      else console.warn('WebSocket disconnected.')
    }
    prevIsConnectedRef.current = state.isConnected || false
  }, [state.isConnected])

  const startCursorTracking = useCallback(
    (containerRef: React.RefObject<HTMLElement>, reactFlowInstance?: ReactFlowInstance) => {
      if (!isCollaborationEnabled || !canEdit) return

      cursorServiceRef.current?.startTracking(
        containerRef,
        (position) => {
          collaborationManager.emitCursorMove(position)
        },
        reactFlowInstance,
      )
    },
    [canEdit, isCollaborationEnabled],
  )

  const stopCursorTracking = useCallback(() => {
    cursorServiceRef.current?.stopTracking()
  }, [])

  const result = {
    ...state,
    isEnabled: isCollaborationEnabled && canEdit,
    startCursorTracking,
    stopCursorTracking,
  }

  return result
}
