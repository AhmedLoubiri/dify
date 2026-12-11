import type { ReactNode } from 'react'
import type { KnowledgeRetrievalNodeType } from '../knowledge-retrieval/types'
import type { PluginTriggerNodeType } from '../trigger-plugin/types'
import { waitFor } from '@testing-library/react'
import { consoleQuery } from '@/service/console'
import { triggerSubscriptionsQueryOptions } from '@/service/trigger-queries'
import {
  createCatalogModelFixture,
  createDefaultModelFixture,
  createModelCatalogFixture,
  seedModelProviderQueries,
} from '@/test/console/model-provider'
import { createConsoleQueryWrapper } from '@/test/console/query-data'
import {
  createTriggerEventResponseFixture,
  createTriggerProviderResponseFixture,
  seedTriggerPlugins,
} from '@/test/console/trigger-plugins'
import { RETRIEVE_TYPE } from '@/types/app'
import { createEdge, createNode, createStartNode } from '../../__tests__/fixtures'
import { createParameterNode } from '../../collaboration/core/__tests__/test-graph-fixtures'
import { createDatasetsDetailStore, DatasetsDetailContext } from '../../datasets-detail-store/store'
import { BlockEnum } from '../../types'
import { VarKindType } from '../_base/types'
import useKnowledgeRetrieval from '../knowledge-retrieval/use-config'
import useParameterExtractor from '../parameter-extractor/use-config'
import useTriggerPlugin from '../trigger-plugin/use-config'
import { renderCollaborativeNodeConfig } from './render-node-config'

it('hydrates the Parameter Extractor model into the shared draft without creating undo history', async () => {
  const { queryClient } = createConsoleQueryWrapper()
  const model = createCatalogModelFixture({ model_properties: { mode: 'chat' } })
  seedModelProviderQueries(queryClient, [createModelCatalogFixture({ models: [model] })])
  const defaultModel = createDefaultModelFixture()
  queryClient.setQueryData(
    consoleQuery.workspaces.current.defaultModel.get.queryKey({
      input: { query: { model_type: 'llm' } },
    }),
    { data: defaultModel },
  )
  const data = createParameterNode([]).data
  const { manager } = await renderCollaborativeNodeConfig(
    useParameterExtractor,
    {
      ...data,
      model: { ...data.model, provider: '', name: '' },
    },
    { queryClient },
  )

  await waitFor(() =>
    expect(manager.getNodes()[0]?.data).toMatchObject({
      model: { provider: defaultModel.provider.provider, name: defaultModel.model, mode: 'chat' },
    }),
  )
  expect(manager.canUndo()).toBe(false)
})

it('hydrates the Knowledge Retrieval query selector in the shared draft without creating undo history', async () => {
  const { queryClient } = createConsoleQueryWrapper()
  seedModelProviderQueries(queryClient)
  const data: KnowledgeRetrievalNodeType = {
    type: BlockEnum.KnowledgeRetrieval,
    title: 'Knowledge Retrieval',
    desc: '',
    dataset_ids: [],
    query_attachment_selector: [],
    query_variable_selector: [],
    retrieval_mode: RETRIEVE_TYPE.multiWay,
  }
  const datasetsStore = createDatasetsDetailStore()
  function DatasetsProvider({ children }: { children: ReactNode }) {
    return <DatasetsDetailContext value={datasetsStore}>{children}</DatasetsDetailContext>
  }
  const { manager } = await renderCollaborativeNodeConfig(useKnowledgeRetrieval, data, {
    queryClient,
    mode: 'advanced-chat',
    wrapper: DatasetsProvider,
    nodes: [
      createStartNode({ id: 'start', data: { variables: [] } }),
      createNode({ id: 'node', data }),
    ],
    edges: [createEdge({ source: 'start', target: 'node' })],
  })

  expect(manager.getNodes().find(({ id }) => id === 'node')?.data).toMatchObject({
    query_variable_selector: ['start', 'sys.query'],
  })
  expect(manager.canUndo()).toBe(false)
})

it('hydrates legacy Trigger Plugin event parameters in the shared draft without creating undo history', async () => {
  const { queryClient } = createConsoleQueryWrapper()
  const event = createTriggerEventResponseFixture({
    parameters: [{ name: 'topic', type: 'string', required: true, label: { en_US: 'Topic' } }],
  })
  const provider = createTriggerProviderResponseFixture({ events: [event] })
  seedTriggerPlugins(queryClient, [provider])
  queryClient.setQueryData(triggerSubscriptionsQueryOptions(provider.name).queryKey, [])

  const data: PluginTriggerNodeType = {
    type: BlockEnum.TriggerPlugin,
    title: 'Event',
    desc: '',
    provider_id: provider.name,
    provider_name: provider.name,
    provider_type: 'trigger',
    event_name: event.name,
    event_label: event.name,
    event_parameters: {},
    event_configurations: {},
    config: { topic: 'updates' },
    output_schema: {},
  }
  const { manager } = await renderCollaborativeNodeConfig(useTriggerPlugin, data, { queryClient })

  await waitFor(() =>
    expect(manager.getNodes()[0]?.data).toMatchObject({
      event_parameters: { topic: { type: VarKindType.constant, value: 'updates' } },
    }),
  )
  expect(manager.canUndo()).toBe(false)
})
