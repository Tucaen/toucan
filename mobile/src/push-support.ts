import { selectHost, type HostDirectory } from './hosts'

/**
 * Whether this phone can be told "Toucan needs you" (#2), and the pure decisions around it.
 *
 * Like installing, push is a property of the *origin*: it needs a secure context (the HTTPS address
 * `tailscale serve` gives the host), and on an iPhone it additionally needs the companion added to
 * the Home Screen (iOS 16.4+), where Safari exposes the Push API only to installed web apps. So
 * "unavailable" is an ordinary state with a named reason and a hint that says what to do - never
 * an error.
 */
export type PushUnavailableReason = 'insecure-context' | 'ios-needs-install' | 'unsupported'

export type PushSupport = { kind: 'supported' } | { kind: 'unavailable'; reason: PushUnavailableReason }

export interface PushPageFacts {
  secureContext: boolean
  serviceWorker: boolean
  pushManager: boolean
  notification: boolean
  /** An iPhone or iPad, where the Push API exists only for a Home Screen app. */
  ios: boolean
  /** Running as an installed app rather than a browser tab. */
  standalone: boolean
}

export function pushSupport(page: PushPageFacts): PushSupport {
  // In the order install-support uses, for the same reason: an insecure context is *why* a browser
  // withholds the APIs, so reporting the missing API would misdiagnose the fix.
  if (!page.secureContext) return { kind: 'unavailable', reason: 'insecure-context' }
  if (page.serviceWorker && page.pushManager && page.notification) return { kind: 'supported' }
  if (page.ios && !page.standalone) return { kind: 'unavailable', reason: 'ios-needs-install' }
  return { kind: 'unavailable', reason: 'unsupported' }
}

export function pushUnavailableHint(reason: PushUnavailableReason): string {
  switch (reason) {
    case 'insecure-context':
      return 'Notifications need the HTTPS address: open the companion through tailscale serve.'
    case 'ios-needs-install':
      return 'On an iPhone, notifications need the companion added to the Home Screen (iOS 16.4 or later).'
    case 'unsupported':
      return 'This browser cannot show notifications from the companion.'
  }
}

/**
 * The service-worker scope a host's notifications are registered under. A push subscription is
 * bound to one application-server key and every host has its own, so one phone driving several
 * hosts needs one registration - and one subscription - per host. The scope controls no page; it
 * exists only to hold that subscription.
 */
export function notificationScope(hostId: string): string {
  return `/notifications/${encodeURIComponent(hostId)}/`
}

/** `PushManager.subscribe` wants the key as bytes; the host serves it base64url. */
export function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> {
  const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** True when an existing subscription was minted against this key (and can be reused for it). */
export function sameServerKey(existing: ArrayBuffer | null | undefined, publicKey: string): boolean {
  if (!existing) return false
  const want = applicationServerKey(publicKey)
  const have = new Uint8Array(existing)
  return have.length === want.length && have.every((byte, index) => byte === want[index])
}

/**
 * The query parameter a notification link names its host by - `NEEDS_HUMAN_HOST_PARAM` in
 * `src/shared/needs-human.ts`, copied rather than imported so the page and the worker share no
 * module (see `service-worker-push.ts`); a test pins the two together.
 * @internal exported for tests
 */
export const NOTIFICATION_HOST_PARAM = 'host'

/**
 * A notification's link names its host (`?host=`) because the phone's routes deliberately do not.
 * Applied once, before the app renders: the named host is selected if it is still paired, and the
 * parameter is dropped either way, so a reload or a shared screenshot of the address bar does not
 * keep switching hosts.
 */
export function notificationLinkSelection(
  search: string,
  directory: HostDirectory
): { directory: HostDirectory; search: string } | null {
  const params = new URLSearchParams(search)
  const hostId = params.get(NOTIFICATION_HOST_PARAM)
  if (hostId === null) return null
  params.delete(NOTIFICATION_HOST_PARAM)
  const rest = params.toString()
  return { directory: selectHost(directory, hostId), search: rest ? `?${rest}` : '' }
}

/**
 * The message the push worker posts to an open app window to bring it to a notification's target.
 * A copy of the worker's own constant, for the reason given at `NOTIFICATION_HOST_PARAM`.
 * @internal exported for tests
 */
export const OPEN_NOTIFICATION_MESSAGE = 'toucan:open-notification'

/** Only a path on this origin is ever followed, whatever a message claims. */
export function notificationTarget(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null
  const { type, url } = message as { type?: unknown; url?: unknown }
  if (type !== OPEN_NOTIFICATION_MESSAGE || typeof url !== 'string') return null
  return url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') ? url : null
}
