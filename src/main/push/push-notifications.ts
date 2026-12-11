import type { AgentEvent } from '../../shared/agent'
import {
  needsHumanFromOrchestration,
  needsHumanPayload,
  needsHumanTestPayload,
  type NeedsHumanChatLabel,
  type NeedsHumanCondition,
  type NeedsHumanPushPayload
} from '../../shared/needs-human'
import type { RemoteWorkspaceProjection } from '../../shared/remote-access'
import type { RemotePushStatus, RemotePushSubscribeRequest } from '../../shared/remote-push'
import type { OrchestrationOpenQuestion } from '../../shared/ticket-session-spawn'
import { createNeedsHumanNotifier, type NeedsHumanNotifierOptions } from './needs-human-notifier'
import type { PushStore, StoredPushSubscription } from './push-store'
import { sendWebPush } from './web-push-sender'

/**
 * Phone notifications for "Toucan needs you" (#2), composed: the paired phones' subscriptions
 * (`push-store.ts`), the policy of when to push (`needs-human-notifier.ts`), what a push may say
 * (`needs-human.ts`) and the delivery itself (`web-push-sender.ts`).
 *
 * It is fed from two places and reaches into neither. Session conditions arrive as the broker's
 * events, like every other main-side observer; an orchestrator's pinned questions and its Continue
 * checkpoint are *read* through the same seam the phone's own routes read them through, whenever
 * the orchestration says it changed - so the hook into orchestration code is one call, and what
 * counts as an open question stays orchestration's answer.
 *
 * Opt-in by construction: nothing is sent unless a phone subscribed (from a user gesture, after the
 * browser's own permission prompt) *and* the remote listener is up.
 */
export interface PushNotifications {
  status(endpoint?: string): RemotePushStatus
  subscribe(request: RemotePushSubscribeRequest): void
  unsubscribe(endpoint: string): boolean
  /** How many phones would receive a push. */
  devices(): number
  /** Forgets every subscription - the pairing they were made under is gone. */
  clear(): void
  /** Sends the test notification to every subscribed phone, bypassing every policy. */
  sendTest(): Promise<{ sent: number; failed: number }>
  observe(chatId: string, event: AgentEvent): void
  /** An orchestration changed; its questions and checkpoint are re-read shortly. */
  orchestrationChanged(): void
  onDevicesChanged(listener: () => void): () => void
  dispose(): void
}

export interface PushNotificationsOptions {
  store: PushStore
  /** The latest canvas projection the remote host serves: chat titles and which chats orchestrate. */
  workspace(): RemoteWorkspaceProjection
  /** The phone routes' own reads of an orchestrator's state; a getter, as the host is built after this. */
  orchestration?: () =>
    | {
        checkpoint(chatId: string): Promise<{ used: number; budget: number } | undefined>
        openQuestions?(chatId: string): Promise<OrchestrationOpenQuestion[] | undefined>
      }
    | undefined
  /** Whether the remote listener is up; a phone that cannot reach the host has nothing to tap into. */
  listening(): boolean
  /** Whether someone is at the desktop right now. */
  attended(): boolean
  fetch?: typeof fetch
  log?: (message: string) => void
  /** How long orchestration changes are gathered before their state is read. */
  scanDelayMs?: number
  notifier?: Pick<NeedsHumanNotifierOptions, 'graceMs' | 'foldMs' | 'now' | 'setTimer' | 'clearTimer'>
}

const DEFAULT_SCAN_DELAY_MS = 500

