'use client'

import type { LoroDoc, LoroList, LoroMap, UndoManager, Value } from 'loro-crdt'
import type { Socket } from 'socket.io-client'
import type { StoreApi } from 'zustand'
import type { Shape } from '../../store/workflow'
import type { Edge, Node } from '../../types'
import type {
  CollaborationState,
  CollaborationUpdate,
  CursorPosition,
  DraftSaved,
  EpochConflict,
  GraphReset,
  GraphSync,
  GraphUpdate,
  JoinFailure,
  NodePanelPresenceMap,
  NodePanelPresenceUser,
  OnlineUser,
  RestoreCompleteData,
  RestoreIntentData,
  WorkflowJoin,
} from '../types/collaboration'
import type { CRDTProvider } from './crdt-provider'
import type { LocalCrdtLog, LocalCrdtStorage } from './local-crdt-storage'
import { cloneDeep } from 'es-toolkit/object'
import { isEqual } from 'es-toolkit/predicate'
import { isExternalAgentWorkflowPreviewData } from '@/features/agent-v2/external-agent/workflow-preview/types'
import { hydratePendingExternalAgentBindings } from '@/features/agent-v2/workflow-bindings'
import { isAgentV2NodeData } from '../../nodes/agent-v2/types'
import { BlockEnum } from '../../types'
import { selectCanvasSyncMode } from './canvas-sync-mode'
import { EventEmitter } from './event-emitter'
import {
  projectValidGraph,
  sanitizeEdgeForBroadcast,
  sanitizeNodeForBroadcast,
} from './graph-projection'
import { localWorkflowCrdtStorage } from './local-crdt-storage'
import { emitWithAuthGuard, isDefaultSocketUrl, webSocketClient } from './websocket-manager'

const externalAgentSingleRunFields = new Set([
  '_singleRunningStatus',
  '_isSingleRun',
  '_externalSingleRunExecutionId',
  '_externalSingleRunCreatedAt',
])

function getLocalNodeDataEntries(data: Node['data'], localData: Node['data']) {
  const externalBindingChanged =
    isExternalAgentWorkflowPreviewData(data) &&
    isExternalAgentWorkflowPreviewData(localData) &&
    ((data.agent_binding?.agent_id ?? null) !== (localData.agent_binding?.agent_id ?? null) ||
      (data.agent_binding?.binding_epoch ?? null) !==
        (localData.agent_binding?.binding_epoch ?? null))

  return Object.entries(localData).filter(
    ([key]) =>
      key === 'selected' ||
      (key.startsWith('_') && !(externalBindingChanged && externalAgentSingleRunFields.has(key))),
  )
}

type CrdtRuntime = (typeof import('./crdt-runtime'))['crdtRuntime']

type NodePanelPresenceEventData = {
  nodeId: string
  action: 'open' | 'close'
  user: NodePanelPresenceUser
  clientId: string
  timestamp: number
}

type ReactFlowStore = {
  prepareGraph?: (graph: Graph) => Graph
  getState: () => {
    getNodes: () => Node[]
    setNodes: (nodes: Node[]) => void
    getEdges: () => Edge[]
    setEdges: (edges: Edge[]) => void
  }
}

export type GraphMutationOptions = {
  source?: string
  origin?: string
}

type UndoRedoState = { canUndo: boolean; canRedo: boolean }
type HistoryState = UndoRedoState & { appId: string | null }

type CollaborationEventPayload = {
  type: CollaborationUpdate['type']
  data: Record<string, unknown>
  timestamp: number
  userId?: string
}

type LoroContainer = {
  kind?: () => string
  getAttached?: () => unknown
}

type Graph = { nodes: Node[]; edges: Edge[] }
type WorkflowStore = Pick<StoreApi<Shape>, 'getState' | 'subscribe'> & {
  setState: (state: Partial<Shape>) => void
}

export type DraftBootstrap = Graph & {
  epoch?: number | null
  version?: string | null
  hash?: string
  updatedAt?: number
}

type EpochReset = {
  epoch: number
  snapshot: Uint8Array
  sync?: GraphSync
  saved?: DraftSaved
}

type AgentProjection = {
  baseline: Node['data']
  projected: Record<string, unknown>
}

const JOIN_TIMEOUT = 10_000
const graphNodes = (nodes: Node[]) =>
  nodes.filter(({ data }) => data.type !== BlockEnum.StartPlaceholder)
const isAgentNode = ({ data }: Node) =>
  isAgentV2NodeData(data) || isExternalAgentWorkflowPreviewData(data)
const isAccessFailure = (failure: JoinFailure | null) =>
  failure === 'denied' ||
  failure === 'deleted' ||
  failure === 'unauthorized' ||
  failure === 'session_changed'

const toLoroValue = (value: unknown): Value => cloneDeep(value) as Value
const toLoroRecord = (value: unknown): Record<string, Value> =>
  cloneDeep(value) as Record<string, Value>

export class CollaborationManager {
  private crdtRuntime: CrdtRuntime | null = null
  private crdtRuntimePromise: Promise<CrdtRuntime> | null = null
  private targetAppId: string | null = null
  private targetDocKey: string | undefined
  private connectGeneration = 0
  private doc: LoroDoc | null = null
  private undoManager: UndoManager | null = null
  private historyEvents = new EventEmitter()
  private historyState: HistoryState = { appId: null, canUndo: false, canRedo: false }
  private undoGroup: (() => void) | undefined
  private pendingSelectionAfterHistory: string | null = null
  private provider: CRDTProvider | null = null
  private nodesMap: LoroMap<Record<string, Value>> | null = null
  private edgesMap: LoroMap<Record<string, Value>> | null = null
  private eventEmitter = new EventEmitter()
  private currentAppId: string | null = null
  private reactFlowStore: ReactFlowStore | null = null
  private workflowStore: WorkflowStore | undefined
  private unsubscribeWorkflowStore: (() => void) | undefined
  private socket: Socket | null = null
  private onlineUsers: OnlineUser[] = []
  private cursors: Record<string, CursorPosition> = {}
  private nodePanelPresence: NodePanelPresenceMap = {}
  private activeConnections = new Set<string>()
  private isUndoRedoInProgress = false
  private joinFailure: JoinFailure | null = null
  private joinAttempt = 0
  private joinAcknowledged = false
  private pendingGraphSync: GraphSync | undefined
  private queuedReset: GraphReset | undefined
  private queuedSaved: DraftSaved | undefined
  private pendingEpochReset: EpochReset | undefined
  private conflictWalId: number | undefined
  private epochConflict: EpochConflict | null = null
  private resolvingEpoch: EpochReset | undefined
  private waitingForSnapshot = false
  private joinRetry: ReturnType<typeof setTimeout> | undefined
  private graphSynchronized = false
  private hasJoinedRoom = false
  private localDraftFallbackActive = false
  private hasCanonicalDoc = false
  private crdtGeneration = 0
  private epoch: number | undefined
  private lastSavedSeq = -1
  private projectionFrame: number | undefined
  private pendingGraphUpdates: GraphUpdate[] = []
  private bootstrap: DraftBootstrap | undefined
  private agentProjection = new Map<string, AgentProjection>()
  private pendingEnvironmentSaves = new Set<Promise<void>>()
  private docKey: string | undefined
  private unwatchLocalDoc: (() => void) | undefined
  private localPersistenceUnavailable = false
  private readonly sourceTabId = Math.random().toString(36).slice(2)

  private readonly storage: LocalCrdtStorage

  constructor(storage = localWorkflowCrdtStorage) {
    this.storage = storage
  }

