import { expect, test, vi } from 'vitest'
import { DEFAULT_PROJECT, renderApp, savedWorkspace } from './dom/app-harness'

vi.mock('@xterm/xterm', async () => (await import('./dom/xterm-mock')).xtermModule())
vi.mock('@xterm/addon-fit', async () => (await import('./dom/xterm-mock')).fitAddonModule())

// A test may act on the canvas the moment `renderApp` returns, and the app ignores a gesture that
// needs a project while none is restored. The load here settles late on purpose: an instant one only
// loses that race on a loaded machine.
test('renderApp returns only once the saved workspace is on screen', async () => {
  const loadWorkspace = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    return { state: savedWorkspace(), recovered: false, unrecoverable: false }
  })
  await renderApp({ apis: { workspaceApi: { loadWorkspace } } })

  expect(document.querySelector('.app-header .target-chip')).toHaveTextContent(DEFAULT_PROJECT.name)
})
