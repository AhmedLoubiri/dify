import type { Viewport } from 'reactflow'
import { createLocalStorageState } from 'foxact/create-local-storage-state'

const [useDraftViewports] = createLocalStorageState<Record<string, Viewport>>(
  'workflow-draft-viewports',
)

export const useDraftViewport = (appId?: string) => {
  const [viewports, setViewports] = useDraftViewports()
  const viewport = appId ? viewports?.[appId] : undefined
  const saveViewport = (nextViewport: Viewport) => {
    if (appId) setViewports((previous) => ({ ...previous, [appId]: nextViewport }))
  }
  return [viewport, saveViewport] as const
}
