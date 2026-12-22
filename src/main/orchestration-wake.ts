import type { AgentEvent, AgentPromptResult } from '../shared/agent'
import type { SessionOutcomeIdentity } from '../shared/session-outcome'
import {
  orchestratorWakePrompt,
  sameOrchestration,
  startWakes,
  ticketWakeKind,
  type TicketStartWake,
  type TicketWakeEvent
} from '../shared/orchestration'
import { errorMessage } from '../shared/text'
import { createStallWatch, type StallReceipt, type StallSessionState } from './orchestration-stall'
import type { OrchestrationKey, OrchestrationStore } from './orchestration-store'
import type { TicketBinding } from './ticket-binding'

/**
 * Wakes an orchestrator when its ticket sessions finish, fail or ask something (#35; plan in
 * `docs/plans/orchestrator-mode.md`, "Waking the orchestrator"). The orchestrator ends its turn
 * after spawning instead of waiting inside a tool call, and Toucan sends it a follow-up prompt, so
 * Toucan owns the turn and the node shows real working state.
 *
 * It watches every session's events at the broker and keeps only the ones that belong to a ticket
 * session. Events arriving close together are folded into one prompt, and a prompt is only
 * forgotten once the orchestrator accepted it: one it could not take yet - not open, not signed in,
 * stopped with the prompt still queued - is kept, joined by whatever arrives meanwhile, and sent
 * again at the orchestrator's next ready boundary. One it accepted is never re-sent, even when the
 * turn it started then fails: it is in the transcript already, and a failing orchestrator retried
 * on every boundary would loop. Held in memory: after a restart `status` rebuilds the picture.
 *
 * Only what the orchestrator can act on wakes it: a start that went as asked and a turn that left
 * background work running do not (`startWakes`, `ticketWakeKind`), and `orchestration-stall.ts`
 * catches the session that then never reports back.
 */

export interface OrchestrationWakerOptions {
  /** Hands the prompt to the orchestrator: `promptWhenIdle`, which queues behind a busy turn. */
  deliver(orchestratorNodeId: string, text: string): Promise<AgentPromptResult>
  /**
   * Looks up a session Toucan was not told about in this process - a ticket session resumed after
   * a restart. A binding, `null` for a session that is no ticket session, or `undefined` while that
   * cannot be told yet (a ticket session whose spawn has not returned).
   */
  resolve(nodeId: string): Promise<TicketBinding | null | undefined>
  /** The ticket session's outcome record, read when the prompt is built. */
  outcome(identity: SessionOutcomeIdentity): Promise<{ path: string; files: number } | undefined>
  /** False while the orchestration is paused or stopped. Such wakes are deliberately discarded. */
  mayWake?(orchestratorNodeId: string): Promise<boolean>
  /** What noticing a silent ticket session needs; absent, none is ever reported. */
  stall?: {
    records: Pick<OrchestrationStore, 'read' | 'update'>
    /** The live session in a node, or undefined when Toucan runs none there. */
    session(nodeId: string): StallSessionState | undefined
    now?(): number
  }
  /** How long events are gathered before they are sent together. */
  foldMs?: number
  /** Injectable for tests; answers a cancel. */
  schedule?(callback: () => void, ms: number): () => void
  log?(message: string): void
}

export interface OrchestrationWaker {
  /** Every session event, from the broker's observer. */
  observe(nodeId: string, event: AgentEvent): void
  /**
   * A ticket session the endpoint just linked; replays what it raised before it was. `starting`
   * while its spawn has not settled, so a start that never comes up is noticed.
   */
  bind(nodeId: string, binding: TicketBinding, options?: { starting?: boolean }): void
  /** A session Toucan stopped and unlinked from its ticket: nothing it raises is the orchestrator's news. */
  unbind(nodeId: string): void
  /** A session ended or was closed; its ticket stays linked, but its silence is no longer news. */
  sessionClosed(nodeId: string): void
  /** The human stopped the orchestration for good. */
  orchestrationStopped(orchestration: OrchestrationKey): void
  /**
   * Something about a ticket that is not a session event - its start settled after `spawn`
   * answered - to wake the orchestrator with like one, unless the start went as asked.
   */
  report(binding: TicketBinding, event: TicketStartWake): void
  /**
   * The orchestration's session opened in `nodeId` - after a History reopen, a node other than the
   * one its tickets were bound to (Tucaen/toucan#1). Their bindings follow it, and what was waiting
   * for the old node, folded or owed, is sent to the new one. After a restart, this is also when
   * the results its record says are still owed are watched again.
   */
  relocate(orchestration: OrchestrationKey, nodeId: string): void
  /** Settles once every lookup and delivery started so far has; for tests. */
  idle(): Promise<void>
}

