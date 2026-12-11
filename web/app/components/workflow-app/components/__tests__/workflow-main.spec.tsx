import type { AppDetailWithSite } from '@dify/contracts/api/console/apps/types.gen'
import type { InjectWorkflowStoreSliceFn, Shape } from '@/app/components/workflow/store/workflow'
import type { Node } from '@/app/components/workflow/types'
import type { EventEmitterValue } from '@/context/event-emitter'
import type { FetchWorkflowDraftResponse } from '@/types/workflow'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NuqsTestingAdapter } from 'nuqs/adapters/testing'
import { createFeaturesStore, FeaturesContext } from '@/app/components/base/features/store'
import { CollectionType } from '@/app/components/tools/types'
import WorkflowWithDefaultContext from '@/app/components/workflow'
import { createStartNode } from '@/app/components/workflow/__tests__/fixtures'
import { renderWorkflowComponent } from '@/app/components/workflow/__tests__/workflow-test-env'
import {
  createServerDoc,
  graphSync,
} from '@/app/components/workflow/collaboration/core/__tests__/test-collaboration-session'
import { createSocket } from '@/app/components/workflow/collaboration/core/__tests__/test-socket'
import { collaborationManager } from '@/app/components/workflow/collaboration/core/collaboration-manager'
import { localWorkflowCrdtStorage } from '@/app/components/workflow/collaboration/core/local-crdt-storage'
import * as websocketManager from '@/app/components/workflow/collaboration/core/websocket-manager'
import { DSL_EXPORT_CHECK } from '@/app/components/workflow/constants'
import { ChatVarType } from '@/app/components/workflow/panel/chat-variable-panel/type'
import { BlockEnum } from '@/app/components/workflow/types'
import { EventEmitter, EventEmitterContext } from '@/context/event-emitter'
import { consoleQuery } from '@/service/console'
import { convertToTriggerWithProvider, normalizeTriggerProvider } from '@/service/trigger-queries'
import { seedModelProviderQueries } from '@/test/console/model-provider'
import {
  createConsoleQueryWrapper,
  seedAppDetail,
  seedAppDslVersion,
} from '@/test/console/query-data'
import { seedToolProviders } from '@/test/console/tool-providers'
import {
  createTriggerEventResponseFixture,
  createTriggerProviderResponseFixture,
} from '@/test/console/trigger-plugins'
import { createDeferred } from '@/test/deferred'
import { captureDownloads } from '@/test/download'
import { createAppDetailFixture } from '@/test/fixtures/app'
import { createWorkflowResponseFixture } from '@/test/fixtures/workflow-response'
import { AppACLPermission } from '@/utils/permission'
import { loadYaml } from '@/utils/yaml'
import { createWorkflowSlice } from '../../store/workflow/workflow-slice'
import WorkflowMain from '../workflow-main'

const api = vi.hoisted(() => ({
  exportDSL: vi.fn(),
  importDSL: vi.fn(),
  webhook: vi.fn(),
  fetchDraft: vi.fn<typeof import('@/service/workflow').fetchAppWorkflowDraft>(),
  saveDraft:
    vi.fn<typeof import('@/service/console').consoleClient.apps.byAppId.workflows.draft.post>(),
}))
const socketIo = vi.hoisted(() => vi.fn<typeof import('socket.io-client').io>())
vi.mock('socket.io-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('socket.io-client')>()),
  io: socketIo,
}))
vi.mock('@/next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/next/navigation')>()),
  useParams: () => ({ appId: 'app-1' }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/app/app-1/workflow',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/service/workflow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/service/workflow')>()),
  fetchAppWorkflowDraft: api.fetchDraft,
}))
vi.mock('@/service/console', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/service/console')>()
  const { withConsoleClientResponses, withConsoleResponses } =
    await import('@/test/console/service-responses')
  return {
    ...actual,
    consoleQuery: withConsoleResponses(actual.consoleQuery, {
      'workspaces.current.triggerProvider.byProvider.subscriptions.list.get': async () => [],
      'apps.imports.post': api.importDSL,
      'apps.imports.byAppId.checkDependencies.get': async () => ({ leaked_dependencies: [] }),
      'apps.byAppId.export.get': api.exportDSL,
      'apps.byAppId.workflows.triggers.webhook.get': api.webhook,
      'apps.byAppId.workflows.draft.environmentVariables.get': async () => ({ items: [] }),
      'apps.byAppId.workflows.draft.conversationVariables.get': async () => ({ items: [] }),
      'apps.byAppId.workflows.draft.systemVariables.get': async () => ({ items: [] }),
      'apps.byAppId.workflows.publish.get': async () => createWorkflowResponseFixture(),
      'enterprise.appDeploy.deploymentService.listAppEnvironments': async () => ({ data: [] }),
      'apps.byAppId.workflow.comments.get': async () => ({ data: [] }),
    }),
    consoleClient: withConsoleClientResponses(actual.consoleClient, {
      'apps.byAppId.export.get': api.exportDSL,
      'apps.byAppId.workflows.draft.post': api.saveDraft,
      'apps.byAppId.workflows.draft.variables.get': async () => ({ items: [], total: 0 }),
    }),
  }
})

