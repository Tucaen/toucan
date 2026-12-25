import { useEffect, useId, useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from 'react'
import type { AgentCommand } from '../../src/shared/agent'
import {
  acceptSlashCommand,
  acceptedSlashCompletion,
  emptySlashCompletion,
  slashCompletionView
} from '../../src/shared/slash-command-completion'

/**
 * The composer's slash list on a phone. What it offers, how it narrows and what a pick inserts are
 * the desktop's own decisions (`slash-command-completion.ts`); what differs is that a pick is a
 * tap, so there is no highlight and no key handling, and the list sits in the composer's own flow
 * rather than floating, which keeps it above the field whatever the on-screen keyboard does.
 */
export function useSlashCompletion(
  draft: string,
  commands: AgentCommand[],
  onDraftChange: (draft: string) => void,
  onAccept: (draft: string, command: string) => void
): {
  /** Spread onto the textarea the list completes. */
  textarea: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref: React.RefObject<HTMLTextAreaElement> }
  list: JSX.Element | null
} {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const listId = useId()
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [state, setState] = useState(emptySlashCompletion)
  const view = slashCompletionView(draft, caret, commands, state)
  const open = focused && view.open

  // A pick is remembered for its own token only, so the next one typed there is offered again.
  const offering = view.token !== null
  useEffect(() => {
    if (!offering) setState(emptySlashCompletion)
  }, [offering])

  // The textarea shows the accepted draft only after React has rendered it.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const target = pendingCaret.current
    if (target === null) return
    pendingCaret.current = null
    inputRef.current?.focus()
    inputRef.current?.setSelectionRange(target, target)
    setCaret(target)
  }, [draft])

  const accept = (command: AgentCommand): void => {
    if (!view.token) return
    const next = acceptSlashCommand(draft, caret, view.token, command)
    // An unchanged draft (the name was typed in full) renders nothing new, so a caret parked for
    // it would jump the next edit; the caret is already where it belongs.
    pendingCaret.current = next.draft === draft ? null : next.caret
    setState((current) => acceptedSlashCompletion(current, command))
    onAccept(next.draft, command.name)
  }

  const track = (element: HTMLTextAreaElement): void => setCaret(element.selectionStart)

  return {
    textarea: {
      ref: inputRef,
      onChange: (event) => {
        track(event.target)
        onDraftChange(event.target.value)
      },
      onSelect: (event) => track(event.currentTarget),
      onFocus: (event) => {
        track(event.currentTarget)
        setFocused(true)
      },
      onBlur: () => setFocused(false),
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined
    },
    list: open ? (
      // Cancelling mousedown keeps the focus - and with it the keyboard - in the textarea.
      <div
        id={listId}
        className="slash-commands"
        role="listbox"
        aria-label="Slash commands"
        onMouseDown={(event) => event.preventDefault()}
      >
        {view.matches.map((command) => (
          <button type="button" role="option" aria-selected={false} key={command.name} onClick={() => accept(command)}>
            <strong>
              <span>/{command.name}</span>
              {command.input?.hint && <em>{command.input.hint}</em>}
            </strong>
            {command.description && <small>{command.description}</small>}
          </button>
        ))}
      </div>
    ) : null
  }
}