  private joinWorkflow(socket: Socket, forceSnapshot = false, reloadLocal = true): void {
    const appId = this.currentAppId
    if (this.socket !== socket || !appId || !socket.connected) return

    clearTimeout(this.joinRetry)
    this.provider?.pause()
    this.joinAcknowledged = false
    this.graphSynchronized = false
    this.waitingForSnapshot = forceSnapshot
    this.pendingGraphSync = undefined
    this.pendingGraphUpdates = []
    this.emitGraphReadyState()
    const attempt = ++this.joinAttempt
    const sendJoin = (log?: LocalCrdtLog) => {
      if (this.socket !== socket || attempt !== this.joinAttempt || !socket.connected) return
      if (log) this.provider?.mergeLocalLog(log)
      const clientVersion =
        this.hasCanonicalDoc && !forceSnapshot ? this.doc?.oplogVersion().encode() : undefined
      const payload: WorkflowJoin = {
        workflow_id: appId,
        protocol_version: 2,
        ...(this.epoch !== undefined ? { epoch: this.epoch } : {}),
        ...(clientVersion ? { clientVersion } : {}),
      }
      socket
        .timeout(JOIN_TIMEOUT)
        .emit(
          'user_connect',
          payload,
          (error: Error | null, body?: { msg: string }, status?: number) => {
            if (this.socket !== socket || attempt !== this.joinAttempt) return
            if (!error && body?.msg === 'connected') {
              this.joinAcknowledged = true
              this.completeJoin(socket)
            } else if (error && this.hasJoinedRoom) {
              this.joinRetry = setTimeout(
                () => this.joinWorkflow(socket, forceSnapshot),
                JOIN_TIMEOUT,
              )
            } else if (error || status === 503) {
              this.handleUnavailable(socket)
            } else {
              this.handleFailure(status)
            }
          },
        )
    }

    const docKey = this.docKey
    if (docKey && reloadLocal && this.hasCanonicalDoc)
      void this.readLocalLog(docKey).then(sendJoin).catch(this.handleSyncError)
    else sendJoin()
  }

  private completeJoin(socket: Socket): void {
    const sync = this.pendingGraphSync
    if (!this.joinAcknowledged || !sync) return

    this.pendingGraphSync = undefined
    try {
      this.handleGraphSync(socket, sync)
    } catch (error) {
      this.handleSyncError(error)
    }
  }

  private handleSyncError = (error: unknown): void => {
    console.error('Error synchronizing workflow graph:', error)
    this.handleFailure(503)
  }

  private markPersistenceUnavailable = (): void => {
    if (this.localPersistenceUnavailable) return
    this.localPersistenceUnavailable = true
    this.eventEmitter.emit('stateChange', { localPersistenceUnavailable: true })
  }

  private async readLocalLog(docKey: string): Promise<LocalCrdtLog | undefined> {
    try {
      return await this.storage.readDoc(docKey, true)
    } catch {
      if (this.docKey === docKey && !this.storage.isStopped) this.markPersistenceUnavailable()
    }
  }

  private setEpochConflict(conflict: EpochConflict | null): void {
    if (this.epochConflict === conflict) return
    this.epochConflict = conflict
    this.eventEmitter.emit('stateChange', { epochConflict: conflict })
  }

  exportConflictLocalGraph(appId = this.currentAppId): Graph | undefined {
    if (
      this.currentAppId !== appId ||
      !this.epochConflict ||
      !this.joinAcknowledged ||
      !this.socket?.connected ||
      this.joinFailure
    )
      return
    return cloneDeep({ nodes: this.epochConflict.localNodes, edges: this.epochConflict.localEdges })
  }

  async resolveEpochConflict(
    resolution: 'accept-server',
    appId = this.currentAppId,
  ): Promise<boolean> {
    const socket = this.socket
    const reset = this.pendingEpochReset
    if (
      this.currentAppId !== appId ||
      resolution !== 'accept-server' ||
      !socket?.connected ||
      !reset ||
      !this.epochConflict ||
      !this.joinAcknowledged ||
      this.resolvingEpoch
    )
      return false
    await this.replaceEpoch(socket, reset, true)
    return this.epochConflict === null && !this.joinFailure
  }

  private handleFailure(status?: number | 'session_changed', purge = true): void {
    let failure: JoinFailure
    switch (status) {
      case 'session_changed':
        failure = 'session_changed'
        break
      case 401:
        failure = 'unauthorized'
        break
      case 403:
        failure = 'denied'
        break
      case 404:
        failure = 'deleted'
        break
      case 426:
        failure = 'upgrade_required'
        break
      default:
        failure = 'unavailable'
    }
    this.joinFailure = failure
    this.closeSocket()
    this.setEpochConflict(null)
    this.pendingEpochReset = undefined
    if (isAccessFailure(failure)) {
      this.releaseCrdt()
      this.unwatchLocalDoc?.()
      this.unwatchLocalDoc = undefined
      if (purge && this.docKey && (status === 403 || status === 404))
        void this.storage.deleteLocalDoc(this.docKey, status).catch(this.markPersistenceUnavailable)
      this.bootstrap = undefined
      this.agentProjection.clear()
      this.pendingEnvironmentSaves.clear()
      const state = this.reactFlowStore?.getState()
      state?.setNodes([])
      state?.setEdges([])
      this.eventEmitter.emit('graphImport', { nodes: [], edges: [] })
      this.workflowStore?.getState().debouncedSyncWorkflowDraft.cancel?.()
      this.workflowStore?.setState({
        backupDraft: undefined,
        historyWorkflowData: undefined,
        currentVersion: null,
        isRestoring: false,
        draftUpdatedAt: 0,
        isWorkflowDataLoaded: false,
        syncWorkflowDraftHash: '',
        syncWorkflowDraftIsEmpty: undefined,
        nodes: [],
        envSecrets: {},
        environmentVariables: [],
        conversationVariables: [],
      })
    }
    this.eventEmitter.emit('joinFailure', failure)
    this.emitGraphReadyState()
  }

  handleDraftRequestFailure(appId: string, status: number): void {
    if (
      this.currentAppId === appId &&
      [401, 403, 404, 426].includes(status) &&
      !isAccessFailure(this.joinFailure)
    )
      this.handleFailure(status)
  }

  onJoinFailure(callback: (failure: JoinFailure | null) => void): () => void {
    const unsubscribe = this.eventEmitter.on('joinFailure', callback)
    callback(this.joinFailure)
    return unsubscribe
  }

  private sendCollaborationEvent(payload: CollaborationEventPayload): void {
    const socket = this.socket
    if (!this.isConnected() || !socket) return
    emitWithAuthGuard(socket, 'collaboration_event', payload, {
      onUnauthorized: () => {
        if (this.socket === socket && this.isConnected()) this.handleFailure(401)
      },
    })
  }

  private getNodeContainer(nodeId: string): LoroMap<Record<string, Value>> {
    if (!this.nodesMap) throw new Error('Nodes map not initialized')

    const { LoroMap } = this.getCrdtRuntime()

    let container = this.nodesMap.get(nodeId) as unknown

    const isMapContainer = (
      value: unknown,
    ): value is LoroMap<Record<string, Value>> & LoroContainer => {
      return (
        !!value &&
        typeof (value as LoroContainer).kind === 'function' &&
        (value as LoroContainer).kind?.() === 'Map'
      )
    }

    if (!container || !isMapContainer(container)) {
      const previousValue = container
      const newContainer = this.nodesMap.setContainer(nodeId, new LoroMap())
      const attached = (newContainer as LoroContainer).getAttached?.() ?? newContainer
      container = attached
      if (previousValue && typeof previousValue === 'object')
        this.populateNodeContainer(
          container as LoroMap<Record<string, Value>>,
          previousValue as Node,
        )
    } else {
      const attached = (container as LoroContainer).getAttached?.() ?? container
      container = attached
    }

    return container as LoroMap<Record<string, Value>>
  }

  private ensureDataContainer(
    nodeContainer: LoroMap<Record<string, Value>>,
  ): LoroMap<Record<string, Value>> {
    const { LoroMap } = this.getCrdtRuntime()
    let dataContainer = nodeContainer.get('data') as unknown

    if (
      !dataContainer ||
      typeof (dataContainer as LoroContainer).kind !== 'function' ||
      (dataContainer as LoroContainer).kind?.() !== 'Map'
    )
      dataContainer = nodeContainer.setContainer('data', new LoroMap())

    const attached = (dataContainer as LoroContainer).getAttached?.() ?? dataContainer
    return attached as LoroMap<Record<string, Value>>
  }

  private ensureList(
    nodeContainer: LoroMap<Record<string, Value>>,
    key: string,
  ): LoroList<unknown> {
    const { LoroList } = this.getCrdtRuntime()
    const dataContainer = this.ensureDataContainer(nodeContainer)
    let list = dataContainer.get(key) as unknown

    if (
      !list ||
      typeof (list as LoroContainer).kind !== 'function' ||
      (list as LoroContainer).kind?.() !== 'List'
    )
      list = dataContainer.setContainer(key, new LoroList())

    const attached = (list as LoroContainer).getAttached?.() ?? list
    return attached as LoroList<unknown>
  }

