import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import ChatScreen from '../mobile/src/ChatScreen'
import type { SavedHost } from '../mobile/src/hosts'
import type { AgentCommand, AgentEvent } from '../src/shared/agent'
import { foldAgentEvent, initialAgentTranscriptState } from '../src/shared/agent-transcript'
import type { RemoteChatServerMessage } from '../src/shared/remote-chat'

/**
 * The phone composer's slash list, rendered. The matching is the desktop's own
 * (`tests/slash-command-completion.test.ts`); what is pinned here is that the phone offers it at
 * all, that a tap inserts without sending or taking the focus, and that a command picked
 * mid-sentence leaves opening the prompt, as it does on the desktop.
 */

class StubSocket {
  static instances: StubSocket[] = []
  static readonly OPEN = 1
  readyState = StubSocket.OPEN
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null

  constructor() {
    StubSocket.instances.push(this)
  }

  send(raw: string): void {
    this.sent.push(raw)
  }

  close(): void {
    this.readyState = 3
  }

  prompts(): string[] {
    return this.sent
      .map((raw) => JSON.parse(raw) as { type: string; text?: string })
      .filter((frame) => frame.type === 'prompt')
      .map((frame) => frame.text ?? '')
  }
}

const HOST: SavedHost = { id: 'host-1', name: 'Work PC', origin: 'http://work-pc:1789', token: 'token' }

const CLAUDE: AgentCommand[] = [
  { name: 'code-review', description: 'Review the changes', input: { hint: '[ref]' } },
  { name: 'compact', description: 'Compact the conversation' },
  { name: 'implement', description: 'Implement a ticket' }
]

/** codex-acp names a skill `$<name>` and lists it beside the built-in commands. */
const CODEX: AgentCommand[] = [
  { name: 'review', description: 'Review my changes' },
  { name: '$code-review', description: 'Review the changes' }
]

function open(commands: AgentCommand[]): StubSocket {
  StubSocket.instances = []
  const view = render(
    <ChatScreen
      host={HOST}
      chatId="chat-1"
      summary={null}
      rateLimits={{}}
      view="chat"
      onBack={() => {}}
      onOpenQuestions={() => {}}
      onCloseQuestions={() => {}}
      onClosed={() => {}}
      onUnauthorized={() => {}}
    />
  )
  const socket = StubSocket.instances[0]
  const events: AgentEvent[] = [{ type: 'status', status: 'ready' }]
  act(() => {
    socket.onopen?.()
    deliver(socket, {
      type: 'snapshot',
      state: events.reduce((state, event) => foldAgentEvent(state, event, 1), initialAgentTranscriptState())
    })
  })
  // A started or resumed session advertises its commands after the join.
  deliver(socket, { type: 'event', event: { type: 'commands', commands } })
  leave = () => view.unmount()
  return socket
}

let leave: () => void = () => {}

function deliver(socket: StubSocket, message: RemoteChatServerMessage): void {
  act(() => socket.onmessage?.({ data: JSON.stringify(message) }))
}

function composer(): HTMLTextAreaElement {
  return screen.getByLabelText('Message') as HTMLTextAreaElement
}

function type(value: string): void {
  act(() => composer().focus())
  fireEvent.change(composer(), { target: { value, selectionStart: value.length, selectionEnd: value.length } })
}

const offered = (): string[] =>
  screen.queryAllByRole('option').map((option) => option.querySelector('strong span')?.textContent ?? '')

beforeEach(() => {
  StubSocket.instances = []
  window.localStorage.clear()
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal('WebSocket', StubSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 500 }))
  )
})

describe('phone slash-command completion', () => {
  test('typing a slash lists the session commands and narrows them while typing', () => {
    open(CLAUDE)
    type('/')
    expect(offered()).toEqual(['/code-review', '/compact', '/implement'])

    type('/comp')
    expect(offered()).toEqual(['/compact'])
  })

  test('a Codex chat offers its skills under the slash, as the desktop does', () => {
    open(CODEX)
    type('/code')
    expect(offered()).toEqual(['/$code-review'])
  })

  test('a tap inserts the command, keeps the focus and sends nothing', () => {
    const socket = open(CLAUDE)
    type('/comp')
    const option = screen.getByRole('option')

    // Cancelling mousedown is what stops the tap from moving the focus off the textarea.
    expect(fireEvent.mouseDown(option)).toBe(false)
    fireEvent.click(option)

    expect(composer().value).toBe('/compact')
    expect(document.activeElement).toBe(composer())
    expect(composer().selectionStart).toBe('/compact'.length)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(socket.prompts()).toEqual([])
  })

  test('a command picked mid-sentence opens the prompt that is sent', () => {
    const socket = open(CLAUDE)
    type('done, now /code')
    fireEvent.click(screen.getByRole('option'))
    expect(composer().value).toBe('done, now /code-review ')

    type('done, now /code-review main')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(socket.prompts()).toEqual(['/code-review main\ndone, now'])
  })

  test('tapping a command already typed in full leaves the caret where the reader puts it', () => {
    open(CLAUDE)
    type('/compact')
    fireEvent.click(screen.getByRole('option'))

    type('/compact now')

    expect(composer().selectionStart).toBe('/compact now'.length)
  })

  test('a picked command still leads the prompt after leaving the chat and coming back', () => {
    open(CLAUDE)
    type('done, now /code')
    fireEvent.click(screen.getByRole('option'))
    leave()

    const socket = open(CLAUDE)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(socket.prompts()).toEqual(['/code-review\ndone, now'])
  })

  test('the list closes once it no longer applies', () => {
    open(CLAUDE)
    type('/comp')
    type('/compact ')
    expect(screen.queryByRole('listbox')).toBeNull()

    type('/comp')
    act(() => composer().blur())
    expect(screen.queryByRole('listbox')).toBeNull()

    type('src/main')
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
