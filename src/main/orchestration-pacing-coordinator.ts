import type { AgentPromptResult } from '../shared/agent'
import type { AgentProvider } from '../shared/agent-provider'
import {
  clearOrchestrationPacing,
  deferOrchestration,
  pacingDeferral,
  type OrchestrationPacingDeferral,
  type OrchestrationRecord
} from '../shared/orchestration'
import {
  decideMachineSessionLimit,
  decideOrchestrationPacing,
  type OrchestrationPacingPolicy,
  type OrchestrationPacingRecommendation,
  type OrchestrationUsageFreshness
} from '../shared/orchestration-pacing'
import { toucanPrompt } from '../shared/toucan-prompt'
import type { OrchestrationKey, OrchestrationStore } from './orchestration-store'
import type { ProviderUsage, ProviderUsageReadResult } from './provider-usage'

export type OrchestrationPacingAdmission =
  | { admitted: true; release(): void }
  | {
      admitted: false
      deferred: true
      provider: AgentProvider
      state: 'drain' | 'pause'
      reason: OrchestrationPacingRecommendation['reason']
      retryAt?: number
      /** Present when the machine-wide session limit deferred it: live sessions against the cap. */
      machine?: { active: number; limit: number }
    }

export interface OrchestrationPacingCoordinatorOptions {
  records: Pick<OrchestrationStore, 'read' | 'update'>
  usage: Pick<ProviderUsage, 'readProvider'>
  /** The enforcement switch. Shadow recommendations remain available when this is false. */
  enabled: boolean
  activeTicketSessions(provider: AgentProvider): number | Promise<number>
  /**
   * Live ticket sessions on this machine - every provider and project. With
   * `maxActiveTicketSessions` it is the hardware guard, applied whether or not `enabled`; either
   * absent means no machine limit (tests that predate it). `excludeNodeId` leaves out the session
   * a `--replace` spawn is about to stop, so replacing an attempt at the cap nets zero.
   */
  activeMachineTicketSessions?(excludeNodeId?: string): number | Promise<number>
  maxActiveTicketSessions?: number
  wake(orchestratorNodeId: string, prompt: string): Promise<AgentPromptResult>
  policy?: OrchestrationPacingPolicy
  changed?(record: OrchestrationRecord): void
  now?(): number
  schedule?(callback: () => void, ms: number): () => void
  /** Test seam for the bounded retry after a provider still reports an elapsed reset. */
  expiredResetRetryMs?: number
  log?(message: string): void
}

/** What an admission needs to know; `replacingNodeId` is the live session a `--replace` will stop. */
export interface OrchestrationPacingAdmissionRequest {
  key: OrchestrationKey
  orchestratorNodeId: string
  replacingNodeId?: string
}

export interface OrchestrationPacingCoordinator {
  admit(request: OrchestrationPacingAdmissionRequest): Promise<OrchestrationPacingAdmission>
  /**
   * Admits a `spawn --force` without consulting the usage curve or any usage reading. It clears this
   * orchestration's pending deferral first - so its reopen wake can no longer fire - and holds the
   * same provisional slot as `admit`. The machine-wide session limit is a hardware guard, not a
   * usage guard, so force does not bypass it: at the limit the spawn is deferred like any other.
   */
  force(request: OrchestrationPacingAdmissionRequest): Promise<OrchestrationPacingAdmission>
  recommend(provider: AgentProvider, usage: ProviderUsageReadResult): Promise<OrchestrationPacingRecommendation>
  /** Re-registers a record's durable deferral after a Toucan restart. */
  restore(key: OrchestrationKey, orchestratorNodeId: string): Promise<void>
  /** A provider ticket entered or left the live provider-wide count. */
  activityChanged(provider: AgentProvider): void
  /** A ticket session on this machine ended or closed: a deferral waiting on the machine limit may reopen. */
  machineActivityChanged(): void
  /** Retries a reopening wake that arrived before the orchestrator session was ready. */
  ready(orchestratorNodeId: string): void
  idle(): Promise<void>
  close(): void
}