export function createPushNotifications(options: PushNotificationsOptions): PushNotifications {
  const listeners = new Set<() => void>()
  const devicesChanged = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const labelFor = (chatId: string): NeedsHumanChatLabel | undefined => {
    const projection = options.workspace()
    const chat = projection.chats.find((candidate) => candidate.id === chatId)
    if (!chat) return undefined
    const project = projection.projects.find((candidate) => candidate.id === chat.projectId)
    return { chat: chat.title, ...(project ? { project: project.name } : {}) }
  }

  /** Where a push service went wrong, without the endpoint itself: that URL is the capability. */
  const serviceOf = (endpoint: string): string => {
    try {
      return new URL(endpoint).hostname
    } catch {
      return 'an unknown push service'
    }
  }

  const deliver = async (
    payloadFor: (subscription: StoredPushSubscription) => NeedsHumanPushPayload | null
  ): Promise<{ sent: number; failed: number }> => {
    const subscriptions = options.store.subscriptions()
    const keys = options.store.vapidKeys()
    let sent = 0
    let failed = 0
    let removed = false
    await Promise.all(
      subscriptions.map(async (subscription) => {
        const payload = payloadFor(subscription)
        if (!payload) return
        const outcome = await sendWebPush({
          subscription,
          payload: JSON.stringify(payload),
          keys,
          ...(options.fetch ? { fetch: options.fetch } : {})
        })
        if (outcome.kind === 'sent') {
          sent += 1
          return
        }
        failed += 1
        if (outcome.kind === 'gone') {
          // The browser dropped this subscription (notifications turned off, app removed).
          removed = options.store.unsubscribe(subscription.endpoint) || removed
          options.log?.(`dropped an expired push subscription at ${serviceOf(subscription.endpoint)}`)
        } else {
          options.log?.(`push to ${serviceOf(subscription.endpoint)} failed: ${outcome.reason}`)
        }
      })
    )
    if (removed) devicesChanged()
    return { sent, failed }
  }

  const notifier = createNeedsHumanNotifier({
    ...options.notifier,
    active: () => options.store.subscriptions().length > 0 && options.listening(),
    attended: () => {
      try {
        return options.attended()
      } catch {
        return false
      }
    },
    deliver: (conditions: NeedsHumanCondition[]) => {
      void deliver((subscription) => needsHumanPayload(conditions, labelFor, subscription.hostId)).catch(
        () => undefined
      )
    }
  })

  /** Orchestrators whose conditions were last reconciled, so one that left the canvas is cleared. */
  let reconciled = new Set<string>()
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let scanning: Promise<void> = Promise.resolve()

  const scan = async (): Promise<void> => {
    const orchestration = options.orchestration?.()
    if (!orchestration?.openQuestions) return
    const chats = options
      .workspace()
      .chats.filter((chat) => chat.orchestrator)
      .map((chat) => chat.id)
    const next = new Set(chats)
    for (const chatId of reconciled) if (!next.has(chatId)) notifier.reconcileOrchestration(chatId, [])
    reconciled = next
    for (const chatId of chats) {
      try {
        const [spawnCheckpoint, openQuestions] = await Promise.all([
          orchestration.checkpoint(chatId),
          orchestration.openQuestions(chatId)
        ])
        // No record read is not "nothing pending": reconciling it as empty would retire what is
        // pending and notify it all again once the next read succeeds.
        if (openQuestions === undefined) continue
        notifier.reconcileOrchestration(
          chatId,
          needsHumanFromOrchestration(chatId, { ...(spawnCheckpoint ? { spawnCheckpoint } : {}), openQuestions })
        )
      } catch (cause) {
        options.log?.(`could not read orchestration state for notifications: ${String(cause)}`)
      }
    }
  }

  return {
    status(endpoint): RemotePushStatus {
      return {
        publicKey: options.store.vapidKeys().publicKey,
        subscribed: endpoint !== undefined && options.store.subscriptions().some((entry) => entry.endpoint === endpoint)
      }
    },
    subscribe(request): void {
      options.store.subscribe(request.subscription, request.hostId)
      devicesChanged()
    },
    unsubscribe(endpoint): boolean {
      const removed = options.store.unsubscribe(endpoint)
      if (removed) devicesChanged()
      return removed
    },
    devices: () => options.store.subscriptions().length,
    clear(): void {
      if (options.store.subscriptions().length === 0) return
      options.store.clear()
      devicesChanged()
    },
    sendTest: () => deliver((subscription) => needsHumanTestPayload(subscription.hostId)),
    observe: (chatId, event) => notifier.observe(chatId, event),
    orchestrationChanged(): void {
      // Nobody to tell: skip the reads entirely rather than pay for them per orchestration change.
      if (scanTimer !== null || options.store.subscriptions().length === 0) return
      scanTimer = setTimeout(() => {
        scanTimer = null
        scanning = scanning.then(scan).catch(() => undefined)
      }, options.scanDelayMs ?? DEFAULT_SCAN_DELAY_MS)
      scanTimer.unref?.()
    },
    onDevicesChanged(listener): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose(): void {
      if (scanTimer !== null) clearTimeout(scanTimer)
      scanTimer = null
      listeners.clear()
      notifier.dispose()
    }
  }
}
