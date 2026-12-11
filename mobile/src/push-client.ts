import type { HostEndpoint } from './hosts'
import { SERVICE_WORKER_PATH } from './install-support'
import { applicationServerKey, notificationScope, pushSupport, sameServerKey, type PushSupport } from './push-support'
import { fetchPushStatus, subscribePush, unsubscribePush, type RemoteResult } from './remote-client'

/**
 * The browser half of phone notifications (#2): the per-host service-worker registration, the
 * browser's permission prompt and the `PushSubscription`, and telling the host about it. Behind an
 * interface so the panel that drives it can be tested without a browser that has a push service.
 *
 * Each host gets its own registration (`notificationScope`) because a subscription is bound to one
 * application-server key and every host has its own: one shared subscription would let only one
 * paired PC notify this phone at a time.
 */
export type PushHostState = 'on' | 'off' | 'blocked'

export type PushOutcome = { ok: true } | { ok: false; unauthorized?: true; message: string }

export interface PushClient {
  support(): PushSupport
  /** Whether this host will notify this phone, as the host itself says. */
  state(host: PushHost): Promise<RemoteResult<PushHostState>>
  /** Must be called from a user gesture: it opens the browser's permission prompt. */
  enable(host: PushHost): Promise<PushOutcome>
  disable(host: PushHost): Promise<PushOutcome>
}

export type PushHost = HostEndpoint & { id: string }

/** How long a freshly registered worker gets to activate before subscribing is given up on. */
const ACTIVATION_TIMEOUT_MS = 15_000

function failure<T>(result: RemoteResult<T> & { ok: false }): PushOutcome {
  return result.kind === 'unauthorized'
    ? { ok: false, unauthorized: true, message: 'This phone is no longer paired with that host.' }
    : { ok: false, message: result.message }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function findRegistration(hostId: string): Promise<ServiceWorkerRegistration | undefined> {
  const scope = new URL(notificationScope(hostId), window.location.origin).href
  const registrations = await navigator.serviceWorker.getRegistrations()
  return registrations.find((registration) => registration.scope === scope)
}

/** `pushManager.subscribe` refuses a registration whose worker is not active yet. */
async function activated(registration: ServiceWorkerRegistration): Promise<ServiceWorkerRegistration> {
  if (registration.active) return registration
  const worker = registration.installing ?? registration.waiting
  if (!worker) throw new Error('The notification worker did not start.')
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('The notification worker did not start.')),
      ACTIVATION_TIMEOUT_MS
    )
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') {
        window.clearTimeout(timer)
        resolve()
      } else if (worker.state === 'redundant') {
        window.clearTimeout(timer)
        reject(new Error('The notification worker did not start.'))
      }
    })
  })
  return registration
}

function pageSupport(): PushSupport {
  const nav = navigator as Navigator & { standalone?: boolean }
  const ios = /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1)
  return pushSupport({
    secureContext: window.isSecureContext,
    serviceWorker: 'serviceWorker' in navigator,
    pushManager: 'PushManager' in window,
    notification: 'Notification' in window,
    ios,
    standalone: window.matchMedia?.('(display-mode: standalone)').matches === true || nav.standalone === true
  })
}

export const browserPushClient: PushClient = {
  support: pageSupport,

  async state(host) {
    if (Notification.permission === 'denied') return { ok: true, value: 'blocked' }
    const registration = await findRegistration(host.id).catch(() => undefined)
    const subscription = await registration?.pushManager.getSubscription().catch(() => null)
    if (!subscription) return { ok: true, value: 'off' }
    const status = await fetchPushStatus(host, subscription.endpoint)
    if (!status.ok) return status
    return { ok: true, value: status.value.subscribed ? 'on' : 'off' }
  },

  async enable(host) {
    // First, while the tap still counts as a user gesture: iOS refuses the prompt otherwise.
    let permission: NotificationPermission
    try {
      permission = await Notification.requestPermission()
    } catch (error) {
      return { ok: false, message: describe(error) }
    }
    if (permission !== 'granted')
      return { ok: false, message: 'Notifications are blocked for the companion in this browser’s settings.' }
    const status = await fetchPushStatus(host)
    if (!status.ok) return failure(status)
    try {
      const registration = await activated(
        (await findRegistration(host.id)) ??
          (await navigator.serviceWorker.register(SERVICE_WORKER_PATH, {
            type: 'module',
            scope: notificationScope(host.id)
          }))
      )
      let subscription = await registration.pushManager.getSubscription()
      // The host's key changed (reinstalled, or its key could not be opened): the old subscription
      // can never be pushed to again, so it is replaced rather than re-sent.
      if (subscription && !sameServerKey(subscription.options.applicationServerKey, status.value.publicKey)) {
        await subscription.unsubscribe()
        subscription = null
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey(status.value.publicKey)
      })
      const json = subscription.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
        return { ok: false, message: 'This browser returned an unusable subscription.' }
      const sent = await subscribePush(
        host,
        { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
        host.id
      )
      return sent.ok ? { ok: true } : failure(sent)
    } catch (error) {
      return { ok: false, message: describe(error) }
    }
  },

  async disable(host) {
    try {
      const registration = await findRegistration(host.id)
      const subscription = await registration?.pushManager.getSubscription()
      if (subscription) {
        const told = await unsubscribePush(host, subscription.endpoint)
        // A host that cannot be told is still unsubscribed here: its next push is answered 410 by
        // the push service, and the host forgets this phone then.
        await subscription.unsubscribe()
        if (!told.ok && told.kind === 'unauthorized') return failure(told)
      }
      await registration?.unregister()
      return { ok: true }
    } catch (error) {
      return { ok: false, message: describe(error) }
    }
  }
}
