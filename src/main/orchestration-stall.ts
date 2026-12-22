import type { AgentEvent } from '../shared/agent'
import type { AgentChatStatus } from '../shared/agent-transcript'
import {
  isPinnedAnswer,
  isRecordedAttempt,
  isTicketSettled,
  openOrchestrationQuestions,
  recordResultOwed,
  sameOrchestration,
  TICKET_STALL_MS,
  ticketWakeKind,
  type OrchestrationRecord,
  type OrchestrationTicket,
  type TicketSession,
  type TicketWakeEvent
} from '../shared/orchestration'
import { errorMessage } from '../shared/text'
import type { OrchestrationKey, OrchestrationStore } from './orchestration-store'
import type { TicketBinding } from './ticket-binding'

/**
 * Notices a ticket session that went silent while the orchestrator still waits for its result. No
 * wake follows a normal start or a turn that left background work running, so without this a session
 * whose background work never reports back, a turn that hangs, or a start that never comes up would
 * leave the orchestrator waiting forever.
 *
 * A session owes its result from its start until a turn ends with nothing pending; a session that
 * owes nothing awaits review and is not watched. Whether one owes is also written to its run
 * (`TicketRun.resultOwed`), because a restart forgets the events: afterwards that field alone tells
 * a session cut off mid-turn from one awaiting review. Each owing session has at most one timer;
 * activity only moves the clock, and a timer that finds the silence too short re-arms itself.
 */

export interface StallWatchOptions {
  records: Pick<OrchestrationStore, 'read' | 'update'>
  /** The binding of a node, `null` for one that is no ticket session, `undefined` when unknown yet. */
  resolve(nodeId: string): Promise<TicketBinding | null | undefined>
  /** The live session in a node, or undefined when Toucan runs none there. */
  session(nodeId: string): StallSessionState | undefined
  report(binding: TicketBinding, event: Omit<TicketWakeEvent, 'ticketId'>, receipt: StallReceipt): void
  schedule(callback: () => void, ms: number): () => void
  /** Runs a promise the waker's `idle` waits for. */
  track(promise: Promise<unknown>): void
  now(): number
  log?(message: string): void
}

/** A stall wake can wait long for its orchestrator: whether it still holds then, and that it arrived. */
export interface StallReceipt {
  /** False once the session has moved on, settled or ended: the wake is then dropped unsent. */
  current(): boolean
  delivered(): void
}

export interface StallSessionState {
  status: AgentChatStatus
  backgroundTasks: number
  /** A question or a tool-permission prompt is pending. */
  waiting: boolean
}

export interface StallWatch {
  observe(nodeId: string, event: AgentEvent): void
  /** A session was linked to its ticket, or its binding learned something. */
  bind(nodeId: string, binding: TicketBinding, options: { starting: boolean }): void
  /** The session is gone or no longer the ticket's. */
  forget(nodeId: string): void
  /** An orchestrator session opened: picks up the results its record says are still owed, and moves to its node. */
  restore(orchestration: OrchestrationKey, orchestratorNodeId: string): void
  /** The orchestration was stopped; none of its sessions is watched any more. */
  forgetOrchestration(orchestration: OrchestrationKey): void
}

interface Watch {
  /** The node id; for an attempt a restart cut off before it had a node, its branch. */
  id: string
  session: TicketSession
  /** Undefined while the lookup is out. */
  binding?: TicketBinding
  owed: boolean
  /** The turn in flight and what was owed before it, for a cycle that ends without a boundary. */
  turn?: { owedBefore: boolean }
  /** This silence was reported; `delivered` once the orchestrator took the wake. */
  reported: boolean
  delivered: boolean
  quietSince: number
  cancelTimer?: () => void
}

/**
 * A timer this late did not run on time because the machine slept, and the sessions slept with it:
 * the silence measured is not theirs. Timers are kept short, so that a sleep between two of them
 * is noticed whenever it ends.
 */
const SLEPT_MS = 60_000
const TIMER_MS = 5 * 60_000

/** Settings a session announces about itself; they say nothing about work being done. */
const NOT_ACTIVITY: ReadonlySet<AgentEvent['type']> = new Set([
  'modes',
  'models',
  'efforts',
  'commands',
  'auth',
  'auth_link',
  'error'
])

