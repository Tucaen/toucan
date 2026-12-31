import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, fireEvent, waitFor, within } from '@testing-library/react'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { chatStatusLabel } from '../mobile/src/chat-list'
import { chatStatusSummary } from '../mobile/src/chat-view'
import { createAcpSessionManager, type AcpSessionManager } from '../src/main/acp-session-manager'
import { createAgentEventBroker, type AgentEventBroker } from '../src/main/agent-event-broker'
import { createOrchestrationController } from '../src/main/orchestration-control'
import { createOrchestrationStore } from '../src/main/orchestration-store'
import { createOrchestrationWaker } from '../src/main/orchestration-wake'
import { createOrchestratorEndpoint, type OrchestratorEndpoint } from '../src/main/orchestrator-endpoint'
import { createNeedsHumanNotifier } from '../src/main/push/needs-human-notifier'
import { createRemoteAccessStore } from '../src/main/remote/remote-access-store'
import { createRemoteAccessServer, type RemoteAccessServer } from '../src/main/remote/remote-server'
import type { AgentApi, AgentEvent, AgentEventEnvelope } from '../src/shared/agent'
import { foldAgentEvent, type AgentTranscriptState } from '../src/shared/agent-transcript'
import {
  applyPlan,
  ORCHESTRATOR_TOKEN_ENV,
  ORCHESTRATOR_URL_ENV,
  parsePlanInput,
  recordTicketSession,
  type OrchestrationRecord,
  type TicketSession
} from '../src/shared/orchestration'
import type { RemoteWorkspaceProjection, RemoteWorkspaceSnapshot } from '../src/shared/remote-access'
import { parseRemoteChatServerMessage, REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol } from '../src/shared/remote-chat'
import { parseRemoteWorkspaceFrame, REMOTE_WORKSPACE_SOCKET_PATH } from '../src/shared/remote-live-socket'
import type { WorkspaceTerminalNode } from '../src/shared/workspace'
import { savedWorkspace } from './dom/app-harness'
import { createMockAgentApi } from './dom/agent-api-mock'
import { createMockRemoteApi } from './dom/remote-api-mock'
import {
  chat,
  mountWorktreeCanvases,
  nodeElement,
  worktree,
  type WorktreeCanvasesHarness
} from './dom/worktree-canvases'
import { startedSpawn } from './helpers/fake-ticket-spawner'
import { installScriptedAdapter } from './helpers/scripted-adapter'

/**
 * Stopping an orchestration, or one attempt of it, across both processes: the real controller and
 * orchestrator endpoint stop scripted adapter processes through the real session manager and broker,
 * and the mounted `App` and a phone on the real remote server's sockets say what the user is told.
 */

const KEY = { provider: 'codex' as const, conversationId: 'conversation-loose' }
/** The stopped orchestration's tickets; everything else in the fixture keeps running. */
const STOPPED = ['busy', 'asking', 'idle']
const LABEL: Record<string, string> = {
  busy: 'Ticket busy',
  asking: 'Ticket asking',
  idle: 'Ticket idle',
  other: 'Other orchestration',
  own: 'Own chat',
  next: 'Ticket busy again'
}

const child = (id: string, orchestrator?: string): WorkspaceTerminalNode => ({
  ...chat(id, LABEL[id], `w-${id}`, 0),
  ...(orchestrator
    ? {
        orchestratedBy: {
          nodeId: orchestrator,
          conversationId: `conversation-${orchestrator}`,
          provider: 'codex' as const
        }
      }
    : {})
})

let harness: WorktreeCanvasesHarness
let manager: AcpSessionManager
let broker: AgentEventBroker
let prompted: string[]
let wakes: string[]
let pushed: string[]
/** Lets the grace period of every pending phone notification run out. */
let releasePushes: () => void
let remote: RemoteAccessServer
let endpoint: OrchestratorEndpoint
let sockets: WebSocket[]
/** The chat list as a phone holds it: the last frame of its live socket. */
let liveList: RemoteWorkspaceSnapshot | null
let openOnPhone: (id: string) => Promise<() => string>
let orchestrate: (command: string, args: unknown) => Promise<{ ok: boolean; error?: string }>
let ticketSession: (ticketId: string) => Promise<TicketSession | undefined>
let stopOrchestration: () => Promise<OrchestrationRecord | undefined>