  private populateNodeContainer(container: LoroMap<Record<string, Value>>, node: Node): void {
    const listFields = new Set(['variables', 'parameters'])
    container.set('id', node.id)
    container.set('type', node.type)
    container.set('position', toLoroValue(node.position))
    container.set('sourcePosition', node.sourcePosition)
    container.set('targetPosition', node.targetPosition)

    if (node.width === undefined) container.delete('width')
    else container.set('width', node.width)

    if (node.height === undefined) container.delete('height')
    else container.set('height', node.height)

    if (node.selected === undefined) container.delete('selected')
    else container.set('selected', node.selected)

    const optionalProps: Array<keyof Node> = [
      'parentId',
      'positionAbsolute',
      'extent',
      'zIndex',
      'draggable',
      'selectable',
      'dragHandle',
      'dragging',
      'connectable',
      'expandParent',
      'focusable',
      'hidden',
      'style',
      'className',
      'ariaLabel',
      'resizing',
      'deletable',
    ]

    optionalProps.forEach((prop) => {
      const value = node[prop]
      if (value === undefined) container.delete(prop as string)
      else container.set(prop as string, toLoroValue(value))
    })

    const dataContainer = this.ensureDataContainer(container)
    const handledKeys = new Set<string>()

    Object.entries(node.data || {}).forEach(([key, value]) => {
      if (!this.shouldSyncDataKey(key)) return
      handledKeys.add(key)

      if (listFields.has(key) || (key === 'prompt_template' && Array.isArray(value)))
        this.syncList(container, key, Array.isArray(value) ? value : [])
      else dataContainer.set(key, toLoroValue(value))
    })

    const existingData = dataContainer.toJSON() || {}
    Object.keys(existingData).forEach((key) => {
      if (!this.shouldSyncDataKey(key)) return
      if (handledKeys.has(key)) return

      dataContainer.delete(key)
    })
  }

  private shouldSyncDataKey(key: string): boolean {
    const syncDataAllowList = new Set([
      '_children',
      '_connectedSourceHandleIds',
      '_connectedTargetHandleIds',
      '_targetBranches',
    ])
    return (syncDataAllowList.has(key) || !key.startsWith('_')) && key !== 'selected'
  }

  private syncList(
    nodeContainer: LoroMap<Record<string, Value>>,
    key: string,
    desired: Array<unknown>,
  ): void {
    const list = this.ensureList(nodeContainer, key)
    const current = list.toJSON() as Array<unknown>
    const target = Array.isArray(desired) ? desired : []
    const minLength = Math.min(current.length, target.length)

    for (let i = 0; i < minLength; i += 1) {
      if (!isEqual(current[i], target[i])) {
        list.delete(i, 1)
        list.insert(i, cloneDeep(target[i]))
      }
    }

    if (current.length > target.length) {
      list.delete(target.length, current.length - target.length)
    } else if (target.length > current.length) {
      for (let i = current.length; i < target.length; i += 1) list.insert(i, cloneDeep(target[i]))
    }
  }

  private getNodePanelPresenceSnapshot(): NodePanelPresenceMap {
    const snapshot: NodePanelPresenceMap = {}
    Object.entries(this.nodePanelPresence).forEach(([nodeId, viewers]) => {
      snapshot[nodeId] = { ...viewers }
    })
    return snapshot
  }

  private applyNodePanelPresenceUpdate(update: NodePanelPresenceEventData): void {
    const { nodeId, action, clientId, user, timestamp } = update

    if (action === 'open') {
      // ensure a client only appears on a single node at a time
      Object.entries(this.nodePanelPresence).forEach(([id, viewers]) => {
        if (viewers[clientId]) {
          delete viewers[clientId]
          if (Object.keys(viewers).length === 0) delete this.nodePanelPresence[id]
        }
      })

      if (!this.nodePanelPresence[nodeId]) this.nodePanelPresence[nodeId] = {}

      this.nodePanelPresence[nodeId][clientId] = {
        ...user,
        clientId,
        timestamp: timestamp || Date.now(),
      }
    } else {
      const viewers = this.nodePanelPresence[nodeId]
      if (viewers) {
        delete viewers[clientId]
        if (Object.keys(viewers).length === 0) delete this.nodePanelPresence[nodeId]
      }
    }

    this.eventEmitter.emit('nodePanelPresence', this.getNodePanelPresenceSnapshot())
  }

  private cleanupNodePanelPresence(activeClientIds: Set<string>): void {
    let hasChanges = false

    Object.entries(this.nodePanelPresence).forEach(([nodeId, viewers]) => {
      Object.keys(viewers).forEach((clientId) => {
        const clientActive = activeClientIds.has(clientId)

        if (!clientActive) {
          delete viewers[clientId]
          hasChanges = true
        }
      })

      if (Object.keys(viewers).length === 0) delete this.nodePanelPresence[nodeId]
    })

    if (hasChanges) this.eventEmitter.emit('nodePanelPresence', this.getNodePanelPresenceSnapshot())
  }

  setNodes = (
    oldNodes: Node[],
    newNodes: Node[],
    options: GraphMutationOptions | string = {},
  ): void => {
    if (!this.doc || !this.canWriteGraph()) return

    const origin = typeof options === 'string' ? 'user' : (options.origin ?? 'user')
    this.syncNodes(graphNodes(oldNodes), graphNodes(newNodes))
    this.doc.commit({ origin })
    this.emitUndoRedoStateChange()
  }

  setEdges = (
    oldEdges: Edge[],
    newEdges: Edge[],
    { origin = 'user' }: GraphMutationOptions = {},
  ): void => {
    if (!this.doc || !this.canWriteGraph()) return

    this.syncEdges(oldEdges, newEdges)
    this.doc.commit({ origin })
    this.emitUndoRedoStateChange()
  }

  setGraph = (
    nodes: Node[],
    edges: Edge[],
    { origin = 'user' }: GraphMutationOptions = {},
  ): void => {
    if (!this.doc || !this.canWriteGraph()) return

    const state = this.reactFlowStore?.getState()
    const current = state
      ? { nodes: state.getNodes(), edges: state.getEdges() }
      : projectValidGraph(this.getNodes(), this.getEdges())
    this.syncNodes(
      graphNodes(current.nodes).map(sanitizeNodeForBroadcast),
      graphNodes(nodes).map(sanitizeNodeForBroadcast),
    )
    this.syncEdges(current.edges.map(sanitizeEdgeForBroadcast), edges.map(sanitizeEdgeForBroadcast))
    this.doc.commit({ origin })
    this.emitUndoRedoStateChange()
  }

  private canWriteGraph(): boolean {
    return !this.isUndoRedoInProgress && this.hasJoinedRoom && this.canApplyLocalGraphMutation()
  }

  destroy = (): void => {
    this.disconnect()
  }

  private async loadCrdtRuntime(): Promise<CrdtRuntime> {
    const { crdtRuntime } = await import('./crdt-runtime')
    return crdtRuntime
  }

  private async ensureCrdtRuntime(): Promise<void> {
    if (this.crdtRuntime) return

    const runtimePromise = this.crdtRuntimePromise ?? this.loadCrdtRuntime()
    this.crdtRuntimePromise = runtimePromise

    try {
      this.crdtRuntime = await runtimePromise
    } catch (error) {
      if (this.crdtRuntimePromise === runtimePromise) this.crdtRuntimePromise = null
      throw error
    }
  }

  private getCrdtRuntime(): CrdtRuntime {
    if (!this.crdtRuntime) throw new Error('CRDT runtime not initialized')
    return this.crdtRuntime
  }

  private releaseCrdt(): void {
    this.crdtGeneration += 1
    this.cancelGraphProjection()
    this.provider?.destroy()
    this.endUndoGroup()
    this.undoManager?.free()
    this.provider = null
    this.doc = null
    this.nodesMap = null
    this.edgesMap = null
    this.undoManager = null
    this.hasCanonicalDoc = false
    this.emitUndoRedoStateChange()
  }

