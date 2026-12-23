import type { Edge } from '@xyflow/react'
import { LINEAGE_SOURCE_HANDLE, LINEAGE_TARGET_HANDLE } from './conversation-lineage'
import {
  queuedNote,
  sessionMessagingShortId,
  type DeliveredSessionMessage,
  type SessionMessage,
  type SessionMessagingEvent
} from '../../shared/session-messaging'

/**
 * What the canvas shows of sibling-session messaging (#3): labelled entries in both sessions'
 * chats, a temporary edge while an ask is open, and the notices for refused asks. Everything here
 * is a projection of the events main publishes (`SessionMessagingEvent`); nothing is stored, so a
 * restart rebuilds it from `open()` and the edge returns exactly as long as the ask stays open.
 */

export const MESSAGING_EDGE_CLASS = 'messaging-edge'

/** Notices a window keeps: a refusal is for the human to read once, not to accumulate forever. */
const NOTICE_LIMIT = 20

export interface SessionMessagingNotice {
  key: string
  nodeId: string
  text: string
  at: string
}

export interface SessionMessagingView {
  messages: ReadonlyMap<string, SessionMessage>
  notices: readonly SessionMessagingNotice[]
}

export const EMPTY_MESSAGING_VIEW: SessionMessagingView = { messages: new Map(), notices: [] }

/**
 * A message event replaces the message of that id; a notice is appended. Events are the live
 * truth: an `open()` result that arrives late is merged under them, never over them.
 */
export function applyMessagingEvent(view: SessionMessagingView, event: SessionMessagingEvent): SessionMessagingView {
  if (event.type === 'notice') {
    const notice = {
      key: `${event.nodeId}@${event.at}:${view.notices.length}`,
      nodeId: event.nodeId,
      text: event.text,
      at: event.at
    }
    return { messages: view.messages, notices: [...view.notices, notice].slice(-NOTICE_LIMIT) }
  }
  const messages = new Map(view.messages)
  messages.set(event.message.id, event.message)
  return { messages, notices: view.notices }
}

/** The late `open()` result under whatever live events already arrived. */
export function mergeOpenMessages(view: SessionMessagingView, open: readonly SessionMessage[]): SessionMessagingView {
  const messages = new Map(open.map((message) => [message.id, message]))
  for (const [id, message] of view.messages) messages.set(id, message)
  return { messages, notices: view.notices }
}

export function dismissNotice(view: SessionMessagingView, key: string): SessionMessagingView {
  return { messages: view.messages, notices: view.notices.filter((notice) => notice.key !== key) }
}

export type MessagingEntryTone = 'ask' | 'reply' | 'implicit' | 'closed' | 'dropped'

/** One labelled message in a session's chat. */
export interface SessionMessagingEntry {
  key: string
  messageId: string
  /** The exchange it belongs to: an ask's own id, or the id of the ask a reply answers. */
  askId: string
  kind: SessionMessage['kind']
  /** Which way it went, seen from this chat. */
  sent: boolean
  /** Not delivered yet, so its recipient's transcript does not hold it. */
  queued: boolean
  /** Something is still to come: a delivery, or an answer. */
  open: boolean
  at: string
  tone: MessagingEntryTone
  /** "Question to ...", "Reply from ..." - which way, and with whom. */
  label: string
  text: string
  /** Queued, unanswered or undeliverable, in words; absent when there is nothing left to say. */
  status?: string
}

function party(title: string, shortId: string): string {
  return `${title} (${shortId})`
}

/** How a message presents itself, whether it is known from an event or read back from its prompt. */
function presentation(
  message: Pick<SessionMessage, 'kind' | 'replyKind'>,
  sent: boolean,
  other: string
): Pick<SessionMessagingEntry, 'tone' | 'label'> {
  const direction = sent ? 'to' : 'from'
  if (message.kind === 'ask') return { tone: 'ask', label: `Question ${direction} ${other}` }
  switch (message.replyKind) {
    case 'implicit':
      return { tone: 'implicit', label: `Implicit reply ${direction} ${other}` }
    case 'closed':
      // Toucan's own word, not the target's: nobody sent it, so it names the target that left.
      return { tone: 'closed', label: `No reply: ${other} left the canvas` }
    default:
      return { tone: 'reply', label: `Reply ${direction} ${other}` }
  }
}

