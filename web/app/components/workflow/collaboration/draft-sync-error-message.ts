import type { TFunction } from 'i18next'
import { DraftSyncError } from './core/draft-sync-error'

export const getDraftSyncErrorMessage = (error: unknown, t: TFunction<['workflow']>) => {
  if (!(error instanceof DraftSyncError)) return

  switch (error.code) {
    case 'offline':
      return t(($) => $['collaboration.draftSyncOffline'])
    case 'timeout':
      return t(($) => $['collaboration.draftSyncTimeout'])
    case 'clear-not-ready':
      return t(($) => $['collaboration.draftClearNotReady'])
  }
}
