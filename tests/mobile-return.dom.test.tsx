import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest'
import App from '../mobile/src/App'
import { LIVE_SOCKET_ANSWER_MS, LIVE_SOCKET_AWAY_MS } from '../mobile/src/live-socket'
import { initialAgentTranscriptState } from '../src/shared/agent-transcript'
import type { RemoteWorkspaceSnapshot } from '../src/shared/remote-access'
import { hidePage, installPageVisibility, PhoneSocket, showPage } from './helpers/phone-page'

/**
 * What the reader sees after the phone slept: nothing old passed off as current, and the present as
 * soon as a new connection carries it - even while every request on the old one hangs.
 */

const HOST = 'http://work-pc:1789'
let answer: () => Promise<Response>

function workspace(title: string, status: 'working' | 'ready'): RemoteWorkspaceSnapshot {
  return {
    updatedAt: 1,
    projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
    chats: [{ id: 'chat-1', kind: 'claude', title, projectId: 'toucan', status, unread: 0 }]
  }
}

const frame = (title: string, status: 'working' | 'ready'): object => ({
  type: 'workspace',
  workspace: workspace(title, status)
})
const feed = (): PhoneSocket => PhoneSocket.to('/api/workspace').at(-1)!
const chat = (): PhoneSocket => PhoneSocket.to('/api/chats/chat-1').at(-1)!
const tick = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

async function sleepAndReturn(ms: number): Promise<void> {
  act(hidePage)
  await tick(ms)
  act(showPage)
}

beforeEach(() => {
  vi.useFakeTimers()
  installPageVisibility()
  PhoneSocket.reset()
  Element.prototype.scrollIntoView = () => {}
  answer = () => new Promise(() => {})
  vi.stubGlobal('WebSocket', PhoneSocket)
  vi.stubGlobal('fetch', (url: string) =>
    new URL(url).pathname === '/api/workspace'
      ? answer()
      : Promise.resolve(new Response(null, { status: new URL(url).pathname === '/api/pairing' ? 204 : 404 }))
  )
  window.localStorage.clear()
  window.localStorage.setItem(
    'toucan.hosts',
    JSON.stringify({ hosts: [{ id: 'h', name: 'Work PC', origin: HOST, token: 'token' }], selectedId: 'h' })
  )
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the chat list', () => {
  test('shows old statuses as old until the new connection delivers, though every request hangs', async () => {
    render(<App />)
    act(() => feed().join(frame('Fix the parser', 'working')))
    expect(screen.getByText('1 working')).toBeInTheDocument()

    await sleepAndReturn(LIVE_SOCKET_AWAY_MS)
    expect(screen.queryByText('1 working')).not.toBeInTheDocument()
    expect(screen.getByText('Updating…')).toBeInTheDocument()
    expect(screen.getByText('Checking…')).toBeInTheDocument()
    expect(screen.getByText('Fix the parser').closest('.project')).toHaveAttribute('data-stale')

    act(() => feed().join(frame('Fix the parser', 'ready')))
    expect(screen.queryByText('Updating…')).not.toBeInTheDocument()
    expect(screen.getByText('Fix the parser').closest('.project')).not.toHaveAttribute('data-stale')
  })

  test('a frame that waited out the absence is not taken for the present', async () => {
    render(<App />)
    act(() => feed().join(frame('Fix the parser', 'working')))
    PhoneSocket.answering = false
    await sleepAndReturn(1_000)
    act(() => feed().deliver(frame('Fix the parser', 'working')))
    expect(screen.getByText('Updating…')).toBeInTheDocument()

    act(() => feed().deliver({ type: 'pong', id: feed().sent.at(-1)!.id }))
    expect(screen.getByText('1 working')).toBeInTheDocument()
  })

  test('a prompt that ended while the phone was away loses its badge with the first list back', async () => {
    const waiting = workspace('Fix the parser', 'working')
    Object.assign(waiting.chats[0], { unread: 1, attention: 'approval' })
    render(<App />)
    act(() => feed().join({ type: 'workspace', workspace: waiting }))
    expect(screen.getByText('1 needs approval')).toBeInTheDocument()

    await sleepAndReturn(LIVE_SOCKET_AWAY_MS)
    assert.equal(PhoneSocket.to('/api/workspace').length, 2)
    expect(screen.queryByText('1 needs approval')).not.toBeInTheDocument()
    expect(screen.getByText('Fix the parser').closest('.project')).toHaveAttribute('data-stale')

    act(() => feed().join(frame('Fix the parser', 'ready')))
    expect(screen.queryByText(/needs approval/i)).not.toBeInTheDocument()
    expect(screen.getByText('Fix the parser').closest('.project')).not.toHaveAttribute('data-stale')
  })

  test('against a host without the live list it keeps polling', async () => {
    answer = () => Promise.resolve(new Response(JSON.stringify(workspace('Fix the parser', 'working'))))
    render(<App />)
    act(() => feed().drop())
    await tick(10)
    expect(screen.getByText('1 working')).toBeInTheDocument()

    answer = () => Promise.resolve(new Response(JSON.stringify(workspace('Renamed', 'ready'))))
    act(() => feed().drop())
    await tick(3_000)
    expect(screen.getByText('Renamed')).toBeInTheDocument()
  })

  test('and an attempt at the live list that fails there does not make what it read old', async () => {
    answer = () => Promise.resolve(new Response(JSON.stringify(workspace('Fix the parser', 'working'))))
    render(<App />)
    act(() => feed().drop())
    await tick(600)
    answer = () => new Promise(() => {})
    act(() => feed().drop())
    expect(screen.getByText('1 working')).toBeInTheDocument()
    expect(screen.queryByText('Updating…')).not.toBeInTheDocument()
  })
})