type Manager = typeof collaborationManager
const events = {
  vars: new Set<Parameters<Manager['onVarsAndFeaturesUpdate']>[0]>(),
  workflow: new Set<Parameters<Manager['onWorkflowUpdate']>[0]>(),
  users: new Set<Parameters<Manager['onOnlineUsersUpdate']>[0]>(),
  cursors: new Set<Parameters<Manager['onCursorUpdate']>[0]>(),
  ready: new Set<Parameters<Manager['onGraphReadyChange']>[0]>(),
}
const initialNodes = [
  createStartNode({ id: 'start', data: { title: 'Workflow entry', variables: [] } }),
]
const draft = (
  overrides: Partial<FetchWorkflowDraftResponse> = {},
): FetchWorkflowDraftResponse => ({
  ...createWorkflowResponseFixture(),
  conversation_variables: [],
  environment_variables: [],
  rag_pipeline_variables: [],
  created_by: { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
  updated_by: { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
  graph: { nodes: initialNodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
  ...overrides,
})

beforeEach(() => {
  socketIo.mockReset()
  for (const listeners of Object.values(events)) listeners.clear()
  vi.spyOn(collaborationManager, 'connect').mockResolvedValue('connection-1')
  vi.spyOn(collaborationManager, 'disconnect').mockImplementation(() => {})
  vi.spyOn(collaborationManager, 'isConnected').mockReturnValue(true)
  vi.spyOn(collaborationManager, 'waitForDraftWrites').mockResolvedValue(undefined)
  vi.spyOn(collaborationManager, 'resyncDraftIfEpochChanged').mockImplementation(() => {})
  vi.spyOn(collaborationManager, 'onVarsAndFeaturesUpdate').mockImplementation((handler) => {
    events.vars.add(handler)
    return () => {
      events.vars.delete(handler)
    }
  })
  vi.spyOn(collaborationManager, 'onWorkflowUpdate').mockImplementation((handler) => {
    events.workflow.add(handler)
    return () => {
      events.workflow.delete(handler)
    }
  })
  vi.spyOn(collaborationManager, 'onOnlineUsersUpdate').mockImplementation((handler) => {
    events.users.add(handler)
    return () => {
      events.users.delete(handler)
    }
  })
  vi.spyOn(collaborationManager, 'onCursorUpdate').mockImplementation((handler) => {
    events.cursors.add(handler)
    return () => {
      events.cursors.delete(handler)
    }
  })
  vi.spyOn(collaborationManager, 'onGraphReadyChange').mockImplementation((handler) => {
    events.ready.add(handler)
    handler(true)
    return () => {
      events.ready.delete(handler)
    }
  })
  api.fetchDraft.mockReset().mockResolvedValue(draft())
  api.exportDSL.mockReset().mockResolvedValue({ data: 'kind: app' })
  api.importDSL
    .mockReset()
    .mockResolvedValue({ id: 'import-1', status: 'completed', app_id: 'app-1' })
  api.webhook.mockReset().mockResolvedValue({
    webhook_url: 'https://example.com/live',
    webhook_debug_url: 'https://example.com/debug',
  })
  api.saveDraft
    .mockReset()
    .mockResolvedValue({ result: 'success', hash: 'saved-hash', updated_at: 2 })
})
afterEach(async () => {
  // Unmount while the collaboration transport spies still represent this session.
  await act(async () => cleanup())
  vi.restoreAllMocks()
})

const WorkflowEventProvider = EventEmitterContext.Provider

async function renderMain({
  collaboration = true,
  permission_keys,
  nodes = initialNodes,
  initialStoreState,
  triggers = [],
}: {
  collaboration?: boolean
  permission_keys?: AppDetailWithSite['permission_keys']
  nodes?: Node[]
  initialStoreState?: Partial<Shape>
  triggers?: ReturnType<typeof createTriggerProviderResponseFixture>[]
} = {}) {
  const { queryClient } = createConsoleQueryWrapper({
    systemFeatures: { enable_marketplace: false },
  })
  seedAppDslVersion(queryClient)
  seedAppDetail(
    queryClient,
    createAppDetailFixture({
      id: 'app-1',
      name: 'Workflow app',
      mode: 'workflow',
      permission_keys: permission_keys ?? Object.values(AppACLPermission),
    }),
  )
  seedModelProviderQueries(queryClient)
  seedToolProviders(queryClient, {
    builtInTools: [],
    customTools: [],
    workflowTools: [],
    mcpTools: [],
  })
  queryClient.setQueryData(consoleQuery.spec.schemaDefinitions.get.queryKey(), [])
  queryClient.setQueryData(consoleQuery.workspaces.current.agentProviders.get.queryKey(), [])
  queryClient.setQueryData(
    [...consoleQuery.workspaces.current.triggers.get.queryKey({ input: {} })],
    triggers,
  )
  for (const trigger of triggers) {
    queryClient.setQueryData(
      [
        ...consoleQuery.workspaces.current.triggerProvider.byProvider.info.get.queryKey({
          input: { params: { provider: trigger.name } },
        }),
      ],
      {
        author: trigger.author,
        name: trigger.name,
        label: trigger.label,
        description: trigger.description,
        tags: [],
        plugin_id: trigger.plugin_id,
        plugin_unique_identifier: trigger.plugin_unique_identifier,
        supported_creation_methods: [],
        subscription_schema: [],
        events: [],
      },
    )
  }
  const features = createFeaturesStore({})
  const eventEmitter = new EventEmitter<EventEmitterValue>()
  const view = await act(async () =>
    renderWorkflowComponent(
      <NuqsTestingAdapter>
        <WorkflowEventProvider value={{ eventEmitter }}>
          <FeaturesContext value={features}>
            <WorkflowWithDefaultContext nodes={nodes} edges={[]}>
              <WorkflowMain nodes={nodes} edges={[]} viewport={{ x: 0, y: 0, zoom: 1 }} />
            </WorkflowWithDefaultContext>
          </FeaturesContext>
        </WorkflowEventProvider>
      </NuqsTestingAdapter>,
      {
        queryClient,
        resource: {
          kind: 'app',
          appId: 'app-1',
          mode: 'workflow',
          collaborationEnabled: collaboration,
        },
        initialStoreState: {
          isWorkflowDataLoaded: true,
          ...initialStoreState,
        },
        injectWorkflowStoreSliceFn: createWorkflowSlice as InjectWorkflowStoreSliceFn,
      },
    ),
  )
  return { ...view, queryClient, features, eventEmitter }
}

function useRealCollaborationTransport() {
  for (const name of [
    'connect',
    'disconnect',
    'isConnected',
    'waitForDraftWrites',
    'resyncDraftIfEpochChanged',
    'onGraphReadyChange',
  ] as const)
    vi.mocked(collaborationManager[name]).mockRestore()

  const transport = createSocket('socket-app-1', false)
  vi.spyOn(transport.socket, 'disconnect').mockImplementation(() => {
    transport.receive('disconnect', 'io client disconnect')
    return transport.socket
  })
  socketIo.mockReturnValue(transport.socket)
  return transport
}

it.each([
  [401, 'unauthorized', 'workflow.collaboration.joinDenied'],
  [403, 'not_entitled', 'workflow.collaboration.joinDenied'],
  [404, 'app_deleted', 'app.appDeleted'],
] as const)('removes the cached canvas after a %s join response', async (status, message, text) => {
  const transport = useRealCollaborationTransport()
  const signIn = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  onTestFinished(() => signIn.mockRestore())
  const { store } = await renderMain()
  await waitFor(() => expect(socketIo).toHaveBeenCalled())
  expect(screen.getByText('Workflow entry')).toBeInTheDocument()
  act(() => {
    transport.receive('connect')
    transport.acknowledge('user_connect', { msg: message }, status)
  })
  expect(screen.getByRole('alert')).toHaveTextContent(text)
  expect(screen.queryByText('Workflow entry')).not.toBeInTheDocument()
  expect(store.getState().nodes).toEqual([])
  expect(api.saveDraft).not.toHaveBeenCalled()
  expect(signIn).toHaveBeenCalledTimes(status === 401 ? 1 : 0)
})

it.each([426, 503])(
  'offers to reload after a %s join response without saving graph data',
  async (status) => {
    const user = userEvent.setup()
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    onTestFinished(() => reload.mockRestore())
    vi.spyOn(websocketManager, 'isDefaultSocketUrl').mockReturnValue(false)
    const transport = useRealCollaborationTransport()
    await renderMain()
    await waitFor(() => expect(socketIo).toHaveBeenCalled())
    act(() => {
      transport.receive('connect')
      transport.acknowledge(
        'user_connect',
        {
          msg: status === 426 ? 'client_upgrade_required' : 'collaboration_unavailable',
        },
        status,
      )
    })
    expect(screen.getByText('Workflow entry')).toBeInTheDocument()
    expect(collaborationManager.canApplyLocalGraphMutation()).toBe(false)
    await user.click(screen.getByRole('button', { name: 'workflow.collaboration.reloadPage' }))
    expect(reload).toHaveBeenCalledOnce()
    expect(api.saveDraft).not.toHaveBeenCalled()
  },
)

it('shows synchronization status until the collaborative graph is ready', async () => {
  vi.spyOn(collaborationManager, 'isGraphReady').mockReturnValue(false)
  await renderMain()
  expect(screen.queryByText('workflow.common.syncingData')).not.toBeInTheDocument()
  await act(async () => {
    events.ready.forEach((handler) => handler(false))
  })
  expect(screen.getByText('workflow.common.syncingData')).toBeVisible()
  await act(async () => {
    events.ready.forEach((handler) => handler(true))
  })
  expect(screen.queryByText('workflow.common.syncingData')).not.toBeInTheDocument()
})

// These are incoming collaboration-service events, not callbacks captured from UI components.
function updateVars() {
  return Promise.all(
    [...events.vars].map(async (handler) =>
      handler({
        type: 'vars_and_features_update',
        userId: 'peer',
        timestamp: 1,
        data: {},
      }),
    ),
  )
}
function updateWorkflow() {
  return Promise.all(
    [...events.workflow].map(async (handler) => handler({ appId: 'app-1', timestamp: 1 })),
  )
}
const modelSnapshot = (name: string) =>
  draft({
    features: { opening_statement: name },
    environment_variables: [
      {
        id: 'model',
        name: 'shared_model',
        value_type: 'llm',
        value: { provider: 'openai', name, mode: 'chat' },
        description: '',
      },
    ],
  })
it('does not connect collaboration for a view-only app', async () => {
  await renderMain({ permission_keys: [AppACLPermission.ViewLayout] })
  expect(collaborationManager.connect).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'workflow.env.envPanelTitle' })).toBeDisabled()
})

