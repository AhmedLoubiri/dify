import type { useStoreApi } from 'reactflow'
import type { Edge, Node } from '../types'
import type { WorkflowProviderOptions } from './workflow-test-providers'
import { createCollaborationTestEnvironment } from '../collaboration/core/__tests__/test-collaboration-session'
import { collaborationManager } from '../collaboration/core/collaboration-manager'

export const collaborativeResource = {
  kind: 'app',
  appId: 'app-1',
  mode: 'workflow',
  collaborationEnabled: true,
} as const satisfies WorkflowProviderOptions['resource']

export function asCollaborationStore(canvas: ReturnType<typeof useStoreApi>) {
  return {
    getState: () => ({ ...canvas.getState(), getEdges: () => canvas.getState().edges }),
  }
}

export function connectCollaborativeGraph(
  nodes: Node[],
  edges: Edge[] = [],
  canvas?: ReturnType<typeof useStoreApi>,
) {
  const collaboration = createCollaborationTestEnvironment()
  collaboration.setup()
  onTestFinished(collaboration.cleanup)
  return collaboration.createSession({
    appId: collaborativeResource.appId,
    manager: collaborationManager,
    nodes,
    edges,
    reactFlowStore: canvas ? asCollaborationStore(canvas) : undefined,
  })
}

export function connectCollaborativeCanvas(canvas: ReturnType<typeof useStoreApi>) {
  const { getNodes, edges } = canvas.getState()
  return connectCollaborativeGraph(getNodes(), edges, canvas)
}
