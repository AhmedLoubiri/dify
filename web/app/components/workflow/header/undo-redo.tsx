import { IconButton } from '@langgenius/dify-ui/icon-button'
import { Separator } from '@langgenius/dify-ui/separator'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { useNodesReadOnly } from '../hooks/use-workflow'
import { useWorkflowHistoryStatus } from '../hooks/use-workflow-history'
import TipPopup from '../operator/tip-popup'
import ViewWorkflowHistory from './view-workflow-history'

type UndoRedoProps = { handleUndo: () => void; handleRedo: () => void }
function UndoRedo({ handleUndo, handleRedo }: UndoRedoProps) {
  const { t } = useTranslation(['workflow'])
  const { isCollaborative, canUndo, canRedo } = useWorkflowHistoryStatus()
  const { nodesReadOnly } = useNodesReadOnly()

  return (
    <div className="flex items-center space-x-0.5 rounded-lg border-[0.5px] border-components-actionbar-border bg-components-actionbar-bg p-0.5 shadow-lg backdrop-blur-[5px]">
      <TipPopup title={t(($) => $['common.undo'], { ns: 'workflow' })} shortcut="workflow.undo">
        <IconButton
          size="lg"
          className="rounded-md"
          aria-label={t(($) => $['common.undo'], { ns: 'workflow' })}
          data-tooltip-id="workflow.undo"
          disabled={nodesReadOnly || !canUndo}
          focusableWhenDisabled
          onClick={handleUndo}
        >
          <span aria-hidden className="i-ri-arrow-go-back-line size-4" />
        </IconButton>
      </TipPopup>
      <TipPopup title={t(($) => $['common.redo'], { ns: 'workflow' })} shortcut="workflow.redo">
        <IconButton
          size="lg"
          className="rounded-md"
          aria-label={t(($) => $['common.redo'], { ns: 'workflow' })}
          data-tooltip-id="workflow.redo"
          disabled={nodesReadOnly || !canRedo}
          focusableWhenDisabled
          onClick={handleRedo}
        >
          <span aria-hidden className="i-ri-arrow-go-forward-fill size-4" />
        </IconButton>
      </TipPopup>
      {isCollaborative ? null : (
        <>
          <Separator orientation="vertical" className="mx-0.5 h-3.5" />
          <ViewWorkflowHistory />
        </>
      )}
    </div>
  )
}

export default memo(UndoRedo)
