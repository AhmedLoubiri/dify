import type { CommonNodeType, ValueSelector } from '../../types'
import type { CodeNodeType } from '../code/types'
import type { HumanInputNodeType, ParagraphFormInput } from '../human-input/types'
import type { IfElseNodeType } from '../if-else/types'
import type { StartNodeType } from '../start/types'
import type { WebhookTriggerNodeType } from '../trigger-webhook/types'
import type { VariableAssignerNodeType } from '../variable-assigner/types'
import { act } from '@testing-library/react'
import { useNodes, useStoreApi } from 'reactflow'
import { consoleQuery } from '@/service/console'
import { seedModelProviderQueries } from '@/test/console/model-provider'
import { createConsoleQueryWrapper, seedAppDslVersion } from '@/test/console/query-data'
import { seedToolProviders } from '@/test/console/tool-providers'
import {
  collaborativeResource,
  connectCollaborativeCanvas,
} from '../../__tests__/collaborative-canvas'
import { createEdge, createNode } from '../../__tests__/fixtures'
import { renderWorkflowCanvasHook } from '../../__tests__/workflow-test-env'
import {
  createParameterNode,
  createVariable,
} from '../../collaboration/core/__tests__/test-graph-fixtures'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { BlockEnum, ChangeType, InputVarType, VarType } from '../../types'
import { useErrorHandle } from '../_base/components/error-handle/hooks'
import { ErrorHandleTypeEnum } from '../_base/components/error-handle/types'
import { CodeLanguage } from '../code/types'
import useCode from '../code/use-config'
import useHumanInput from '../human-input/hooks/use-config'
import IfElseDefault from '../if-else/default'
import { LogicalOperator } from '../if-else/types'
import useIfElse from '../if-else/use-config'
import useParameterExtractor from '../parameter-extractor/use-config'
import useStart from '../start/use-config'
import { useConfig as useWebhook } from '../trigger-webhook/use-config'
import useVariableAssigner from '../variable-assigner/use-config'

async function renderConfig<T extends CommonNodeType, R>(
  useConfig: (id: string, data: T) => R,
  source: T,
  selectors: ValueSelector[] = [],
  sourceHandle = 'source',
) {
  const { queryClient } = createConsoleQueryWrapper()
  seedAppDslVersion(queryClient)
  seedModelProviderQueries(queryClient)
  seedToolProviders(queryClient, {
    builtInTools: [],
    customTools: [],
    workflowTools: [],
    mcpTools: [],
  })
  queryClient.setQueryData(consoleQuery.spec.schemaDefinitions.get.queryKey(), [])
  if (source.type === BlockEnum.Code) {
    for (const code_language of [CodeLanguage.javascript, CodeLanguage.python3]) {
      queryClient.setQueryData(
        consoleQuery.apps.byAppId.workflows.defaultWorkflowBlockConfigs.byBlockType.get.queryKey({
          input: {
            params: { app_id: collaborativeResource.appId, block_type: source.type },
            query: { q: JSON.stringify({ code_language }) },
          },
        }),
        { config: source },
      )
    }
  }
  const nodes = [
    createNode({ id: 'source', data: { ...source, _connectedSourceHandleIds: [sourceHandle] } }),
    createNode({
      id: 'consumer',
      data: {
        type: BlockEnum.TemplateTransform,
        variables: selectors.map((value_selector, index) => ({
          variable: `input${index}`,
          value_selector,
        })),
        template: '{{ input0 }}',
        _connectedTargetHandleIds: ['target'],
      },
    }),
  ]
  const edge = createEdge({
    id: 'connection',
    source: 'source',
    target: 'consumer',
    sourceHandle,
    targetHandle: 'target',
    data: { sourceType: source.type, targetType: BlockEnum.TemplateTransform },
  })
  const { result } = renderWorkflowCanvasHook(
    () => {
      const canvas = useStoreApi()
      const node = useNodes<T>().find(({ id }) => id === 'source')!
      return { canvas, config: useConfig(node.id, node.data) }
    },
    {
      nodes,
      edges: [edge],
      resource: collaborativeResource,
      queryClient,
    },
  )
  await act(async () => {
    await connectCollaborativeCanvas(result.current.canvas)
  })

  const getSource = () =>
    result.current.canvas
      .getState()
      .getNodes()
      .find(({ id }) => id === 'source')!.data as T
  return {
    edit: (update: (config: R) => void) => act(() => update(result.current.config)),
    getConfig: () => result.current.config,
    getSource,
    expectSource: (expected: Partial<T>) => {
      expect(getSource()).toMatchObject(expected)
    },
    expectSelectors: (...expected: ValueSelector[]) => {
      expect(
        result.current.canvas
          .getState()
          .getNodes()
          .find(({ id }) => id === 'consumer')?.data,
      ).toMatchObject({
        variables: expected.map((value_selector, index) => ({
          variable: `input${index}`,
          value_selector,
        })),
      })
    },
    expectHandles: (...handles: string[]) => {
      expect(
        result.current.canvas.getState().edges.map(({ sourceHandle }) => sourceHandle),
      ).toEqual(handles)
    },
  }
}

