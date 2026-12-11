import * as browserLoro from 'loro-crdt/browser'
import { renderWorkflowBrowserComponent } from '../../__tests__/workflow-browser-test-env'
import { createNode } from '../../collaboration/core/__tests__/test-collaboration-session'
import { createSocket } from '../../collaboration/core/__tests__/test-socket'
import { collaborationManager } from '../../collaboration/core/collaboration-manager'
import { webSocketClient } from '../../collaboration/core/websocket-manager'
import UndoRedo from '../undo-redo'

// Use Loro's browser distribution because Vitest's dev prebundle cannot initialize its bundler WASM entry.
vi.mock('loro-crdt', () => browserLoro)

it('shows a pair of Loro history buttons after the collaborative draft session starts', async () => {
  const transport = createSocket('history-socket')
  vi.spyOn(webSocketClient, 'connect').mockReturnValue(transport.socket)
  vi.spyOn(webSocketClient, 'getSocket').mockReturnValue(transport.socket)
  vi.spyOn(webSocketClient, 'isConnected').mockImplementation(() => transport.socket.connected)
  vi.spyOn(webSocketClient, 'disconnect').mockImplementation(() => {
    transport.socket.connected = false
    transport.socket.removeAllListeners()
  })
  let connectionId: string | undefined
  onTestFinished(() => {
    if (connectionId) collaborationManager.disconnect(connectionId)
    vi.restoreAllMocks()
  })

  const resource = {
    kind: 'app',
    appId: 'toolbar-history',
    mode: 'workflow',
    collaborationEnabled: true,
  } as const
  const screen = await renderWorkflowBrowserComponent(
    <UndoRedo
      handleUndo={() => collaborationManager.undo()}
      handleRedo={() => collaborationManager.redo()}
    />,
    { resource },
  )
  const history = screen.getByRole('button', { name: 'workflowHistory.changeHistory.title' })
  const separator = screen.getByRole('separator')
  const undo = screen.getByRole('button', { name: 'workflow.common.undo' })
  const redo = screen.getByRole('button', { name: 'workflow.common.redo' })
  await expect.element(history).toBeVisible()
  await expect.element(separator).toBeInTheDocument()

  connectionId = await collaborationManager.connect(resource.appId)
  const { LoroDoc } = await import('loro-crdt')
  const server = new LoroDoc()
  transport.receive('graph_sync', {
    resetRequired: true,
    epoch: 1,
    seq: 0,
    snapshot: server.export({ mode: 'snapshot' }),
    serverVersion: server.oplogVersion().encode(),
  })
  transport.receive('status', { protocolVersion: 2 })
  transport.acknowledge('user_connect', { msg: 'connected' })
  await expect.element(history).not.toBeInTheDocument()
  await expect.element(separator).not.toBeInTheDocument()
  await expect.element(undo).toHaveAttribute('aria-disabled', 'true')
  await expect.element(redo).toHaveAttribute('aria-disabled', 'true')

  collaborationManager.setNodes([], [createNode('new-node')])
  await expect.element(undo).not.toHaveAttribute('aria-disabled', 'true')
  await undo.click()
  await expect.element(undo).toHaveAttribute('aria-disabled', 'true')
  await expect.element(redo).not.toHaveAttribute('aria-disabled', 'true')
  await redo.click()
  await expect.element(undo).not.toHaveAttribute('aria-disabled', 'true')
  await expect.element(redo).toHaveAttribute('aria-disabled', 'true')
})
