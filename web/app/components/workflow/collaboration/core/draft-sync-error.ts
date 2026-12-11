type DraftSyncErrorCode = 'offline' | 'timeout' | 'clear-not-ready'

export class DraftSyncError extends Error {
  readonly code: DraftSyncErrorCode

  constructor(code: DraftSyncErrorCode, options?: ErrorOptions) {
    super(code, options)
    this.name = 'DraftSyncError'
    this.code = code
  }
}
