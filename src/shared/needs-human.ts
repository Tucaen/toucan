import type { AgentEvent } from './agent'
import type { OrchestrationOpenQuestion } from './ticket-session-spawn'

/**
 * "Toucan needs you": the moments an agent or an orchestrator is parked on the human, as the phone's
 * push notifications (#2) name them. Pure, so the mapping, the folding and above all what a payload
 * may carry are testable data rather than behaviour buried in a sender.
 *
 * Five kinds and no more. A turn that finished or failed is deliberately not one: it is news, not a
 * wait, and a phone that buzzed for every turn would be muted within the hour.
 *
 * Every condition has a `key` that names the *pending condition itself* - the approval id, the
 * question id, the budget a checkpoint stopped at - so one condition notifies once however often it
 * is re-reported, and resolving it can never read as a new one.
 */
export type NeedsHumanKind = 'approval' | 'decision' | 'question' | 'sign-in' | 'checkpoint'

export interface NeedsHumanCondition {
  key: string
  kind: NeedsHumanKind
  /** The canvas node id of the chat that is waiting, which is also the phone's chat id. */
  chatId: string
}

export type NeedsHumanChange =
  | { type: 'raise'; condition: NeedsHumanCondition }
  | { type: 'resolve'; key: string }
  /** Everything of these kinds the chat had pending, e.g. because its session went away. */
  | { type: 'resolve-chat'; chatId: string; kinds: readonly NeedsHumanKind[] }

/** What a live session can hold pending; an orchestration's own conditions are reconciled apart. */
const SESSION_KINDS: readonly NeedsHumanKind[] = ['approval', 'decision', 'sign-in']
/** What `needsHumanFromOrchestration` owns for a chat. */
export const ORCHESTRATION_KINDS: readonly NeedsHumanKind[] = ['question', 'checkpoint']

const conditionKey = (kind: NeedsHumanKind, chatId: string, id?: string): string =>
  id === undefined ? `${kind}:${chatId}` : `${kind}:${chatId}:${id}`

/**
 * How one session event moves the chat's pending conditions. Everything not named here changes
 * nothing; in particular a turn ending is not a resolution, because a parked request outlives the
 * turn status the adapter reports around it.
 */
export function needsHumanChanges(chatId: string, event: AgentEvent): NeedsHumanChange[] {
  switch (event.type) {
    case 'approval':
      return [
        {
          type: 'raise',
          condition: { key: conditionKey('approval', chatId, event.approvalId), kind: 'approval', chatId }
        }
      ]
    case 'approval_resolved':
      return [{ type: 'resolve', key: conditionKey('approval', chatId, event.approvalId) }]
    case 'decision_request':
      return [
        {
          type: 'raise',
          condition: { key: conditionKey('decision', chatId, event.request.id), kind: 'decision', chatId }
        }
      ]
    case 'decision_resolved':
      return [{ type: 'resolve', key: conditionKey('decision', chatId, event.requestId) }]
    case 'status':
      if (event.status === 'auth_required')
        return [{ type: 'raise', condition: { key: conditionKey('sign-in', chatId), kind: 'sign-in', chatId } }]
      // A session that exited or is starting over holds no request any more: its pending map went
      // with it, and no `*_resolved` will ever arrive for what it held.
      if (event.status === 'exited' || event.status === 'starting')
        return [{ type: 'resolve-chat', chatId, kinds: SESSION_KINDS }]
      return [{ type: 'resolve', key: conditionKey('sign-in', chatId) }]
    default:
      return []
  }
}

/**
 * An orchestrator's conditions as its state reads *now*: each open question pinned for the human
 * (never a pinned answer `A<n>`, which only asks to be acknowledged) and the Continue checkpoint.
 * Reconciled as a whole set, so a question resolved anywhere simply stops being listed.
 */
export function needsHumanFromOrchestration(
  chatId: string,
  state: {
    spawnCheckpoint?: { used: number; budget: number }
    openQuestions?: readonly Pick<OrchestrationOpenQuestion, 'id' | 'kind'>[]
  }
): NeedsHumanCondition[] {
  const conditions: NeedsHumanCondition[] = (state.openQuestions ?? [])
    .filter((question) => question.kind !== 'answer')
    .map((question) => ({ key: conditionKey('question', chatId, question.id), kind: 'question', chatId }))
  // Keyed on the budget it stopped at: Continue raises the budget, so the next stop is a new one.
  if (state.spawnCheckpoint)
    conditions.push({
      key: conditionKey('checkpoint', chatId, String(state.spawnCheckpoint.budget)),
      kind: 'checkpoint',
      chatId
    })
  return conditions
}

const NEEDS_HUMAN_KIND_LABELS: Record<NeedsHumanKind, string> = {
  approval: 'Tool permission',
  decision: 'Question from the agent',
  question: 'Pinned question',
  'sign-in': 'Sign-in required',
  checkpoint: 'Continue (+20) needed'
}

/**
 * The query parameter a notification's link names its host by. The phone's routes deliberately
 * carry no host (see `mobile/src/routes.ts`), but a push can arrive from any paired host, so the link
 * has to say which one to select before the chat path means anything.
 * @internal exported for tests
 */