beforeEach(async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-stopped-orchestration-'))
  installScriptedAdapter(appPath, 'codex-acp', {
    prelude: 'let parked',
    handleRequest: `
  if (request.method === 'session/new' || request.method === 'session/load') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: request.params.sessionId || 'new-session' } })
  } else if (request.method === 'session/prompt' && request.params.prompt[0].text === 'work') {
    parked = request.id
  } else if (request.method === 'session/cancel') {
    send({ jsonrpc: '2.0', id: parked, result: { stopReason: 'cancelled' } })
  } else if (request.method === 'session/prompt' && request.params.prompt[0].text === 'ask') {
    send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {
      sessionId: request.params.sessionId,
      toolCall: { toolCallId: 'call-1', title: 'Run npm test', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
    } })
  }`
  })
  broker = createAgentEventBroker()
  manager = createAcpSessionManager({ appPath, broker })
  prompted = []
  wakes = []
  pushed = []
  sockets = []
  liveList = null

  const listeners = new Map<string, (event: AgentEvent) => void>()
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, { id, event }: AgentEventEnvelope) => void act(() => listeners.get(id)?.(event))
  } as unknown as WebContents
  const agentApi: AgentApi = {
    ...createMockAgentApi().api,
    // The fixture's worktree folders do not exist, and a process needs one that does.
    create: (request) => manager.create({ ...request, cwd: appPath }, owner),
    kill: (id) => manager.kill(id),
    onEvent: (id, callback) => {
      listeners.set(id, callback)
      return () => listeners.delete(id)
    }
  }

  const plan = parsePlanInput({
    task: 'Ship it',
    targetBranch: 'main',
    tickets: STOPPED.map((id) => ({ id, title: LABEL[id] }))
  }).plan!
  const planned = applyPlan(undefined, plan, { ...KEY, projectPath: 'D:\\project' }, '2026-12-31T00:00:00.000Z')
  const records = createOrchestrationStore({ directory: join(appPath, 'records') })
  await records.update(KEY, () => ({
    value: STOPPED.reduce(
      (record, id) => recordTicketSession(record, id, attemptIn(id), record.updatedAt),
      planned.record!
    ),
    result: undefined
  }))
  const prompt = async (nodeId: string, text: string): Promise<{ ok: true }> => {
    prompted.push(nodeId)
    wakes.push(text)
    return { ok: true }
  }
  const controller = createOrchestrationController({
    records,
    resolve: async (nodeId) =>
      nodeId === 'loose' ? { provider: 'codex', key: KEY, orchestratorNodeId: 'loose' } : null,
    readUsage: async () => null,
    promptWhenIdle: prompt,
    stopSession: (nodeId) => manager.stop(nodeId)
  })
  // Never told that the orchestration is stopped, so silence is the stop's own doing.
  const waker = createOrchestrationWaker({
    deliver: prompt,
    resolve: async (nodeId) =>
      STOPPED.includes(nodeId)
        ? { orchestratorNodeId: 'loose', ticketId: nodeId, provider: 'codex', orchestration: KEY }
        : null,
    outcome: async () => undefined,
    foldMs: 0,
    schedule: (callback, ms) => {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    }
  })
  let dueTimers: Array<() => void> = []
  const notifier = createNeedsHumanNotifier({
    deliver: (conditions) => pushed.push(...conditions.map(({ chatId }) => chatId)),
    active: () => true,
    attended: () => false,
    setTimer: (callback) => dueTimers.push(callback)
  })
  releasePushes = () => {
    const due = dueTimers
    dueTimers = []
    for (const run of due) run()
  }
  broker.observe((id, event) => {
    controller.observe(id, event)
    waker.observe(id, event)
    notifier.observe(id, event)
  })
  broker.onClosed((id) => waker.sessionClosed(id))
  stopOrchestration = async () => {
    let record: OrchestrationRecord | undefined
    await act(async () => {
      record = await controller.stop(KEY, 'loose')
      await controller.idle()
      await waker.idle()
    })
    return record
  }

  endpoint = createOrchestratorEndpoint({
    records,
    // The replacement attempt comes up in the fixture's spare node and gets to work.
    spawner: {
      spawn: async (request) => {
        const spawned = await startedSpawn(request, attemptIn('next'))
        manager.startPrompt('next', 'work')
        return spawned
      }
    },
    cleanup: {
      run: async () => ({ removed: [], retained: [] }),
      answeredRefusal: async () => undefined,
      unrecorded: async () => [],
      // The worktree is kept, which is when the stopped attempt's node stays on the canvas.
      discard: async () => ({ ok: false, error: 'the folder is in use' })
    },
    ticketSessions: {
      state: (nodeId) => {
        const snapshot = broker.snapshot(nodeId)
        return snapshot ? { status: snapshot.status, questions: snapshot.decisionRequests } : undefined
      },
      startPrompt: (nodeId, text) => manager.startPrompt(nodeId, text),
      promptWhenIdle: (nodeId, text) => manager.promptWhenIdle(nodeId, text),
      answerQuestion: (nodeId, requestId, content) => manager.resolveElicitation(nodeId, requestId, content),
      stop: (nodeId) => manager.stop(nodeId),
      outcome: async () => undefined
    },
    onTicketSpawned: (nodeId, binding, options) => waker.bind(nodeId, binding, options),
    onTicketAbandoned: (nodeId) => waker.unbind(nodeId),
    onTicketStartSettled: (binding, outcome) => waker.report(binding, outcome)
  })
  const grant = (await endpoint.grant('loose', { provider: 'codex', projectPath: 'D:\\project' }))!
  grant.setConversation(KEY.conversationId)
  orchestrate = async (command, args) => {
    let body: { ok: boolean; error?: string } = { ok: false }
    await act(async () => {
      const response = await fetch(grant.environment[ORCHESTRATOR_URL_ENV], {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${grant.environment[ORCHESTRATOR_TOKEN_ENV]}`
        },
        body: JSON.stringify({ command, args })
      })
      body = await response.json()
      await endpoint.idle()
      await waker.idle()
    })
    return body
  }
  ticketSession = async (ticketId) =>
    (await records.read(KEY))?.tickets.find((candidate) => candidate.id === ticketId)?.session

  const store = createRemoteAccessStore({ path: join(appPath, 'remote-access.json') })
  remote = createRemoteAccessServer({ store, clientRoot: appPath, addresses: () => [], chats: broker })
  await remote.applySettings({ enabled: true, port: await freePort() })
  const phoneSocket = (path: string, onFrame: (data: string) => void): void => {
    const socket = new WebSocket(`ws://127.0.0.1:${remote.state().boundPort}${path}`, [
      REMOTE_CHAT_PROTOCOL,
      remoteChatBearerProtocol(store.read().token)
    ])
    socket.on('message', (data: Buffer) => onFrame(data.toString('utf8')))
    sockets.push(socket)
  }
  openOnPhone = async (id) => {
    let state: AgentTranscriptState | null = null
    phoneSocket(`/api/chats/${id}`, (data) => {
      const message = parseRemoteChatServerMessage(data)
      if (message?.type === 'snapshot') state = message.state
      else if (message?.type === 'event' && state) state = foldAgentEvent(state, message.event, 0)
    })
    await waitFor(() => expect(state).not.toBeNull())
    return () => chatStatusSummary(state!).label
  }

  harness = await mountWorktreeCanvases(
    savedWorkspace({
      worktrees: Object.keys(LABEL).map((id, index) => worktree(`w-${id}`, `ticket/${id}`, index * 1000)),
      nodes: [
        { ...chat('loose', 'Orchestrator', undefined, 6200), role: 'orchestrator' },
        child('busy', 'loose'),
        child('asking', 'loose'),
        child('idle', 'loose'),
        child('other', 'elsewhere'),
        child('own'),
        child('next', 'loose')
      ]
    }),
    {
      agentApi: agentApi as unknown as Record<string, unknown>,
      remoteApi: {
        ...createMockRemoteApi(),
        publishWorkspace: vi.fn((projection: RemoteWorkspaceProjection) => remote.publishWorkspace(projection))
      }
    }
  )
  await waitFor(() => expect(desktop()).toMatchObject(everyChat('idle')), { timeout: 20_000 })
  for (const id of ['busy', 'other', 'own']) manager.startPrompt(id, 'work')
  manager.startPrompt('asking', 'ask')
  await waitFor(() =>
    expect(desktop()).toEqual({
      busy: 'working',
      asking: 'attention',
      idle: 'idle',
      other: 'working',
      own: 'working',
      next: 'idle'
    })
  )
  phoneSocket(REMOTE_WORKSPACE_SOCKET_PATH, (data) => (liveList = parseRemoteWorkspaceFrame(data) ?? liveList))
  await waitFor(() => expect(phoneList()).toMatchObject({ busy: 'Working', idle: 'Idle', other: 'Working' }))
}, 60_000)

