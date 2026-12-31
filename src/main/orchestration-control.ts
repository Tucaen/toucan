import type { AgentEvent, AgentPromptResult, AgentRateLimitStatus } from '../shared/agent'
import type { AgentProvider } from '../shared/agent-provider'
import {
  continueSpawnBudget,
  pauseOrchestration,
  isPinnedAnswer,
  resolveOrchestrationQuestion,
  resumeOrchestration,
  spawnBudget,
  SPAWNS_PER_CHECKPOINT,
  stopOrchestration,
  type OrchestrationQuestion,
  type OrchestrationRecord
} from '../shared/orchestration'
import { toucanPrompt } from '../shared/toucan-prompt'
import type { OrchestrationKey, OrchestrationStore } from './orchestration-store'

/** A live canvas node's place in one orchestration. */
export interface OrchestrationSession {
  /** Provider of the live session that raised the event. */
  provider: AgentProvider
  key: OrchestrationKey
  orchestratorNodeId: string
  /** Present only when the node is a ticket session. */
  ticketNodeId?: string
}

export interface OrchestrationControllerOptions {
  records: OrchestrationStore
  resolve(nodeId: string): Promise<OrchestrationSession | null | undefined>
  readUsage(provider: AgentProvider): Promise<AgentRateLimitStatus | null>
  promptWhenIdle(nodeId: string, text: string): Promise<AgentPromptResult>
  stopSession(nodeId: string): void
  changed?(record: OrchestrationRecord): void
  now?(): number
  schedule?(callback: () => void, ms: number): () => void
  log?(message: string): void
}

export interface OrchestrationController {
  observe(nodeId: string, event: AgentEvent): void
  state(key: OrchestrationKey, orchestratorNodeId: string): Promise<OrchestrationRecord | undefined>
  resumeNow(key: OrchestrationKey, orchestratorNodeId: string): Promise<OrchestrationRecord | undefined>
  /**
   * Lifts a usage pause for the orchestrator's own `spawn --force`: the interrupted ticket sessions
   * continue, but the orchestrator is not woken because it is the one making the call.
   */
  resumeForForce(key: OrchestrationKey, orchestratorNodeId: string): Promise<OrchestrationRecord | undefined>
  /**
   * The human's Continue at a spawn checkpoint: raises the budget by another checkpoint and wakes
   * the orchestrator to retry. Idempotent - a record that is not at its budget is returned as is,
   * and nobody is woken.
   */
  continueSpawns(key: OrchestrationKey, orchestratorNodeId: string): Promise<OrchestrationRecord | undefined>
  /**
   * The human resolved a pinned question from the desktop or the phone (#2): records it and wakes
   * the orchestrator with `questionResolvedPrompt` unless the orchestration is paused or stopped.
   * Idempotent - an unknown or already resolved question returns the record as is, and nobody is woken.
   */
  resolveQuestion(
    key: OrchestrationKey,
    orchestratorNodeId: string,
    questionId: string,
    note?: string
  ): Promise<OrchestrationRecord | undefined>
  stop(key: OrchestrationKey, orchestratorNodeId: string): Promise<OrchestrationRecord | undefined>
  mayWake(orchestratorNodeId: string): Promise<boolean>
  idle(): Promise<void>
}

const keyId = (key: OrchestrationKey): string => `${key.provider}:${key.conversationId}`
const nowIso = (now: number): string => new Date(now).toISOString()

/**
 * The reset that makes every currently saturated window usable again.
 * @internal exported for tests
 */
export function orchestrationResetAt(status: AgentRateLimitStatus | null, now: number): number | undefined {
  if (!status) return undefined
  const windows = [status.fiveHour, status.weekly, ...(status.models ?? [])].filter(
    (window): window is NonNullable<typeof window> => window !== undefined
  )
  const reported = windows.filter((window) => window.resetsAt !== undefined)
  const saturated = reported.filter((window) => window.usedPercent >= 100)
  if (saturated.length > 0) return Math.max(...saturated.map((window) => Math.max(now, window.resetsAt!)))
  const future = windows.flatMap((window) => (window.resetsAt !== undefined && window.resetsAt > now ? [window] : []))
  return future.length > 0 ? Math.min(...future.map((window) => window.resetsAt!)) : undefined
}

/**
 * What a ticket session and its orchestrator are told when a usage-limit pause ends.
 * @internal exported for tests
 */
export const usageResetPrompts = {
  ticket: toucanPrompt('usage limit reset', 'Continue the interrupted ticket work.'),
  orchestrator: toucanPrompt('usage limit reset', 'Review ticket status and continue the orchestration.')
} as const

/**
 * What the orchestrator is told when the human raises a spawn checkpoint.
 * @internal exported for tests
 */