export const NEEDS_HUMAN_HOST_PARAM = 'host'

/** The push message the service worker shows. Version-tagged so an older worker can skip a newer one. */
export interface NeedsHumanPushPayload {
  v: 1
  title: string
  body: string
  /** A same-origin path on the phone client, with `?host=` when the subscriber named its host id. */
  url: string
  /** One notification per host and chat: a later push replaces an earlier one still showing. */
  tag: string
}

/** What a label may show of a chat; the rest stays on the desktop. */
export interface NeedsHumanChatLabel {
  chat?: string
  project?: string
}

const LABEL_LIMIT = 60
const HOST_ID_LIMIT = 64

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > LABEL_LIMIT ? `${flat.slice(0, LABEL_LIMIT - 1)}…` : flat
}

function chatPath(chatId: string): string {
  return `/chats/${encodeURIComponent(chatId)}`
}

/**
 * Where tapping a condition lands: the chat, or an orchestrator's pinned-questions view.
 * @internal exported for tests
 */
export function needsHumanPath(condition: Pick<NeedsHumanCondition, 'kind' | 'chatId'>): string {
  return condition.kind === 'question' ? `${chatPath(condition.chatId)}/questions` : chatPath(condition.chatId)
}

/** A host id the phone sent with its subscription, kept only when it is the plain token it should be. */
export function isNeedsHumanHostId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= HOST_ID_LIMIT && /^[\w-]+$/.test(value)
}

function withHost(path: string, hostId: string | undefined): string {
  return hostId === undefined ? path : `${path}?${NEEDS_HUMAN_HOST_PARAM}=${encodeURIComponent(hostId)}`
}

/**
 * The one push for a batch of conditions that came due together. This is the privacy boundary: a
 * push transits Google's, Apple's, Mozilla's or Microsoft's servers, so it carries the kind and the
 * chat's own name and nothing an agent wrote - no question text, no tool call, no path, no command.
 * Several conditions fold into one notification rather than buzzing once each.
 */
export function needsHumanPayload(
  conditions: readonly NeedsHumanCondition[],
  labelFor: (chatId: string) => NeedsHumanChatLabel | undefined,
  hostId?: string
): NeedsHumanPushPayload | null {
  const first = conditions[0]
  if (!first) return null
  const host = isNeedsHumanHostId(hostId) ? hostId : undefined
  const describe = (condition: NeedsHumanCondition): string => {
    const label = labelFor(condition.chatId)
    const where = [label?.project, label?.chat].filter((part): part is string => Boolean(part?.trim())).map(clip)
    return where.length > 0
      ? `${NEEDS_HUMAN_KIND_LABELS[condition.kind]} · ${where.join(' / ')}`
      : NEEDS_HUMAN_KIND_LABELS[condition.kind]
  }
  const chats = new Set(conditions.map((condition) => condition.chatId))
  const hostTag = host ?? 'host'
  if (conditions.length === 1) {
    return {
      v: 1,
      title: 'Toucan needs you',
      body: describe(first),
      url: withHost(needsHumanPath(first), host),
      tag: `toucan:${hostTag}:${first.chatId}`
    }
  }
  const lines = conditions.slice(0, 3).map(describe)
  if (conditions.length > 3) lines.push(`and ${conditions.length - 3} more`)
  // One chat with several waits opens that chat - its pinned questions when that is all they are;
  // waits spread over chats open the list.
  const single = chats.size === 1
  const allQuestions = conditions.every((condition) => condition.kind === 'question')
  return {
    v: 1,
    title: `Toucan needs you (${conditions.length})`,
    body: lines.join('\n'),
    url: withHost(single ? (allQuestions ? needsHumanPath(first) : chatPath(first.chatId)) : '/', host),
    tag: single ? `toucan:${hostTag}:${first.chatId}` : `toucan:${hostTag}`
  }
}

/** The payload "Send test notification" delivers, so the phone shows what a real one looks like. */
export function needsHumanTestPayload(hostId?: string): NeedsHumanPushPayload {
  const host = isNeedsHumanHostId(hostId) ? hostId : undefined
  return {
    v: 1,
    title: 'Toucan needs you',
    body: 'Test notification from your desktop. Notifications are working.',
    url: withHost('/', host),
    tag: `toucan:${host ?? 'host'}:test`
  }
}

/**
 * Reads a push message in the service worker. Strict about the link: it must be a path on the
 * worker's own origin, so a payload - even one from a compromised host - can only ever open the
 * phone client itself, never another site.
 */
export function parseNeedsHumanPushPayload(text: string): NeedsHumanPushPayload | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const payload = value as Partial<NeedsHumanPushPayload>
  if (payload.v !== 1) return null
  if (typeof payload.title !== 'string' || typeof payload.body !== 'string' || typeof payload.tag !== 'string')
    return null
  if (
    typeof payload.url !== 'string' ||
    !payload.url.startsWith('/') ||
    payload.url.startsWith('//') ||
    payload.url.includes('\\')
  )
    return null
  return { v: 1, title: payload.title, body: payload.body, url: payload.url, tag: payload.tag }
}