function expectUndoRedo(verifyOriginal: () => void, verifyEdited: () => void) {
  verifyEdited()
  act(() => {
    expect(collaborationManager.undo()).toBe(true)
  })
  verifyOriginal()
  expect(collaborationManager.canUndo()).toBe(false)
  act(() => {
    expect(collaborationManager.redo()).toBe(true)
  })
  verifyEdited()
  expect(collaborationManager.canRedo()).toBe(false)
}

it('restores an IF/ELSE case and its connection in one undo', async () => {
  const defaults = IfElseDefault.defaultValue
  const firstCase = { case_id: 'true', logical_operator: LogicalOperator.and, conditions: [] }
  const otherCase = { ...firstCase, case_id: 'else-if' }
  const source: IfElseNodeType = {
    type: BlockEnum.IfElse,
    title: 'IF/ELSE',
    desc: '',
    ...defaults,
    isInIteration: false,
    isInLoop: false,
    cases: [firstCase, otherCase],
  }
  const view = await renderConfig(useIfElse, source, [], otherCase.case_id)
  view.edit((config) => config.handleRemoveCase(otherCase.case_id))
  expectUndoRedo(
    () => {
      view.expectSource({ cases: [firstCase, otherCase] })
      view.expectHandles(otherCase.case_id)
    },
    () => {
      view.expectSource({ cases: [firstCase] })
      view.expectHandles()
    },
  )
})

it.each([ErrorHandleTypeEnum.none, ErrorHandleTypeEnum.defaultValue])(
  'undoes changing the failure branch to %s and restores its connection',
  async (strategy) => {
    const source: CodeNodeType = {
      type: BlockEnum.Code,
      title: 'Code',
      desc: '',
      code_language: CodeLanguage.python3,
      code: '',
      variables: [],
      outputs: {},
      error_strategy: ErrorHandleTypeEnum.failBranch,
    }
    const view = await renderConfig(useErrorHandle, source, [], ErrorHandleTypeEnum.failBranch)
    view.edit((config) => config.handleErrorHandleTypeChange(strategy, source))
    expectUndoRedo(
      () => {
        view.expectSource({ error_strategy: ErrorHandleTypeEnum.failBranch })
        view.expectHandles(ErrorHandleTypeEnum.failBranch)
      },
      () => {
        expect(view.getSource().error_strategy ?? ErrorHandleTypeEnum.none).toBe(strategy)
        view.expectHandles()
      },
    )
  },
)

