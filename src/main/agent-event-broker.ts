import type { AgentCreateResult, AgentEvent } from '../shared/agent'
import {
  applyAgentCreateResult,
  foldAgentEvent,
  initialAgentTranscriptState,
  type AgentTranscriptState
} from '../shared/agent-transcript'

/**
 * Fans each agent session's `AgentEvent` stream out to any number of subscribers (the desktop
 * renderer, remote clients) and keeps a live transcript snapshot per session by running the shared
 * pure reducer over every event. Everything here is synchronous on the main-process event loop,
 * which is what makes the join contract atomic: `subscribe` hands back the snapshot and registers
 * the subscriber in one call, so a concurrently published event is either already folded into that
 * snapshot or delivered to the new subscriber - never both, never neither.
 */

export type AgentEventSubscriber = (event: AgentEvent) => void

/**
 * Lifecycle notifications a subscriber may opt into. The renderer needs neither - its session and
 * its subscription are torn down together - but a remote client outlives both, so it must hear
 * that its channel was retired (`closed`) and that the snapshot learned something the live tail
 * did not carry (`resync`, after a session/load replay was folded without fanning out).
 */
export interface AgentEventSubscriptionHooks {
  closed?(): void
  resync?(snapshot: AgentTranscriptState): void
}

export interface AgentEventSubscription {
  /** The transcript as of the moment this subscription began; the tail starts right after it. */
  snapshot: AgentTranscriptState
  unsubscribe(): void
}

export interface AgentEventBroker {
  /** Folds the event into the session's snapshot and delivers it to every subscriber. */
  publish(id: string, event: AgentEvent): void
  /**
   * Folds a replayed event into the snapshot without fanning it out. Replay reaches the renderer
   * atomically inside `AgentCreateResult.replay`, never over the live channel (see AGENTS.md), so
   * the broker mirrors that: the snapshot learns what replay restored, live subscribers do not
   * hear it twice.
   */
  fold(id: string, event: AgentEvent): void
  /** Applies what a create result reports beyond its events, keeping snapshot parity with the renderer. */
  applyCreateResult(id: string, result: AgentCreateResult): void
  subscribe(id: string, subscriber: AgentEventSubscriber, hooks?: AgentEventSubscriptionHooks): AgentEventSubscription
  snapshot(id: string): AgentTranscriptState | null
  /**
   * Hears every session's live events, after the snapshot has folded them - not replay, exactly
   * like a subscriber. For main-side watchers that follow sessions across relaunches (the
   * orchestrator wake, #35): a per-session subscription is retired with its channel, this is not.
   *
   * It runs inside the publish, so inside whatever the publisher is still in the middle of: the
   * session manager publishes a prompted turn's `ready` before it lets go of that turn. An observer
   * that prompts a session on `ready` must not do it synchronously, or it is refused as busy.
   */
  observe(observer: (id: string, event: AgentEvent) => void): () => void
  /**
   * Hears every `close` and `end`. Neither publishes a turn boundary on the session's way out, so a main-side watcher that follows turns (session messaging, #2) learns here
   * that the turn in flight will never reach one.
   */
  onClosed(listener: (id: string) => void): () => void
  /**
   * Ends a session whose node stays on the canvas: publishes `exited` as its last event and keeps the
   * snapshot and the subscribers, so everyone showing the session - and a phone that opens it later -
   * reads it as ended. The `close` that comes when the node relaunches or leaves retires them.
   */
  end(id: string, message: string): void
  /** Retires a session: drops its snapshot and its subscribers. The id may be reused fresh later. */
  close(id: string): void
}

interface ChannelMember {
  subscriber: AgentEventSubscriber
  hooks?: AgentEventSubscriptionHooks
}

interface SessionChannel {
  snapshot: AgentTranscriptState
  members: Set<ChannelMember>
}

export function createAgentEventBroker(options?: { now?: () => number }): AgentEventBroker {
  const now = options?.now ?? Date.now
  const channels = new Map<string, SessionChannel>()
  const observers = new Set<(id: string, event: AgentEvent) => void>()
  const closedListeners = new Set<(id: string) => void>()

  const channel = (id: string): SessionChannel => {
    const existing = channels.get(id)
    if (existing) return existing
    const created: SessionChannel = { snapshot: initialAgentTranscriptState(), members: new Set() }
    channels.set(id, created)
    return created
  }

  const publish = (id: string, event: AgentEvent): void => {
    const session = channel(id)
    session.snapshot = foldAgentEvent(session.snapshot, event, now())
    // Snapshot of the set: a subscriber added by a callback joins from the *next* event, which
    // is exactly what its own subscription snapshot (folded above) promises it.
    for (const member of [...session.members]) {
      try {
        member.subscriber(event)
      } catch {
        // One broken subscriber (a renderer torn down mid-send) must not starve the rest.
      }
    }
    for (const observer of [...observers]) {
      try {
        observer(id, event)
      } catch {
        // Same rule for observers.
      }
    }
  }

  const tellClosed = (id: string): void => {
    for (const listener of [...closedListeners]) {
      try {
        listener(id)
      } catch {
        // Same rule as observers.
      }
    }
  }

  return {
    publish,

    fold(id, event): void {
      const session = channel(id)
      session.snapshot = foldAgentEvent(session.snapshot, event, now())
    },

    applyCreateResult(id, result): void {
      const session = channel(id)
      session.snapshot = applyAgentCreateResult(session.snapshot, result)
      // Replay reached this snapshot through `fold`, which deliberately does not fan out (the
      // renderer receives replay inside the create result). A subscriber attached before the
      // replay is therefore behind; the create result is the settled moment to make it whole.
      for (const member of [...session.members]) {
        try {
          member.hooks?.resync?.(session.snapshot)
        } catch {
          // Same rule as publish: one broken subscriber must not starve the rest.
        }
      }
    },

    subscribe(id, subscriber, hooks): AgentEventSubscription {
      const session = channel(id)
      const member: ChannelMember = { subscriber, ...(hooks ? { hooks } : {}) }
      session.members.add(member)
      return {
        snapshot: session.snapshot,
        unsubscribe: () => session.members.delete(member)
      }
    },

    observe(observer) {
      observers.add(observer)
      return () => observers.delete(observer)
    },

    snapshot(id): AgentTranscriptState | null {
      return channels.get(id)?.snapshot ?? null
    },

    onClosed(listener) {
      closedListeners.add(listener)
      return () => closedListeners.delete(listener)
    },

    end(id, message): void {
      publish(id, { type: 'status', status: 'exited', message })
      tellClosed(id)
    },

    close(id): void {
      const session = channels.get(id)
      channels.delete(id)
      tellClosed(id)
      if (!session) return
      for (const member of session.members) {
        try {
          member.hooks?.closed?.()
        } catch {
          // Closing must retire every subscriber even when one throws on the way out.
        }
      }
    }
  }
}
