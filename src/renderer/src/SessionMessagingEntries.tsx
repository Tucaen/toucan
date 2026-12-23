import { memo } from 'react'
import MarkdownMessage from './MarkdownMessage'
import type { PendingSessionMessage } from './session-messaging-placement'
import type { MessagingEntryTone, SessionMessagingEntry, SessionMessagingNotice } from './session-messaging-view'

/** The slice of messaging one chat renders: its own entries and the notices that name it. */
export interface ChatMessagingProps {
  entries: readonly SessionMessagingEntry[]
  notices: readonly SessionMessagingNotice[]
  dismissNotice(key: string): void
}

/**
 * One message at its place in the transcript. It takes plain values rather than an entry, because
 * placement builds new entries per streaming chunk and the card must not render again for each.
 */
export const SessionMessageCard = memo(function SessionMessageCard(props: {
  tone: MessagingEntryTone
  label: string
  text: string
  status?: string
  at: string
}): JSX.Element {
  return (
    <article
      className="session-message"
      data-tone={props.tone}
      title={
        props.at ? new Date(props.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : undefined
      }
    >
      <strong>{props.label}</strong>
      {props.text && <MarkdownMessage text={props.text} />}
      {props.status && <small className="session-message-status">{props.status}</small>}
    </article>
  )
})

/** A refused ask, for the human: it names what the agent tried and the limit it hit. */
export function SessionMessagingNoticeCard(props: {
  notice: SessionMessagingNotice
  dismissNotice?(key: string): void
}): JSX.Element {
  const { notice } = props
  return (
    <article className="session-message-notice" role="alert">
      <span>{notice.text}</span>
      <button type="button" aria-label="Dismiss notice" onClick={() => props.dismissNotice?.(notice.key)}>
        Dismiss
      </button>
    </article>
  )
}

/**
 * The exchanges still waiting for something, as one line under the transcript however many there
 * are. Opened, it lists them, with the text of those no row of the transcript shows yet.
 */
export function PendingSessionMessages(props: { pending: readonly PendingSessionMessage[] }): JSX.Element {
  const [first, ...more] = props.pending
  return (
    <details className="session-messages-pending nodrag nopan nowheel">
      <summary>
        <span>
          {first.label} – {first.status}
        </span>
        {more.length > 0 && <small>+{more.length} more</small>}
      </summary>
      <ul>
        {props.pending.map((message) => (
          <li key={message.key}>
            <strong>{message.label}</strong>
            {message.text && <MarkdownMessage text={message.text} />}
            <small>{message.status}</small>
          </li>
        ))}
      </ul>
    </details>
  )
}