it('applies remote features and variables, retains omitted slices, and normalizes secret masks', async () => {
  const { store, features } = await renderMain()
  api.fetchDraft.mockResolvedValueOnce(
    draft({
      features: { file_upload: { enabled: true } },
      conversation_variables: [
        {
          id: 'conversation-1',
          name: 'topic',
          value_type: ChatVarType.String,
          value: 'Research',
          description: '',
        },
      ],
      environment_variables: [
        {
          id: 'secret-1',
          name: 'TOKEN',
          value: '********************',
          value_type: 'secret',
          description: '',
        },
      ],
    }),
  )
  await act(async () => {
    await updateVars()
  })
  expect(features.getState().features.file?.enabled).toBe(true)
  expect(store.getState().conversationVariables).toMatchObject([
    { id: 'conversation-1', value: 'Research' },
  ])
  expect(store.getState().environmentVariables).toMatchObject([
    { id: 'secret-1', value: '[__HIDDEN__]' },
  ])
  expect(store.getState().envSecrets).toEqual({ 'secret-1': '********************' })
  api.fetchDraft.mockResolvedValueOnce(
    draft({ features: undefined, environment_variables: undefined, conversation_variables: [] }),
  )
  await act(async () => {
    await updateVars()
  })
  expect(store.getState().conversationVariables).toEqual([])
  expect(features.getState().features.file?.enabled).toBe(true)
  expect(store.getState().environmentVariables).toMatchObject([
    { id: 'secret-1', value: '[__HIDDEN__]' },
  ])
})