interface DeferredOrchestration {
  id: string
  key: OrchestrationKey
  orchestratorNodeId: string
  recommendation: OrchestrationPacingRecommendation
  reopened: boolean
  wakeAccepted: boolean
}

const keyId = (key: OrchestrationKey): string => `${key.provider}:${key.conversationId}`
const MACHINE_QUEUE = 'machine'
const isMachineLimitReason = (reason: string | undefined): boolean => reason === 'machine_session_limit_reached'
const nowIso = (now: number): string => new Date(now).toISOString()
const isMachineLimit = (recommendation: OrchestrationPacingRecommendation): boolean =>
  isMachineLimitReason(recommendation.reason)
const DEFAULT_EXPIRED_RESET_RETRY_MS = 30_000
const MIN_EXPIRED_RESET_RETRY_MS = 1_000
const MAX_EXPIRED_RESET_RETRY_MS = 5 * 60_000

const freshness = (result: ProviderUsageReadResult): OrchestrationUsageFreshness =>
  result.entry ? (result.entry.stale ? 'stale' : 'fresh') : 'unavailable'

const recommendationFrom = (pacing: OrchestrationPacingDeferral): OrchestrationPacingRecommendation => ({
  action: 'spawn',
  state: pacing.state,
  reason: pacing.reason,
  constrainingWindow: pacing.constrainingWindow,
  freshness: pacing.freshness,
  activeTicketSessions: pacing.activeTicketSessions,
  ...(pacing.retryAt !== undefined ? { resetsAt: pacing.retryAt } : {})
})

/** @internal exported for tests */
export const reopeningPrompt = (provider: AgentProvider): string =>
  toucanPrompt(
    `provider pacing reopened for ${provider}`,
    'Before retrying spawn, reread usage, status and plan show. ' +
      'Do not poll, sleep, change provider, or lower the requested model or effort.'
  )

/**
 * Serializes enforced spawn admission per provider. A provisional admission counts as active until
 * its caller releases it, closing the gap before the new canvas session appears in the broker.
 * Deferred orchestrations are durable, while locks, provisional counts and wake coalescing are
 * deliberately process-local.
 */
