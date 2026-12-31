import { useEffect, useRef, useState } from 'react'
import type { RemoteWorkspaceSnapshot } from '../../src/shared/remote-access'
import { REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol } from '../../src/shared/remote-chat'
import { parseRemoteWorkspaceFrame, REMOTE_WORKSPACE_SOCKET_PATH } from '../../src/shared/remote-live-socket'
import { onReturn } from './foreground'
import type { HostProbe } from './host-status'
import { hostSocketUrl, type SavedHost } from './hosts'
import { openLiveSocket } from './live-socket'
import { fetchWorkspace, WORKSPACE_POLL_MS } from './remote-client'

export interface Workspace {
  /** What the host last reported, or null before it has answered at all. */
  snapshot: RemoteWorkspaceSnapshot | null
  /** Whether that is the present. False while the phone is still finding out, so nothing may read it as now. */
  current: boolean
}

const NOTHING_YET: Workspace = { snapshot: null, current: false }

/**
 * The selected host's chats and their statuses, live for as long as the screen that shows them.
 *
 * Two routes to one answer, because each is quick where the other is slow. The socket pushes every
 * change and always travels on a connection of its own - which is what a returning phone needs: a
 * browser answers `fetch` from pooled connections, keeps handing out dead ones, and lets an HTTP/2
 * session that died swallow every request for many seconds. The plain read is ahead on a cold open,
 * where that connection is already up, and it is all there is while the socket is down or the host
 * is too old to have one - so it runs at the start, on every return, and every few seconds for as
 * long as the socket is not delivering. A frame outranks any read that began before it.
 *
 * A null host reads nothing and forgets nothing: the last answer stays, marked as not current.
 */
export function useWorkspace(
  host: SavedHost | null,
  callbacks: { onUnauthorized(): void; onProbe?(id: string, probe: HostProbe): void }
): Workspace {
  const [workspace, setWorkspace] = useState<Workspace>(NOTHING_YET)
  const latest = useRef(callbacks)
  latest.current = callbacks

  const id = host?.id
  const origin = host?.origin
  const token = host?.token
  useEffect(() => {
    if (id === undefined || origin === undefined || token === undefined) return
    let disposed = false
    let live = false
    let questioned = false
    let frames = 0
    let reading: AbortController | null = null

    const stale = (): void => setWorkspace((shown) => (shown.current ? { ...shown, current: false } : shown))
    const probe = (outcome: HostProbe): void => latest.current.onProbe?.(id, outcome)

    const read = async (): Promise<void> => {
      if (reading) return
      const controller = new AbortController()
      reading = controller
      const before = frames
      const result = await fetchWorkspace({ origin, token }, controller.signal)
      if (disposed || reading !== controller) return
      reading = null
      if (!result.ok && result.kind === 'unauthorized') {
        // Reported before unpairing: the host is up, and the switcher has to say that rather than
        // leave it looking offline behind the re-pair screen.
        probe({ ok: false, unauthorized: true })
        latest.current.onUnauthorized()
        return
      }
      if (live || frames !== before) return
      if (result.ok) {
        setWorkspace({ snapshot: result.value, current: true })
        probe({ ok: true })
        return
      }
      // A host that went away is an offline *host*, not a broken app: the last list stays on screen
      // as explicitly old and both routes keep trying.
      stale()
      probe({ ok: false, message: result.message })
    }

    const socket = openLiveSocket({
      open: () =>
        new WebSocket(hostSocketUrl(origin, REMOTE_WORKSPACE_SOCKET_PATH), [
          REMOTE_CHAT_PROTOCOL,
          remoteChatBearerProtocol(token)
        ]),
      onFrame: (data) => {
        const snapshot = parseRemoteWorkspaceFrame(data)
        if (!snapshot) return
        frames += 1
        // While the socket is being questioned a frame may be one that waited out the absence.
        if (!questioned) live = true
        setWorkspace({ snapshot, current: live })
      },
      onChecking: () => {
        questioned = true
        live = false
        stale()
      },
      onConfirmed: () => {
        questioned = false
        if (frames === 0) return
        live = true
        setWorkspace((shown) => (shown.snapshot && !shown.current ? { ...shown, current: true } : shown))
      },
      onLost: () => {
        questioned = false
        live = false
        stale()
        void read()
      },
      onHeard: () => {
        if (live) probe({ ok: true })
      }
    })

    const stopWatchingReturns = onReturn(() => {
      // Whatever was being read set out before the absence, on a connection that may not have survived it.
      reading?.abort()
      reading = null
      if (!live) stale()
      void read()
    })
    const timer = window.setInterval(() => {
      if (!live) void read()
    }, WORKSPACE_POLL_MS)
    void read()

    return () => {
      disposed = true
      reading?.abort()
      window.clearInterval(timer)
      stopWatchingReturns()
      socket.close()
      stale()
    }
  }, [id, origin, token])

  return workspace
}
