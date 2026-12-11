import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installServiceWorker } from './install-support'
import { notificationLinkSelection, notificationTarget } from './push-support'
import { rememberHostDirectory, storedHostDirectory } from './remote-client'
import './styles.css'

// A notification's link names its host (#2). Applied before the first render, so the app opens on
// that host's chat rather than mounting the previous host's screen and then switching.
const link = notificationLinkSelection(window.location.search, storedHostDirectory())
if (link) {
  rememberHostDirectory(link.directory)
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${link.search}`)
}

// A tapped notification while the app is already open: the worker focuses this window and names
// the target, and a full load is the one path that applies the host selection above.
navigator.serviceWorker?.addEventListener('message', (event: MessageEvent) => {
  const target = notificationTarget(event.data)
  if (target) window.location.assign(target)
})

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root')

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)

// After mounting, and never awaited: the worker only buys installability and a shell the app can
// reopen from, so a browser that cannot have one - which includes every plain-HTTP tailnet address,
// since a service worker demands a secure context - must still get the whole app. A *failure* is
// reported, unlike a skip: "Chrome never offers to install" is a question the setup guide sends
// people to debug, and an unlogged rejection makes it indistinguishable from an insecure origin.
void installServiceWorker(window).then((outcome) => {
  if (outcome.kind === 'failed') console.warn(`Toucan: service worker registration failed - ${outcome.message}`)
})
