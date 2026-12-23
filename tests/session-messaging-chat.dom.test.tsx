import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { TestChatView as ChatView } from './dom/chat-view-fixture'
import { useAgentConversation } from '../src/renderer/src/use-agent-conversation'
import { createMockAgentApi } from './dom/agent-api-mock'
import {
  applyMessagingEvent,
  EMPTY_MESSAGING_VIEW,
  messagingEntriesFor,
  messagingNoticesFor,
  type SessionMessagingView
} from '../src/renderer/src/session-messaging-view'
import type { AgentCreateResult, AgentEvent } from '../src/shared/agent'
import { askPrompt, replyPrompt, type SessionMessage } from '../src/shared/session-messaging'

// A chat renders the entries and refusal notices messaging hands it (#3), labelled and at their place
// in the conversation (#1): what comes after a message stands below it.

const A = 'aaaaaaaa-1111'
const B = 'bbbbbbbb-2222'

const ask: SessionMessage = {
  id: 'm1',
  kind: 'ask',
  from: A,
  to: B,
  fromTitle: 'Alpha',
  toTitle: 'Beta',
  text: 'Which port?',
  depth: 1,
  createdAt: '2026-10-25T10:00:00.000Z',
  delivery: 'queued',
  queuedBecause: 'waiting_on_human'
}

function Harness(props: {
  nodeId: string
  view: SessionMessagingView
  focusMode?: boolean
  sessionId?: string
  dismiss?(key: string): void
}): JSX.Element {
  const conversation = useAgentConversation({
    id: props.nodeId,
    provider: 'claude',
    cwd: '/project',
    sessionId: props.sessionId,
    enabled: true,
    onSessionId: vi.fn(),
    onModel: vi.fn()
  })
  return (
    <ChatView
      {...conversation}
      provider="claude"
      focusMode={props.focusMode ?? false}
      setFocusMode={vi.fn()}
      messaging={{
        entries: messagingEntriesFor(props.view, props.nodeId),
        notices: messagingNoticesFor(props.view, props.nodeId),
        dismissNotice: props.dismiss ?? vi.fn()
      }}
    />
  )
}

function mount(nodeId: string, view: SessionMessagingView, dismiss?: (key: string) => void): void {
  window.agentApi = createMockAgentApi({
    create: vi.fn(async () => ({ ok: true, status: 'ready' as const, imageSupport: false }))
  }).api
  render(<Harness nodeId={nodeId} view={view} dismiss={dismiss} />)
}

afterEach(cleanup)

