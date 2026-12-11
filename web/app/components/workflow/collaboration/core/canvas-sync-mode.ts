import type { Shape } from '../../store/workflow'
import { WorkflowVersion } from '../../types'

export type CanvasSyncMode = 'live-edit' | 'live-readonly' | 'frozen-preview'

export const selectCanvasSyncMode = (
  state: Pick<Shape, 'historyWorkflowData' | 'isRestoring' | 'currentVersion'>,
): CanvasSyncMode => {
  if (state.historyWorkflowData) return 'frozen-preview'
  if (!state.isRestoring) return 'live-edit'
  return state.currentVersion?.version === WorkflowVersion.Draft
    ? 'live-readonly'
    : 'frozen-preview'
}
