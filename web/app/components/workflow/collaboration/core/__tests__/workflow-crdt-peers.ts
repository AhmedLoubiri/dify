import { LoroDoc, LoroList, LoroMap, VersionVector } from 'loro-crdt'

function startPeer(snapshot: Uint8Array, peerId: number) {
  const doc = new LoroDoc()
  doc.setPeerId(peerId)
  doc.import(snapshot)
  return doc
}

function nodeData(doc: LoroDoc, id: string) {
  const node = doc.getMap('nodes').get(id)
  if (!(node instanceof LoroMap)) throw new TypeError(`Missing node map for ${id}`)
  const data = node.get('data')
  if (!(data instanceof LoroMap)) throw new TypeError(`Missing data map for ${id}`)
  return data
}

export function createGoldenUpdates(snapshot: Uint8Array, version: Uint8Array) {
  const baseVersion = VersionVector.decode(version)
  const deleting = startPeer(snapshot, 1)
  const editing = startPeer(snapshot, 2)

  deleting.getMap('nodes').delete('iteration')
  const deleteParent = deleting.export({ mode: 'update', from: baseVersion })

  nodeData(editing, 'iteration-child').set('title', 'Edited by collaborator')
  const parameters = nodeData(editing, 'tool').get('parameters')
  if (!(parameters instanceof LoroList)) throw new TypeError('Missing tool parameter list')
  parameters.push({ name: 'limit', type: 'number' })
  const editChild = editing.export({ mode: 'update', from: baseVersion })

  const beforePrompt = editing.oplogVersion()
  const prompts = nodeData(editing, 'llm').get('prompt_template')
  if (!(prompts instanceof LoroList)) throw new TypeError('Missing LLM prompt list')
  prompts.push({ role: 'user', text: 'Use the supplied context.' })
  const appendPrompt = editing.export({ mode: 'update', from: beforePrompt })

  deleting.import(editChild)
  deleting.import(appendPrompt)
  return {
    deleteParent,
    editChild,
    appendPrompt,
    snapshot: deleting.export({ mode: 'snapshot' }),
    version: deleting.oplogVersion().encode(),
  }
}