export function continuePrompt(record: OrchestrationRecord): string {
  return toucanPrompt(
    `user pressed Continue (+${SPAWNS_PER_CHECKPOINT})`,
    `The spawn budget is now ${spawnBudget(record)} (${record.spawnCount ?? 0} used). Reread \`status\` and ` +
      '`plan show`, then retry the spawn that was refused.'
  )
}

/**
 * What the orchestrator is told when the human resolves a pinned question. The question itself is
 * not repeated: the orchestrator reads it with `question list --all` if it needs it again.
 * @internal exported for tests
 */
export function questionResolvedPrompt(question: OrchestrationQuestion): string {
  const about = question.ticketId ? ` It was ticket ${question.ticketId}'s question.` : ''
  const note = question.resolution ? `Their note: ${question.resolution}` : 'They left no note.'
  // The human clicked an answer; nothing was sent to the ticket session, so relaying it is the orchestrator's step.
  const relay =
    question.options && question.ticketId && question.resolution?.startsWith('Answer:')
      ? ` The note is their answer; if ticket ${question.ticketId}'s session still waits on it, pass it on with \`followup\`.`
      : ''
  return toucanPrompt(
    `user resolved ${question.id}`,
    `${note}${about}${relay} Reread \`question list\` and \`status\`, then continue the work that waited on it.`
  )
}

function isUsageLimitFailure(event: AgentEvent): boolean {
  return event.type === 'turn_failed' && (event.errorKind === 'rate_limit' || event.errorKind === 'usage_limit')
}