interface WakeItem extends TicketWakeEvent {
  provider?: SessionOutcomeIdentity['provider']
  conversationId?: string
  /** A stall wake's, which may no longer hold once the orchestrator can take it. */
  receipt?: StallReceipt
  /** Arrival order, so wakes requeued by two deliveries that both came back undelivered stay in it. */
  sequence: number
}

interface OrchestratorQueue {
  items: WakeItem[]
  cancelTimer?: () => void
  /** A delivery came back undelivered: hold everything until the orchestrator's next ready boundary. */
  owed: boolean
}

/** How long a session that cannot be told apart yet keeps what it raised, and how much of it. */
const UNBOUND_TTL_MS = 5 * 60_000
const UNBOUND_LIMIT = 20

export function createOrchestrationWaker(options: OrchestrationWakerOptions): OrchestrationWaker {
  const foldMs = options.foldMs ?? 2_000
  const schedule =
    options.schedule ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms)
      // A stall timer runs for half an hour and must not be what keeps a process alive.
      timer.unref()
      return () => clearTimeout(timer)
    })
  const bindings = new Map<string, TicketBinding | null>()
  const unbound = new Map<string, { at: number; items: Array<Omit<WakeItem, 'ticketId' | 'sequence'>> }>()
  const queues = new Map<string, OrchestratorQueue>()
  /** Per session, so a lookup cannot reorder that session's events. */
  const chains = new Map<string, Promise<void>>()
  const inFlight = new Set<Promise<unknown>>()
  let arrivals = 0

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise)
    void promise.finally(() => inFlight.delete(promise)).catch(() => undefined)
    return promise
  }

  const queueFor = (orchestratorNodeId: string): OrchestratorQueue => {
    let queue = queues.get(orchestratorNodeId)
    if (!queue) {
      queue = { items: [], owed: false }
      queues.set(orchestratorNodeId, queue)
    }
    return queue
  }

  const arm = (orchestratorNodeId: string, queue: OrchestratorQueue): void => {
    if (queue.owed || queue.cancelTimer || queue.items.length === 0) return
    queue.cancelTimer = schedule(() => {
      queue.cancelTimer = undefined
      void track(flush(orchestratorNodeId, queue))
    }, foldMs)
  }

  const flush = async (orchestratorNodeId: string, queue: OrchestratorQueue): Promise<void> => {
    const items = queue.items.splice(0).filter((item) => item.receipt?.current() ?? true)
    if (items.length === 0) return
    if (options.mayWake && !(await options.mayWake(orchestratorNodeId).catch(() => false))) return
    const events: TicketWakeEvent[] = []
    for (const { provider, conversationId, sequence: _sequence, receipt: _receipt, ...event } of items) {
      const ended = event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled'
      const outcome =
        ended && provider && conversationId
          ? await options.outcome({ provider, conversationId }).catch(() => undefined)
          : undefined
      events.push(outcome ? { ...event, outcome } : event)
    }
    let result: AgentPromptResult
    try {
      result = await options.deliver(orchestratorNodeId, orchestratorWakePrompt(events))
    } catch (error) {
      result = { ok: false, message: errorMessage(error), undelivered: true }
    }
    if (result.undelivered) {
      queue.items.push(...items)
      queue.items.sort((a, b) => a.sequence - b.sequence)
      queue.owed = true
      return
    }
    for (const item of items) item.receipt?.delivered()
    if (!result.ok) options.log?.(`the orchestrator's woken turn failed: ${result.message ?? 'no reason given'}`)
  }

  const enqueue = (binding: TicketBinding, item: Omit<WakeItem, 'ticketId' | 'sequence'>): void => {
    const queue = queueFor(binding.orchestratorNodeId)
    queue.items.push({
      ...item,
      sequence: (arrivals += 1),
      ticketId: binding.ticketId,
      provider: binding.provider,
      ...(binding.conversationId ? { conversationId: binding.conversationId } : {})
    })
    arm(binding.orchestratorNodeId, queue)
  }

  const holdUnbound = (nodeId: string, item: Omit<WakeItem, 'ticketId' | 'sequence'>): void => {
    const now = Date.now()
    for (const [id, held] of unbound) if (now - held.at > UNBOUND_TTL_MS) unbound.delete(id)
    const held = unbound.get(nodeId) ?? { at: now, items: [] }
    if (held.items.length < UNBOUND_LIMIT) held.items.push(item)
    unbound.set(nodeId, held)
  }

  const resolveBinding = async (nodeId: string): Promise<TicketBinding | null | undefined> => {
    let binding = bindings.get(nodeId)
    if (binding === undefined) {
      const resolved = await options.resolve(nodeId).catch(() => undefined)
      // `bind` may have answered while the lookup was out; it outranks a lookup.
      binding = bindings.get(nodeId) ?? resolved
      if (binding !== undefined) bindings.set(nodeId, binding)
    }
    return binding
  }

  const stallWatch =
    options.stall &&
    createStallWatch({
      records: options.stall.records,
      session: (nodeId) => options.stall!.session(nodeId),
      now: () => options.stall!.now?.() ?? Date.now(),
      resolve: resolveBinding,
      report: (binding, event, receipt) => enqueue(binding, { ...event, receipt }),
      schedule,
      track: (promise) => void track(promise),
      log: options.log
    })

  const route = async (nodeId: string, item: Omit<WakeItem, 'ticketId' | 'sequence'>): Promise<void> => {
    const binding = await resolveBinding(nodeId)
    if (binding === null) return
    if (binding === undefined) holdUnbound(nodeId, item)
    else enqueue(binding, item)
  }

  return {
    observe(nodeId, event) {
      const queue = queues.get(nodeId)
      if (queue?.owed && (event.type === 'session' || (event.type === 'status' && event.status === 'ready'))) {
        queue.owed = false
        arm(nodeId, queue)
      }
      stallWatch?.observe(nodeId, event)
      const kind = ticketWakeKind(event)
      if (!kind) return
      // A cancelled turn's message is the canvas's "Stopped by you.", addressed to the human who
      // pressed Stop; forwarded as is, it tells the orchestrator that it stopped the ticket.
      const item: Omit<WakeItem, 'ticketId' | 'sequence'> =
        event.type === 'turn_cancelled'
          ? { kind, reason: 'stopped by the human' }
          : event.type === 'turn_failed'
            ? { kind, reason: event.message }
            : { kind }
      const next = (chains.get(nodeId) ?? Promise.resolve()).then(() => route(nodeId, item))
      chains.set(nodeId, next)
      void track(next).finally(() => {
        if (chains.get(nodeId) === next) chains.delete(nodeId)
      })
    },

    bind(nodeId, binding, { starting = false } = {}) {
      bindings.set(nodeId, binding)
      stallWatch?.bind(nodeId, binding, { starting })
      const held = unbound.get(nodeId)
      unbound.delete(nodeId)
      for (const item of held?.items ?? []) enqueue(binding, item)
    },

    unbind(nodeId) {
      bindings.set(nodeId, null)
      unbound.delete(nodeId)
      stallWatch?.forget(nodeId)
    },

    sessionClosed(nodeId) {
      stallWatch?.forget(nodeId)
    },

    orchestrationStopped(orchestration) {
      stallWatch?.forgetOrchestration(orchestration)
    },

    report(binding, event) {
      if (!startWakes(event)) return
      const { mismatch: _mismatch, ...wake } = event
      enqueue(binding, wake)
    },

    relocate(orchestration, nodeId) {
      stallWatch?.restore(orchestration, nodeId)
      const moved = new Set<string>()
      for (const [ticketNodeId, binding] of bindings) {
        if (
          !binding?.orchestration ||
          binding.orchestratorNodeId === nodeId ||
          !sameOrchestration(binding.orchestration, orchestration)
        )
          continue
        moved.add(binding.orchestratorNodeId)
        bindings.set(ticketNodeId, { ...binding, orchestratorNodeId: nodeId })
      }
      if (moved.size === 0) return
      const target = queueFor(nodeId)
      for (const previous of moved) {
        const queue = queues.get(previous)
        if (!queue) continue
        queue.cancelTimer?.()
        queues.delete(previous)
        target.items.push(...queue.items)
      }
      target.items.sort((a, b) => a.sequence - b.sequence)
      // The new session has not refused anything yet: what the old node owed is tried on it now, and
      // held again for its first ready boundary if it cannot take it either.
      target.owed = false
      arm(nodeId, target)
    },

    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
    }
  }
}
