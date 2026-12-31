import { act, render, screen } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import ChatScreen from '../mobile/src/ChatScreen'
import type { SavedHost } from '../mobile/src/hosts'
import { foldAgentEvent, initialAgentTranscriptState } from '../src/shared/agent-transcript'
import type { RemoteChatServerMessage } from '../src/shared/remote-chat'

/** What the phone says about messages waiting on the host, up to the moment they become sent ones. */

const HOST: SavedHost = { id: 'host-1', name: 'Work PC', origin: 'http://work-pc:1789', token: 'token' }

class StubSocket {
  static readonly OPEN = 1
  static latest: StubSocket
  readyState = StubSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    // The screen also opens the live workspace; the frames below are the chat's.
    if (url.includes('/api/chats/')) StubSocket.latest = this
  }

  send(): void {}
  close(): void {}
}

function deliver(message: RemoteChatServerMessage): void {
  act(() => StubSocket.latest.onmessage?.({ data: JSON.stringify(message) }))
}

beforeEach(() => {
  window.localStorage.clear()
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal('WebSocket', StubSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 500 }))
  )
  render(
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
  act(() => StubSocket.latest.onopen?.())
  deliver({
    type: 'snapshot',
    state: foldAgentEvent(initialAgentTranscriptState(), { type: 'status', status: 'working' }, 1)
  })
  deliver({ type: 'queue', items: [{ id: 'q1', text: 'and also this' }] })
})

test('a waiting message says what it waits for, and becomes an ordinary one once sent', () => {
  screen.getByText('1 message waiting for the agent to finish')

  deliver({ type: 'event', event: { type: 'status', status: 'ready' } })
  deliver({ type: 'queue', items: [] })
  deliver({ type: 'event', event: { type: 'message', role: 'user', messageId: 'u1', text: 'and also this' } })
  expect(screen.queryByRole('list', { name: 'Queued messages' })).toBeNull()
  screen.getByText('and also this')
})

test('a refused delivery is shown on the message with its reason', () => {
  deliver({ type: 'queue', items: [{ id: 'q1', text: 'and also this', failure: 'The agent session is not ready.' }] })
  expect(screen.getByRole('alert').textContent).toBe('Not sent yet: The agent session is not ready.')
})

test('a session that cannot take messages is named as what holds them back', () => {
  deliver({ type: 'event', event: { type: 'status', status: 'exited' } })
  screen.getByText('1 message waiting for the session to run again')
  deliver({ type: 'event', event: { type: 'status', status: 'auth_required' } })
  screen.getByText('1 message waiting for the session to be signed in')
})
