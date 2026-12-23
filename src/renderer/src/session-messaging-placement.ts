import { SESSION_MESSAGING_CLI_PATH, type DeliveredSessionMessage } from '../../shared/session-messaging'
import { deliveredEntry, type SessionMessagingEntry, type SessionMessagingNotice } from './session-messaging-view'
import { commandFrom, shellOutputText } from './shell-execution'
import { asRecord, memoizePerActivity } from './tool-input'

/**
 * Where sibling-session messages stand in a chat (#1): at their own place in the conversation, so
 * they scroll away with it, never in a block below the newest message.
 *
 * A message this session received is a prompt in its transcript, so that prompt *is* its place: the
 * card is drawn instead of the raw text, from the text alone when the message itself is forgotten
 * (after a restart main only remembers open ones). A message this session sent is not in its
 * transcript, so its place is looked up, from the most to the least certain:
 *
 * 1. right after the row that is its source: the CLI call that sent it, whose output names the
 *    message id, or the final message an implicit reply repeats - survives a replay;
 * 2. after everything this window had seen when it was sent;
 * 3. when the transcript was replayed later than that, so its times say nothing: a question just
 *    ahead of its answer, an answer at the end of the turn its question started.
 *
 * With none of these the message is older than all the window saw: a settled one goes to the top. An
 * open one has no row at all and shows its text in the pending line instead, as does a message
 * still queued for this session, which is not part of the conversation until it is delivered.
 */

/** What placement needs to know of one transcript row. */
export interface MessagingRowFacts {
  /** When this window first saw the row, in ms; a replayed row carries the moment of the replay. */
  seenAt?: number
  /** A user prompt that reached the agent, so a turn starts here. */
  prompt?: boolean
  /** That prompt read as a session message, when it is one. */
  delivered?: DeliveredSessionMessage
  /** An assistant message's text. */
  answer?: string
  /** What a call of the messaging CLI printed. */
  cliOutput?: string | null
}

const CLI_FILE = SESSION_MESSAGING_CLI_PATH[SESSION_MESSAGING_CLI_PATH.length - 1]

/**
 * What a call of the messaging CLI printed, or null for any other call. Read from the command
 * rather than through `shellExecutionFor`, which does not know every shell tool by name
 * (Claude's PowerShell).
 */
export const messagingCliOutput = memoizePerActivity((activity): string | null => {
  const input = asRecord(activity.rawInput)
  const command = input && commandFrom(input)
  return command?.includes(CLI_FILE) ? (shellOutputText(activity) ?? null) : null
})

/** What a card shows; `at` is absent when nothing says when the message was sent. */
export type SessionMessageContent = Pick<SessionMessagingEntry, 'tone' | 'label' | 'text' | 'status'> & { at?: string }

export type MessagingRow =
  | {
      type: 'session-message'
      key: string
      message: SessionMessageContent
    }
  | { type: 'messaging-notice'; key: string; notice: SessionMessagingNotice }

/** An exchange still waiting for something; `text` only when no row of the transcript shows it. */
export interface PendingSessionMessage {
  key: string
  label: string
  status: string
  text?: string
}

export interface PlacedSessionMessages<T> {
  rows: (T | MessagingRow)[]
  pending: PendingSessionMessage[]
}

const REPEATED_ANSWER_STATUS = 'sent the final message above'

function lastIndexWhere<T>(items: readonly T[], matches: (item: T, index: number) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (matches(items[index], index)) return index
  return -1
}