export function createOrchestrationPacingCoordinator(
  options: OrchestrationPacingCoordinatorOptions
): OrchestrationPacingCoordinator {
  const now = options.now ?? Date.now
  const expiredResetRetryMs = Math.min(
    MAX_EXPIRED_RESET_RETRY_MS,
    Math.max(MIN_EXPIRED_RESET_RETRY_MS, options.expiredResetRetryMs ?? DEFAULT_EXPIRED_RESET_RETRY_MS)
  )
  const schedule =
    options.schedule ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    })
  const chains = new Map<string, Promise<void>>()
  const pendingAdmissions = new Map<AgentProvider, number>()
  const deferred = new Map<AgentProvider, Map<string, DeferredOrchestration>>()
  const timers = new Map<AgentProvider, () => void>()
  const rechecks = new Map<AgentProvider, Promise<void>>()
  /** Providers asked to recheck while one was running; it may have counted before the change. */
  const recheckAgain = new Set<AgentProvider>()
  const inFlight = new Set<Promise<unknown>>()
  let closed = false

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise)).catch(() => undefined)
    return promise
  }

  const serialOn = <T>(queue: string, operation: () => T | Promise<T>): Promise<T> => {
    const previous = chains.get(queue) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    const tail = current.then(
      () => undefined,
      () => undefined
    )
    chains.set(queue, tail)
    void tail.finally(() => {
      if (chains.get(queue) === tail) chains.delete(queue)
    })
    return current
  }

  const serial = <T>(provider: AgentProvider, operation: () => T | Promise<T>): Promise<T> =>
    serialOn(provider, operation)

  /**
   * The machine limit spans providers, which the per-provider queues do not serialize: its check and
   * the provisional slot that follows it run in one queue so two providers cannot both take the last slot.
   */
  const machineSerial = <T>(operation: () => T | Promise<T>): Promise<T> => serialOn(MACHINE_QUEUE, operation)

  const provisionalAdmissions = (): number => [...pendingAdmissions.values()].reduce((sum, count) => sum + count, 0)

  /** The limit's verdict, or undefined below it (or without one). A failed count fails open. */
  const machineLimited = async (
    freshness: OrchestrationUsageFreshness,
    excludeNodeId?: string
  ): Promise<OrchestrationPacingRecommendation | undefined> => {
    const limit = options.maxActiveTicketSessions
    if (limit === undefined || !options.activeMachineTicketSessions) return undefined
    const live = await Promise.resolve(options.activeMachineTicketSessions(excludeNodeId)).catch(() => 0)
    return decideMachineSessionLimit({ active: Math.max(0, live) + provisionalAdmissions(), limit, freshness })
  }

  const activeCount = async (provider: AgentProvider): Promise<number> => {
    const live = await Promise.resolve(options.activeTicketSessions(provider)).catch(() => 0)
    return Math.max(0, live) + (pendingAdmissions.get(provider) ?? 0)
  }

  /** The usage curve alone; the machine limit is layered on by `decide` and applied by admission. */
  const decideUsage = async (
    provider: AgentProvider,
    result: ProviderUsageReadResult
  ): Promise<OrchestrationPacingRecommendation> =>
    decideOrchestrationPacing(
      {
        action: 'spawn',
        usage: result.entry ?? null,
        freshness: freshness(result),
        now: now(),
        activeTicketSessions: await activeCount(provider)
      },
      options.policy
    )

  /**
   * The full recommendation: the usage curve first, then the machine limit where the curve allows
   * the spawn. Without a usage reading (enforcement off) only the machine limit speaks.
   */
  const decide = async (
    provider: AgentProvider,
    result: ProviderUsageReadResult | undefined
  ): Promise<OrchestrationPacingRecommendation> => {
    const usage = result ? await decideUsage(provider, result) : undefined
    if (usage && usage.state !== 'unrestricted') return usage
    const machine = await machineLimited(result ? freshness(result) : 'unavailable')
    return (
      machine ??
      usage ?? {
        action: 'spawn',
        state: 'unrestricted',
        reason: 'no_five_hour_window',
        constrainingWindow: 'none',
        freshness: 'unavailable',
        activeTicketSessions: await activeCount(provider)
      }
    )
  }

  const schedulableDeferral = (recommendation: OrchestrationPacingRecommendation): OrchestrationPacingRecommendation =>
    recommendation.state === 'pause' && recommendation.resetsAt !== undefined && recommendation.resetsAt <= now()
      ? { ...recommendation, resetsAt: now() + expiredResetRetryMs }
      : recommendation

  const admissionFrom = (
    provider: AgentProvider,
    recommendation: OrchestrationPacingRecommendation
  ): OrchestrationPacingAdmission | undefined =>
    recommendation.state === 'unrestricted'
      ? undefined
      : {
          admitted: false,
          deferred: true,
          provider,
          state: recommendation.state,
          reason: recommendation.reason,
          ...(recommendation.resetsAt !== undefined ? { retryAt: recommendation.resetsAt } : {}),
          ...(isMachineLimit(recommendation) && options.maxActiveTicketSessions !== undefined
            ? { machine: { active: recommendation.activeTicketSessions, limit: options.maxActiveTicketSessions } }
            : {})
        }

  const updateRecord = async (
    key: OrchestrationKey,
    transform: (record: OrchestrationRecord) => OrchestrationRecord
  ): Promise<OrchestrationRecord | undefined> =>
    options.records.update(key, (current) => {
      if (!current) return { value: current, result: current }
      const next = transform(current)
      return { value: next, result: next }
    })

  const clearRecord = async (waiter: DeferredOrchestration): Promise<void> => {
    const record = await updateRecord(waiter.key, (current) => clearOrchestrationPacing(current, nowIso(now())))
    if (record) options.changed?.(record)
  }

  const remember = async (
    key: OrchestrationKey,
    orchestratorNodeId: string,
    recommendation: OrchestrationPacingRecommendation
  ): Promise<DeferredOrchestration> => {
    const waiter: DeferredOrchestration = {
      id: keyId(key),
      key,
      orchestratorNodeId,
      recommendation,
      reopened: false,
      wakeAccepted: false
    }
    const record = await updateRecord(key, (current) => deferOrchestration(current, recommendation, nowIso(now())))
    if (record) options.changed?.(record)
    if (!pacingDeferral(record)) return waiter
    let providerWaiters = deferred.get(key.provider)
    if (!providerWaiters) {
      providerWaiters = new Map()
      deferred.set(key.provider, providerWaiters)
    }
    providerWaiters.set(waiter.id, waiter)
    return waiter
  }

  const forget = (waiter: DeferredOrchestration): void => {
    const providerWaiters = deferred.get(waiter.key.provider)
    if (providerWaiters?.get(waiter.id) !== waiter) return
    providerWaiters.delete(waiter.id)
    if (providerWaiters.size === 0) deferred.delete(waiter.key.provider)
  }

  const arm = (provider: AgentProvider): void => {
    timers.get(provider)?.()
    timers.delete(provider)
    if (closed) return
    const retryAt = [...(deferred.get(provider)?.values() ?? [])]
      .filter((waiter) => !waiter.reopened)
      .flatMap((waiter) =>
        waiter.recommendation.resetsAt !== undefined && waiter.recommendation.resetsAt > now()
          ? [waiter.recommendation.resetsAt]
          : []
      )
      .sort((left, right) => left - right)[0]
    if (retryAt === undefined) return
    const cancel = schedule(
      () => {
        if (timers.get(provider) !== cancel) return
        timers.delete(provider)
        requestRecheck(provider)
      },
      Math.max(0, retryAt - now())
    )
    timers.set(provider, cancel)
  }

  const finishWake = async (waiter: DeferredOrchestration): Promise<void> => {
    if (deferred.get(waiter.key.provider)?.get(waiter.id) !== waiter || !waiter.reopened) return
    if (!waiter.wakeAccepted) {
      let result: AgentPromptResult
      try {
        result = await options.wake(waiter.orchestratorNodeId, reopeningPrompt(waiter.key.provider))
      } catch (error) {
        options.log?.(`provider pacing wake could not be delivered: ${String(error)}`)
        return
      }
      if (result.undelivered) return
      waiter.wakeAccepted = true
      if (!result.ok) options.log?.(`provider pacing wake failed: ${result.message ?? 'unknown'}`)
    }
    await clearRecord(waiter)
    forget(waiter)
    arm(waiter.key.provider)
  }

  const recheck = async (provider: AgentProvider): Promise<void> => {
    // With enforcement off nothing reads usage: only the machine limit can hold a deferral.
    const reading = options.enabled
      ? options.usage
          .readProvider(provider, { force: true })
          .catch((): ProviderUsageReadResult => ({ state: 'failed' }))
      : Promise.resolve(undefined)
    const reopening = await serial(provider, async () => {
      const result = await reading
      const recommendation = schedulableDeferral(await decide(provider, result))
      const ready: DeferredOrchestration[] = []
      for (const waiter of [...(deferred.get(provider)?.values() ?? [])]) {
        const record = await options.records.read(waiter.key)
        if (!record || record.lifecycle !== undefined) {
          forget(waiter)
          continue
        }
        // Once a fresh reading established a pause, a failed/missing refresh cannot reopen it via
        // the unavailable-usage reserve. Only another fresh reading can establish that the policy
        // is unrestricted; until then the bounded Toucan retry remains the next check.
        const keepPause = waiter.recommendation.state === 'pause' && recommendation.freshness !== 'fresh'
        if (recommendation.state === 'unrestricted' && !keepPause) {
          waiter.reopened = true
          ready.push(waiter)
          continue
        }
        waiter.recommendation = keepPause ? schedulableDeferral(waiter.recommendation) : recommendation
        waiter.reopened = false
        waiter.wakeAccepted = false
        await remember(waiter.key, waiter.orchestratorNodeId, waiter.recommendation)
      }
      arm(provider)
      return ready
    })
    await Promise.all(reopening.map((waiter) => finishWake(waiter)))
  }

  /**
   * Admits a spawn inside the provider queue: drops this orchestration's waiter so no reopen wake
   * follows, and holds a provisional active slot until the caller releases it.
   */
  const admitted = async (key: OrchestrationKey): Promise<{ admitted: true; release(): void }> => {
    const waiter = deferred.get(key.provider)?.get(keyId(key))
    if (waiter) {
      forget(waiter)
      await clearRecord(waiter)
      arm(key.provider)
    }
    pendingAdmissions.set(key.provider, (pendingAdmissions.get(key.provider) ?? 0) + 1)
    let released = false
    return {
      admitted: true,
      release: () => {
        if (released) return
        released = true
        const remaining = Math.max(0, (pendingAdmissions.get(key.provider) ?? 1) - 1)
        if (remaining === 0) pendingAdmissions.delete(key.provider)
        else pendingAdmissions.set(key.provider, remaining)
        requestRecheck(key.provider)
        requestMachineRechecks()
      }
    }
  }

  /**
   * The last step of every admission, forced or not: under the machine queue, either defer for the
   * machine limit or take the provisional slot. `beforeAdmit` runs only when a slot is taken.
   */
  const admitUnderMachineLimit = (
    { key, orchestratorNodeId, replacingNodeId }: OrchestrationPacingAdmissionRequest,
    readFreshness: OrchestrationUsageFreshness,
    beforeAdmit?: () => Promise<void>
  ): Promise<OrchestrationPacingAdmission> =>
    machineSerial(async (): Promise<OrchestrationPacingAdmission> => {
      const limited = await machineLimited(readFreshness, replacingNodeId)
      if (limited) {
        options.log?.(
          `machine session limit spawn provider=${key.provider} active=${limited.activeTicketSessions} limit=${options.maxActiveTicketSessions}`
        )
        await remember(key, orchestratorNodeId, limited)
        arm(key.provider)
        // A session that ended between the count and the waiter's registration signalled nobody:
        // count again now that the waiter is listening, and reopen at once if the slot is free.
        if (!(await machineLimited(readFreshness))) requestRecheck(key.provider)
        return admissionFrom(key.provider, limited)!
      }
      await beforeAdmit?.()
      return admitted(key)
    })

  function requestRecheck(provider: AgentProvider): void {
    if (closed || deferred.get(provider)?.size === undefined) return
    if (rechecks.has(provider)) {
      recheckAgain.add(provider)
      return
    }
    const request = track(
      recheck(provider).catch((error: unknown) => {
        options.log?.(`provider pacing recheck failed: ${String(error)}`)
      })
    ).finally(() => {
      if (rechecks.get(provider) === request) rechecks.delete(provider)
      if (recheckAgain.delete(provider)) requestRecheck(provider)
    })
    rechecks.set(provider, request)
  }

  /** Rechecks every provider holding a deferral that waits on the machine limit. */
  function requestMachineRechecks(): void {
    for (const [provider, waiters] of deferred) {
      if ([...waiters.values()].some((waiter) => isMachineLimit(waiter.recommendation))) requestRecheck(provider)
    }
  }

  return {
    async recommend(provider, result) {
      return serial(provider, () => decide(provider, result))
    },

    async admit(request) {
      const { key, orchestratorNodeId } = request
      // A usage deferral this process holds answers a retry with the same refusal. It cannot turn the
      // CLI into a second usage poller, replace the reset timer or enqueue another wake. A machine
      // deferral is never answered from memory: its count is cheap and a freed slot must be seen.
      if (options.enabled) {
        const remembered = deferred.get(key.provider)?.get(keyId(key))
        if (remembered && !isMachineLimit(remembered.recommendation)) {
          const rememberedAdmission = admissionFrom(key.provider, remembered.recommendation)
          if (rememberedAdmission) return rememberedAdmission
        }
        const persistedDeferral = pacingDeferral(await options.records.read(key))
        if (persistedDeferral && !isMachineLimitReason(persistedDeferral.reason)) {
          const persistedAdmission = admissionFrom(key.provider, recommendationFrom(persistedDeferral))
          if (persistedAdmission) return persistedAdmission
        }
      }

      // Start the provider read before entering the provider queue. Concurrent calls therefore join
      // ProviderUsage's in-flight request, while the decisions that consume it remain serialized.
      const reading = options.enabled
        ? options.usage
            .readProvider(key.provider, { force: true })
            .catch((): ProviderUsageReadResult => ({ state: 'failed' }))
        : undefined
      return serial(key.provider, async (): Promise<OrchestrationPacingAdmission> => {
        let readFreshness: OrchestrationUsageFreshness = 'unavailable'
        if (reading) {
          const existing = deferred.get(key.provider)?.get(keyId(key))
          const existingAdmission =
            existing && !isMachineLimit(existing.recommendation)
              ? admissionFrom(key.provider, existing.recommendation)
              : undefined
          if (existingAdmission) return existingAdmission
          const result = await reading
          readFreshness = freshness(result)
          const recommendation = schedulableDeferral(await decideUsage(key.provider, result))
          options.log?.(
            `enforced pacing spawn provider=${key.provider} state=${recommendation.state} freshness=${recommendation.freshness} ` +
              `active=${recommendation.activeTicketSessions} reason=${recommendation.reason} window=${recommendation.constrainingWindow}`
          )
          if (recommendation.state !== 'unrestricted') {
            await remember(key, orchestratorNodeId, recommendation)
            arm(key.provider)
            return admissionFrom(key.provider, recommendation)!
          }
        } else {
          // Enforcement off: a usage deferral left in the record has no waiter and must not linger.
          const waiter = deferred.get(key.provider)?.get(keyId(key))
          if (waiter && !isMachineLimit(waiter.recommendation)) forget(waiter)
          const record = await updateRecord(key, (current) =>
            isMachineLimitReason(pacingDeferral(current)?.reason)
              ? current
              : clearOrchestrationPacing(current, nowIso(now()))
          )
          if (record) options.changed?.(record)
        }

        return admitUnderMachineLimit(request, readFreshness)
      })
    },

    async force(request) {
      const { key } = request
      return serial(key.provider, () =>
        admitUnderMachineLimit(request, 'unavailable', async () => {
          // A deferral this process holds no waiter for (restored late, or enforcement off) is
          // cleared here; `admitted` drops the in-memory waiter and its reopen wake.
          let cleared = false
          const record = await updateRecord(key, (current) => {
            const next = clearOrchestrationPacing(current, nowIso(now()))
            cleared = next !== current
            return next
          })
          if (cleared && record) options.changed?.(record)
          options.log?.(`forced pacing spawn provider=${key.provider}`)
        })
      )
    },

    async restore(key, orchestratorNodeId) {
      if (closed) return
      const record = await options.records.read(key)
      const pacing = pacingDeferral(record)
      if (!pacing || record?.lifecycle !== undefined) return
      // Without enforcement a usage deferral is stale, but a machine-limit one is still true.
      if (!options.enabled && !isMachineLimitReason(pacing.reason)) {
        await serial(key.provider, async () => {
          const updated = await updateRecord(key, (current) =>
            pacingDeferral(current) ? clearOrchestrationPacing(current, nowIso(now())) : current
          )
          if (updated) options.changed?.(updated)
        })
        return
      }
      await serial(key.provider, () => {
        let providerWaiters = deferred.get(key.provider)
        if (!providerWaiters) {
          providerWaiters = new Map()
          deferred.set(key.provider, providerWaiters)
        }
        providerWaiters.set(keyId(key), {
          id: keyId(key),
          key,
          orchestratorNodeId,
          recommendation: recommendationFrom(pacing),
          reopened: false,
          wakeAccepted: false
        })
        arm(key.provider)
      })
      requestRecheck(key.provider)
    },

    activityChanged(provider) {
      requestRecheck(provider)
      requestMachineRechecks()
    },

    machineActivityChanged() {
      requestMachineRechecks()
    },

    ready(orchestratorNodeId) {
      for (const providerWaiters of deferred.values()) {
        for (const waiter of providerWaiters.values()) {
          if (waiter.orchestratorNodeId === orchestratorNodeId && waiter.reopened) void track(finishWake(waiter))
        }
      }
    },

    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    },

    close() {
      closed = true
      for (const cancel of timers.values()) cancel()
      timers.clear()
      deferred.clear()
      pendingAdmissions.clear()
    }
  }
}