  private initializeCrdt(
    socket: Socket,
    epoch?: number,
    snapshot?: Uint8Array,
    log?: LocalCrdtLog,
  ): Uint8Array | undefined {
    const { CRDTProvider, LoroDoc, UndoManager } = this.getCrdtRuntime()
    const doc = new LoroDoc()
    if (snapshot) doc.import(new Uint8Array(snapshot))
    const snapshotVersion = snapshot ? doc.oplogVersion().encode() : undefined
    this.releaseCrdt()
    this.doc = doc
    this.nodesMap = doc.getMap('nodes') as LoroMap<Record<string, Value>>
    this.edgesMap = doc.getMap('edges') as LoroMap<Record<string, Value>>
    this.hasCanonicalDoc = epoch !== undefined
    if (epoch !== undefined) this.epoch = epoch
    if (!this.hasCanonicalDoc && this.bootstrap) {
      this.syncNodes([], graphNodes(this.bootstrap.nodes).map(sanitizeNodeForBroadcast))
      this.syncEdges([], this.bootstrap.edges.map(sanitizeEdgeForBroadcast))
      doc.commit({ origin: 'sys:seed' })
    }

    this.undoManager = new UndoManager(doc, {
      maxUndoSteps: 100,
      mergeInterval: 0,
      excludeOriginPrefixes: ['sys:'],
      onPush: () => {
        const selectedNode = this.reactFlowStore
          ?.getState()
          .getNodes()
          .find((node) => node.data?.selected)
        return { value: selectedNode?.id ?? null, cursors: [] }
      },
      onPop: (_isUndo, { value }) => {
        this.pendingSelectionAfterHistory = typeof value === 'string' ? value : null
      },
    })

    this.provider = new CRDTProvider(
      socket,
      doc,
      (status) => {
        if (this.socket !== socket) return
        if (status === 409) this.joinWorkflow(socket, true)
        else if (status === undefined) this.joinWorkflow(socket)
        else this.handleFailure(status)
      },
      this.docKey && epoch !== undefined
        ? {
            storage: this.storage,
            docKey: this.docKey,
            sourceTabId: this.sourceTabId,
            epoch,
            onUnavailable: this.markPersistenceUnavailable,
            unavailable: this.localPersistenceUnavailable,
          }
        : undefined,
    )
    this.setupSubscriptions()
    if (log) this.provider.mergeLocalLog(log)
    this.emitUndoRedoStateChange()
    return snapshotVersion
  }

  async connect(
    appId: string,
    reactFlowStore?: ReactFlowStore,
    workflowStore?: WorkflowStore,
    bootstrap?: DraftBootstrap,
    docKey?: string,
  ): Promise<string> {
    const connectionId = Math.random().toString(36).substring(2, 11)
    if (this.targetAppId !== appId || this.targetDocKey !== docKey) {
      this.targetAppId = appId
      this.targetDocKey = docKey
      this.connectGeneration += 1
    }
    const connectGeneration = this.connectGeneration

    if (!this.crdtRuntime) await this.ensureCrdtRuntime()

    if (connectGeneration !== this.connectGeneration || this.targetAppId !== appId)
      return connectionId

    if (this.currentAppId === appId && this.docKey === docKey) {
      this.activeConnections.add(connectionId)
      return connectionId
    }

    if (this.currentAppId) this.forceDisconnect(true)

    this.activeConnections.add(connectionId)
    this.currentAppId = appId
    this.reactFlowStore = reactFlowStore ?? null
    this.workflowStore = workflowStore
    workflowStore?.setState({ localDraftFallbackActive: false })
    this.bootstrap =
      bootstrap ??
      (reactFlowStore
        ? {
            nodes: reactFlowStore.getState().getNodes(),
            edges: reactFlowStore.getState().getEdges(),
          }
        : undefined)
    this.epoch = bootstrap?.epoch ?? undefined

    this.unsubscribeWorkflowStore = workflowStore?.subscribe((state, previous) => {
      const mode = selectCanvasSyncMode(state)
      const previousMode = selectCanvasSyncMode(previous)
      if (mode === previousMode) return
      if (previousMode === 'frozen-preview') this.refreshGraphSynchronously(false)
      this.emitGraphReadyState()
    })

    this.docKey = docKey
    let log: LocalCrdtLog | undefined
    if (docKey) {
      if (this.storage.isStopped) {
        this.handleFailure('session_changed', false)
        return connectionId
      }
      this.unwatchLocalDoc = this.storage.watchDoc(docKey, (status) =>
        this.handleFailure(status ?? 'session_changed', false),
      )
      log = await this.readLocalLog(docKey)
      if (
        connectGeneration !== this.connectGeneration ||
        this.currentAppId !== appId ||
        this.docKey !== docKey ||
        this.joinFailure
      )
        return connectionId
    }

    const socket = webSocketClient.connect(appId)
    this.socket = socket
    this.setupSocketEventListeners(socket)
    const epoch =
      log?.updates.find((entry) => entry.origin === 'local' && !entry.acknowledged)?.epoch ??
      log?.checkpoint?.epoch
    try {
      this.initializeCrdt(socket, epoch, undefined, log)
    } catch (error) {
      console.error('Error loading cached workflow graph:', error)
      this.initializeCrdt(socket)
      this.markPersistenceUnavailable()
    }
    this.emitGraphReadyState()
    if (socket.connected) this.joinWorkflow(socket, false, false)

    return connectionId
  }

  disconnect = (connectionId?: string): void => {
    if (connectionId && !this.activeConnections.delete(connectionId)) return
    if (!connectionId || this.activeConnections.size === 0) this.forceDisconnect()
  }

  private resetTransportState(reason?: string): void {
    this.joinAttempt += 1
    clearTimeout(this.joinRetry)
    this.pendingGraphSync = undefined
    this.joinAcknowledged = false
    this.graphSynchronized = false
    this.pendingGraphUpdates = []
    this.provider?.pause()
    this.endUndoGroup()
    this.cursors = {}
    this.onlineUsers = []
    this.nodePanelPresence = {}
    this.eventEmitter.emit('stateChange', {
      isConnected: false,
      isOffline: this.isOffline(),
      disconnectReason: reason,
    })
    this.eventEmitter.emit('onlineUsers', [])
    this.eventEmitter.emit('cursors', {})
    this.eventEmitter.emit('nodePanelPresence', {})
    this.emitGraphReadyState()
  }

  private closeSocket(): void {
    if (!this.socket || !this.currentAppId) return
    this.socket = null
    webSocketClient.disconnect(this.currentAppId)
    this.resetTransportState()
  }

  private forceDisconnect(preserveConnectIntent = false): void {
    if (!preserveConnectIntent) {
      this.targetAppId = null
      this.targetDocKey = undefined
      this.connectGeneration += 1
    }
    this.closeSocket()
    this.unwatchLocalDoc?.()
    this.unwatchLocalDoc = undefined
    this.docKey = undefined
    this.localPersistenceUnavailable = false
    this.setEpochConflict(null)
    this.pendingEpochReset = undefined
    this.queuedReset = undefined
    this.queuedSaved = undefined
    this.waitingForSnapshot = false
    this.resolvingEpoch = undefined
    this.eventEmitter.emit('stateChange', { isOffline: false, localPersistenceUnavailable: false })
    this.unsubscribeWorkflowStore?.()
    this.unsubscribeWorkflowStore = undefined
    this.workflowStore = undefined
    this.reactFlowStore = null
    this.currentAppId = null
    this.epoch = undefined
    this.lastSavedSeq = -1
    this.bootstrap = undefined
    this.agentProjection.clear()
    this.pendingEnvironmentSaves.clear()
    this.localDraftFallbackActive = false
    this.hasJoinedRoom = false
    this.joinFailure = null
    this.activeConnections.clear()
    this.releaseCrdt()
    this.eventEmitter.emit('joinFailure', null)
    this.emitGraphReadyState()
  }

  isConnected(): boolean {
    return (
      !this.joinFailure &&
      !this.pendingEpochReset &&
      this.joinAcknowledged &&
      this.graphSynchronized &&
      this.socket?.connected === true
    )
  }

  private isOffline(): boolean {
    return this.hasJoinedRoom && !this.joinFailure && !this.isConnected()
  }