export function placeSessionMessages<T extends { key: string }>(
  rows: readonly T[],
  factsOf: (row: T) => MessagingRowFacts,
  entries: readonly SessionMessagingEntry[],
  notices: readonly SessionMessagingNotice[]
): PlacedSessionMessages<T> {
  const facts = rows.map(factsOf)

  /** The latest prompt that delivered this message: a question cut short is delivered again. */
  const promptOf = (kind: 'ask' | 'reply', askId: string): number =>
    lastIndexWhere(facts, ({ delivered }) => delivered?.kind === kind && delivered.askId === askId)

  const turnEnd = (start: number): number => {
    const next = facts.findIndex(({ prompt }, index) => index > start && prompt === true)
    return next < 0 ? rows.length : next
  }

  const afterEverythingSeenBy = (at: string): number | undefined => {
    const time = Date.parse(at)
    const last = lastIndexWhere(facts, ({ seenAt }) => seenAt !== undefined && seenAt <= time)
    if (last < 0) return undefined
    // A turn outcome carries no time; it belongs to what it ended, so the message follows it.
    let position = last + 1
    while (position < rows.length && facts[position].seenAt === undefined) position += 1
    return position
  }

  const besideItsCounterpart = (entry: SessionMessagingEntry): number | undefined => {
    if (!entry.sent) return undefined
    const counterpart = promptOf(entry.kind === 'ask' ? 'reply' : 'ask', entry.askId)
    if (counterpart < 0) return undefined
    return entry.kind === 'ask' ? counterpart : turnEnd(counterpart)
  }

  /** The final message an implicit reply was made from, which the transcript already shows. */
  const repeatedAnswer = (entry: SessionMessagingEntry): number => {
    if (!entry.sent || entry.tone !== 'implicit') return -1
    const question = promptOf('ask', entry.askId)
    if (question < 0) return -1
    const end = turnEnd(question)
    return lastIndexWhere(
      facts,
      ({ answer }, index) => index > question && index < end && answer?.trim() === entry.text
    )
  }

  const positionOf = (entry: SessionMessagingEntry): number | undefined => {
    if (!entry.sent && entry.queued) return undefined
    const call = entry.sent ? facts.findIndex(({ cliOutput }) => cliOutput?.includes(entry.messageId)) : -1
    if (call >= 0) return call + 1
    return afterEverythingSeenBy(entry.at) ?? besideItsCounterpart(entry) ?? (entry.open ? undefined : 0)
  }

  const received = new Map<number, SessionMessagingEntry>()
  const inserted = new Map<number, { at: string; row: MessagingRow }[]>()
  const insert = (position: number, at: string, row: MessagingRow): void => {
    inserted.set(position, [...(inserted.get(position) ?? []), { at, row }])
  }
  const pending: PendingSessionMessage[] = []

  for (const entry of entries) {
    const prompt = entry.sent ? -1 : promptOf(entry.kind, entry.askId)
    const repeated = repeatedAnswer(entry)
    const position = prompt >= 0 ? undefined : repeated >= 0 ? repeated + 1 : positionOf(entry)
    if (prompt >= 0) received.set(prompt, entry)
    if (position !== undefined) {
      const shown = repeated >= 0 ? { ...entry, text: '', status: entry.status ?? REPEATED_ANSWER_STATUS } : entry
      insert(position, entry.at, { type: 'session-message', key: `session-message:${entry.key}`, message: shown })
    }
    if (entry.open) {
      const shown = prompt >= 0 || position !== undefined
      const { key, label, status = '', text } = entry
      pending.push({ key, label, status, ...(shown ? {} : { text }) })
    }
  }
  for (const notice of notices) {
    insert(afterEverythingSeenBy(notice.at) ?? 0, notice.at, {
      type: 'messaging-notice',
      key: `messaging-notice:${notice.key}`,
      notice
    })
  }

  const insertedAt = (position: number): MessagingRow[] =>
    (inserted.get(position) ?? []).sort((a, b) => a.at.localeCompare(b.at)).map(({ row }) => row)
  const placed = rows.flatMap((row, index): (T | MessagingRow)[] => {
    const { delivered, seenAt } = facts[index]
    if (!delivered) return [...insertedAt(index), row]
    const live = received.get(index)
    const at = live?.at ?? (seenAt === undefined ? undefined : new Date(seenAt).toISOString())
    const message = { ...deliveredEntry(delivered), at, status: live?.status }
    return [...insertedAt(index), { type: 'session-message', key: row.key, message }]
  })
  return { rows: [...placed, ...insertedAt(rows.length)], pending }
}
