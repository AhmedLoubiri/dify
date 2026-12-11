import {
  AlertDialog,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { ORPCError } from '@orpc/client'
import { useMutation } from '@tanstack/react-query'
import { isPlainObject } from 'es-toolkit/predicate'
import { dump } from 'js-yaml'
import { useTranslation } from 'react-i18next'
import { collaborationManager } from '@/app/components/workflow/collaboration/core/collaboration-manager'
import { consoleClient } from '@/service/console'
import { downloadBlob } from '@/utils/download'
import { loadYaml } from '@/utils/yaml'

// The authorized export supplies the app's DSL version, settings and dependency metadata.
async function downloadConflictBackup(appId: string, appName: string) {
  if (!collaborationManager.exportConflictLocalGraph(appId))
    throw new Error('The offline workflow backup is unavailable.')

  const response = await consoleClient.apps.byAppId.export.get({
    params: { app_id: appId },
    query: { format: 'yaml', include_secret: false },
  })
  const graph = collaborationManager.exportConflictLocalGraph(appId)
  if (!graph) throw new Error('The offline workflow backup is unavailable.')

  const dsl: unknown = response instanceof Blob ? undefined : loadYaml(response.data)
  if (!isPlainObject(dsl) || !isPlainObject(dsl.workflow))
    throw new Error('The app export did not contain workflow DSL.')

  downloadBlob({
    data: new Blob([dump({ ...dsl, workflow: { ...dsl.workflow, graph } })], {
      type: 'application/yaml',
    }),
    fileName: `${appName}-offline.yml`,
  })
}

export function WorkflowEpochConflictDialog({
  appId,
  appName,
  open,
  canExport,
}: {
  appId: string
  appName: string
  open: boolean
  canExport: boolean
}) {
  const { t } = useTranslation(['workflow', 'app', 'common'])
  const resolution = useMutation({
    meta: { errorToast: false },
    mutationFn: async (backup: boolean) => {
      if (backup) await downloadConflictBackup(appId, appName)
      const resolved = await collaborationManager.resolveEpochConflict('accept-server', appId)
      if (!resolved) throw new Error('The offline workflow conflict is still pending.')
    },
    onError: (error) => {
      if (error instanceof ORPCError)
        collaborationManager.handleDraftRequestFailure(appId, error.status)
    },
  })

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen) details.cancel()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(($) => $['collaboration.epochConflictTitle'])}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(($) => $['collaboration.epochConflictDescription'])}
          </AlertDialogDescription>
          {resolution.isError && (
            <p role="alert" className="system-sm-regular text-text-destructive">
              {resolution.variables
                ? t(($) => $.exportFailed, { ns: 'app' })
                : t(($) => $['actionMsg.modifiedUnsuccessfully'], { ns: 'common' })}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialogConfirmButton
              type="button"
              variant="secondary"
              disabled={resolution.isPending}
              loading={resolution.isPending && resolution.variables === false}
              onClick={() => resolution.mutate(false)}
            >
              {t(($) => $['collaboration.epochConflictDiscard'])}
            </AlertDialogConfirmButton>
            {canExport && (
              <AlertDialogConfirmButton
                type="button"
                tone="default"
                disabled={resolution.isPending}
                loading={resolution.isPending && resolution.variables === true}
                onClick={() => resolution.mutate(true)}
              >
                {t(($) => $['collaboration.epochConflictExport'])}
              </AlertDialogConfirmButton>
            )}
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
