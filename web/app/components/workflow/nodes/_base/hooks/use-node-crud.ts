import type { GraphMutationOptions } from '../../../collaboration/core/collaboration-manager'
import type { CommonNodeType } from '@/app/components/workflow/types'
import { useCallback, useEffect, useRef } from 'react'
import { useNodeDataUpdate } from '../../../hooks/use-node-data-update'

const useNodeCrud = <T>(id: string, data: CommonNodeType<T>) => {
  const { handleNodeDataUpdateWithSyncDraft } = useNodeDataUpdate()
  const updateRef = useRef(handleNodeDataUpdateWithSyncDraft)

  useEffect(() => {
    updateRef.current = handleNodeDataUpdateWithSyncDraft
  }, [handleNodeDataUpdateWithSyncDraft])

  const setInputs = useCallback(
    (newInputs: CommonNodeType<T>, options?: GraphMutationOptions) => {
      updateRef.current({ id, data: newInputs }, options)
    },
    [id],
  )

  return {
    inputs: data,
    setInputs,
  }
}

export default useNodeCrud
