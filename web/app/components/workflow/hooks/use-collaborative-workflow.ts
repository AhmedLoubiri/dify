import type { GraphMutationOptions } from '../collaboration/core/collaboration-manager'
import type { Edge, Node } from '../types'
import { useCallback, useMemo } from 'react'
import { useStoreApi } from 'reactflow'
import { collaborationManager } from '../collaboration/core/collaboration-manager'
import {
  sanitizeEdgeForBroadcast,
  sanitizeNodeForBroadcast,
} from '../collaboration/core/graph-projection'

export const useCollaborativeWorkflow = () => {
  const store = useStoreApi()
  const { setNodes: collabSetNodes, setEdges: collabSetEdges } = collaborationManager

  const setNodes = useCallback(
    (
      newNodes: Node[],
      shouldBroadcast: boolean = true,
      options: GraphMutationOptions | string = 'use-collaborative-workflow:setNodes',
    ) => {
      const { getNodes, setNodes: reactFlowSetNodes } = store.getState()
      const oldNodes = getNodes()
      if (shouldBroadcast) {
        if (!collaborationManager.canApplyLocalGraphMutation()) return false

        collabSetNodes(
          oldNodes.map(sanitizeNodeForBroadcast),
          newNodes.map(sanitizeNodeForBroadcast),
          options,
        )
      }
      reactFlowSetNodes(newNodes)
      return true
    },
    [store, collabSetNodes],
  )

  const setEdges = useCallback(
    (newEdges: Edge[], shouldBroadcast: boolean = true, options?: GraphMutationOptions) => {
      const { edges, setEdges: reactFlowSetEdges } = store.getState()
      if (shouldBroadcast) {
        if (!collaborationManager.canApplyLocalGraphMutation()) return false

        collabSetEdges(
          edges.map(sanitizeEdgeForBroadcast),
          newEdges.map(sanitizeEdgeForBroadcast),
          options,
        )
      }

      reactFlowSetEdges(newEdges)
      return true
    },
    [store, collabSetEdges],
  )

  const setGraph = useCallback(
    (nodes: Node[], edges: Edge[], shouldBroadcast = true, options?: GraphMutationOptions) => {
      if (shouldBroadcast) {
        if (!collaborationManager.canApplyLocalGraphMutation()) return false

        collaborationManager.setGraph(nodes, edges, options)
      }
      const state = store.getState()
      state.setNodes(nodes)
      state.setEdges(edges)
      return true
    },
    [store],
  )

  const collaborativeStore = useCallback(() => {
    const state = store.getState()
    return {
      nodes: state.getNodes(),
      edges: state.edges,

      setNodes,
      setEdges,
      setGraph,
    }
  }, [store, setNodes, setEdges, setGraph])

  return useMemo(
    () => ({
      getState: collaborativeStore,
      setNodes,
      setEdges,
      setGraph,
    }),
    [collaborativeStore, setEdges, setNodes, setGraph],
  )
}
