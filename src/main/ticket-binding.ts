import type { SessionOutcomeIdentity } from '../shared/session-outcome'
import type { OrchestrationKey } from './orchestration-store'

/** Which orchestrator a ticket session reports to, and as which ticket. */
export interface TicketBinding {
  provider: SessionOutcomeIdentity['provider']
  orchestratorNodeId: string
  ticketId: string
  /** The ticket session's conversation, which its outcome record is keyed by. */
  conversationId?: string
  /**
   * The orchestration the ticket belongs to - the orchestrator's conversation, which outlives the
   * node it runs in, so `relocate` can follow it into a node it was reopened in.
   */
  orchestration?: OrchestrationKey
}