  hasActiveDraftSession(appId: string): boolean {
    return (
      this.currentAppId === appId &&
      this.hasJoinedRoom &&
      this.hasCanonicalDoc &&
      !this.localDraftFallbackActive
    )
  }

  usesServerDraft(appId: string): boolean {
    return this.currentAppId === appId && !this.localDraftFallbackActive
  }

  resyncDraftIfEpochChanged(appId: string, epoch: number | null | undefined): void {
    const socket = this.socket
    if (
      this.currentAppId === appId &&
      epoch != null &&
      this.epoch !== undefined &&
      epoch > this.epoch &&
      socket?.connected &&
      !this.pendingEpochReset &&
      this.joinAcknowledged
    )
      this.joinWorkflow(socket, true)
  }

  updateEpochConflictRevision(
    appId: string,
    epoch: number | null | undefined,
    hash: string,
    updatedAt: number,
  ): void {
    const conflict = this.epochConflict
    if (this.currentAppId === appId && conflict && conflict.epoch === epoch)
      this.setEpochConflict({ ...conflict, hash, updatedAt })
  }

  isDraftAccessBlocked(appId: string): boolean {
    return this.currentAppId === appId && isAccessFailure(this.joinFailure)
  }

  trackEnvironmentSave(operation: Promise<void>): void {
    this.pendingEnvironmentSaves.add(operation)
    const settled = () => this.pendingEnvironmentSaves.delete(operation)
    void operation.then(settled, settled)
  }

  async waitForPendingAcks(appId = this.currentAppId): Promise<void> {
    const provider = this.provider
    if (!provider || this.currentAppId !== appId || !this.isConnected())
      throw new Error(
        this.isOffline()
          ? 'Workflow collaboration is offline or resynchronizing.'
          : 'Workflow collaboration is not ready.',
      )
    await provider.waitForPendingAcks()
    if (this.provider !== provider || !this.isConnected())
      throw new Error('Workflow collaboration changed while saving.')
  }

  async waitForDraftWrites(appId: string): Promise<void> {
    if (!this.isConnected()) return this.waitForPendingAcks(appId)
    const doc = this.doc
    do {
      if (this.pendingEnvironmentSaves.size > 0 && this.currentAppId === appId)
        await Promise.all(this.pendingEnvironmentSaves)
      if (this.doc !== doc) throw new Error('Workflow collaboration changed while saving.')
      await this.waitForPendingAcks(appId)
    } while (this.pendingEnvironmentSaves.size > 0)
  }

  async getOnlineUserAvatars(appId: string): Promise<Record<string, string>> {
    const socket = this.socket
    if (this.currentAppId !== appId || !this.isConnected() || !socket) return {}

    const sid = socket.id
    const avatars = (await socket.timeout(5000).emitWithAck('get_online_user_avatars')) as Record<
      string,
      string
    >
    return this.socket === socket && socket.id === sid ? avatars : {}
  }

  canUseLocalDraftFallback(): boolean {
    return this.localDraftFallbackActive
  }

  getNodes(): Node[] {
    const nodesMap = this.nodesMap
    if (!nodesMap || (this.hasCanonicalDoc && !this.hasJoinedRoom)) return []

    const { LoroMap } = this.getCrdtRuntime()
    return nodesMap.keys().map((id) => {
      const value = nodesMap.get(id)
      const node = (value instanceof LoroMap ? value.toJSON() : value) as Node
      return { ...node, data: node.data || {} }
    })
  }

  getEdges(): Edge[] {
    return this.edgesMap && (!this.hasCanonicalDoc || this.hasJoinedRoom)
      ? (Array.from(this.edgesMap.values()) as Edge[])
      : []
  }

  private getCanvasSyncMode() {
    return this.workflowStore ? selectCanvasSyncMode(this.workflowStore.getState()) : 'live-edit'
  }

  isGraphReady(): boolean {
    return (
      this.localDraftFallbackActive ||
      (this.hasJoinedRoom && this.hasCanonicalDoc && !this.joinFailure)
    )
  }

  canApplyLocalGraphMutation(): boolean {
    return (
      this.getCanvasSyncMode() === 'live-edit' &&
      !this.pendingEpochReset &&
      !this.waitingForSnapshot &&
      (!this.currentAppId || this.isGraphReady())
    )
  }

  private handleUnavailable(socket: Socket): void {
    if (this.socket !== socket) return

    if (!this.hasJoinedRoom && isDefaultSocketUrl()) {
      this.waitingForSnapshot = false
      this.localDraftFallbackActive = true
      this.localPersistenceUnavailable = false
      this.eventEmitter.emit('stateChange', { localPersistenceUnavailable: false })
      this.workflowStore?.setState({ localDraftFallbackActive: true })
      this.closeSocket()
      this.releaseCrdt()
    } else {
      this.handleFailure(503)
    }
  }

  private emitGraphReadyState(): void {
    this.eventEmitter.emit('graphReadyChange', this.canApplyLocalGraphMutation())
  }

  onGraphReadyChange(callback: (isReady: boolean) => void): () => void {
    const unsubscribe = this.eventEmitter.on('graphReadyChange', callback)
    callback(this.canApplyLocalGraphMutation())
    return unsubscribe
  }

  onDraftSaved(callback: (saved: DraftSaved) => void): () => void {
    return this.eventEmitter.on('draftSaved', callback)
  }

  emitVarsAndFeaturesUpdate(): void {
    this.sendCollaborationEvent({
      type: 'vars_and_features_update',
      data: {},
      timestamp: Date.now(),
    })
  }

  emitCursorMove(position: CursorPosition): void {
    const socket = this.socket
    if (!socket) return

    this.sendCollaborationEvent({
      type: 'mouse_move',
      userId: socket.id,
      data: { x: position.x, y: position.y },
      timestamp: Date.now(),
    })
  }

  emitWorkflowUpdate(appId: string): void {
    if (this.currentAppId !== appId) return

    this.sendCollaborationEvent({
      type: 'workflow_update',
      data: { appId, timestamp: Date.now() },
      timestamp: Date.now(),
    })
  }

  emitNodePanelPresence(nodeId: string, isOpen: boolean, user: NodePanelPresenceUser): void {
    const socket = this.socket
    if (!this.isConnected() || !socket?.id || !nodeId || !user?.userId) return

    const payload: NodePanelPresenceEventData = {
      nodeId,
      action: isOpen ? 'open' : 'close',
      user,
      clientId: socket.id,
      timestamp: Date.now(),
    }

    this.sendCollaborationEvent({
      type: 'node_panel_presence',
      data: payload,
      timestamp: payload.timestamp,
    })

    this.applyNodePanelPresenceUpdate(payload)
  }

  onGraphImport(callback: (payload: { nodes: Node[]; edges: Edge[] }) => void): () => void {
    return this.eventEmitter.on('graphImport', callback)
  }

  onStateChange(callback: (state: Partial<CollaborationState>) => void): () => void {
    const unsubscribe = this.eventEmitter.on('stateChange', callback)
    callback({
      isConnected: this.isConnected(),
      isOffline: this.isOffline(),
      localPersistenceUnavailable: this.localPersistenceUnavailable,
      epochConflict: this.epochConflict,
    })
    return unsubscribe
  }

  onCursorUpdate(callback: (cursors: Record<string, CursorPosition>) => void): () => void {
    const unsubscribe = this.eventEmitter.on('cursors', callback)
    callback({ ...this.cursors })
    return unsubscribe
  }

  onOnlineUsersUpdate(callback: (users: OnlineUser[]) => void): () => void {
    const unsubscribe = this.eventEmitter.on('onlineUsers', callback)
    callback(this.onlineUsers)
    return unsubscribe
  }

  onWorkflowUpdate(
    callback: (update: { appId: string; timestamp: number }) => void | Promise<void>,
  ): () => void {
    return this.eventEmitter.on('workflowUpdate', callback)
  }

  onVarsAndFeaturesUpdate(
    callback: (update: CollaborationUpdate) => void | Promise<void>,
  ): () => void {
    return this.eventEmitter.on('varsAndFeaturesUpdate', callback)
  }

  onAppPublishUpdate(callback: (update: CollaborationUpdate) => void): () => void {
    return this.eventEmitter.on('appPublishUpdate', callback)
  }

  onAppMetaUpdate(callback: (update: CollaborationUpdate) => void): () => void {
    return this.eventEmitter.on('appMetaUpdate', callback)
  }