export function createStallWatch(options: StallWatchOptions): StallWatch {
  const watches = new Map<string, Watch>()
  const alive = (watch: Watch): boolean => watches.get(watch.id) === watch
  /** What the record keeps: the orchestrator has heard neither the result nor of the silence. */
  const unheard = (watch: Watch): boolean => watch.owed && !watch.delivered

  const disarm = (watch: Watch): void => {
    watch.cancelTimer?.()
    watch.cancelTimer = undefined
  }

  const drop = (watch: Watch): void => {
    disarm(watch)
    if (alive(watch)) watches.delete(watch.id)
  }

  const persist = (watch: Watch): void => {
    const { binding } = watch
    if (!binding?.orchestration) return
    options.track(
      options.records
        .update(binding.orchestration, (current) => ({
          // Read when the write runs, so queued writes all leave the latest state.
          value:
            current &&
            recordResultOwed(
              current,
              binding.ticketId,
              watch.session,
              unheard(watch),
              new Date(options.now()).toISOString()
            ),
          result: undefined
        }))
        .catch((error: unknown) =>
          options.log?.(`could not record whether ticket ${binding.ticketId} owes its result: ${errorMessage(error)}`)
        )
    )
  }

  /** Brings the timer in line with what the session owes. */
  const arm = (watch: Watch): void => {
    const wanted = alive(watch) && watch.owed && !watch.reported && watch.binding?.orchestration !== undefined
    if (!wanted) return disarm(watch)
    if (watch.cancelTimer) return
    const dueAt = Math.min(watch.quietSince + TICKET_STALL_MS, options.now() + TIMER_MS)
    watch.cancelTimer = options.schedule(
      () => {
        watch.cancelTimer = undefined
        options.track(check(watch, dueAt))
      },
      Math.max(0, dueAt - options.now())
    )
  }

  const restartClock = (watch: Watch): void => {
    watch.quietSince = options.now()
    arm(watch)
  }

  const quietEnough = (watch: Watch): boolean => options.now() - watch.quietSince >= TICKET_STALL_MS

  const check = async (watch: Watch, dueAt: number): Promise<void> => {
    if (options.now() - dueAt > SLEPT_MS) return restartClock(watch)
    if (!quietEnough(watch)) return arm(watch)
    const binding = watch.binding!
    let record: OrchestrationRecord | undefined
    try {
      record = await options.records.read(binding.orchestration!)
    } catch (error) {
      options.log?.(`could not check the quiet ticket ${binding.ticketId}: ${errorMessage(error)}`)
      return restartClock(watch)
    }
    // The session may have moved on, ended or settled while the record was read.
    if (!alive(watch) || !watch.owed || !quietEnough(watch)) return arm(watch)
    const ticket = record?.tickets.find((candidate) => candidate.id === binding.ticketId)
    if (!record || !ticket || record.lifecycle?.status === 'stopped' || !isWatchedAttempt(ticket, watch.session)) {
      return drop(watch)
    }
    const live = watch.session.nodeId ? options.session(watch.session.nodeId) : undefined
    // A session mid-turn is not waiting for the answer to a question pinned for its ticket.
    const pinned =
      live?.status !== 'working' &&
      openOrchestrationQuestions(record).some(
        (question) => question.ticketId === ticket.id && !isPinnedAnswer(question)
      )
    // Waiting on the human or on a usage reset is no stall; the time spent on it is not counted.
    if (record.lifecycle?.status === 'paused' || live?.waiting || live?.status === 'auth_required' || pinned) {
      return restartClock(watch)
    }
    watch.reported = true
    const { quietSince } = watch
    const current = (): boolean => alive(watch) && watch.reported && watch.quietSince === quietSince
    options.report(
      watch.binding!,
      {
        kind: 'stalled',
        quietMs: options.now() - quietSince,
        state: live?.status ?? 'not running',
        backgroundTasks: live?.backgroundTasks ?? 0
      },
      {
        current,
        // Recorded only now: a restart before the orchestrator took the wake reports the silence again.
        delivered: () => {
          if (!current()) return
          watch.delivered = true
          persist(watch)
        }
      }
    )
  }

  const watchSession = (session: TicketSession, id: string, state: Pick<Watch, 'owed' | 'turn' | 'binding'>): Watch => {
    const watch: Watch = { id, session, reported: false, delivered: false, quietSince: options.now(), ...state }
    watches.set(id, watch)
    return watch
  }

  /** Watches a ticket's recorded attempt when the record says it still owes its result. */
  const restoreTicket = (
    record: OrchestrationRecord,
    ticket: OrchestrationTicket,
    orchestratorNodeId: string
  ): void => {
    const session = ticket.session
    const id = session?.nodeId ?? session?.branch
    if (!session || !id || watches.has(id) || record.lifecycle?.status === 'stopped') return
    if (!ticket.runs?.at(-1)?.resultOwed || !isWatchedAttempt(ticket, session)) return
    arm(
      watchSession(session, id, {
        owed: true,
        binding: {
          orchestratorNodeId,
          ticketId: ticket.id,
          provider: record.provider,
          orchestration: { provider: record.provider, conversationId: record.conversationId },
          ...(session.conversationId ? { conversationId: session.conversationId } : {})
        }
      })
    )
  }

  /** A turn started in a node not watched yet: watched from here if it is a ticket session. */
  const adopt = async (nodeId: string): Promise<void> => {
    const watch = watchSession({ nodeId }, nodeId, { owed: true, turn: { owedBefore: false } })
    const binding = await options.resolve(nodeId).catch(() => undefined)
    if (!alive(watch) || watch.binding) return
    if (!binding) return drop(watch)
    watch.binding = binding
    persist(watch)
    arm(watch)
  }

  /** A session opened in a node not watched yet: a ticket session relaunched, or restored by a restart. */
  const reopen = async (nodeId: string): Promise<void> => {
    const binding = await options.resolve(nodeId).catch(() => undefined)
    if (!binding?.orchestration || watches.has(nodeId)) return
    const record = await options.records.read(binding.orchestration).catch(() => undefined)
    const ticket = record?.tickets.find((candidate) => candidate.id === binding.ticketId)
    if (record && ticket?.session?.nodeId === nodeId) restoreTicket(record, ticket, binding.orchestratorNodeId)
  }

  /** What an event means for whether the session still owes its result. */
  const settle = (watch: Watch, event: AgentEvent): void => {
    if (event.type === 'turn_complete' || event.type === 'turn_failed' || event.type === 'turn_cancelled') {
      watch.turn = undefined
      // A boundary the orchestrator is not woken with - background work pending, a usage limit -
      // leaves it waiting.
      watch.owed = ticketWakeKind(event) === null
    } else if (event.type === 'status') {
      if (event.status === 'working') {
        watch.turn ??= { owedBefore: watch.owed }
        watch.owed = true
      } else if (event.status === 'ready') {
        // Back to ready without a boundary: a cycle in which nothing happened, so nothing changed.
        if (watch.turn) watch.owed = watch.turn.owedBefore
        watch.turn = undefined
      } else {
        // The turn was cut off (sign-in, the adapter gone): its result is still owed.
        watch.turn = undefined
      }
    }
  }

  return {
    observe(nodeId, event) {
      const watch = watches.get(nodeId)
      if (!watch) {
        if (event.type === 'status' && event.status === 'working') options.track(adopt(nodeId))
        else if (event.type === 'session') options.track(reopen(nodeId))
        return
      }
      const before = unheard(watch)
      if (!NOT_ACTIVITY.has(event.type)) {
        watch.quietSince = options.now()
        watch.reported = false
        watch.delivered = false
      }
      settle(watch, event)
      if (before !== unheard(watch)) persist(watch)
      arm(watch)
    },

    bind(nodeId, binding, { starting }) {
      const watch = watches.get(nodeId)
      if (watch) {
        const known = watch.binding !== undefined
        watch.binding = binding
        if (!known) persist(watch)
        arm(watch)
        return
      }
      const live = options.session(nodeId)
      const working = live?.status === 'working'
      // An adopted Claude session whose background work will still wake it; Codex's never does.
      const pending = binding.provider !== 'codex' && (live?.backgroundTasks ?? 0) > 0
      const linked = watchSession({ nodeId }, nodeId, {
        binding,
        owed: starting || working || pending,
        ...(working ? { turn: { owedBefore: starting || pending } } : {})
      })
      if (linked.owed) persist(linked)
      arm(linked)
    },

    forget(nodeId) {
      const watch = watches.get(nodeId)
      if (watch) drop(watch)
    },

    restore(orchestration, orchestratorNodeId) {
      for (const watch of watches.values()) {
        const { binding } = watch
        if (binding?.orchestration && sameOrchestration(binding.orchestration, orchestration)) {
          watch.binding = { ...binding, orchestratorNodeId }
        }
      }
      options.track(
        options.records
          .read(orchestration)
          .then((record) => {
            for (const ticket of record?.tickets ?? []) restoreTicket(record!, ticket, orchestratorNodeId)
          })
          .catch((error: unknown) =>
            options.log?.(`could not look for ticket results still owed: ${errorMessage(error)}`)
          )
      )
    },

    forgetOrchestration(orchestration) {
      for (const watch of [...watches.values()]) {
        const key = watch.binding?.orchestration
        if (key && sameOrchestration(key, orchestration)) drop(watch)
      }
    }
  }
}

/** Whether `session` is still the attempt whose result this unsettled ticket waits for. */
function isWatchedAttempt(ticket: OrchestrationTicket, session: TicketSession): boolean {
  if (isTicketSettled(ticket.mergeStatus) || !isRecordedAttempt(ticket.session, session)) return false
  // An attempt watched before it had a node is watched by its node once it has one.
  return session.nodeId !== undefined || ticket.session?.nodeId === undefined
}
