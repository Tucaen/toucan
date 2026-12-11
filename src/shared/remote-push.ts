import { isNeedsHumanHostId } from './needs-human'

/**
 * The phone's push-notification contract (#2): how a paired phone learns the host's VAPID key and
 * registers the `PushSubscription` its browser minted, so the host can tell it "Toucan needs you".
 *
 * All three routes sit behind the pairing token like every other `/api` route. A subscription is
 * therefore bound to the pairing: regenerating the token forgets every subscription, because the
 * devices holding them are no longer paired.
 */
export const REMOTE_PUSH_ROUTE = '/api/push'
export const REMOTE_PUSH_SUBSCRIBE_ROUTE = '/api/push/subscribe'
export const REMOTE_PUSH_UNSUBSCRIBE_ROUTE = '/api/push/unsubscribe'

/** A subscription is an endpoint URL and two short keys; nothing legitimate comes near this. */
export const REMOTE_PUSH_BODY_LIMIT = 4096

/** What "Send test notification" reports: how many push services accepted it, and how many not. */
export interface PushTestResult {
  sent: number
  failed: number
}

/** `GET /api/push`: the key to subscribe with and whether the asking device's endpoint is known. */
export interface RemotePushStatus {
  /** The host's VAPID public key, base64url, exactly as `PushManager.subscribe` wants it. */
  publicKey: string
  /** Whether the endpoint named in `?endpoint=` is subscribed here; false when none was named. */
  subscribed: boolean
}

export interface RemotePushSubscription {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** `POST /api/push/subscribe`. */
export interface RemotePushSubscribeRequest {
  subscription: RemotePushSubscription
  /** The phone's own id for this host, echoed in each notification's link so a tap selects it. */
  hostId?: string
}

/**
 * The push services Toucan will send to. A subscription's endpoint is a URL a paired device
 * *chooses*, and the host then POSTs to it - without a list, a token holder could point the host
 * at any HTTPS address it can reach. Every browser that implements Web Push delivers through one of
 * these four.
 */
const PUSH_SERVICE_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet, most Chromium browsers
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^(?:[\w-]+\.)*push\.apple\.com$/, // Safari, iOS home-screen apps
  /^(?:[\w-]+\.)*notify\.windows\.com$/ // Edge on Windows
]

/** Why the host will not send to this endpoint, or null when it will. */
export function pushEndpointProblem(endpoint: string): string | null {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return 'That is not a push endpoint.'
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443'))
    return 'A push endpoint must be a plain HTTPS address.'
  if (!PUSH_SERVICE_HOSTS.some((pattern) => pattern.test(url.hostname.toLowerCase())))
    return 'This browser uses a push service Toucan does not send to.'
  return null
}

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/

/** Longest endpoint URL accepted; real ones are a few hundred characters. */
const ENDPOINT_LIMIT = 2048

const NOT_A_SUBSCRIPTION = { problem: 'That was not a push subscription.' }

/** A subscription, or the reason it is not one - the endpoint's own problem when that is what it was. */
function parseSubscription(value: unknown): RemotePushSubscription | { problem: string } {
  if (!value || typeof value !== 'object') return NOT_A_SUBSCRIPTION
  const { endpoint, keys } = value as Partial<RemotePushSubscription>
  if (typeof endpoint !== 'string' || endpoint.length > ENDPOINT_LIMIT) return NOT_A_SUBSCRIPTION
  const problem = pushEndpointProblem(endpoint)
  if (problem) return { problem }
  if (!keys || typeof keys !== 'object') return NOT_A_SUBSCRIPTION
  const { p256dh, auth } = keys
  // 65 bytes is 87 base64url characters, 16 bytes is 22; the bounds only keep garbage out, the
  // encryption itself refuses a key of the wrong size.
  if (typeof p256dh !== 'string' || p256dh.length > 128 || !BASE64URL.test(p256dh)) return NOT_A_SUBSCRIPTION
  if (typeof auth !== 'string' || auth.length > 64 || !BASE64URL.test(auth)) return NOT_A_SUBSCRIPTION
  return { endpoint, keys: { p256dh, auth } }
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown
  } catch {
    return null
  }
}

/** A subscribe request, or the reason it was refused, in words the phone can show. */
export function parseRemotePushSubscribeRequest(body: string): RemotePushSubscribeRequest | { problem: string } {
  const value = parseJson(body)
  if (!value || typeof value !== 'object') return NOT_A_SUBSCRIPTION
  const request = value as { subscription?: unknown; hostId?: unknown }
  const subscription = parseSubscription(request.subscription)
  if ('problem' in subscription) return subscription
  if (request.hostId !== undefined && !isNeedsHumanHostId(request.hostId)) return NOT_A_SUBSCRIPTION
  return { subscription, ...(request.hostId === undefined ? {} : { hostId: request.hostId }) }
}

/** `POST /api/push/unsubscribe`: `{ endpoint }`. */
export function parseRemotePushUnsubscribeRequest(body: string): { endpoint: string } | null {
  const value = parseJson(body)
  if (!value || typeof value !== 'object') return null
  const { endpoint } = value as { endpoint?: unknown }
  return typeof endpoint === 'string' && endpoint.length > 0 && endpoint.length <= ENDPOINT_LIMIT ? { endpoint } : null
}
