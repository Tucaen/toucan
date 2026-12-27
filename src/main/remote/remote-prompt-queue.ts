import type { RemoteQueuedPrompt } from '../../shared/remote-chat'

/**
 * The phone's outbox, held by the host. The desktop's own outbox is renderer state (see
 * `prompt-outbox.ts`) that main cannot reach, so a message a paired phone sends mid-turn waits
 * here instead: in order, rewritable and withdrawable until it is handed to the session, and
 * delivered one per idle turn - the same semantics the desktop outbox has.
 *
 * Pure bookkeeping: the caller decides when a turn has ended and what delivering means.
 */
export interface RemotePromptQueue {
  list(chatId: string): RemoteQueuedPrompt[]
  enqueue(chatId: string, text: string): RemoteQueuedPrompt
  /**
   * Rewrites a waiting entry and forgets why it was last refused; false when it is no longer
   * waiting (already delivered or withdrawn).
   */
  edit(chatId: string, id: string, text: string): boolean
  withdraw(chatId: string, id: string): boolean
  /** Claims the oldest entry for delivery, or undefined when nothing waits. */
  take(chatId: string): RemoteQueuedPrompt | undefined
  /** Puts a claimed entry back at the head, because delivery was refused, and keeps the reason. */
  restore(chatId: string, entry: RemoteQueuedPrompt, failure: string): void
  /** Drops everything waiting for a chat, e.g. because its session was retired. */
  clear(chatId: string): void
}

export function createRemotePromptQueue(newId: () => string): RemotePromptQueue {
  const queues = new Map<string, RemoteQueuedPrompt[]>()
  const entries = (chatId: string): RemoteQueuedPrompt[] => queues.get(chatId) ?? []
  const store = (chatId: string, next: RemoteQueuedPrompt[]): void => {
    if (next.length === 0) queues.delete(chatId)
    else queues.set(chatId, next)
  }
  return {
    list: (chatId) => [...entries(chatId)],
    enqueue(chatId, text) {
      const entry = { id: newId(), text }
      store(chatId, [...entries(chatId), entry])
      return entry
    },
    edit(chatId, id, text) {
      const current = entries(chatId)
      if (!current.some((entry) => entry.id === id)) return false
      store(
        chatId,
        current.map((entry) => (entry.id === id ? { id, text } : entry))
      )
      return true
    },
    withdraw(chatId, id) {
      const current = entries(chatId)
      if (!current.some((entry) => entry.id === id)) return false
      store(
        chatId,
        current.filter((entry) => entry.id !== id)
      )
      return true
    },
    take(chatId) {
      const [head, ...rest] = entries(chatId)
      if (!head) return undefined
      store(chatId, rest)
      return head
    },
    restore(chatId, entry, failure) {
      store(chatId, [{ ...entry, failure }, ...entries(chatId)])
    },
    clear: (chatId) => void queues.delete(chatId)
  }
}