afterEach(async () => {
  for (const socket of sockets) socket.terminate()
  await remote.shutdown()
  await endpoint.close()
  manager.killAll()
  harness?.teardown()
})

/** The attempt recorded for the node: the session it is, and the worktree it has to itself. */
function attemptIn(nodeId: string): Required<TicketSession> {
  return {
    nodeId,
    conversationId: `conversation-${nodeId}`,
    worktreePath: worktree(`w-${nodeId}`, '', 0).path,
    branch: `ticket/${nodeId}`
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
}

const everyChat = (status: string): Record<string, string> =>
  Object.fromEntries(Object.keys(LABEL).map((id) => [id, status]))

const forEveryChat = <T,>(read: (id: string) => T): Record<string, T> =>
  Object.fromEntries(Object.keys(LABEL).map((id) => [id, read(id)]))

/** The sidebar's status per chat; the canvas node's own dot has to agree on what is working. */
function desktop(): Record<string, string | null | undefined> {
  const sidebar = document.querySelector<HTMLElement>('.project-sidebar')!
  return forEveryChat((id) => {
    const row = within(sidebar).getByText(LABEL[id]).closest('.project-node-row')!
    const status = row.querySelector('.project-node-state')?.getAttribute('data-status')
    const dot = nodeElement(id)!.querySelector('.status-dot')?.getAttribute('data-status')
    expect(dot === 'working', `${id}: canvas ${dot}, sidebar ${status}`).toBe(
      status === 'working' || status === 'attention'
    )
    return status
  })
}

/** What the phone's chat list says about each chat. */
const phoneList = (): Record<string, string | undefined> =>
  forEveryChat((id) => {
    const status = liveList?.chats.find((entry) => entry.id === id)?.status
    return status && chatStatusLabel(status)
  })

/** The chats the phone or the desktop marks as wanting the user. */
const marked = (): { desktop: number; phone: string[] } => ({
  desktop: document.querySelectorAll('.project-sidebar .unread-badge').length,
  phone: liveList!.chats.filter((entry) => entry.attention).map((entry) => entry.id)
})

test('no stopped ticket session reads as working on the desktop or the phone', async () => {
  const openBefore = await openOnPhone('busy')
  expect(openBefore()).toBe('Working')
  await stopOrchestration()

  expect(desktop()).toEqual({
    busy: 'exited',
    asking: 'exited',
    idle: 'exited',
    other: 'working',
    own: 'working',
    next: 'idle'
  })
  // The list is pushed to a phone that was already looking at it.
  await waitFor(() =>
    expect(phoneList()).toEqual({
      busy: 'Exited',
      asking: 'Exited',
      idle: 'Exited',
      other: 'Working',
      own: 'Working',
      next: 'Idle'
    })
  )
  await waitFor(() => expect(openBefore()).toBe('Exited'))
  const opened: Record<string, string> = {}
  for (const id of Object.keys(LABEL)) opened[id] = (await openOnPhone(id))()
  expect(opened).toEqual(phoneList())
  expect(
    manager
      .liveSessions()
      .map(({ nodeId }) => nodeId)
      .sort()
  ).toEqual(['loose', 'next', 'other', 'own'])
}, 30_000)

test('a stop marks no session for attention and wakes nobody', async () => {
  // The permission request is a real wake; what counts is that the stop adds none.
  await waitFor(() => expect(prompted).toEqual(['loose']))
  await stopOrchestration()

  expect(prompted).toEqual(['loose'])
  await waitFor(() => expect(marked()).toEqual({ desktop: 0, phone: [] }))
  // Not even for the request that was still within its grace period.
  releasePushes()
  expect(pushed).toEqual([])
}, 30_000)

test('a replaced attempt exits quietly and the replacement keeps the ticket', async () => {
  await waitFor(() => expect(prompted).toEqual(['loose']))
  const before = marked()
  expect(before.phone).toEqual(['asking'])
  const reply = await orchestrate('spawn', { ticket: 'busy', model: 'm', effort: 'high', replace: true })
  expect(reply).toMatchObject({ ok: true })

  // Only the replaced attempt ended; its replacement and the ticket waiting on the user go on.
  await waitFor(() =>
    expect(desktop()).toEqual({
      busy: 'exited',
      asking: 'attention',
      idle: 'idle',
      other: 'working',
      own: 'working',
      next: 'working'
    })
  )
  await waitFor(() => expect(phoneList()).toMatchObject({ busy: 'Exited', next: 'Working', idle: 'Idle' }))
  expect(marked()).toEqual(before)
  expect(prompted).toEqual(['loose'])
  releasePushes()
  expect(pushed).toEqual(['asking'])
  expect(await ticketSession('busy')).toMatchObject({ nodeId: 'next', branch: 'ticket/next' })

  // The orchestrator still hears of the ticket, from the replacement alone.
  manager.cancel('next')
  await waitFor(() => expect(wakes).toHaveLength(2))
  expect(wakes[1]).toContain('#busy cancelled: stopped by the human')
}, 30_000)

test('a discarded attempt whose worktree stays exits quietly', async () => {
  await waitFor(() => expect(prompted).toEqual(['loose']))
  for (const ticket of ['busy', 'asking'])
    expect(await orchestrate('discard', { ticket, attempt: 1 })).toMatchObject({ ok: false })

  await waitFor(() =>
    expect(desktop()).toMatchObject({ busy: 'exited', asking: 'exited', idle: 'idle', other: 'working' })
  )
  await waitFor(() => expect(phoneList()).toMatchObject({ busy: 'Exited', asking: 'Exited', idle: 'Idle' }))
  await waitFor(() => expect(marked()).toEqual({ desktop: 0, phone: [] }))
  expect(prompted).toEqual(['loose'])
  releasePushes()
  expect(pushed).toEqual([])
}, 30_000)

test('a stopped ticket session keeps its conversation and resumes from its node', async () => {
  await stopOrchestration()
  expect(broker.snapshot('busy')?.messages.map(({ text }) => text)).toEqual(['work'])

  fireEvent.click(within(nodeElement('busy')!).getByRole('button', { name: 'Resume conversation' }))
  await waitFor(() => expect(desktop()).toMatchObject({ busy: 'idle', asking: 'exited', idle: 'exited' }), {
    timeout: 20_000
  })
  expect(manager.liveSessions()).toContainEqual(
    expect.objectContaining({ nodeId: 'busy', conversationId: 'conversation-busy' })
  )

  expect(manager.startPrompt('busy', 'work')).toEqual({ ok: true })
  await waitFor(() => expect(desktop()).toMatchObject({ busy: 'working' }))
  await waitFor(() => expect(phoneList().busy).toBe('Working'))
  expect(STOPPED.filter((id) => phoneList()[id] === 'Exited')).toEqual(['asking', 'idle'])
}, 60_000)
