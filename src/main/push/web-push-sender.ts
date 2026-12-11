import type { RemotePushSubscription } from '../../shared/remote-push'
import { pushEndpointProblem } from '../../shared/remote-push'
import { encryptWebPushPayload, vapidAuthorization, type VapidKeys } from './web-push-crypto'

/**
 * Delivers one encrypted message to one subscription's push service. The only network call this
 * feature makes, and it goes to the browser vendor's push service named in the subscription
 * (Google, Mozilla, Apple or Microsoft - `pushEndpointProblem` refuses anything else), never to a
 * Toucan server, and never carrying more than `needsHumanPayload` allows.
 *
 * It never rejects and never throws: a push is best effort, and a slow or broken push service must
 * cost one notification, not a main-process crash. The outcome says what to do with the
 * subscription - `gone` (404/410) means the browser dropped it and it should be forgotten.
 */
export type WebPushOutcome = { kind: 'sent' } | { kind: 'gone' } | { kind: 'failed'; reason: string }

export interface WebPushSendOptions {
  subscription: RemotePushSubscription
  payload: string
  keys: VapidKeys
  fetch?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

/**
 * Who is sending, as VAPID's `sub` claim. It identifies the *application* to the push service and
 * is sent with every message, so it is Toucan's public project address - never the user's mail.
 * @internal exported for tests
 */
export const VAPID_SUBJECT = 'https://github.com/Tucaen/toucan'

const DEFAULT_TIMEOUT_MS = 10_000
/**
 * How long a push service may hold a message for a phone that is offline. A wait that is still
 * open after this is long since visible on the desktop and in the phone's own chat list.
 */
const TTL_SECONDS = 6 * 60 * 60

export async function sendWebPush(options: WebPushSendOptions): Promise<WebPushOutcome> {
  const { subscription } = options
  const problem = pushEndpointProblem(subscription.endpoint)
  if (problem) return { kind: 'failed', reason: problem }
  try {
    const body = encryptWebPushPayload(subscription.keys, Buffer.from(options.payload, 'utf8'))
    const response = await (options.fetch ?? fetch)(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization({
          endpoint: subscription.endpoint,
          keys: options.keys,
          subject: VAPID_SUBJECT,
          ...(options.now ? { now: options.now() } : {})
        }),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(TTL_SECONDS),
        urgency: 'high'
      },
      body: new Uint8Array(body),
      // A redirect would carry the signed claim to an address the allow-list never saw.
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    })
    // The body is never read: nothing in it is needed, and not reading it must not leak a socket.
    void response.body?.cancel().catch(() => undefined)
    if (response.status === 404 || response.status === 410) return { kind: 'gone' }
    if (response.ok) return { kind: 'sent' }
    return { kind: 'failed', reason: `push service answered ${response.status}` }
  } catch (cause) {
    return { kind: 'failed', reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
