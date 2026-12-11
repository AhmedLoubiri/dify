import type { SelectorParam } from 'i18next'
import type { HttpMethod, WebhookHeader, WebhookParameter, WebhookTriggerNodeType } from './types'
import { useQueryClient } from '@tanstack/react-query'
import { useAtomValue } from 'jotai'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { editorAppIdAtom } from '@/app/components/workflow/editor-resource/state'
import useNodeCrud from '@/app/components/workflow/nodes/_base/hooks/use-node-crud'
import { toast } from '@/app/notifications'
import { consoleQuery } from '@/service/console'
import { useNodesReadOnly, useWorkflow } from '../../hooks/use-workflow'
import { useRunInUndoGroup } from '../../hooks/use-workflow-history'
import {
  updateContentType,
  updateMethod,
  updateSimpleField,
  updateSourceFields,
  updateWebhookUrls,
} from './use-config.helpers'

export const DEFAULT_STATUS_CODE = 200
export const MAX_STATUS_CODE = 399

const varKeyErrorSelectors = {
  'varKeyError.canNoBeEmpty': ($) => $['varKeyError.canNoBeEmpty'],
  'varKeyError.keyAlreadyExists': ($) => $['varKeyError.keyAlreadyExists'],
  'varKeyError.notStartWithNumber': ($) => $['varKeyError.notStartWithNumber'],
  'varKeyError.notValid': ($) => $['varKeyError.notValid'],
  'varKeyError.tooLong': ($) => $['varKeyError.tooLong'],
} satisfies Record<string, SelectorParam<'appDebug'>>

function isVarKeyErrorKey(key: string): key is keyof typeof varKeyErrorSelectors {
  return Object.hasOwn(varKeyErrorSelectors, key)
}

export const useConfig = (id: string, payload: WebhookTriggerNodeType) => {
  const { t } = useTranslation(['appDebug'])
  const { nodesReadOnly: readOnly } = useNodesReadOnly()
  const { inputs, setInputs } = useNodeCrud<WebhookTriggerNodeType>(id, payload)
  const appId = useAtomValue(editorAppIdAtom)
  const queryClient = useQueryClient()
  const { isVarUsedInNodes, removeUsedVarInNodes } = useWorkflow()
  const runInUndoGroup = useRunInUndoGroup()

  const notifyVarError = useCallback(
    (key: string) => {
      const fieldLabel =
        key === 'variableConfig.varName'
          ? t(($) => $['variableConfig.varName'], { ns: 'appDebug' })
          : key
      const message = isVarKeyErrorKey(key)
        ? t(varKeyErrorSelectors[key], { ns: 'appDebug', key: fieldLabel })
        : t(($) => $['varKeyError.keyAlreadyExists'], { ns: 'appDebug', key: fieldLabel })

      toast.error(message)
    },
    [t],
  )

  const handleMethodChange = useCallback(
    (method: HttpMethod) => {
      setInputs(updateMethod(inputs, method))
    },
    [inputs, setInputs],
  )

  const handleContentTypeChange = useCallback(
    (contentType: string) => {
      runInUndoGroup(() => {
        setInputs(
          updateContentType({ inputs, id, contentType, isVarUsedInNodes, removeUsedVarInNodes }),
        )
      })
    },
    [inputs, setInputs, id, isVarUsedInNodes, removeUsedVarInNodes, runInUndoGroup],
  )

  const handleSourceFieldsChange = useCallback(
    ({
      sourceType,
      nextData,
    }: Pick<Parameters<typeof updateSourceFields>[0], 'sourceType' | 'nextData'>) => {
      runInUndoGroup(() => {
        setInputs(
          updateSourceFields({
            inputs,
            id,
            sourceType,
            nextData,
            notifyError: notifyVarError,
            isVarUsedInNodes,
            removeUsedVarInNodes,
          }),
        )
      })
    },
    [id, inputs, isVarUsedInNodes, notifyVarError, removeUsedVarInNodes, runInUndoGroup, setInputs],
  )

  const handleParamsChange = useCallback(
    (nextData: WebhookParameter[]) => handleSourceFieldsChange({ sourceType: 'param', nextData }),
    [handleSourceFieldsChange],
  )
  const handleHeadersChange = useCallback(
    (nextData: WebhookHeader[]) => handleSourceFieldsChange({ sourceType: 'header', nextData }),
    [handleSourceFieldsChange],
  )
  const handleBodyChange = useCallback(
    (nextData: WebhookParameter[]) => handleSourceFieldsChange({ sourceType: 'body', nextData }),
    [handleSourceFieldsChange],
  )

  const handleAsyncModeChange = useCallback(
    (asyncMode: boolean) => {
      setInputs(updateSimpleField(inputs, 'async_mode', asyncMode))
    },
    [inputs, setInputs],
  )

  const handleStatusCodeChange = useCallback(
    (statusCode: number) => {
      setInputs(updateSimpleField(inputs, 'status_code', statusCode))
    },
    [inputs, setInputs],
  )

  const handleResponseBodyChange = useCallback(
    (responseBody: string) => {
      setInputs(updateSimpleField(inputs, 'response_body', responseBody))
    },
    [inputs, setInputs],
  )

  const generateWebhookUrl = useCallback(async () => {
    // Idempotency: if we already have a URL, just return it.
    if (inputs.webhook_url && inputs.webhook_url.length > 0) return

    if (!appId) return

    try {
      const response = await queryClient.query(
        consoleQuery.apps.byAppId.workflows.triggers.webhook.get.queryOptions({
          input: { params: { app_id: appId }, query: { node_id: id } },
          retry: false,
        }),
      )
      setInputs(updateWebhookUrls(inputs, response.webhook_url, response.webhook_debug_url), {
        origin: 'sys:hydrate',
      })
    } catch (error: unknown) {
      console.error('Failed to generate webhook URL:', error)
      setInputs(updateWebhookUrls(inputs, ''), { origin: 'sys:hydrate' })
    }
  }, [appId, id, inputs, setInputs, queryClient])

  return {
    readOnly,
    inputs,
    setInputs,
    handleMethodChange,
    handleContentTypeChange,
    handleHeadersChange,
    handleParamsChange,
    handleBodyChange,
    handleAsyncModeChange,
    handleStatusCodeChange,
    handleResponseBodyChange,
    generateWebhookUrl,
  }
}
