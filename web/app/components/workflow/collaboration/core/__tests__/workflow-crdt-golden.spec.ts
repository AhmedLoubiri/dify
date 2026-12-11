import type { Edge, Node } from '../../../types'
import { Buffer } from 'node:buffer'
import { decodeImportBlobMeta, LoroDoc, LoroList, LoroMap, VersionVector } from 'loro-crdt'
import golden from '../../../../../../../api/tests/fixtures/workflow_crdt/golden.json'
import graph from '../../../../../../../api/tests/fixtures/workflow_crdt/graph.json'
import { projectValidGraph } from '../graph-projection'
import { createCollaborationTestEnvironment } from './test-collaboration-session'
import { createGoldenUpdates } from './workflow-crdt-peers'

const { createSession, setup, cleanup } = createCollaborationTestEnvironment()
const fromBase64 = (value: string) => Buffer.from(value, 'base64')

const load = (snapshot: Uint8Array) => {
  const doc = new LoroDoc()
  doc.import(snapshot)
  return doc
}

const project = (doc: LoroDoc) => {
  const nodes = doc.getMap('nodes')
  return projectValidGraph(
    nodes.keys().map((id) => {
      const node = nodes.get(id)
      if (!(node instanceof LoroMap)) throw new TypeError(`Missing node map for ${id}`)
      return node.toJSON() as Node
    }),
    doc.getMap('edges').values() as Edge[],
  )
}

beforeEach(setup)
afterEach(cleanup)

it('imports the Python snapshot and version with the same layout as the collaboration manager', async () => {
  const doc = load(fromBase64(golden.python.snapshot))
  const session = await createSession()
  session.manager.setGraph(graph.nodes as Node[], graph.edges as Edge[])
  const frontend = load(session.server.export({ mode: 'snapshot' }))

  const raw = doc.toJSON()
  expect(raw).toEqual(frontend.toJSON())
  expect(raw.nodes.start.data).not.toHaveProperty('selected')
  expect(raw.edges['start-llm'].data).not.toHaveProperty('_connectedNodeIsSelected')
  expect(doc.oplogVersion().toJSON()).toEqual(
    VersionVector.decode(fromBase64(golden.python.version)).toJSON(),
  )
  expect(project(doc)).toEqual(golden.python.projected)

  const nodes = doc.getMap('nodes')
  const llm = nodes.get('llm')
  const tool = nodes.get('tool')
  if (!(llm instanceof LoroMap) || !(tool instanceof LoroMap))
    throw new TypeError('Missing node maps')
  const llmData = llm.get('data')
  const toolData = tool.get('data')
  if (!(llmData instanceof LoroMap) || !(toolData instanceof LoroMap))
    throw new TypeError('Missing data maps')
  expect(llmData.get('prompt_template')).toBeInstanceOf(LoroList)
  expect(toolData.get('variables')).toBeInstanceOf(LoroList)
  expect(toolData.get('parameters')).toBeInstanceOf(LoroList)
  expect(doc.getMap('edges').get('start-llm')).not.toBeInstanceOf(LoroMap)
})

it('exports concurrent JS deltas from the Python version and projects hidden descendants without deleting them', () => {
  const base = fromBase64(golden.python.snapshot)
  const updates = createGoldenUpdates(base, fromBase64(golden.python.version))
  const doc = load(base)
  for (const bytes of [updates.deleteParent, updates.appendPrompt, updates.editChild]) {
    expect(decodeImportBlobMeta(bytes, true).mode).toBe('update')
    const { pending } = doc.import(bytes)
    expect(pending?.size ?? 0).toBe(bytes === updates.appendPrompt ? 1 : 0)
  }
  const raw = doc.toJSON()
  expect(raw).toEqual(load(fromBase64(golden.javascript.snapshot)).toJSON())
  expect(doc.oplogVersion().toJSON()).toEqual(
    VersionVector.decode(fromBase64(golden.javascript.version)).toJSON(),
  )
  expect(raw.nodes['iteration-child'].data.title).toBe('Edited by collaborator')
  expect(raw.nodes).toHaveProperty('iteration-grandchild')
  expect(raw.edges).toHaveProperty('iteration-child-link')

  const projected = project(doc)
  expect(projected).toEqual(golden.javascript.projected)
  expect(projected.nodes.find(({ id }) => id === 'loop')?.data._children).toEqual([
    { nodeId: 'loop-child-b', nodeType: 'code' },
    { nodeId: 'loop-child-a', nodeType: 'code' },
  ])
  expect(doc.toJSON()).toEqual(raw)
})
