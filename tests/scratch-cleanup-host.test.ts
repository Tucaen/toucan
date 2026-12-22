import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import {
  openScratchSessions,
  scheduleScratchCleanup,
  transcriptDirectories,
  type ScratchCleanupOptions,
  type ScratchCleanupThread
} from '../src/main/scratch-cleanup-host'
import type { ScratchCleanupTask, ScratchSessionsAnswer } from '../src/main/scratch-cleanup-worker'
import type { ScratchReferenceSources } from '../src/main/scratch-references'
import type { WorkspaceState, WorkspaceTerminalNode } from '../src/shared/workspace'

const node = (change: Partial<WorkspaceTerminalNode>): WorkspaceTerminalNode => ({
  id: 'n1',
  kind: 'claude',
  label: 'Chat',
  projectId: 'p',
  position: { x: 0, y: 0 },
  width: 1,
  height: 1,
  ...change
})
const canvas = (nodes: WorkspaceTerminalNode[] = []): WorkspaceState => ({
  version: 3,
  projects: [{ id: 'p', name: 'P', path: 'D:\\P', color: '#000000' }],
  activeProjectId: null,
  sidebarCollapsed: false,
  nodes,
  worktrees: []
})
const sources: ScratchReferenceSources = { transcripts: [], recordsDirectory: 'r', outcomesDirectory: 'o', files: [] }
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

class FakeThread extends EventEmitter implements ScratchCleanupThread {
  answers: ScratchSessionsAnswer[] = []
  terminated = false
  postMessage(answer: ScratchSessionsAnswer): void {
    this.answers.push(answer)
  }
  unref(): void {}
  terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(0)
  }
}

function harness(options: Partial<ScratchCleanupOptions> = {}) {
  const thread = new FakeThread()
  const tasks: ScratchCleanupTask[] = []
  const log: string[] = []
  const stop = scheduleScratchCleanup({
    createThread: (task) => {
      tasks.push(task)
      return thread
    },
    sources,
    workspace: () => Promise.resolve(canvas()),
    liveSessions: () => [],
    log: (message) => log.push(message),
    delayMs: 0,
    ...options
  })
  return { thread, tasks, log, stop }
}

describe('the startup cleanup in main', () => {
  test('starts one thread with the projects, after the delay and not before', async () => {
    const { tasks } = harness()
    assert.deepEqual(tasks, [])
    await settle()
    assert.deepEqual(tasks, [{ projects: ['D:\\P'], sources }])
  })

  test('starts nothing without projects, and nothing once stopped', async () => {
    const without = harness({ workspace: () => Promise.resolve(null) })
    const stopped = harness()
    stopped.stop()
    await settle()
    assert.deepEqual([...without.tasks, ...stopped.tasks], [])
  })

  test('answers which sessions are open each time it is asked, and says when it cannot', async () => {
    let state: WorkspaceState | null = canvas([node({ conversationId: 'c1' })])
    const { thread } = harness({
      workspace: () => Promise.resolve(state),
      liveSessions: () => [{ nodeId: 'live', cwd: 'D:\\P' }]
    })
    await settle()
    thread.emit('message', { type: 'sessions' })
    await settle()
    state = null
    thread.emit('message', { type: 'sessions' })
    await settle()
    assert.deepEqual(thread.answers, [
      {
        sessions: [
          { nodeId: 'live', cwd: 'D:\\P' },
          { nodeId: 'n1', conversationId: 'c1' }
        ]
      },
      {}
    ])
  })

  test('logs what the thread reports and why it died, and ends it when Toucan quits', async () => {
    const { thread, log, stop } = harness()
    await settle()
    thread.emit('message', { type: 'log', message: 'deleted 1 files' })
    thread.emit('error', new Error('out of memory'))
    assert.deepEqual(log, ['deleted 1 files', 'the cleanup failed: out of memory'])
    stop()
    assert.equal(thread.terminated, true)
  })
})

test('a ticket session on the canvas keeps its orchestrator open too', () => {
  const orchestratedBy = { nodeId: 'orchestrator', conversationId: 'c2' }
  assert.deepEqual(openScratchSessions(canvas([node({ orchestratedBy })]), []), [
    { nodeId: 'n1' },
    { nodeId: 'orchestrator', conversationId: 'c2' }
  ])
})

test('transcripts are read from a relocated home and from the one before it', () => {
  const at = (...parts: string[]): string => join('home', ...parts)
  const standard = [
    { provider: 'claude', directories: [at('.claude', 'projects')] },
    { provider: 'codex', directories: [at('.codex', 'sessions'), at('.codex', 'archived_sessions')] }
  ]
  assert.deepEqual(transcriptDirectories('home', {}), standard)
  const moved = transcriptDirectories('home', { CLAUDE_CONFIG_DIR: 'c', CODEX_HOME: 'x' })
  assert.deepEqual(
    moved.map(({ directories }) => directories),
    [
      [join('c', 'projects'), ...standard[0]!.directories],
      [join('x', 'sessions'), join('x', 'archived_sessions'), ...standard[1]!.directories]
    ]
  )
})
