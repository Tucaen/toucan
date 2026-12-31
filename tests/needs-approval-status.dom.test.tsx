import { act, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { countActiveChats, groupChatsByProject } from '../mobile/src/chat-list'
import type { AgentEvent } from '../src/shared/agent'
import { attentionItemId, type AttentionItem } from '../src/shared/attention'
import type { RemoteWorkspaceProjection } from '../src/shared/remote-access'
import type { WorkspaceState } from '../src/shared/workspace'
import { savedWorkspace } from './dom/app-harness'
import { createMockRemoteApi } from './dom/remote-api-mock'
import { chat, mountWorktreeCanvases, worktree, type WorktreeCanvasesHarness } from './dom/worktree-canvases'

/**
 * The reported case, mounted whole: an orchestrator whose six ticket sessions, each in a worktree
 * kept off the canvas, had a question open when Toucan quit. The desktop's sidebar and the phone's
 * list have to say the same thing about them, so every assertion here reads both.
 */

const TICKETS = ['t1', 't2', 't3', 't4', 't5', 't6']

function savedQuestion(nodeId: string): AttentionItem {
  const key = `before-restart-${nodeId}`
  return {
    id: attentionItemId(nodeId, 'approval', key),
    nodeId,
    kind: 'approval',
    key,
    summary: 'Please answer the following questions.',
    createdAt: 1_000,
    updatedAt: 1_000,
    events: 1,
    read: false
  }
}

/** The orchestrator is the harness's `loose` chat, the one it waits for on the main canvas. */
function orchestratorWithTickets(attention: AttentionItem[]): WorkspaceState {
  return savedWorkspace({
    worktrees: TICKETS.map((id, index) => worktree(`w-${id}`, `ticket/x/${id}`, index * 1000, { concealed: true })),
    nodes: [
      { ...chat('loose', 'Orchestrator', undefined, 6200), role: 'orchestrator' },
      ...TICKETS.map((id) => ({
        ...chat(id, `Ticket ${id}`, `w-${id}`, 0),
        orchestratedBy: { nodeId: 'loose', conversationId: 'conversation-loose', provider: 'codex' as const }
      }))
    ],
    attention
  })
}

let harness: WorktreeCanvasesHarness
let published: RemoteWorkspaceProjection[]

afterEach(() => harness?.teardown())

async function start(attention: AttentionItem[] = []): Promise<void> {
  published = []
  harness = await mountWorktreeCanvases(orchestratorWithTickets(attention), {
    remoteApi: {
      ...createMockRemoteApi(),
      publishWorkspace: vi.fn((projection: RemoteWorkspaceProjection) => published.push(projection))
    }
  })
  await act(async () => {
    await Promise.resolve()
  })
}

async function emit(nodeId: string, ...events: AgentEvent[]): Promise<void> {
  await act(async () => events.forEach((event) => harness.agent.emit(nodeId, event)))
}

function sidebarRow(nodeId: string): HTMLElement {
  const sidebar = document.querySelector<HTMLElement>('.project-sidebar')!
  return within(sidebar).getByText(`Ticket ${nodeId}`).closest<HTMLElement>('.project-node-row')!
}

/** Every way the desktop marks a ticket session as waiting on the user, by ticket. */
function desktopWaiting(): string[] {
  return TICKETS.filter((id) => {
    const row = sidebarRow(id)
    const eye = row.closest('.project-worktree-entry')!.querySelector('.project-worktree-eye')!
    const marks = [
      row.querySelector('.project-node-state')?.getAttribute('data-status') === 'attention',
      row.querySelector('.unread-badge') !== null,
      eye.getAttribute('data-attention') === 'true'
    ]
    // One surface claiming it alone would be its own bug.
    expect(new Set(marks).size, `${id}: ${marks.join()}`).toBe(1)
    return marks[0]
  })
}

/** The ticket sessions a phone badges "Needs approval", from the list it would be served now. */
function phoneWaiting(): string[] {
  const snapshot = { ...published[published.length - 1], updatedAt: 1 }
  const waiting = snapshot.chats.filter((entry) => entry.attention === 'approval').map((entry) => entry.id)
  expect(countActiveChats(snapshot).approvals).toBe(waiting.length)
  expect(groupChatsByProject(snapshot)[0].approvals).toBe(waiting.length)
  return waiting
}

function expectWaiting(ids: string[]): void {
  expect({ desktop: desktopWaiting(), phone: phoneWaiting() }).toEqual({ desktop: ids, phone: ids })
}

const question = (id: string): AgentEvent => ({
  type: 'decision_request',
  request: {
    id,
    message: 'Please answer the following questions.',
    questions: [
      {
        id: 'scope',
        title: 'Scope',
        question: 'Read-only first?',
        options: [{ value: 'Read-only', label: 'Read-only' }],
        input: 'select',
        multiSelect: false
      }
    ]
  }
})

const permission = (approvalId: string): AgentEvent => ({
  type: 'approval',
  approvalId,
  title: 'Run command: npm test',
  options: [{ id: 'allow', label: 'Allow Once', kind: 'allow_once' }]
})

describe('ticket sessions that wait on the user, on the desktop and the phone', () => {
  test('six questions that died with the last run leave no session marked after the restart', async () => {
    await start(TICKETS.map(savedQuestion))

    expectWaiting([])
  })

  test('a relaunched session is marked for what it asks now, and only while that stands', async () => {
    await start(TICKETS.map(savedQuestion))

    await emit('t2', { type: 'status', status: 'working' }, question('new-question'))
    await emit('t5', { type: 'status', status: 'working' }, permission('new-permission'))
    expectWaiting(['t2', 't5'])

    // What main publishes however a prompt ended: answered anywhere, withdrawn, stopped or exited.
    await emit('t2', { type: 'decision_resolved', requestId: 'new-question' })
    expectWaiting(['t5'])
    await emit('t5', { type: 'approval_resolved', approvalId: 'new-permission' })
    expectWaiting([])
  })

  test('a session with two permission requests stays marked until both are answered', async () => {
    await start()

    await emit('t1', { type: 'status', status: 'working' }, permission('first'), permission('second'))
    expectWaiting(['t1'])
    await emit('t1', { type: 'approval_resolved', approvalId: 'second' })
    expectWaiting(['t1'])
    await emit('t1', { type: 'approval_resolved', approvalId: 'first' })
    expectWaiting([])
  })
})