describe('an open chat', () => {
  const snapshot = { type: 'snapshot', state: { ...initialAgentTranscriptState(), status: 'ready' }, start: 0 }

  test('rejoins on return without waiting for the probe that classifies the loss', async () => {
    window.history.replaceState(null, '', '/chats/chat-1')
    render(<App />)
    act(() => chat().join(snapshot))
    await sleepAndReturn(LIVE_SOCKET_AWAY_MS)
    expect(screen.getByText('Disconnected — reconnecting…')).toBeInTheDocument()
    assert.equal(PhoneSocket.to('/api/chats/chat-1').length, 2)

    act(() => chat().join(snapshot))
    expect(screen.queryByText('Disconnected — reconnecting…')).not.toBeInTheDocument()
  })

  test('a snapshot that waited out the absence does not pass for live', async () => {
    window.history.replaceState(null, '', '/chats/chat-1')
    render(<App />)
    act(() => chat().join(snapshot))
    PhoneSocket.answering = false
    await sleepAndReturn(1_000)
    act(() => chat().deliver(snapshot))
    expect(screen.getByText('Disconnected — reconnecting…')).toBeInTheDocument()

    act(() => chat().deliver({ type: 'pong', id: chat().sent.at(-1)!.id }))
    expect(screen.queryByText('Disconnected — reconnecting…')).not.toBeInTheDocument()
  })

  test('a message still waiting for its verdict survives a return on a socket that is alive', async () => {
    window.history.replaceState(null, '', '/chats/chat-1')
    render(<App />)
    act(() => chat().join(snapshot))
    const composer = screen.getByRole('textbox')
    fireEvent.change(composer, { target: { value: 'carry on' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    const prompt = chat().sent.find((sent) => sent.type === 'prompt')!

    await sleepAndReturn(LIVE_SOCKET_AWAY_MS)
    assert.equal(PhoneSocket.to('/api/chats/chat-1').length, 1)
    act(() => chat().deliver({ type: 'prompt_result', requestId: prompt.requestId, ok: true }))
    expect(composer).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    assert.equal(chat().sent.filter((sent) => sent.type === 'prompt').length, 1)
  })

  test('one whose socket died goes back into the composer, and is not sent twice', async () => {
    window.history.replaceState(null, '', '/chats/chat-1')
    render(<App />)
    act(() => chat().join(snapshot))
    PhoneSocket.answering = false
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'carry on' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await sleepAndReturn(LIVE_SOCKET_AWAY_MS)
    await tick(LIVE_SOCKET_ANSWER_MS)

    act(() => chat().join(snapshot))
    expect(screen.getByRole('textbox')).toHaveValue('carry on')
    assert.equal(PhoneSocket.instances.flatMap((socket) => socket.sent).filter((s) => s.type === 'prompt').length, 1)
  })
})
