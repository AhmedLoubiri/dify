import type { ValueSelector } from '../../types'
import type { VarGroupItem, VariableAssignerNodeType } from './types'
import { useTimeout } from '@langgenius/dify-ui/use-timeout'
import { useCallback, useRef, useState } from 'react'
import useNodeCrud from '@/app/components/workflow/nodes/_base/hooks/use-node-crud'
import useInspectVarsCrud from '../../hooks/use-inspect-vars-crud'
import { useNodesReadOnly, useWorkflow } from '../../hooks/use-workflow'
import { useRunInUndoGroup } from '../../hooks/use-workflow-history'
import { useGetAvailableVars } from './hooks'
import {
  addGroup,
  filterVarByType,
  removeGroupByIndex,
  renameGroup,
  toggleGroupEnabled,
  updateNestedVarGroupItem,
  updateRootVarGroupItem,
} from './use-config.helpers'

const useConfig = (id: string, payload: VariableAssignerNodeType) => {
  const { deleteNodeInspectorVars, renameInspectVarName } = useInspectVarsCrud()
  const { nodesReadOnly: readOnly } = useNodesReadOnly()
  const { handleOutVarRenameChange, isVarUsedInNodes, removeUsedVarInNodes } = useWorkflow()
  const runInUndoGroup = useRunInUndoGroup()

  const { inputs, setInputs } = useNodeCrud<VariableAssignerNodeType>(id, payload)
  const isEnableGroup = !!inputs.advanced_settings?.group_enabled

  // Not Enable Group
  const handleListOrTypeChange = useCallback(
    (payload: VarGroupItem) => {
      setInputs(updateRootVarGroupItem(inputs, payload))
    },
    [inputs, setInputs],
  )

  const handleListOrTypeChangeInGroup = useCallback(
    (groupId: string) => {
      return (payload: VarGroupItem) => {
        setInputs(updateNestedVarGroupItem(inputs, groupId, payload))
      }
    },
    [inputs, setInputs],
  )

  const getAvailableVars = useGetAvailableVars()

  const [isShowRemoveVarConfirm, setIsShowRemoveVarConfirm] = useState(false)

  const [removedVars, setRemovedVars] = useState<ValueSelector[]>([])
  const [removeType, setRemoveType] = useState<'group' | 'enableChanged'>('group')
  const [removedGroupIndex, setRemovedGroupIndex] = useState<number>(-1)
  const handleGroupRemoved = useCallback(
    (groupId: string) => {
      return () => {
        const groups = inputs.advanced_settings?.groups ?? []
        const index = groups.findIndex((item) => item.groupId === groupId)
        if (index < 0) return

        const groupName = groups[index]!.group_name
        if (isVarUsedInNodes([id, groupName, 'output'])) {
          setIsShowRemoveVarConfirm(true)
          setRemovedVars([[id, groupName, 'output']])
          setRemoveType('group')
          setRemovedGroupIndex(index)
          return
        }
        setInputs(removeGroupByIndex(inputs, index))
      }
    },
    [id, inputs, isVarUsedInNodes, setInputs],
  )

  const handleGroupEnabledChange = useCallback(
    (enabled: boolean) => {
      const groups = inputs.advanced_settings?.groups ?? []

      if (!enabled) {
        const usedGroups = groups
          .slice(1)
          .filter((item) => isVarUsedInNodes([id, item.group_name, 'output']))
        if (usedGroups.length > 0) {
          setIsShowRemoveVarConfirm(true)
          setRemovedVars(usedGroups.map((item) => [id, item.group_name, 'output']))
          setRemoveType('enableChanged')
          return
        }
      }

      runInUndoGroup(() => {
        const nextInputs = toggleGroupEnabled({ inputs, enabled })
        const firstGroup = nextInputs.advanced_settings?.groups[0]
        if (firstGroup) {
          const rootOutput = [id, 'output']
          const groupOutput = [id, firstGroup.group_name, 'output']
          handleOutVarRenameChange(
            id,
            enabled ? rootOutput : groupOutput,
            enabled ? groupOutput : rootOutput,
          )
        }
        setInputs(nextInputs)
      })
      deleteNodeInspectorVars(id)
    },
    [
      deleteNodeInspectorVars,
      handleOutVarRenameChange,
      id,
      inputs,
      isVarUsedInNodes,
      runInUndoGroup,
      setInputs,
    ],
  )

  const handleAddGroup = useCallback(() => {
    setInputs(addGroup(inputs))
    deleteNodeInspectorVars(id)
  }, [deleteNodeInspectorVars, id, inputs, setInputs])

  // record the first old name value
  const oldNameRef = useRef<Record<string, string>>({})

  const renameTimeout = useTimeout()

  const renameInspectNameWithDebounce = useCallback(
    (nodeId: string, newName: string) => {
      renameTimeout.start(500, () => {
        const oldName = oldNameRef.current[nodeId]
        renameInspectVarName(nodeId, oldName!, newName)
        delete oldNameRef.current[nodeId]
      })
    },
    [renameInspectVarName, renameTimeout],
  )

  const handleVarGroupNameChange = useCallback(
    (groupId: string) => {
      return (name: string) => {
        const groups = inputs.advanced_settings?.groups ?? []
        const index = groups.findIndex((item) => item.groupId === groupId)
        if (index < 0) return

        const oldName = groups[index]!.group_name
        runInUndoGroup(() => {
          handleOutVarRenameChange(id, [id, oldName, 'output'], [id, name, 'output'])
          setInputs(renameGroup(inputs, groupId, name))
        })
        if (!(id in oldNameRef.current)) oldNameRef.current[id] = oldName
        renameInspectNameWithDebounce(id, name)
      }
    },
    [
      handleOutVarRenameChange,
      id,
      inputs,
      renameInspectNameWithDebounce,
      runInUndoGroup,
      setInputs,
    ],
  )

  const onRemoveVarConfirm = useCallback(() => {
    runInUndoGroup(() => {
      removedVars.forEach((v) => removeUsedVarInNodes(v))
      if (removeType === 'group') {
        if (removedGroupIndex >= 0) setInputs(removeGroupByIndex(inputs, removedGroupIndex))
      } else {
        const firstGroup = inputs.advanced_settings?.groups[0]
        if (firstGroup)
          handleOutVarRenameChange(id, [id, firstGroup.group_name, 'output'], [id, 'output'])
        setInputs(toggleGroupEnabled({ inputs, enabled: false }))
      }
    })
    setIsShowRemoveVarConfirm(false)
  }, [
    removedVars,
    removeType,
    removeUsedVarInNodes,
    inputs,
    setInputs,
    removedGroupIndex,
    runInUndoGroup,
    handleOutVarRenameChange,
    id,
  ])

  return {
    readOnly,
    inputs,
    handleListOrTypeChange,
    isEnableGroup,
    handleGroupEnabledChange,
    handleAddGroup,
    handleListOrTypeChangeInGroup,
    handleGroupRemoved,
    handleVarGroupNameChange,
    isShowRemoveVarConfirm,
    hideRemoveVarConfirm: () => setIsShowRemoveVarConfirm(false),
    onRemoveVarConfirm,
    getAvailableVars,
    filterVar: filterVarByType,
  }
}

export default useConfig