describe('messaging in the chat', () => {
  const view = applyMessagingEvent(EMPTY_MESSAGING_VIEW, { type: 'message', message: ask })

  test('the asker and the target each see the message, labelled, with the queued reason', async () => {
    mount(A, view)
    await waitFor(() => expect(screen.getByText('Question to Beta (bbbbbbbb)')).toBeInTheDocument())
    expect(screen.getByText('Which port?')).toBeInTheDocument()
    expect(screen.getByText('queued: target waiting on human')).toBeInTheDocument()
    cleanup()
    mount(B, view)
    await waitFor(() => expect(screen.getByText('Question from Alpha (aaaaaaaa)')).toBeInTheDocument())
  })

  test('an implicit reply is labelled as implicit', async () => {
    const withReply = applyMessagingEvent(view, {
      type: 'message',
      message: {
        ...ask,
        id: 'm2',
        kind: 'reply',
        fromTitle: 'Beta',
        toTitle: 'Alpha',
        from: B,
        to: A,
        askId: 'm1',
        replyKind: 'implicit',
        delivery: 'delivered',
        text: '8080'
      }
    })
    mount(A, withReply)
    await waitFor(() => expect(screen.getByText('Implicit reply from Beta (bbbbbbbb)')).toBeInTheDocument())
  })

  test('a refusal shows as an alert on the session it names, and dismissing it asks the host to drop it', async () => {
    const refused = applyMessagingEvent(EMPTY_MESSAGING_VIEW, {
      type: 'notice',
      nodeId: A,
      text: 'Message refused: at most 5 asks per turn',
      at: '2026-10-25T10:02:00.000Z'
    })
    const dismiss = vi.fn()
    mount(A, refused, dismiss)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Message refused: at most 5 asks per turn')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(dismiss).toHaveBeenCalledWith(messagingNoticesFor(refused, A)[0]!.key)
  })

  test('a session the notice does not name shows nothing', async () => {
    const refused = applyMessagingEvent(EMPTY_MESSAGING_VIEW, { type: 'notice', nodeId: A, text: 'refused', at: 'x' })
    mount(B, refused)
    await screen.findByPlaceholderText(/message the agent/i)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

/** What the transcript shows, top to bottom: each card by its label, each message by its text. */
function transcriptOrder(): string[] {
  return [...document.querySelectorAll('.chat-scroll .session-message, .chat-scroll .chat-message')].map((card) =>
    card.matches('.session-message')
      ? (card.querySelector('strong')?.textContent ?? '')
      : (card.textContent?.trim() ?? '')
  )
}

describe('the place of a message in the conversation', () => {
  const START = Date.parse('2026-10-25T10:00:00.000Z')
  const at = (seconds: number): string => new Date(START + seconds * 1000).toISOString()

  const question: SessionMessage = {
    id: 'm-ask00001',
    kind: 'ask',
    from: A,
    to: B,
    fromTitle: 'Alpha [x] "y"',
    toTitle: 'Beta',
    text: 'Which port?',
    depth: 1,
    createdAt: at(10),
    delivery: 'delivered',
    answered: true
  }
  const answer: SessionMessage = {
    ...question,
    id: 'm-reply001',
    kind: 'reply',
    from: B,
    to: A,
    fromTitle: 'Beta',
    toTitle: question.fromTitle,
    text: 'Port 8080',
    createdAt: at(20),
    askId: question.id,
    replyKind: 'reply'
  }
  delete answer.answered
  const askText = askPrompt(question, { shortId: 'aaaaaaaa', title: question.fromTitle })
  const answerText = replyPrompt(answer, { shortId: 'bbbbbbbb', title: 'Beta' })

  const user = (id: string, text: string): AgentEvent => ({ type: 'message', role: 'user', messageId: id, text })
  const assistant = (id: string, text: string): AgentEvent => ({
    type: 'message',
    role: 'assistant',
    messageId: id,
    text,
    presentation: 'final'
  })
  const cliCall = (id: string, command: string, printed: string): AgentEvent => ({
    type: 'activity',
    activity: {
      id,
      kind: 'execute',
      toolName: 'PowerShell',
      status: 'completed',
      rawInput: { command: `node "C:/Toucan/scripts/message.mjs" ${command}` },
      content: printed
    }
  })
  const viewOf = (...messages: SessionMessage[]): SessionMessagingView =>
    messages.reduce(
      (current, message) => applyMessagingEvent(current, { type: 'message', message }),
      EMPTY_MESSAGING_VIEW
    )

  /** Mounts a chat whose resume replays `replay`, then folds each live event at its own second. */
  async function openChat(
    nodeId: string,
    messages: SessionMessage[],
    options: { replay?: AgentEvent[]; replayedAt?: number; live?: [number, AgentEvent][]; focusMode?: boolean }
  ): Promise<void> {
    vi.setSystemTime(START + (options.replayedAt ?? 0) * 1000)
    const { api, emit } = createMockAgentApi({
      create: vi.fn(async () => ({
        ok: true,
        status: 'ready' as const,
        imageSupport: false,
        replay: options.replay ?? []
      }))
    })
    window.agentApi = api
    render(<Harness nodeId={nodeId} view={viewOf(...messages)} focusMode={options.focusMode} />)
    await act(async () => {})
    for (const [second, event] of options.live ?? []) {
      vi.setSystemTime(START + second * 1000)
      act(() => emit(nodeId, event))
    }
  }

  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => vi.useRealTimers())

  test('an answered exchange stays above newer messages in the chat that asked', async () => {
    await openChat(A, [question, answer], {
      live: [
        [1, user('u1', 'Set up the proxy')],
        [21, user('u2', answerText)],
        [22, assistant('a1', 'The proxy uses 8080')],
        [30, user('u3', 'Thanks, next task')],
        [31, assistant('a2', 'On it')]
      ]
    })
    expect(transcriptOrder()).toEqual([
      'Set up the proxy',
      'Question to Beta (bbbbbbbb)',
      'Reply from Beta (bbbbbbbb)',
      'The proxy uses 8080',
      'Thanks, next task',
      'On it'
    ])
    expect(screen.getAllByText('Port 8080')).toHaveLength(1)
    expect(document.querySelector('.session-messages-pending')).toBeNull()
  })

  test('an answered exchange stays above newer messages in the chat that was asked', async () => {
    await openChat(B, [question, answer], {
      live: [
        [1, user('u1', 'Set up the server')],
        [10, user('u2', askText)],
        [21, assistant('a1', 'I told them')],
        [30, user('u3', 'Thanks, next task')],
        [31, assistant('a2', 'On it')]
      ]
    })
    expect(transcriptOrder()).toEqual([
      'Set up the server',
      'Question from Alpha [x] "y" (aaaaaaaa)',
      'Reply to Alpha [x] "y" (aaaaaaaa)',
      'I told them',
      'Thanks, next task',
      'On it'
    ])
    expect(screen.getAllByText('Which port?')).toHaveLength(1)
    expect(document.body).not.toHaveTextContent('[Toucan:')
  })

  test('focus mode keeps the exchange, at the same place', async () => {
    await openChat(A, [question, answer], {
      focusMode: true,
      live: [
        [1, user('u1', 'Set up the proxy')],
        [21, user('u2', answerText)],
        [30, user('u3', 'Thanks, next task')]
      ]
    })
    expect(transcriptOrder()).toEqual([
      'Set up the proxy',
      'Question to Beta (bbbbbbbb)',
      'Reply from Beta (bbbbbbbb)',
      'Thanks, next task'
    ])
  })

  test('after a restart, received messages are read from the transcript alone', async () => {
    await openChat(A, [], {
      replayedAt: 1000,
      replay: [user('u1', 'Set up the proxy'), user('u2', answerText), assistant('a1', 'The proxy uses 8080')]
    })
    expect(transcriptOrder()).toEqual(['Set up the proxy', 'Reply from Beta (bbbbbbbb)', 'The proxy uses 8080'])
    expect(document.body).not.toHaveTextContent('[Toucan:')
  })

  test('after a replay, sent messages follow the CLI call that sent them', async () => {
    await openChat(A, [question], {
      replayedAt: 1000,
      replay: [
        user('u1', 'Set up the proxy'),
        cliCall('t1', 'ask --to bbbbbbbb --text "Which port?"', `{"ok":true,"id":"${question.id}"}`),
        assistant('a1', 'Asked, waiting'),
        user('u2', 'Something else')
      ]
    })
    expect(transcriptOrder()).toEqual([
      'Set up the proxy',
      'Question to Beta (bbbbbbbb)',
      'Asked, waiting',
      'Something else'
    ])
  })

  test('after a replay without that call, each half stands beside the other', async () => {
    await openChat(A, [question, answer], {
      replayedAt: 1000,
      replay: [user('u1', 'Set up the proxy'), user('u2', answerText), user('u3', 'Next task')]
    })
    expect(transcriptOrder()).toEqual([
      'Set up the proxy',
      'Question to Beta (bbbbbbbb)',
      'Reply from Beta (bbbbbbbb)',
      'Next task'
    ])
    cleanup()
    await openChat(B, [question, answer], {
      replayedAt: 1000,
      replay: [user('u1', askText), assistant('a1', 'Told them'), user('u2', 'Next task')]
    })
    expect(transcriptOrder()).toEqual([
      'Question from Alpha [x] "y" (aaaaaaaa)',
      'Told them',
      'Reply to Alpha [x] "y" (aaaaaaaa)',
      'Next task'
    ])
  })

  test('a settled message with no recoverable place goes to the top, never to the bottom', async () => {
    await openChat(A, [question], { replayedAt: 1000, replay: [user('u1', 'Next task')] })
    expect(transcriptOrder()).toEqual(['Question to Beta (bbbbbbbb)', 'Next task'])
  })

  test('an implicit reply does not repeat the final message it was made from', async () => {
    await openChat(B, [question, { ...answer, replyKind: 'implicit' }], {
      live: [
        [10, user('u1', askText)],
        [15, assistant('a0', 'Port 8080')],
        [16, assistant('a1', 'Port 8080')],
        // Sent the moment the turn ended, before main had recorded the reply.
        [19, user('u2', 'Next task')]
      ]
    })
    expect(transcriptOrder()).toEqual([
      'Question from Alpha [x] "y" (aaaaaaaa)',
      'Port 8080',
      'Port 8080',
      'Implicit reply to Alpha [x] "y" (aaaaaaaa)',
      'Next task'
    ])
    expect(screen.getAllByText('Port 8080')).toHaveLength(2)
    expect(screen.getByText('sent the final message above')).toBeInTheDocument()
  })

  test('an open question keeps its place, and one line under the transcript says it is waiting', async () => {
    await openChat(A, [{ ...question, answered: false }], {
      live: [
        [1, user('u1', 'Set up the proxy')],
        [30, user('u2', 'Something else')]
      ]
    })
    expect(transcriptOrder()).toEqual(['Set up the proxy', 'Question to Beta (bbbbbbbb)', 'Something else'])
    expect(document.querySelector('.session-messages-pending > summary')).toHaveTextContent(
      'Question to Beta (bbbbbbbb) – awaiting a reply'
    )
    expect(screen.getAllByText('Which port?')).toHaveLength(1)
  })

  test('messages still queued for this chat wait in that one line, collapsed, with their text', async () => {
    const queued: SessionMessage = { ...question, answered: false, delivery: 'queued', queuedBecause: 'busy' }
    await openChat(B, [queued, { ...queued, id: 'm-ask00002', text: 'Which host?' }], {
      live: [[1, user('u1', 'Set up the server')]]
    })
    expect(transcriptOrder()).toEqual(['Set up the server'])
    const line = document.querySelector<HTMLDetailsElement>('.session-messages-pending')!
    expect(line.open).toBe(false)
    expect(line.querySelector('summary')).toHaveTextContent('queued: target busy; delivered when its turn ends')
    expect(line.querySelector('summary')).toHaveTextContent('+1 more')
    expect(line).toHaveTextContent('Which port?')
    expect(line).toHaveTextContent('Which host?')
  })

  test('a question delivered the moment a resumed chat is ready stands below its history', async () => {
    vi.setSystemTime(START + 1_000_000)
    let settle: (result: AgentCreateResult) => void = () => undefined
    const { api, emit } = createMockAgentApi({
      create: vi.fn(() => new Promise<AgentCreateResult>((resolve) => (settle = resolve)))
    })
    window.agentApi = api
    render(<Harness nodeId={B} sessionId="conversation" view={viewOf({ ...question, answered: false })} />)
    // Main publishes `ready` and starts the waiting question's turn before the replay arrives.
    act(() => {
      emit(B, { type: 'status', status: 'ready' })
      emit(B, user('u2', askText))
      emit(B, { type: 'status', status: 'working' })
    })
    await act(async () => settle({ ok: true, status: 'ready', replay: [user('u1', 'Old task')] }))
    expect(transcriptOrder()).toEqual(['Old task', 'Question from Alpha [x] "y" (aaaaaaaa)'])
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument()
  })

  test('the implicit reply of a failed turn stands below the failure', async () => {
    const text = '(no final message: the turn failed: overloaded)'
    await openChat(B, [question, { ...answer, replyKind: 'implicit', text }], {
      live: [
        [10, user('u1', askText)],
        [19, { type: 'turn_failed', turnId: 't1', message: 'overloaded' }],
        [30, user('u2', 'Next task')]
      ]
    })
    const failure = document.querySelector('.turn-outcome')!
    expect(failure.nextElementSibling).toHaveTextContent('Implicit reply to Alpha')
    expect(failure.nextElementSibling?.nextElementSibling).toHaveTextContent('Next task')
  })

  test('a refusal scrolls away with the conversation too', async () => {
    vi.setSystemTime(START)
    const { api, emit } = createMockAgentApi()
    window.agentApi = api
    const refused = applyMessagingEvent(EMPTY_MESSAGING_VIEW, { type: 'notice', nodeId: A, text: 'refused', at: at(5) })
    render(<Harness nodeId={A} view={refused} />)
    await act(async () => {})
    act(() => emit(A, user('u1', 'Before')))
    vi.setSystemTime(START + 10_000)
    act(() => emit(A, user('u2', 'After')))
    const alert = screen.getByRole('alert')
    expect(alert.previousElementSibling).toHaveTextContent('Before')
    expect(alert.nextElementSibling).toHaveTextContent('After')
  })
})
