import type { Edge, Node } from '../../types'

export type JoinFailure =
  | 'denied'
  | 'deleted'
  | 'unauthorized'
  | 'upgrade_required'
  | 'unavailable'
  | 'session_changed'

export type OnlineUser = {
  user_id: string
  username: string
  avatar: string
  sid: string
}

export type CursorPosition = {
  x: number
  y: number
  userId: string
  timestamp: number
}

export type NodePanelPresenceUser = {
  userId: string
  username: string
  avatar?: string | null
}

type NodePanelPresenceInfo = NodePanelPresenceUser & {
  clientId: string
  timestamp: number
}

export type NodePanelPresenceMap = Record<string, Record<string, NodePanelPresenceInfo>>

export type CollaborationState = {
  appId: string
  isConnected: boolean
  isOffline: boolean
  localPersistenceUnavailable: boolean
  epochConflict: EpochConflict | null
  onlineUsers: OnlineUser[]
  cursors: Record<string, CursorPosition>
  nodePanelPresence: NodePanelPresenceMap
  disconnectReason?: string
  error?: string
}

type CollaborationEventType =
  | 'mouse_move'
  | 'vars_and_features_update'
  | 'app_meta_update'
  | 'workflow_update'
  | 'comments_update'
  | 'node_panel_presence'
  | 'app_publish_update'
  | 'workflow_restore_intent'
  | 'workflow_restore_complete'
  | 'workflow_history_action'

export type CollaborationUpdate = {
  type: CollaborationEventType
  userId: string
  data: Record<string, unknown>
  timestamp: number
}

export type WorkflowJoin = {
  workflow_id: string
  protocol_version: 2
  epoch?: number
  clientVersion?: Uint8Array | string
}

export type GraphSync = {
  resetRequired: boolean
  epoch: number
  seq: number
  serverVersion: Uint8Array
  serverDelta?: Uint8Array
  snapshot?: Uint8Array
}

export type GraphUpdate = {
  epoch: number
  seq: number
  delta: Uint8Array
}

export type DraftSaved = {
  epoch: number
  seq: number
  hash: string
  updatedAt: number
}

export type GraphReset = Omit<DraftSaved, 'seq'> & { snapshot: Uint8Array }

export type EpochConflict = GraphReset & { localNodes: Node[]; localEdges: Edge[] }

export type RestoreIntentData = {
  versionId: string
  versionName?: string
  initiatorUserId: string
  initiatorName: string
}

export type RestoreCompleteData = {
  versionId: string
  success: boolean
  error?: string
}