it.each(['rename', 'delete'] as const)(
  'undoes Start variable %s with its downstream reference',
  async (action) => {
    const original = createVariable('query')
    const renamed = createVariable('prompt')
    const source: StartNodeType = {
      type: BlockEnum.Start,
      title: 'Start',
      desc: '',
      variables: [original],
    }
    const view = await renderConfig(useStart, source, [['source', 'query']])
    if (action === 'rename') {
      view.edit((config) =>
        config.handleVarListChange([renamed], {
          index: 0,
          payload: { type: ChangeType.changeVarName, payload: { beforeKey: 'query' } },
        }),
      )
    } else {
      view.edit((config) =>
        config.handleVarListChange([], {
          index: 0,
          payload: { type: ChangeType.remove, payload: { beforeKey: 'query' } },
        }),
      )
      view.edit((config) => config.onRemoveVarConfirm())
    }
    expectUndoRedo(
      () => {
        view.expectSource({ variables: [original] })
        view.expectSelectors(['source', 'query'])
      },
      () => {
        view.expectSource({ variables: action === 'rename' ? [renamed] : [] })
        view.expectSelectors(action === 'rename' ? ['source', 'prompt'] : [])
      },
    )
  },
)

it.each(['rename', 'delete'] as const)(
  'undoes Code output %s with its downstream reference',
  async (action) => {
    const output = { type: VarType.string, children: null }
    const source: CodeNodeType = {
      type: BlockEnum.Code,
      title: 'Code',
      desc: '',
      code_language: CodeLanguage.python3,
      code: 'def main(): return {"value": "example"}',
      variables: [],
      outputs: { value: output },
    }
    const view = await renderConfig(useCode, source, [['source', 'value']])
    if (action === 'rename')
      view.edit((config) => config.handleVarsChange({ answer: output }, 0, 'answer'))
    else {
      view.edit((config) => config.handleRemoveVariable(0))
      view.edit((config) => config.onRemoveVarConfirm())
    }
    expectUndoRedo(
      () => {
        expect(view.getSource().outputs).toEqual({ value: output })
        expect(view.getConfig().outputKeyOrders).toEqual(['value'])
        view.expectSelectors(['source', 'value'])
      },
      () => {
        expect(view.getSource().outputs).toEqual(action === 'rename' ? { answer: output } : {})
        expect(view.getConfig().outputKeyOrders).toEqual(action === 'rename' ? ['answer'] : [])
        view.expectSelectors(action === 'rename' ? ['source', 'answer'] : [])
      },
    )
  },
)

const group = { groupId: 'g1', group_name: 'Group1', output_type: VarType.string, variables: [] }
const otherGroup = { ...group, groupId: 'g2', group_name: 'Group2' }

it.each(['enable', 'disable', 'rename', 'delete'] as const)(
  'undoes Variable Assigner group %s and its downstream reference changes',
  async (action) => {
    const enabled = action !== 'enable'
    const advanced_settings = { group_enabled: enabled, groups: [group, otherGroup] }
    const source: VariableAssignerNodeType = {
      type: BlockEnum.VariableAssigner,
      title: 'Aggregator',
      desc: '',
      advanced_settings,
      variables: [],
      output_type: VarType.string,
    }
    const root = ['source', 'output']
    const first = ['source', group.group_name, 'output']
    const second = ['source', otherGroup.group_name, 'output']
    const before = enabled ? [first, second] : [root]
    const view = await renderConfig(useVariableAssigner, source, before)
    const renamedGroup = { ...group, group_name: 'First' }
    const after = {
      enable: { groups: [group, otherGroup], selectors: [first] },
      disable: { groups: [group, otherGroup], selectors: [root, []] },
      rename: {
        groups: [renamedGroup, otherGroup],
        selectors: [['source', 'First', 'output'], second],
      },
      delete: { groups: [group], selectors: [first, []] },
    }[action]
    view.edit((config) => {
      if (action === 'rename')
        config.handleVarGroupNameChange(group.groupId)(renamedGroup.group_name)
      else if (action === 'delete') config.handleGroupRemoved(otherGroup.groupId)()
      else config.handleGroupEnabledChange(!enabled)
    })
    if (action === 'delete' || action === 'disable')
      view.edit((config) => config.onRemoveVarConfirm())
    expectUndoRedo(
      () => {
        view.expectSource({ advanced_settings })
        view.expectSelectors(...before)
      },
      () => {
        view.expectSource({
          advanced_settings: { group_enabled: action !== 'disable', groups: after.groups },
        })
        view.expectSelectors(...after.selectors)
      },
    )
  },
)

