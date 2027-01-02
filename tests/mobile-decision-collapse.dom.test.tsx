import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import ChatScreen from '../mobile/src/ChatScreen'
import type { SavedHost } from '../mobile/src/hosts'
import { foldAgentEvent, initialAgentTranscriptState } from '../src/shared/agent-transcript'
import type { RemoteChatSummary } from '../src/shared/remote-access'

/**
 * A long question on a phone: the answers fold away to give its text the room, and folding them
 * loses nothing. The scrolling itself is layout, which jsdom has none of - it is checked in a
 * browser at phone viewports.
 */

class StubSocket {
  static instances: StubSocket[] = []
  static readonly OPEN = 1
  readyState = StubSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) {
    StubSocket.instances.push(this)
  }
  send(): void {}
  close(): void {
    this.readyState = 3
  }
}

const HOST: SavedHost = { id: 'host-1', name: 'Work PC', origin: 'http://work-pc:1789', token: 'token' }
const SUMMARY: RemoteChatSummary = {
  id: 'chat-1',
  kind: 'claude',
  title: 'Garden planner',
  projectId: 'toucan',
  status: 'working',
  unread: 0
}
const OPTIONS = [
  { value: 'Per bed', label: 'Per bed', description: 'Every bed keeps its own hour.' },
  { value: 'By zone', label: 'By zone' }
]
const REQUEST = {
  id: 'd1',
  message: 'Please answer the following questions.',
  questions: [
    {
      id: 'areas',
      title: 'Areas',
      question: 'Which **beds** first?',
      options: OPTIONS,
      input: 'select' as const,
      multiSelect: true,
      customAnswerId: 'areas-other'
    },
    { id: 'note', title: 'Note', question: 'Anything else?', options: [], input: 'text' as const, multiSelect: false }
  ]
}

function open(summary: RemoteChatSummary = SUMMARY, view: 'chat' | 'questions' = 'chat'): void {
  render(
    <ChatScreen
      host={HOST}
      chatId={summary.id}
      view={view}
      summary={summary}
      rateLimits={{}}
      onBack={() => {}}
      onOpenQuestions={() => {}}
      onCloseQuestions={() => {}}
      onClosed={() => {}}
      onUnauthorized={() => {}}
    />
  )
  if (view === 'questions') return
  const state = foldAgentEvent(initialAgentTranscriptState(), { type: 'decision_request', request: REQUEST }, 1)
  const socket = StubSocket.instances[0]
  act(() => {
    socket.onopen?.()
    socket.onmessage?.({ data: JSON.stringify({ type: 'snapshot', state }) })
  })
}

const option = (name: RegExp): HTMLElement => screen.getByRole('button', { name })
const toggle = (): HTMLElement => screen.getByRole('button', { name: /(Hide|Show) answers/ })

beforeEach(() => {
  StubSocket.instances = []
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal('WebSocket', StubSocket)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
  window.localStorage.clear()
})

afterEach(cleanup)

describe("a session's own question", () => {
  test('starts with its answers open, and folds them away while the question stays', () => {
    open()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(option(/Per bed/)).toBeVisible()

    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('beds')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Per bed/ })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Other answer')).not.toBeVisible()
    const controlled = document.getElementById(toggle().getAttribute('aria-controls')!)
    expect(controlled).toContainElement(screen.getByLabelText('Other answer'))
    expect(screen.getByRole('button', { name: 'Submit answers' })).toBeVisible()
  })

  test('keeps the chosen options and the typed Other text, and names them while folded', () => {
    open()
    fireEvent.click(option(/Per bed/))
    fireEvent.click(option(/By zone/))
    fireEvent.change(screen.getByLabelText('Other answer'), { target: { value: 'north first' } })

    fireEvent.click(toggle())
    expect(screen.getByText('Selected: Per bed, By zone · Other: north first')).toBeVisible()

    fireEvent.click(toggle())
    expect(screen.queryByText(/^Selected:/)).not.toBeInTheDocument()
    expect(option(/Per bed/)).toHaveAttribute('aria-pressed', 'true')
    expect(option(/By zone/)).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Other answer')).toHaveValue('north first')
  })

  test('stays folded from one question of the set to the next', () => {
    open()
    fireEvent.click(toggle())
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('Anything else?')).toBeVisible()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/^Selected:/)).not.toBeInTheDocument()
  })
})

describe("an orchestrator's pinned question", () => {
  const PINNED: RemoteChatSummary = {
    ...SUMMARY,
    orchestrator: true,
    openQuestions: [{ id: 'Q1', ticketId: '3', markdown: 'Which plan?', options: [{ label: 'Keep' }], createdAt: 1 }]
  }

  test('folds its whole form to one bar that still names the choice', () => {
    open(PINNED, 'questions')
    fireEvent.click(option(/Keep/))
    fireEvent.click(toggle())
    expect(screen.getByText('Selected: Keep')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument()
    expect(screen.getByText('Which plan?')).toBeVisible()
  })
})

test('the phone keyboard shrinks the layout, so the card shrinks with it', () => {
  expect(readFileSync('mobile/index.html', 'utf8')).toContain('interactive-widget=resizes-content')
})
