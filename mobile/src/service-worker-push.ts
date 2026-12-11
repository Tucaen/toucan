import { parseNeedsHumanPushPayload } from '../../src/shared/needs-human'

/**
 * What the worker does with a push and with a tap on the notification it showed (#2), with the
 * runtime handed in for the same reason `service-worker-cache.ts` takes it: `sw.ts` registers its
 * listeners on import, so nothing inside it is reachable from a test.
 *
 * Only `sw.ts` may import this module. The page must not: a module both entries import becomes a
 * shared Rollup chunk, and `sw.js` would stop being the single self-contained file its unhashed URL
 * promises. That is why the page keeps its own copy of `OPEN_NOTIFICATION_MESSAGE`
 * (`push-support.ts`), pinned to this one by a test.
 */

/**
 * What the worker posts to an open window to send it to a notification's target.
 * @internal exported for tests
 */
export const OPEN_NOTIFICATION_MESSAGE = 'toucan:open-notification'

export interface NotificationDisplay {
  title: string
  options: { body: string; tag: string; icon: string; badge: string; data: { url: string } }
}

/**
 * The notification a push becomes. A push that cannot be read still shows *something*: every
 * browser requires a visible notification per push (`userVisibleOnly`), and iOS revokes the
 * subscription of a web app that receives pushes without showing them.
 */
export function notificationForPush(text: string | null): NotificationDisplay {
  const payload = text === null ? null : parseNeedsHumanPushPayload(text)
  return {
    title: payload?.title ?? 'Toucan needs you',
    options: {
      body: payload?.body ?? 'Open the companion to see what is waiting.',
      tag: payload?.tag ?? 'toucan',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: payload?.url ?? '/' }
    }
  }
}

export interface WindowClientLike {
  readonly url: string
  focus(): Promise<unknown>
  postMessage(message: unknown): void
}

export interface NotificationClickRuntime {
  readonly location: { origin: string }
  readonly clients: {
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]>
    openWindow(url: string): Promise<unknown>
  }
}

/**
 * Brings the companion to a notification's target. An open window is focused and *told* where to
 * go rather than navigated: this worker is the per-host notification registration, which controls
 * no page, and `WindowClient.navigate` is refused for a client the calling worker does not
 * control. With no window open, a new one is opened on the target.
 */
export async function openNotificationTarget(runtime: NotificationClickRuntime, data: unknown): Promise<void> {
  const url = (data as { url?: unknown } | null)?.url
  const path =
    typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') ? url : '/'
  const target = new URL(path, runtime.location.origin)
  const windows = await runtime.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const open = windows.find((client) => {
    try {
      return new URL(client.url).origin === target.origin
    } catch {
      return false
    }
  })
  if (open) {
    try {
      await open.focus()
      open.postMessage({ type: OPEN_NOTIFICATION_MESSAGE, url: `${target.pathname}${target.search}` })
      return
    } catch {
      // A window that cannot be focused (closing as we asked) falls through to a new one.
    }
  }
  await runtime.clients.openWindow(target.href)
}
