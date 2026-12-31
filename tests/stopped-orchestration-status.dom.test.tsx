import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, fireEvent, waitFor, within } from '@testing-library/react'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { chatStatusLabel } from '../mobile/src/chat-list'
import { chatStatusSummary } from '../mobile/src/chat-view'
import { createAcpSessionManager, type AcpSessionManager } from '../src/main/acp-session-manager'
import { createAgentEventBroker, type AgentEventBroker } from '../src/main/agent-event-broker'
import { createOrchestrationController } from '../src/main/orchestration-control'
import { createOrchestrationStore } from '../src/main/orchestration-store'
import { createOrchestrationWaker } from '../src/main/orchestration-wake'
import type { AgentApi, AgentEvent, AgentEventEnvelope } from '../src/shared/agent'
import { applyPlan, parsePlanInput, type OrchestrationRecord } from '../src/shared/orchestration'
import type { RemoteWorkspaceProjection } from '../src/shared/remote-access'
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
import { installScriptedAdapter } from './helpers/scripted-adapter'

/**
 * Stopping an orchestration across both processes: the real controller stops scripted adapter
 * processes through the real session manager and broker, and the mounted `App` and the phone's own
 * readings say what the user is told.
 */

const KEY = { provider: 'codex' as const, conversationId: 'conversation-loose' }
/** The stopped orchestration's tickets; everything else in the fixture keeps running. */
const STOPPED = ['busy', 'asking', 'idle']
const LABEL: Record<string, string> = {
  busy: 'Ticket busy',
  asking: 'Ticket asking',
  idle: 'Ticket idle',
  other: 'Other orchestration',
  own: 'Own chat'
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
let published: RemoteWorkspaceProjection[]
let prompted: string[]
let stopOrchestration: () => Promise<OrchestrationRecord | undefined>

beforeEach(async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-stopped-orchestration-'))
  installScriptedAdapter(appPath, 'codex-acp', {
    handleRequest: `
  if (request.method === 'session/new' || request.method === 'session/load') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: request.params.sessionId || 'new-session' } })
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
    value: {
      ...planned.record!,
      tickets: planned.record!.tickets.map((ticket) => ({
        ...ticket,
        session: { nodeId: ticket.id, conversationId: `conversation-${ticket.id}` }
      }))
    },
    result: undefined
  }))
  const prompt = async (nodeId: string): Promise<{ ok: true }> => {
    prompted.push(nodeId)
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
    foldMs: 0,
    schedule: (callback, ms) => {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    }
  })
  broker.observe((id, event) => {
    controller.observe(id, event)
    waker.observe(id, event)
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

  published = []
  harness = await mountWorktreeCanvases(
    savedWorkspace({
      worktrees: Object.keys(LABEL).map((id, index) => worktree(`w-${id}`, `ticket/${id}`, index * 1000)),
      nodes: [
        { ...chat('loose', 'Orchestrator', undefined, 6200), role: 'orchestrator' },
        child('busy', 'loose'),
        child('asking', 'loose'),
        child('idle', 'loose'),
        child('other', 'elsewhere'),
        child('own')
      ]
    }),
    {
      agentApi: agentApi as unknown as Record<string, unknown>,
      remoteApi: {
        ...createMockRemoteApi(),
        publishWorkspace: vi.fn((projection: RemoteWorkspaceProjection) => published.push(projection))
      }
    }
  )
  await waitFor(() => expect(desktop()).toMatchObject(everyChat('idle')), { timeout: 20_000 })
  for (const id of ['busy', 'other', 'own']) manager.startPrompt(id, 'work')
  manager.startPrompt('asking', 'ask')
  await waitFor(() =>
    expect(desktop()).toEqual({ busy: 'working', asking: 'attention', idle: 'idle', other: 'working', own: 'working' })
  )
}, 60_000)

afterEach(() => {
  manager.killAll()
  harness?.teardown()
})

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

const phoneSnapshot = (): RemoteWorkspaceProjection & { updatedAt: number } => ({ ...published.at(-1)!, updatedAt: 1 })

/** What the phone's chat list says about each chat. */
const phoneList = (): Record<string, string> =>
  forEveryChat((id) => chatStatusLabel(phoneSnapshot().chats.find((entry) => entry.id === id)!.status))

/** What the header of a chat the phone opens now says: the join is a broker subscription. */
const phoneChat = (id: string): string => {
  const joined = broker.subscribe(id, () => undefined)
  joined.unsubscribe()
  return chatStatusSummary(joined.snapshot).label
}

test('no stopped ticket session reads as working on the desktop or the phone', async () => {
  await stopOrchestration()

  expect({ desktop: desktop(), list: phoneList(), chat: forEveryChat(phoneChat) }).toEqual({
    desktop: { busy: 'exited', asking: 'exited', idle: 'exited', other: 'working', own: 'working' },
    list: { busy: 'Exited', asking: 'Exited', idle: 'Exited', other: 'Working', own: 'Working' },
    chat: { busy: 'Exited', asking: 'Exited', idle: 'Exited', other: 'Working', own: 'Working' }
  })
  expect(
    manager
      .liveSessions()
      .map(({ nodeId }) => nodeId)
      .sort()
  ).toEqual(['loose', 'other', 'own'])
}, 30_000)

test('a stop marks no session for attention and wakes nobody', async () => {
  // The permission request is a real wake; what counts is that the stop adds none.
  await waitFor(() => expect(prompted).toEqual(['loose']))
  await stopOrchestration()

  expect(prompted).toEqual(['loose'])
  expect(document.querySelectorAll('.project-sidebar .unread-badge')).toHaveLength(0)
  expect(phoneSnapshot().chats.filter((entry) => entry.attention)).toEqual([])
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
  expect(phoneList().busy).toBe('Working')
  expect(STOPPED.filter((id) => phoneList()[id] === 'Exited')).toEqual(['asking', 'idle'])
}, 60_000)