export function createOrchestrationController(options: OrchestrationControllerOptions): OrchestrationController {
  const now = options.now ?? Date.now
  const schedule =
    options.schedule ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    })
  const timers = new Map<string, () => void>()
  const knownOrchestrations = new Map<string, OrchestrationKey>()
  const pendingPrompts = new Map<string, string>()
  const inFlight = new Set<Promise<unknown>>()

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise)).catch(() => undefined)
    return promise
  }

  const authorizeControl = async (key: OrchestrationKey, orchestratorNodeId: string): Promise<boolean> => {
    const session = await options.resolve(orchestratorNodeId)
    return (
      session !== null &&
      session !== undefined &&
      session.ticketNodeId === undefined &&
      session.orchestratorNodeId === orchestratorNodeId &&
      session.key.provider === key.provider &&
      session.key.conversationId === key.conversationId
    )
  }

  /**
   * Keeps an undelivered prompt for the node's next ready. A second one joins the first rather than
   * replacing it - two resolved questions, or a resolve and a Continue, must both arrive - and the
   * retry of a held prompt that is refused again does not repeat itself.
   */
  const hold = (nodeId: string, text: string): void => {
    const held = pendingPrompts.get(nodeId)
    if (held === undefined || held === text) pendingPrompts.set(nodeId, text)
    else if (!held.includes(text)) pendingPrompts.set(nodeId, `${held}\n\n${text}`)
  }

  const deliver = async (nodeId: string, text: string): Promise<void> => {
    try {
      const result = await options.promptWhenIdle(nodeId, text)
      if (result.undelivered) hold(nodeId, text)
      else pendingPrompts.delete(nodeId)
      if (!result.ok && !result.undelivered)
        options.log?.(`orchestration resume prompt failed: ${result.message ?? 'unknown'}`)
    } catch (error) {
      hold(nodeId, text)
      options.log?.(`orchestration resume prompt could not be delivered: ${String(error)}`)
    }
  }

  const arm = (key: OrchestrationKey, record: OrchestrationRecord, orchestratorNodeId: string): void => {
    const id = keyId(key)
    knownOrchestrations.set(orchestratorNodeId, key)
    timers.get(id)?.()
    timers.delete(id)
    if (record.lifecycle?.status !== 'paused' || record.lifecycle.resetsAt === undefined) return
    const cancel = schedule(
      () => {
        timers.delete(id)
        void track(resume(key, orchestratorNodeId))
      },
      Math.max(0, record.lifecycle.resetsAt - now())
    )
    timers.set(id, cancel)
  }

  const resume = async (
    key: OrchestrationKey,
    orchestratorNodeId: string,
    wakeOrchestrator = true
  ): Promise<OrchestrationRecord | undefined> => {
    const result = await options.records.update(key, (current) => {
      if (!current || current.lifecycle?.status !== 'paused') {
        return { value: current, result: { record: current, affected: [] as string[], resumed: false } }
      }
      const affected = current.lifecycle.affectedNodeIds
      const record = resumeOrchestration(current, nowIso(now()))
      return { value: record, result: { record, affected, resumed: true } }
    })
    if (!result.record || !result.resumed) return result.record
    timers.get(keyId(key))?.()
    timers.delete(keyId(key))
    options.changed?.(result.record)
    await Promise.all([
      ...result.affected.map((nodeId) => deliver(nodeId, usageResetPrompts.ticket)),
      ...(wakeOrchestrator ? [deliver(orchestratorNodeId, usageResetPrompts.orchestrator)] : [])
    ])
    return result.record
  }

  const pause = async (nodeId: string): Promise<void> => {
    const session = await options.resolve(nodeId)
    if (!session) return
    knownOrchestrations.set(session.orchestratorNodeId, session.key)
    const paused = await options.records.update(session.key, (current) => {
      if (!current) return { value: current, result: current }
      const next = pauseOrchestration(current, session.ticketNodeId, undefined, nowIso(now()))
      return { value: next, result: next }
    })
    if (!paused || paused.lifecycle?.status !== 'paused') return
    options.changed?.(paused)

    const reset = orchestrationResetAt(await options.readUsage(session.provider), now())
    if (reset === undefined) {
      arm(session.key, paused, session.orchestratorNodeId)
      return
    }
    const record = await options.records.update(session.key, (current) => {
      if (!current || current.lifecycle?.status !== 'paused') return { value: current, result: current }
      const next = pauseOrchestration(current, session.ticketNodeId, reset, nowIso(now()))
      return { value: next, result: next }
    })
    if (!record || record.lifecycle?.status !== 'paused') return
    options.changed?.(record)
    arm(session.key, record, session.orchestratorNodeId)
  }

  return {
    observe(nodeId, event) {
      if (isUsageLimitFailure(event)) void track(pause(nodeId))
      if (event.type === 'status' && event.status === 'ready') {
        const text = pendingPrompts.get(nodeId)
        if (text) void track(deliver(nodeId, text))
      }
    },

    async state(key, orchestratorNodeId) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      const record = await options.records.read(key)
      if (record) arm(key, record, orchestratorNodeId)
      return record
    },

    async resumeNow(key, orchestratorNodeId) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      return track(resume(key, orchestratorNodeId))
    },

    async resumeForForce(key, orchestratorNodeId) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      knownOrchestrations.set(orchestratorNodeId, key)
      return track(resume(key, orchestratorNodeId, false))
    },

    async continueSpawns(key, orchestratorNodeId) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      knownOrchestrations.set(orchestratorNodeId, key)
      return track(
        (async () => {
          const result = await options.records.update(key, (current) => {
            const record = current && continueSpawnBudget(current, nowIso(now()))
            return { value: record, result: { record, continued: record !== current } }
          })
          if (!result.record || !result.continued) return result.record
          options.changed?.(result.record)
          // Not awaited: a working orchestrator takes the wake only at its turn's end, and the
          // button must not wait that long. `idle()` still covers it.
          void track(deliver(orchestratorNodeId, continuePrompt(result.record)))
          return result.record
        })()
      )
    },

    async resolveQuestion(key, orchestratorNodeId, questionId, note) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      knownOrchestrations.set(orchestratorNodeId, key)
      return track(
        (async () => {
          const result = await options.records.update<{
            record: OrchestrationRecord | undefined
            question?: OrchestrationQuestion
          }>(key, (current) => {
            const resolved = current && resolveOrchestrationQuestion(current, questionId, nowIso(now()), note)
            if (!current || !resolved?.changed) return { value: current, result: { record: current } }
            return { value: resolved.record, result: { record: resolved.record, question: resolved.question } }
          })
          if (!result.record || !result.question) return result.record
          options.changed?.(result.record)
          // Acknowledging a pinned answer is not news for the orchestrator: it relayed it itself.
          if (isPinnedAnswer(result.question)) return result.record
          // A paused or stopped orchestration is not woken (`mayWake`): the resume wake's `status`
          // shows the question gone, and `question list --all` keeps the note.
          if (result.record.lifecycle !== undefined) return result.record
          // Not awaited, like Continue: a working orchestrator takes the wake only at its turn's end.
          void track(deliver(orchestratorNodeId, questionResolvedPrompt(result.question)))
          return result.record
        })()
      )
    },

    async stop(key, orchestratorNodeId) {
      if (!(await authorizeControl(key, orchestratorNodeId))) return undefined
      knownOrchestrations.set(orchestratorNodeId, key)
      const record = await options.records.update(key, (current) => {
        const next = current ? stopOrchestration(current, nowIso(now())) : undefined
        return { value: next, result: next }
      })
      if (!record) return undefined
      timers.get(keyId(key))?.()
      timers.delete(keyId(key))
      pendingPrompts.delete(orchestratorNodeId)
      for (const ticket of record.tickets) {
        if (!ticket.session?.nodeId) continue
        pendingPrompts.delete(ticket.session.nodeId)
        options.stopSession(ticket.session.nodeId)
      }
      options.changed?.(record)
      return record
    },

    async mayWake(orchestratorNodeId) {
      const known = knownOrchestrations.get(orchestratorNodeId)
      const session = known ? undefined : await options.resolve(orchestratorNodeId)
      const key = known ?? session?.key
      if (!key) return true
      knownOrchestrations.set(orchestratorNodeId, key)
      const record = await options.records.read(key)
      return record?.lifecycle === undefined
    },

    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    }
  }
}