it('updates metadata after a workflow event while keeping graph updates on the socket', async () => {
  const { store } = await renderMain()
  api.fetchDraft.mockResolvedValue(
    draft({
      hash: 'committed',
      crdt_epoch: 5,
      graph: {
        nodes: [createStartNode({ data: { title: 'HTTP snapshot', variables: [] } })],
        edges: [],
      },
    }),
  )
  await act(async () => {
    await updateWorkflow()
  })
  expect(collaborationManager.resyncDraftIfEpochChanged).toHaveBeenCalledWith('app-1', 5)
  expect(store.getState().syncWorkflowDraftHash).toBe('committed')
  expect(screen.queryByText('HTTP snapshot')).not.toBeInTheDocument()
  expect(screen.getByText('Workflow entry')).toBeInTheDocument()
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('ignores an older environment refresh that resolves after the latest update', async () => {
  const first = createDeferred<FetchWorkflowDraftResponse>()
  const second = createDeferred<FetchWorkflowDraftResponse>()
  api.fetchDraft.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const { store } = await renderMain()
  const older = updateVars()
  const newer = updateVars()
  await act(async () => {
    second.resolve(modelSnapshot('latest-model'))
    await newer
  })
  expect(store.getState().environmentVariables).toMatchObject([{ value: { name: 'latest-model' } }])
  expect(api.saveDraft).not.toHaveBeenCalled()
  await act(async () => {
    first.resolve(modelSnapshot('stale-model'))
    await older
  })
  expect(store.getState().environmentVariables).toMatchObject([{ value: { name: 'latest-model' } }])
  expect(api.saveDraft).not.toHaveBeenCalled()
})

async function startTwoEnvironmentRefreshes() {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const first = createDeferred<FetchWorkflowDraftResponse>()
  const second = createDeferred<FetchWorkflowDraftResponse>()
  api.fetchDraft.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const { store } = await renderMain()
  const older = updateVars()
  const newer = updateVars()
  return { store, first, second, older, newer }
}

it('recovers the latest successful snapshot when it resolves before a newer refresh fails', async () => {
  const { store, first, second, older, newer } = await startTwoEnvironmentRefreshes()
  await act(async () => {
    first.resolve(modelSnapshot('recovered-model'))
    await older
  })
  expect(store.getState().environmentVariables).toEqual([])
  await act(async () => {
    second.reject(new Error('Latest refresh failed'))
    await newer
  })
  expect(store.getState().environmentVariables).toMatchObject([
    { value: { name: 'recovered-model' } },
  ])
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('recovers the latest successful snapshot when it resolves after a newer refresh fails', async () => {
  const { store, first, second, older, newer } = await startTwoEnvironmentRefreshes()
  await act(async () => {
    second.reject(new Error('Latest refresh failed'))
    await newer
  })
  await act(async () => {
    first.resolve(modelSnapshot('recovered-model'))
    await older
  })
  expect(store.getState().environmentVariables).toMatchObject([
    { value: { name: 'recovered-model' } },
  ])
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('updates the draft revision from the room and shows a local placeholder after a reset', async () => {
  const transport = useRealCollaborationTransport()
  const { store } = await renderMain()
  await waitFor(() => expect(socketIo).toHaveBeenCalled())
  const server = createServerDoc(initialNodes)
  act(() => {
    transport.receive('connect')
    transport.receive('graph_sync', graphSync(server))
    transport.receive('status', { protocolVersion: 2 })
    transport.acknowledge('user_connect', { msg: 'connected' })
    transport.receive('draft_saved', { epoch: 1, seq: 3, hash: 'saved', updatedAt: 123 })
  })
  await waitFor(() => {
    expect(store.getState()).toMatchObject({
      syncWorkflowDraftHash: 'saved',
      draftUpdatedAt: 123000,
    })
  })

  api.fetchDraft.mockResolvedValue(
    draft({
      hash: 'reset',
      graph: { nodes: [], edges: [] },
      crdt_epoch: 2,
    }),
  )
  act(() => {
    transport.receive('graph_reset', {
      epoch: 2,
      snapshot: createServerDoc().export({ mode: 'snapshot' }),
      hash: 'reset',
      updatedAt: 125,
    })
  })
  expect(await screen.findByText('workflow.blocks.start-placeholder')).toBeInTheDocument()
  expect(store.getState()).toMatchObject({ syncWorkflowDraftHash: 'reset', draftUpdatedAt: 125000 })
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('warns about memory-only editing and exports a conflict backup before adopting the cloud version', async () => {
  const user = userEvent.setup()
  const downloads = captureDownloads()
  const transport = useRealCollaborationTransport()
  const storageError = new DOMException('Storage denied', 'SecurityError')
  vi.spyOn(localWorkflowCrdtStorage, 'readDoc').mockRejectedValue(storageError)
  vi.spyOn(localWorkflowCrdtStorage, 'replaceSnapshot').mockRejectedValue(storageError)
  api.exportDSL.mockResolvedValue({
    data: `kind: app
version: 0.7.0
app: {mode: workflow}
workflow: {features: {}, graph: {}}`,
  })
  await renderMain()
  await waitFor(() => expect(socketIo).toHaveBeenCalled())
  const server = createServerDoc(initialNodes)
  act(() => {
    transport.receive('connect')
    transport.receive('graph_sync', graphSync(server))
    transport.acknowledge('user_connect', { msg: 'connected' })
  })
  expect(
    await screen.findByText('workflow.collaboration.localPersistenceUnavailable'),
  ).toBeVisible()

  const local = { ...initialNodes[0]!, data: { ...initialNodes[0]!.data, title: 'Edited offline' } }
  act(() => {
    transport.receive('disconnect', 'transport close')
    collaborationManager.setNodes(initialNodes, [local])
  })
  expect(await screen.findByText('workflow.collaboration.offlineEditing')).toBeVisible()

  const cloud = createServerDoc([
    createStartNode({ id: 'start', data: { title: 'Cloud version', variables: [] } }),
  ])
  transport.emit.mockClear()
  act(() => transport.receive('connect'))
  await waitFor(() =>
    expect(transport.emit).toHaveBeenCalledWith(
      'user_connect',
      expect.any(Object),
      expect.any(Function),
    ),
  )
  act(() => {
    transport.receive('graph_sync', graphSync(cloud, 2))
    transport.acknowledge('user_connect', { msg: 'connected' })
  })

  const dialog = await screen.findByRole('alertdialog', {
    name: 'workflow.collaboration.epochConflictTitle',
  })
  expect(
    within(dialog).getByRole('button', { name: 'workflow.collaboration.epochConflictDiscard' }),
  ).toBeVisible()
  await user.click(
    within(dialog).getByRole('button', { name: 'workflow.collaboration.epochConflictExport' }),
  )
  await waitFor(() =>
    expect(
      screen.queryByRole('alertdialog', {
        name: 'workflow.collaboration.epochConflictTitle',
      }),
    ).not.toBeInTheDocument(),
  )
  expect(await screen.findByText('Cloud version')).toBeInTheDocument()
  expect(downloads).toHaveLength(1)
  expect(downloads[0]?.filename).toBe('Workflow app-offline.yml')
  expect(loadYaml(await downloads[0]!.blob.text())).toMatchObject({
    kind: 'app',
    workflow: { graph: { nodes: [{ id: 'start', data: { title: 'Edited offline' } }], edges: [] } },
  })
  expect(api.exportDSL).toHaveBeenCalledExactlyOnceWith({
    params: { app_id: 'app-1' },
    query: { format: 'yaml', include_secret: false },
  })
})

it('renders the collaborator roster and remote cursor, then disconnects on unmount', async () => {
  const { unmount } = await renderMain()
  await waitFor(() => expect(collaborationManager.connect).toHaveBeenCalled())
  act(() => {
    events.users.forEach((handler) =>
      handler([
        { user_id: 'current-user', username: 'My cursor', avatar: '', sid: 'self' },
        { user_id: 'peer', username: 'Alice', avatar: '', sid: 'other' },
      ]),
    )
    events.cursors.forEach((handler) =>
      handler({
        'current-user': { x: 1, y: 2, userId: 'current-user', timestamp: 1 },
        peer: { x: 20, y: 30, userId: 'peer', timestamp: 2 },
      }),
    )
  })
  expect(await screen.findByRole('button', { name: 'Alice' })).toBeVisible()
  expect(screen.getByText('Alice')).toBeInTheDocument()
  expect(screen.queryByText('My cursor')).not.toBeInTheDocument()
  unmount()
  expect(collaborationManager.disconnect).toHaveBeenCalledWith('connection-1')
})

it('dismisses onboarding without creating a start node', async () => {
  const user = userEvent.setup()
  const { store } = await renderMain({
    collaboration: false,
    nodes: [],
    initialStoreState: { showOnboarding: true },
  })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(within(dialog).getByRole('button', { name: 'common.operation.close' }))
  await waitFor(() =>
    expect(
      screen.queryByRole('dialog', { name: 'workflow.onboarding.title' }),
    ).not.toBeInTheDocument(),
  )
  expect(store.getState()).toMatchObject({
    showOnboarding: false,
    hasShownOnboarding: true,
    shouldAutoOpenStartNodeSelector: false,
  })
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('keeps onboarding and import actions unavailable to a view-only user', async () => {
  await renderMain({
    collaboration: false,
    permission_keys: [AppACLPermission.ViewLayout],
    initialStoreState: { showOnboarding: true, showImportDSLModal: true },
  })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('creates and saves the user-input entry selected in onboarding', async () => {
  const user = userEvent.setup()
  await renderMain({ collaboration: false, nodes: [], initialStoreState: { showOnboarding: true } })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', { name: /workflow.onboarding.userInputFull/ }),
  )
  await waitFor(() => expect(api.saveDraft).toHaveBeenCalled())
  expect(api.saveDraft.mock.lastCall?.[0].body.graph).toMatchObject({
    nodes: [{ data: { type: BlockEnum.Start, variables: [] } }],
    edges: [],
  })
  expect(
    screen.queryByRole('dialog', { name: 'workflow.onboarding.title' }),
  ).not.toBeInTheDocument()
  expect(screen.getByText('workflow.blocks.start')).toBeInTheDocument()
  expect(api.webhook).not.toHaveBeenCalled()
})

it('writes the onboarding entry through the collaborative graph', async () => {
  const user = userEvent.setup()
  const collabSetNodes = vi.spyOn(collaborationManager, 'setNodes')
  const collabSetEdges = vi.spyOn(collaborationManager, 'setEdges')
  onTestFinished(() => {
    collabSetNodes.mockRestore()
    collabSetEdges.mockRestore()
  })
  await renderMain({ collaboration: false, nodes: [], initialStoreState: { showOnboarding: true } })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', { name: /workflow.onboarding.userInputFull/ }),
  )
  expect(collabSetNodes).toHaveBeenCalledWith(
    [],
    [expect.objectContaining({ data: expect.objectContaining({ type: BlockEnum.Start }) })],
    expect.any(String),
  )
  expect(collabSetEdges).toHaveBeenCalledWith([], [], undefined)
})

it('keeps onboarding open while the collaborative graph is not ready', async () => {
  const user = userEvent.setup()
  const canApply = vi
    .spyOn(collaborationManager, 'canApplyLocalGraphMutation')
    .mockReturnValue(false)
  onTestFinished(() => canApply.mockRestore())
  const { store } = await renderMain({
    collaboration: false,
    nodes: [],
    initialStoreState: { showOnboarding: true },
  })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', { name: /workflow.onboarding.userInputFull/ }),
  )
  expect(dialog).toBeInTheDocument()
  expect(store.getState()).toMatchObject({ showOnboarding: true, hasSelectedStartNode: false })
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('closes onboarding without replacing a graph that a collaborator already created', async () => {
  const user = userEvent.setup()
  const collabSetNodes = vi.spyOn(collaborationManager, 'setNodes')
  onTestFinished(() => collabSetNodes.mockRestore())
  const { store } = await renderMain({
    collaboration: false,
    initialStoreState: { showOnboarding: true },
  })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', { name: /workflow.onboarding.userInputFull/ }),
  )
  await waitFor(() =>
    expect(
      screen.queryByRole('dialog', { name: 'workflow.onboarding.title' }),
    ).not.toBeInTheDocument(),
  )
  expect(collabSetNodes).not.toHaveBeenCalled()
  expect(store.getState()).toMatchObject({ showOnboarding: false, hasSelectedStartNode: false })
  expect(screen.getByText('Workflow entry')).toBeInTheDocument()
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it('generates webhook URLs only after saving the trigger chosen in onboarding', async () => {
  const user = userEvent.setup()
  const save = createDeferred<Awaited<ReturnType<typeof api.saveDraft>>>()
  api.saveDraft.mockReturnValueOnce(save.promise)
  await renderMain({ collaboration: false, nodes: [], initialStoreState: { showOnboarding: true } })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', {
      name: /workflow.onboarding.trigger workflow.onboarding.triggerDescription/,
    }),
  )
  await user.click(await screen.findByRole('button', { name: /workflow.blocks.trigger-webhook/ }))
  await waitFor(() => expect(api.saveDraft).toHaveBeenCalled())
  expect(api.saveDraft.mock.lastCall?.[0].body.graph).toMatchObject({
    nodes: [{ data: { type: BlockEnum.TriggerWebhook } }],
    edges: [],
  })
  expect(api.webhook).not.toHaveBeenCalled()
  await act(async () => save.resolve({ result: 'success', hash: 'saved-hash', updated_at: 2 }))
  await waitFor(() => expect(api.webhook).toHaveBeenCalled())
})

it('backs up the current draft from the import dialog and closes it', async () => {
  const user = userEvent.setup()
  const downloads = captureDownloads()
  await renderMain({ collaboration: false, initialStoreState: { showImportDSLModal: true } })
  const dialog = await screen.findByRole('dialog', { name: 'app.importApp' })
  await user.click(
    within(dialog).getByRole('button', { name: /workflow.common.backupCurrentDraft/ }),
  )
  await waitFor(() => expect(downloads).toHaveLength(1))
  expect(await downloads[0]!.blob.text()).toBe('kind: app')
  expect(downloads[0]!.filename).toBe('Workflow app.yml')
  await user.click(within(dialog).getByRole('button', { name: 'common.operation.close' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('exports secrets only after confirmation through the real export dialog', async () => {
  const user = userEvent.setup()
  const downloads = captureDownloads()
  const { eventEmitter } = await renderMain({ collaboration: false })
  act(() =>
    eventEmitter.emit({
      type: 'UNRELATED_EVENT',
      payload: { data: [{ name: 'IGNORED', value: 'secret' }] },
    }),
  )
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  act(() =>
    eventEmitter.emit({
      type: DSL_EXPORT_CHECK,
      payload: { data: [{ name: 'API_KEY', value: 'masked' }] },
    }),
  )
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('API_KEY')
  expect(api.exportDSL).not.toHaveBeenCalled()
  await user.click(within(dialog).getByRole('checkbox'))
  await user.click(within(dialog).getByRole('button', { name: 'app.exportSecret.title' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(api.exportDSL).toHaveBeenCalledExactlyOnceWith({
    params: { app_id: 'app-1' },
    query: { include_secret: true },
  })
  expect(downloads).toHaveLength(1)
})

it('creates a plugin trigger from the real provider event and saves its schema and parameters', async () => {
  const user = userEvent.setup()
  const rawTrigger = createTriggerProviderResponseFixture({
    name: 'event-provider',
    author: 'Dify',
    label: { en_US: 'Event provider', zh_Hans: '事件提供商' },
    description: { en_US: 'Events', zh_Hans: '事件' },
    icon: '',
    plugin_id: 'plugin-1',
    plugin_unique_identifier: 'plugin-1:1.0',
    events: [
      createTriggerEventResponseFixture({
        name: 'created',
        identity: {
          author: 'Dify',
          name: 'created',
          label: { en_US: 'Item created', zh_Hans: '项目已创建' },
        },
        description: { en_US: 'When an item is created', zh_Hans: '创建项目时' },
        parameters: [
          {
            name: 'source',
            label: { en_US: 'Source', zh_Hans: '来源' },
            description: { en_US: 'Event source', zh_Hans: '事件来源' },
            type: 'string',
            required: false,
            multiple: false,
            default: '',
          },
        ],
        output_schema: { type: 'object', properties: { item_id: { type: 'string' } } },
      }),
    ],
  })
  const trigger = convertToTriggerWithProvider(normalizeTriggerProvider(rawTrigger))
  await renderMain({
    collaboration: false,
    nodes: [],
    initialStoreState: { showOnboarding: true },
    triggers: [rawTrigger],
  })
  const dialog = await screen.findByRole('dialog', { name: 'workflow.onboarding.title' })
  await user.click(
    within(dialog).getByRole('button', {
      name: /workflow.onboarding.trigger workflow.onboarding.triggerDescription/,
    }),
  )
  await user.click(await screen.findByRole('button', { name: /Event provider/ }))
  await user.click(await screen.findByRole('button', { name: 'Item created' }))
  await waitFor(() => expect(api.saveDraft).toHaveBeenCalled())
  expect(api.saveDraft.mock.lastCall?.[0].body.graph).toMatchObject({
    nodes: [
      {
        data: {
          type: BlockEnum.TriggerPlugin,
          title: 'Item created',
          desc: 'When an item is created',
          provider_id: 'event-provider',
          provider_type: CollectionType.trigger,
          provider_name: 'event-provider',
          plugin_id: 'plugin-1',
          plugin_unique_identifier: 'plugin-1:1.0',
          event_name: 'created',
          parameters_schema: trigger.events[0]!.parameters,
          config: { source: '' },
          output_schema: trigger.events[0]!.output_schema,
        },
      },
    ],
    edges: [],
  })
  expect(
    screen.queryByRole('dialog', { name: 'workflow.onboarding.title' }),
  ).not.toBeInTheDocument()
})

it('imports a DSL file and replaces the graph through the real update event', async () => {
  const user = userEvent.setup()
  vi.mocked(collaborationManager.isConnected).mockReturnValue(false)
  api.fetchDraft.mockResolvedValue(
    draft({
      graph: {
        nodes: [createStartNode({ data: { title: 'Imported entry', variables: [] } })],
        edges: [],
      },
      hash: 'imported-hash',
    }),
  )
  const { store } = await renderMain({
    collaboration: false,
    initialStoreState: { showImportDSLModal: true, syncWorkflowDraftIsEmpty: true },
  })
  const dialog = await screen.findByRole('dialog', { name: 'app.importApp' })
  // The native file picker is hidden behind the uploader's Browse action.
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  const yaml = 'workflow: { graph: { nodes: [] } }'
  await user.upload(input, new File([yaml], 'workflow.yml', { type: 'text/yaml' }))
  await user.click(
    within(dialog).getByRole('button', { name: 'workflow.common.overwriteAndImport' }),
  )
  expect(await screen.findByText('Imported entry')).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(store.getState().syncWorkflowDraftHash).toBe('imported-hash')
  expect(store.getState().syncWorkflowDraftIsEmpty).toBe(false)
  expect(api.importDSL).toHaveBeenCalledExactlyOnceWith({
    body: { mode: 'yaml-content', yaml_content: yaml, app_id: 'app-1' },
  })
})
