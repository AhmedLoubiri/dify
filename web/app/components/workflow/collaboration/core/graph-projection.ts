import type { Edge, Node } from '../../types'
import { isEqual } from 'es-toolkit/predicate'
import { BlockEnum } from '../../types'

export function projectValidGraph(rawNodes: Node[], rawEdges: Edge[]) {
  const childrenByParent = new Map<string, Node[]>()
  const nodes: Node[] = []

  for (const node of rawNodes) {
    if (!node.parentId) {
      nodes.push(node)
      continue
    }
    const siblings = childrenByParent.get(node.parentId)
    if (siblings) siblings.push(node)
    else childrenByParent.set(node.parentId, [node])
  }

  for (const node of nodes) {
    const children = childrenByParent.get(node.id)
    if (children) nodes.push(...children)
  }

  const validIds = new Set(nodes.map((node) => node.id))
  return {
    nodes: nodes.map((node) => {
      const { _children, type } = node.data
      if (!_children && type !== BlockEnum.Iteration && type !== BlockEnum.Loop) return node

      const children = childrenByParent.get(node.id) ?? []
      const childrenById = new Map(children.map((child) => [child.id, child.data.type]))
      const orderedIds = new Set([
        ...(_children ?? []).map((child) => child.nodeId),
        ...childrenById.keys(),
      ])
      const projectedChildren = Array.from(orderedIds).flatMap((nodeId) => {
        const nodeType = childrenById.get(nodeId)
        return nodeType ? [{ nodeId, nodeType }] : []
      })
      return isEqual(_children, projectedChildren)
        ? node
        : { ...node, data: { ...node.data, _children: projectedChildren } }
    }),
    edges: rawEdges.filter(({ source, target }) => validIds.has(source) && validIds.has(target)),
  }
}

export function sanitizeNodeForBroadcast(node: Node): Node {
  const hasPanelSelection = node.data && Object.hasOwn(node.data, 'selected')
  if (!Object.hasOwn(node, 'selected') && !hasPanelSelection) return node

  const { selected: _selected, ...shared } = node
  if (hasPanelSelection) {
    const { selected: _panelSelected, ...data } = node.data
    shared.data = data
  }
  return shared
}

export function sanitizeEdgeForBroadcast(edge: Edge): Edge {
  if (!edge.data || !Object.hasOwn(edge.data, '_connectedNodeIsSelected')) return edge

  const { _connectedNodeIsSelected: _selected, ...data } = edge.data
  return { ...edge, data }
}