  onNodePanelPresenceUpdate(callback: (presence: NodePanelPresenceMap) => void): () => void {
    const off = this.eventEmitter.on('nodePanelPresence', callback)
    callback(this.getNodePanelPresenceSnapshot())
    return off
  }

  onCommentsUpdate(callback: (update: { appId: string; timestamp: number }) => void): () => void {
    return this.eventEmitter.on('commentsUpdate', callback)
  }

  emitCommentsUpdate(appId: string): void {
    if (this.currentAppId !== appId) return

    this.sendCollaborationEvent({
      type: 'comments_update',
      data: { appId, timestamp: Date.now() },
      timestamp: Date.now(),
    })
  }

  emitHistoryAction(action: 'undo' | 'redo' | 'jump'): void {
    this.sendCollaborationEvent({
      type: 'workflow_history_action',
      data: { action },
      timestamp: Date.now(),
    })
  }

  getUndoRedoState = (): HistoryState => this.historyState

  onUndoRedoStateChange = (callback: (state: UndoRedoState) => void): (() => void) => {
    return this.historyEvents.on('undoRedoStateChange', callback)
  }

  private emitUndoRedoStateChange(): void {
    const appId = this.localDraftFallbackActive ? null : this.currentAppId
    const canUndo = this.canUndo()
    const canRedo = this.canRedo()
    const previous = this.historyState
    if (previous.appId !== appId || previous.canUndo !== canUndo || previous.canRedo !== canRedo)
      this.historyState = { appId, canUndo, canRedo }

    this.historyEvents.emit('undoRedoStateChange', { canUndo, canRedo })
  }

  onHistoryAction(
    callback: (payload: { action: 'undo' | 'redo' | 'jump'; userId?: string }) => void,
  ): () => void {
    return this.eventEmitter.on('historyAction', callback)
  }

  emitRestoreIntent(data: RestoreIntentData): void {
    this.sendCollaborationEvent({
      type: 'workflow_restore_intent',
      data,
      timestamp: Date.now(),
    })
  }

  emitRestoreComplete(data: RestoreCompleteData): void {
    this.sendCollaborationEvent({
      type: 'workflow_restore_complete',
      data,
      timestamp: Date.now(),
    })
  }

  onRestoreIntent(callback: (data: RestoreIntentData) => void): () => void {
    return this.eventEmitter.on('restoreIntent', callback)
  }

  onRestoreComplete(callback: (data: RestoreCompleteData) => void): () => void {
    return this.eventEmitter.on('restoreComplete', callback)
  }

  undo(): boolean {
    return this.applyHistory('undo')
  }

  redo(): boolean {
    return this.applyHistory('redo')
  }

  private applyHistory(action: 'undo' | 'redo'): boolean {
    if (this.isUndoRedoInProgress) return false

    try {
      const manager = this.undoManager
      if (!manager || !this.canWriteGraph()) return false

      this.endUndoGroup()
      this.isUndoRedoInProgress = true
      const canApply = action === 'undo' ? () => manager.canUndo() : () => manager.canRedo()
      while (canApply()) {
        this.pendingSelectionAfterHistory = null
        if (manager[action]()) {
          this.applyProjectedGraph(this.pendingSelectionAfterHistory)
          return true
        }
      }
      return false
    } finally {
      this.pendingSelectionAfterHistory = null
      this.isUndoRedoInProgress = false
      this.emitUndoRedoStateChange()
    }
  }

  canUndo(): boolean {
    if (!this.undoManager) return false
    return this.undoManager.canUndo()
  }

  canRedo(): boolean {
    if (!this.undoManager) return false
    return this.undoManager.canRedo()
  }

  clearUndoStack(): void {
    this.endUndoGroup()
    this.undoManager?.clear()
    this.emitUndoRedoStateChange()
  }

  startUndoGroup(): (() => void) | undefined {
    if (!this.undoManager || this.undoGroup || !this.canWriteGraph()) return

    this.undoManager.groupStart()
    const end = () => {
      if (this.undoGroup === end) this.endUndoGroup()
    }
    this.undoGroup = end
    return end
  }

  endUndoGroup(): void {
    if (!this.undoGroup) return

    this.undoGroup = undefined
    this.undoManager?.groupEnd()
  }

  private syncNodes(oldNodes: Node[], newNodes: Node[]): void {
    if (!this.nodesMap || !this.doc) return

    const oldNodesMap = new Map(oldNodes.map((node) => [node.id, node]))
    const newNodesMap = new Map(newNodes.map((node) => [node.id, node]))

    oldNodes.forEach((oldNode) => {
      if (!newNodesMap.has(oldNode.id)) {
        this.nodesMap?.delete(oldNode.id)
      }
    })

    newNodes.forEach((newNode) => {
      const oldNode = oldNodesMap.get(newNode.id)
      if (oldNode && oldNode === newNode) return
      if (oldNode && isEqual(oldNode, newNode)) return

      const nodeContainer = this.getNodeContainer(newNode.id)
      this.populateNodeContainer(nodeContainer, newNode)
    })
  }

  private syncEdges(oldEdges: Edge[], newEdges: Edge[]): void {
    if (!this.edgesMap) return

    const oldEdgesMap = new Map(oldEdges.map((edge) => [edge.id, edge]))
    const newEdgesMap = new Map(newEdges.map((edge) => [edge.id, edge]))

    oldEdges.forEach((oldEdge) => {
      if (!newEdgesMap.has(oldEdge.id)) {
        this.edgesMap?.delete(oldEdge.id)
      }
    })

    newEdges.forEach((newEdge) => {
      const oldEdge = oldEdgesMap.get(newEdge.id)
      if (!oldEdge || !isEqual(oldEdge, newEdge)) {
        const clonedEdge = toLoroRecord(newEdge)
        this.edgesMap?.set(newEdge.id, clonedEdge)
      }
    })
  }

  private setupSubscriptions(): void {
    const appId = this.currentAppId
    const generation = this.crdtGeneration
    this.doc?.subscribe(({ by }) => {
      if (
        by !== 'import' ||
        this.currentAppId !== appId ||
        generation !== this.crdtGeneration ||
        !this.hasCanonicalDoc ||
        !this.hasJoinedRoom ||
        this.joinFailure ||
        this.getCanvasSyncMode() === 'frozen-preview' ||
        this.projectionFrame !== undefined
      )
        return

      this.projectionFrame = requestAnimationFrame(() => {
        if (this.currentAppId !== appId || generation !== this.crdtGeneration) return
        this.projectionFrame = undefined
        if (this.getCanvasSyncMode() !== 'frozen-preview') this.refreshGraphSynchronously()
      })
    })
  }

  private cancelGraphProjection(): void {
    if (this.projectionFrame === undefined) return
    cancelAnimationFrame(this.projectionFrame)
    this.projectionFrame = undefined
  }

  refreshGraphSynchronously(preserveLocalNodeState = true): void {
    this.cancelGraphProjection()
    this.applyProjectedGraph(null, preserveLocalNodeState)
  }

  private applyProjectedGraph(
    selectedNodeId: string | null = null,
    preserveLocalNodeState = true,
  ): void {
    if (
      !this.hasCanonicalDoc ||
      !this.hasJoinedRoom ||
      this.getCanvasSyncMode() === 'frozen-preview'
    )
      return

    const graph = projectValidGraph(
      this.mergeLocalNodeState(this.getNodes(), preserveLocalNodeState),
      this.getEdges(),
    )
    if (selectedNodeId && graph.nodes.some((node) => node.id === selectedNodeId)) {
      graph.nodes = graph.nodes.map((node) => ({
        ...node,
        data: { ...node.data, selected: node.id === selectedNodeId },
      }))
    }

    const canvas = this.reactFlowStore?.prepareGraph?.(graph) ?? graph
    const state = this.reactFlowStore?.getState()
    if (state) {
      if (!isEqual(state.getNodes(), canvas.nodes)) state.setNodes(canvas.nodes)
      if (!isEqual(state.getEdges(), canvas.edges)) state.setEdges(canvas.edges)
    }
    this.eventEmitter.emit('graphImport', canvas)
  }