function entryFor(message: SessionMessage, nodeId: string): SessionMessagingEntry | undefined {
  const sent = message.from === nodeId
  if (!sent && message.to !== nodeId) return undefined
  const other = sent
    ? party(message.toTitle, sessionMessagingShortId(message.to))
    : party(message.fromTitle, sessionMessagingShortId(message.from))
  const { tone, label } = presentation(message, sent, other)
  const queued = message.delivery === 'queued'
  const dropped = message.kind === 'reply' && message.delivery === 'dropped'
  const status = dropped
    ? 'not delivered: the asker left the canvas'
    : queued
      ? message.queuedBecause
        ? queuedNote(message.queuedBecause)
        : 'queued'
      : isOpenAsk(message)
        ? 'awaiting a reply'
        : undefined
  return {
    key: `${message.id}:${sent ? 'out' : 'in'}`,
    messageId: message.id,
    askId: message.askId ?? message.id,
    kind: message.kind,
    sent,
    queued,
    open: message.kind === 'ask' ? isOpenAsk(message) : queued,
    at: message.createdAt,
    tone: dropped && tone === 'reply' ? 'dropped' : tone,
    label,
    text: message.text,
    status
  }
}

/** The entry of a message this session received, read back from the prompt that delivered it. */
export function deliveredEntry(
  message: DeliveredSessionMessage,
  at: string
): Pick<SessionMessagingEntry, 'at' | 'tone' | 'label' | 'text'> {
  const other = message.sender ? party(message.sender.title, message.sender.shortId) : 'the asked session'
  return { at, text: message.text, ...presentation(message, false, other) }
}

/** Every message this session sent or received, oldest first. */
export function messagingEntriesFor(view: SessionMessagingView, nodeId: string): SessionMessagingEntry[] {
  return [...view.messages.values()]
    .flatMap((message) => entryFor(message, nodeId) ?? [])
    .sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key))
}

export function messagingNoticesFor(view: SessionMessagingView, nodeId: string): SessionMessagingNotice[] {
  return view.notices.filter((notice) => notice.nodeId === nodeId)
}

/** An ask is open from the moment it is sent until a reply of any kind answers it. */
function isOpenAsk(message: SessionMessage): boolean {
  return message.kind === 'ask' && !message.answered && message.delivery !== 'dropped'
}

/** @internal exported for tests */
export function messagingEdgeId(askId: string): string {
  return `messaging:${askId}`
}

/** What the projection depends on, so a drag does not mint fresh edges per frame (see `lineageKey`). */
export function messagingKey(view: SessionMessagingView): string {
  return [...view.messages.values()]
    .filter(isOpenAsk)
    .map((message) => message.id)
    .join('|')
}

/**
 * One temporary edge per open ask, from asker to asked. It is drawn only while both ends are on
 * the canvas and goes the moment the ask is answered. Like the lineage edge it is not selectable,
 * deletable or connectable and grants nothing; a chain of asks draws one edge per open ask. It is
 * dashed, not `animated`: React Flow's edge animation never ends and repaints on the main thread
 * every frame, and an open ask can wait for a long time with nothing else happening.
 */
export function messagingEdges(view: SessionMessagingView, presentNodeIds: ReadonlySet<string>): Edge[] {
  return [...view.messages.values()].filter(isOpenAsk).flatMap((message) =>
    message.from === message.to || !presentNodeIds.has(message.from) || !presentNodeIds.has(message.to)
      ? []
      : [
          {
            id: messagingEdgeId(message.id),
            source: message.from,
            target: message.to,
            sourceHandle: LINEAGE_SOURCE_HANDLE,
            targetHandle: LINEAGE_TARGET_HANDLE,
            className: MESSAGING_EDGE_CLASS,
            selectable: false,
            deletable: false,
            reconnectable: false,
            focusable: false
          }
        ]
  )
}
