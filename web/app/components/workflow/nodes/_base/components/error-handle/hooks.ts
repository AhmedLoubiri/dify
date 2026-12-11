import type { DefaultValueForm } from './types'
import type { CommonNodeType } from '@/app/components/workflow/types'
import { useCallback, useMemo, useState } from 'react'
import { useEdgesInteractions } from '../../../../hooks/use-edges-interactions'
import { useNodeDataUpdate } from '../../../../hooks/use-node-data-update'
import { useRunInUndoGroup } from '../../../../hooks/use-workflow-history'
import { ErrorHandleTypeEnum } from './types'
import { getDefaultValue } from './utils'

export const useDefaultValue = (id: string) => {
  const { handleNodeDataUpdateWithSyncDraft } = useNodeDataUpdate()
  const handleFormChange = useCallback(
    ({ key, value, type }: DefaultValueForm, data: CommonNodeType) => {
      const default_value = data.default_value || []
      const index = default_value.findIndex((form) => form.key === key)

      if (index > -1) {
        const newDefaultValue = default_value.map((form) => {
          if (form.key !== key) return form
          // clone the entry so we do not mutate the original reference (which would block CRDT diffs)
          return {
            ...form,
            value,
          }
        })
        handleNodeDataUpdateWithSyncDraft({
          id,
          data: {
            default_value: newDefaultValue,
          },
        })
        return
      }

      handleNodeDataUpdateWithSyncDraft({
        id,
        data: {
          default_value: [
            ...default_value,
            {
              key,
              value,
              type,
            },
          ],
        },
      })
    },
    [handleNodeDataUpdateWithSyncDraft, id],
  )

  return {
    handleFormChange,
  }
}

export const useErrorHandle = (id: string, data: CommonNodeType) => {
  const initCollapsed = useMemo(() => {
    if (data.error_strategy === ErrorHandleTypeEnum.none) return true

    return false
  }, [data.error_strategy])
  const [collapsed, setCollapsed] = useState(initCollapsed)
  const { handleNodeDataUpdateWithSyncDraft } = useNodeDataUpdate()
  const { handleEdgeDeleteByDeleteBranch } = useEdgesInteractions()
  const runInUndoGroup = useRunInUndoGroup()

  const handleErrorHandleTypeChange = useCallback(
    (value: ErrorHandleTypeEnum, data: CommonNodeType) => {
      if (data.error_strategy === value) return

      runInUndoGroup(() => {
        handleNodeDataUpdateWithSyncDraft({
          id,
          data: {
            error_strategy: value === ErrorHandleTypeEnum.none ? undefined : value,
            default_value:
              value === ErrorHandleTypeEnum.defaultValue ? getDefaultValue(data) : undefined,
          },
        })
        if (value !== ErrorHandleTypeEnum.failBranch)
          handleEdgeDeleteByDeleteBranch(id, ErrorHandleTypeEnum.failBranch)
      })
      setCollapsed(value === ErrorHandleTypeEnum.none)
    },
    [id, handleNodeDataUpdateWithSyncDraft, handleEdgeDeleteByDeleteBranch, runInUndoGroup],
  )

  return {
    collapsed,
    setCollapsed,
    handleErrorHandleTypeChange,
  }
}