  private mergeLocalNodeState(nodes: Node[], preserveLocalNodeState: boolean): Node[] {
    const localNodes = preserveLocalNodeState
      ? (this.reactFlowStore?.getState().getNodes() ?? [])
      : []
    const localNodesMap = new Map(localNodes.map((node) => [node.id, node]))
    return nodes.map((node) => {
      const localNode = localNodesMap.get(node.id)
      const agent = this.agentProjection.get(node.id)
      if (!localNode && !agent) return node

      const data = { ...node.data }
      const dataRecord: Record<string, unknown> = data
      if (agent && isAgentNode(node)) {
        const baseline: Record<string, unknown> = agent.baseline
        for (const [key, value] of Object.entries(agent.projected)) {
          if (isEqual(dataRecord[key], baseline[key])) dataRecord[key] = value
        }
      }
      if (localNode) {
        for (const [key, value] of getLocalNodeDataEntries(data, localNode.data)) {
          if (key === 'selected' || !(key in dataRecord)) dataRecord[key] = value
        }
        if (!Object.hasOwn(dataRecord, 'selected') && localNode.selected !== undefined)
          data.selected = localNode.selected
      }
      return { ...node, data }
    })
  }

  downloadGraphImportLog(): void {
    if (!this.currentAppId || isAccessFailure(this.joinFailure)) return

    const payload = {
      appId: this.currentAppId,
      epoch: this.epoch,
      lastAckedSeq: this.provider?.getLastAckedSeq(),
      lastSavedSeq: this.lastSavedSeq,
      connected: this.isConnected(),
      canvasSyncMode: this.getCanvasSyncMode(),
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'workflow-graph-sync.json'
    link.click()
    URL.revokeObjectURL(url)
  }

  private preserveBootstrapAgentProjection(sync: GraphSync): void {
    const bootstrap = this.bootstrap
    this.bootstrap = undefined
    if (bootstrap?.epoch !== sync.epoch || !bootstrap.version) return

    const { VersionVector } = this.getCrdtRuntime()
    const httpVersion = VersionVector.decode(
      Uint8Array.from(atob(bootstrap.version), (char) => char.charCodeAt(0)),
    )
    const serverVersion = VersionVector.decode(new Uint8Array(sync.serverVersion))
    if (httpVersion.compare(serverVersion) !== 0) return

    const savedNodes = new Map(bootstrap.nodes.filter(isAgentNode).map((node) => [node.id, node]))
    for (const node of this.getNodes()) {
      const saved = savedNodes.get(node.id)
      if (!saved) continue
      const baseline: Record<string, unknown> = node.data
      const projected = Object.fromEntries(
        Object.entries(saved.data).filter(
          ([key, value]) =>
            key !== 'selected' && !key.startsWith('_') && !isEqual(baseline[key], value),
        ),
      )
      if (Object.keys(projected).length > 0)
        this.agentProjection.set(node.id, { baseline: node.data, projected })
    }
  }

  private handleGraphSync(socket: Socket, sync: GraphSync): void {
    if (!this.doc) return

    const queued = this.queuedReset
    if (queued && queued.epoch > sync.epoch) {
      this.queuedReset = undefined
      this.startEpochReset(socket, { ...queued, saved: { ...queued, seq: 0 } })
      return
    }
    if (sync.snapshot) {
      this.startEpochReset(socket, { epoch: sync.epoch, snapshot: sync.snapshot, sync })
      return
    }
    if (sync.resetRequired || !this.hasCanonicalDoc || this.epoch !== sync.epoch) {
      this.joinWorkflow(socket, true)
      return
    }
    if (this.pendingEpochReset) {
      if (this.pendingEpochReset.epoch > sync.epoch) {
        this.joinWorkflow(socket, true)
        return
      }
      this.pendingEpochReset = undefined
      this.conflictWalId = undefined
      this.setEpochConflict(null)
    }
    if (sync.serverDelta?.byteLength)
      this.provider?.importGraphUpdate({
        epoch: sync.epoch,
        seq: sync.seq,
        delta: sync.serverDelta,
      })
    this.finishGraphSync(sync)
    this.applyQueuedSaved()
    this.drainQueuedReset(socket)
  }

  private finishGraphSync(sync?: GraphSync, snapshotVersion?: Uint8Array): void {
    const epoch = this.epoch
    if (epoch === undefined) return

    const rejoined = this.hasJoinedRoom
    this.hasJoinedRoom = true
    this.graphSynchronized = true
    this.waitingForSnapshot = false
    if (sync) this.preserveBootstrapAgentProjection(sync)
    this.provider?.resetCursor(epoch, sync?.serverVersion ?? snapshotVersion, sync?.seq)
    for (const update of this.pendingGraphUpdates) this.provider?.importGraphUpdate(update)
    this.pendingGraphUpdates = this.pendingGraphUpdates.filter((update) => update.epoch > epoch)
    this.refreshGraphSynchronously()
    this.emitGraphReadyState()
    this.eventEmitter.emit('stateChange', { isConnected: this.isConnected(), isOffline: false })
    if (rejoined && sync)
      this.eventEmitter.emit('workflowUpdate', { appId: this.currentAppId, timestamp: Date.now() })
  }

  private handleGraphReset(socket: Socket, reset: GraphReset): void {
    if (this.epoch !== undefined && this.hasCanonicalDoc && reset.epoch <= this.epoch) return
    if (!this.joinAcknowledged || !this.hasJoinedRoom || this.resolvingEpoch) {
      if (!this.queuedReset || reset.epoch > this.queuedReset.epoch) this.queuedReset = reset
      return
    }

    if (!this.pendingEpochReset || reset.epoch > this.pendingEpochReset.epoch)
      this.startEpochReset(socket, { ...reset, saved: { ...reset, seq: 0 } })
  }

  private startEpochReset(socket: Socket, reset: EpochReset): void {
    this.pendingEpochReset = reset
    this.provider?.pause()
    this.emitGraphReadyState()
    if (this.docKey) {
      void this.replaceEpoch(socket, reset, false)
      return
    }
    if (this.provider?.hasVolatileLocalEdits()) {
      this.showEpochConflict(reset)
      return
    }
    this.installEpoch(socket, reset)
  }

  private async replaceEpoch(socket: Socket, reset: EpochReset, discard: boolean): Promise<void> {
    this.resolvingEpoch = reset
    const attempt = this.joinAttempt
    const isCurrent = () =>
      this.socket === socket && this.joinAttempt === attempt && this.pendingEpochReset === reset
    try {
      await this.provider?.flushLocalWrites()
      if (!isCurrent()) return

      const volatile = !discard && this.provider?.hasVolatileLocalEdits() === true
      const docKey = this.docKey
      let log: LocalCrdtLog | undefined
      if (docKey) {
        const previousEpoch = this.hasCanonicalDoc ? this.epoch : undefined
        try {
          const result = await this.storage.replaceSnapshot(
            {
              docKey,
              epoch: reset.epoch,
              snapshot: new Uint8Array(reset.snapshot),
              updatedAt: Date.now(),
            },
            previousEpoch,
            discard ? this.conflictWalId : undefined,
            volatile,
          )
          if (!isCurrent()) return
          if (volatile || result.conflicts.length) {
            const sameEpoch = result.conflicts.filter((entry) => entry.epoch === previousEpoch)
            const conflictEpoch = volatile
              ? previousEpoch
              : (sameEpoch[0]?.epoch ?? result.conflicts[0]?.epoch)
            if (conflictEpoch !== previousEpoch)
              this.initializeCrdt(socket, conflictEpoch, undefined, result)
            else this.provider?.mergeLocalLog(result)
            const reviewedWalId = result.conflicts
              .filter((entry) => entry.epoch === conflictEpoch)
              .at(-1)?.id
            this.showEpochConflict(reset, reviewedWalId)
            return
          }
          if (result.checkpoint && result.checkpoint.epoch > reset.epoch) {
            this.joinWorkflow(socket, true)
            return
          }
          log = result
        } catch {
          if (!isCurrent()) return
          this.markPersistenceUnavailable()
          if (!discard && this.provider?.hasPendingLocalEdits()) {
            this.showEpochConflict(reset)
            return
          }
        }
      }
      if (volatile) this.showEpochConflict(reset)
      else this.installEpoch(socket, reset, log)
    } catch (error) {
      if (isCurrent()) this.handleSyncError(error)
    } finally {
      if (this.resolvingEpoch === reset) {
        this.resolvingEpoch = undefined
        if (this.socket === socket) this.drainQueuedReset(socket)
      }
    }
  }

  private showEpochConflict(reset: EpochReset, walId?: number): void {
    this.hasJoinedRoom = true
    const graph = projectValidGraph(this.getNodes(), this.getEdges())
    const bootstrap = this.bootstrap?.epoch === reset.epoch ? this.bootstrap : undefined
    const previous = this.epochConflict?.epoch === reset.epoch ? this.epochConflict : undefined
    this.conflictWalId = walId
    this.setEpochConflict({
      epoch: reset.epoch,
      snapshot: new Uint8Array(reset.snapshot),
      hash: reset.saved?.hash ?? previous?.hash ?? bootstrap?.hash ?? '',
      updatedAt: reset.saved?.updatedAt ?? previous?.updatedAt ?? bootstrap?.updatedAt ?? 0,
      localNodes: graph.nodes,
      localEdges: graph.edges,
    })
    this.refreshGraphSynchronously()
    this.emitGraphReadyState()
    this.eventEmitter.emit('stateChange', { isConnected: false, isOffline: false })
    if (reset.sync && !previous?.hash && !bootstrap?.hash)
      this.eventEmitter.emit('workflowUpdate', { appId: this.currentAppId, timestamp: Date.now() })
  }

  private installEpoch(socket: Socket, reset: EpochReset, log?: LocalCrdtLog): void {
    const snapshotVersion = this.initializeCrdt(socket, reset.epoch, reset.snapshot, log)
    this.lastSavedSeq = -1
    this.agentProjection.clear()
    this.pendingEpochReset = undefined
    this.conflictWalId = undefined
    this.setEpochConflict(null)
    if (!reset.sync) this.bootstrap = undefined
    this.finishGraphSync(reset.sync, snapshotVersion)
    if (reset.saved) this.handleDraftSaved(reset.saved)
    this.applyQueuedSaved()
    if (!this.resolvingEpoch) this.drainQueuedReset(socket)
  }

  private applyQueuedSaved(): void {
    const saved = this.queuedSaved
    if (saved && this.epoch !== undefined && saved.epoch <= this.epoch) {
      this.queuedSaved = undefined
      this.handleDraftSaved(saved)
    }
  }

  private drainQueuedReset(socket: Socket): void {
    const queued = this.queuedReset
    if (!queued) return
    this.queuedReset = undefined
    this.handleGraphReset(socket, queued)
  }

  private handleDraftSaved(saved: DraftSaved): void {
    if (saved.epoch !== this.epoch || saved.seq <= this.lastSavedSeq) return

    this.lastSavedSeq = saved.seq
    this.eventEmitter.emit('draftSaved', saved)

    const { doc, currentAppId } = this
    if (!currentAppId || !this.canWriteGraph()) return
    void hydratePendingExternalAgentBindings(currentAppId, this.getNodes(), () => {
      if (this.doc !== doc || !this.canWriteGraph()) return
      const nodes = this.getNodes()
      return {
        nodes,
        setNodes: (hydratedNodes) => {
          this.setNodes(nodes, hydratedNodes, { origin: 'sys:hydrate' })
          this.refreshGraphSynchronously()
        },
      }
    })
  }

  private setupSocketEventListeners(socket: Socket): void {
    socket.on('collaboration_update', (update: CollaborationUpdate) => {
      if (this.socket !== socket) return
      if (update.type === 'mouse_move') {
        // Update cursor state for this user
        const data = update.data as { x: number; y: number }
        this.cursors[update.userId] = {
          x: data.x,
          y: data.y,
          userId: update.userId,
          timestamp: update.timestamp,
        }

        this.eventEmitter.emit('cursors', { ...this.cursors })
      } else if (update.type === 'vars_and_features_update') {
        this.eventEmitter.emit('varsAndFeaturesUpdate', update)
      } else if (update.type === 'app_meta_update') {
        this.eventEmitter.emit('appMetaUpdate', update)
      } else if (update.type === 'app_publish_update') {
        this.eventEmitter.emit('appPublishUpdate', update)
      } else if (update.type === 'workflow_update') {
        this.eventEmitter.emit('workflowUpdate', update.data)
      } else if (update.type === 'comments_update') {
        this.eventEmitter.emit('commentsUpdate', update.data)
      } else if (update.type === 'node_panel_presence') {
        this.applyNodePanelPresenceUpdate(update.data as NodePanelPresenceEventData)
      } else if (update.type === 'workflow_restore_intent') {
        this.eventEmitter.emit('restoreIntent', update.data as RestoreIntentData)
      } else if (update.type === 'workflow_restore_complete') {
        const data = update.data as RestoreCompleteData
        this.eventEmitter.emit('restoreComplete', data)
      } else if (update.type === 'workflow_history_action') {
        const data = update.data as { action?: 'undo' | 'redo' | 'jump' } | undefined
        if (data?.action)
          this.eventEmitter.emit('historyAction', { action: data.action, userId: update.userId })
      }
    })

    socket.on('online_users', (data: { users: OnlineUser[] }) => {
      if (this.socket !== socket) return

      try {
        if (!data || !Array.isArray(data.users)) {
          console.warn('Invalid online_users data structure:', data)
          return
        }

        const onlineUserIds = new Set(data.users.map((user: OnlineUser) => user.user_id))
        const onlineClientIds = new Set(
          data.users
            .map((user: OnlineUser) => user.sid)
            .filter((sid): sid is string => typeof sid === 'string' && sid.length > 0),
        )

        // Remove cursors for offline users
        Object.keys(this.cursors).forEach((userId) => {
          if (!onlineUserIds.has(userId)) delete this.cursors[userId]
        })

        this.cleanupNodePanelPresence(onlineClientIds)

        this.onlineUsers = data.users
        this.eventEmitter.emit('onlineUsers', data.users)
        this.eventEmitter.emit('cursors', { ...this.cursors })
      } catch (error) {
        console.error('Error processing online_users update:', error)
      }
    })

    socket.on('graph_sync', (sync: GraphSync) => {
      if (this.socket !== socket) return
      this.pendingGraphSync = sync
      this.completeJoin(socket)
    })
    socket.on('graph_update', (update: GraphUpdate) => {
      if (this.socket === socket && (!this.graphSynchronized || this.pendingEpochReset))
        this.pendingGraphUpdates.push(update)
    })
    socket.on('graph_reset', (reset: GraphReset) => {
      if (this.socket !== socket) return
      try {
        this.handleGraphReset(socket, reset)
      } catch (error) {
        this.handleSyncError(error)
      }
    })
    socket.on('draft_saved', (saved: DraftSaved) => {
      if (this.socket !== socket) return
      if (!this.graphSynchronized || this.epoch === undefined || saved.epoch > this.epoch) {
        const queued = this.queuedSaved
        if (
          !queued ||
          saved.epoch > queued.epoch ||
          (saved.epoch === queued.epoch && saved.seq > queued.seq)
        )
          this.queuedSaved = saved
      } else if (this.hasJoinedRoom) this.handleDraftSaved(saved)
    })
    socket.on('access_revoked', ({ workflow_id }: { workflow_id: string }) => {
      if (this.socket === socket && workflow_id === this.currentAppId) this.handleFailure(403)
    })
    socket.on('app_deleted', ({ workflow_id }: { workflow_id: string }) => {
      if (this.socket === socket && workflow_id === this.currentAppId) this.handleFailure(404)
    })
    socket.on('status', (status: { protocolVersion?: number }) => {
      if (this.socket === socket && status.protocolVersion !== 2) this.handleFailure(426)
    })
    socket.on('connect', () => this.joinWorkflow(socket))
    socket.on('disconnect', (reason) => {
      if (this.socket === socket) this.resetTransportState(reason)
    })
    socket.on('connect_error', (error: Error) => {
      if (this.socket !== socket) return
      if (!socket.active && error.message === 'Connection rejected by server')
        this.handleFailure(401)
      else if (isDefaultSocketUrl() && !this.hasJoinedRoom) this.handleUnavailable(socket)
      else this.eventEmitter.emit('stateChange', { isConnected: false, error: error.message })
    })
  }
}

export const collaborationManager = new CollaborationManager()
