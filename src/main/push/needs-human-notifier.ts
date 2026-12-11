import type { AgentEvent } from '../../shared/agent'
import {
  needsHumanChanges,
  ORCHESTRATION_KINDS,
  type NeedsHumanChange,
  type NeedsHumanCondition
} from '../../shared/needs-human'

/**
 * Turns the stream of needs-human conditions into the few pushes a person actually wants.
 *
 * Three rules, each the answer to a way a naive sender would annoy:
 *
 * - **Once per condition.** A condition is remembered from the moment it is raised until it is
 *   resolved, so the adapter restating an approval, or an orchestration state that is re-published
 *   for an unrelated reason, never notifies again - and resolving it removes it rather than
 *   counting as news.
 * - **Bursts fold.** A condition is not sent the instant it appears: it waits a short grace period
 *   (so a request answered at the desk within seconds never leaves it, and the approval plus the
 *   question a turn raises together arrive as one), and after a push the next one waits out the fold
 *   window, carrying everything that came due meanwhile.
 * - **Nobody is paged who is already looking.** At send time an attended desktop (focused and in
 *   use) *defers* the due conditions: they are checked again a fold window later and pushed then if
 *   they are still pending, so a prompt raised while the user was at the desk still reaches them
 *   once they walk away. Push being inactive instead marks them *handled* - a backlog released the
 *   moment the user turns notifications on would be exactly the wrong first impression.
 */
export interface NeedsHumanNotifier {
  /** One session event for the chat (= canvas node) it came from. */
  observe(chatId: string, event: AgentEvent): void
  /** An orchestrator chat's question/checkpoint conditions as they stand now; replaces the last set. */
  reconcileOrchestration(chatId: string, conditions: readonly NeedsHumanCondition[]): void
  /** Forgets everything pending and cancels a scheduled push. */
  dispose(): void
}

export interface NeedsHumanNotifierOptions {
  /** Delivers one folded batch; never awaited and must not throw. */
  deliver(conditions: NeedsHumanCondition[]): void
  /** Whether a push could go anywhere at all (a subscribed phone, a listening host). */
  active(): boolean
  /** Whether the person is at the desktop, in which case there is nobody to page. */
  attended(): boolean
  graceMs?: number
  foldMs?: number
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Long enough for a prompt answered at the desk to never leave it, short enough to stay urgent. */
const DEFAULT_GRACE_MS = 5_000
/** At most one push per this window; whatever came due meanwhile rides along with the next one. */
const DEFAULT_FOLD_MS = 30_000

export function createNeedsHumanNotifier(options: NeedsHumanNotifierOptions): NeedsHumanNotifier {
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const foldMs = options.foldMs ?? DEFAULT_FOLD_MS
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  /** Every condition still pending, and whether it has been dealt with (sent or deliberately not). */
  const pending = new Map<string, { condition: NeedsHumanCondition; handled: boolean }>()
  let timer: unknown = null
  let lastSentAt: number | null = null

  const flush = (): void => {
    timer = null
    const due = [...pending.values()].filter((entry) => !entry.handled)
    if (due.length === 0) return
    if (!options.active()) {
      for (const entry of due) entry.handled = true
      return
    }
    if (options.attended()) {
      timer = setTimer(flush, foldMs)
      ;(timer as { unref?: () => void } | null)?.unref?.()
      return
    }
    for (const entry of due) entry.handled = true
    lastSentAt = now()
    try {
      options.deliver(due.map((entry) => entry.condition))
    } catch {
      // A sender that throws costs this push, never the session event that triggered it.
    }
  }

  const schedule = (): void => {
    if (timer !== null) return
    const sinceLast = lastSentAt === null ? Infinity : now() - lastSentAt
    const delay = Math.max(graceMs, foldMs - sinceLast)
    timer = setTimer(flush, delay)
    ;(timer as { unref?: () => void } | null)?.unref?.()
  }

  const raise = (condition: NeedsHumanCondition): void => {
    if (pending.has(condition.key)) return
    pending.set(condition.key, { condition, handled: false })
    schedule()
  }

  const apply = (change: NeedsHumanChange): void => {
    if (change.type === 'raise') raise(change.condition)
    else if (change.type === 'resolve') pending.delete(change.key)
    else
      for (const [key, entry] of pending)
        if (entry.condition.chatId === change.chatId && change.kinds.includes(entry.condition.kind)) pending.delete(key)
  }

  return {
    observe(chatId, event): void {
      for (const change of needsHumanChanges(chatId, event)) apply(change)
    },
    reconcileOrchestration(chatId, conditions): void {
      const current = new Set(conditions.map((condition) => condition.key))
      for (const [key, entry] of pending)
        if (
          entry.condition.chatId === chatId &&
          ORCHESTRATION_KINDS.includes(entry.condition.kind) &&
          !current.has(key)
        )
          pending.delete(key)
      for (const condition of conditions) raise(condition)
    },
    dispose(): void {
      if (timer !== null) clearTimer(timer)
      timer = null
      pending.clear()
    }
  }
}