it('undoes a Parameter Extractor rename with its downstream reference', async () => {
  const param = { name: 'original', type: VarType.string, description: 'Text' }
  const renamed = { ...param, name: 'updated' }
  const view = await renderConfig(useParameterExtractor, createParameterNode([param]).data, [
    ['source', param.name],
  ])
  view.edit((config) =>
    config.handleExactParamsChange([renamed], {
      type: ChangeType.changeVarName,
      payload: { beforeKey: param.name, afterKey: renamed.name },
    }),
  )
  expectUndoRedo(
    () => {
      view.expectSource({ parameters: [param] })
      view.expectSelectors(['source', param.name])
    },
    () => {
      view.expectSource({ parameters: [renamed] })
      view.expectSelectors(['source', renamed.name])
    },
  )
})

it('undoes a Webhook parameter deletion with its downstream reference', async () => {
  const param = { name: 'query', type: VarType.string, required: true }
  const variable = {
    variable: param.name,
    label: 'param',
    value_selector: [],
    value_type: VarType.string,
  }
  const source: WebhookTriggerNodeType = {
    type: BlockEnum.TriggerWebhook,
    title: 'Webhook',
    desc: '',
    method: 'GET',
    content_type: 'application/json',
    headers: [],
    body: [],
    async_mode: true,
    status_code: 200,
    response_body: '',
    params: [param],
    variables: [variable],
  }
  const view = await renderConfig(useWebhook, source, [['source', param.name]])
  view.edit((config) => config.handleParamsChange([]))
  expectUndoRedo(
    () => {
      view.expectSource({ params: [param], variables: [variable] })
      view.expectSelectors(['source', param.name])
    },
    () => {
      view.expectSource({ params: [], variables: [] })
      view.expectSelectors([])
    },
  )
})

const formInput: ParagraphFormInput = {
  type: InputVarType.paragraph,
  output_variable_name: 'answer',
  default: { type: 'constant', selector: [], value: '' },
}
const approve = { id: 'approve', title: 'Approve', button_style: 'primary' } as const
const reject = { id: 'reject', title: 'Reject', button_style: 'default' } as const
const human: HumanInputNodeType = {
  type: BlockEnum.HumanInput,
  title: 'Approval',
  desc: '',
  delivery_methods: [{ id: 'webapp', type: 'webapp', enabled: true }],
  form_content: 'Answer {{#$output.answer#}}',
  inputs: [formInput],
  user_actions: [approve, reject],
  timeout: 1,
  timeout_unit: 'day',
}

it('undoes a Human Input output rename with its downstream reference', async () => {
  const renamed = { ...formInput, output_variable_name: 'response' }
  const view = await renderConfig(useHumanInput, human, [['source', 'answer']], approve.id)
  view.edit((config) => config.handleFormInputItemRename(renamed, 'answer'))
  expectUndoRedo(
    () => {
      view.expectSource({ inputs: [formInput], form_content: human.form_content })
      view.expectSelectors(['source', 'answer'])
    },
    () => {
      view.expectSource({ inputs: [renamed], form_content: 'Answer {{#$output.response#}}' })
      view.expectSelectors(['source', 'response'])
    },
  )
})

it.each(['rename', 'delete'] as const)(
  'undoes Human Input action %s and restores its original connection',
  async (action) => {
    const renamed = { ...approve, id: 'accept' }
    const view = await renderConfig(useHumanInput, human, [], approve.id)
    view.edit((config) => {
      if (action === 'rename') config.handleUserActionChange(0, renamed)
      else config.handleUserActionDelete(approve.id)
    })
    expectUndoRedo(
      () => {
        view.expectSource({ user_actions: [approve, reject] })
        view.expectHandles(approve.id)
      },
      () => {
        view.expectSource({ user_actions: action === 'rename' ? [renamed, reject] : [reject] })
        view.expectHandles(...(action === 'rename' ? [renamed.id] : []))
      },
    )
  },
)
