import { join } from 'node:path'
import { errorMessage } from '../shared/text'
import type { WorkspaceState } from '../shared/workspace'
import { claudeConfigRoot } from './claude-config'
import type { ScratchCleanupMessage, ScratchCleanupTask, ScratchSessionsAnswer } from './scratch-cleanup-worker'
import type { ScratchReferenceSources } from './scratch-references'
import type { ScratchSession } from './scratch-selection'

/** What this needs of a `worker_threads` worker. */
export interface ScratchCleanupThread {
  on(event: 'message', listener: (message: ScratchCleanupMessage) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  postMessage(answer: ScratchSessionsAnswer): void
  unref(): void
  terminate(): Promise<number>
}

export interface ScratchCleanupOptions {
  createThread(task: ScratchCleanupTask): ScratchCleanupThread
  sources: ScratchReferenceSources
  /** Read from disk per call, so a canvas another Toucan saved counts too. */
  workspace(): Promise<WorkspaceState | null>
  liveSessions(): ScratchSession[]
  log(message: string): void
  delayMs?: number
}

/**
 * Every place the providers keep transcripts. A relocated home does not take the older
 * conversations along, so the default one is read as well.
 */
export function transcriptDirectories(
  homeDirectory: string,
  environment: NodeJS.ProcessEnv
): ScratchReferenceSources['transcripts'] {
  const defaultCodexHome = join(homeDirectory, '.codex')
  const homes = (configured: string, standard: string): string[] => [...new Set([configured, standard])]
  return [
    {
      provider: 'claude',
      directories: homes(claudeConfigRoot(homeDirectory, environment), join(homeDirectory, '.claude')).map((home) =>
        join(home, 'projects')
      )
    },
    {
      provider: 'codex',
      directories: homes(environment.CODEX_HOME ?? defaultCodexHome, defaultCodexHome).flatMap((home) => [
        join(home, 'sessions'),
        join(home, 'archived_sessions')
      ])
    }
  ]
}

/** Long enough for the window, its restored sessions and the first provider reads to be through. */
const START_DELAY_MS = 60_000

/**
 * Every session that runs or may be resumed from its place on a canvas. A ticket session's
 * orchestrator is named by its link as well: its own node can be a later one.
 * @internal exported for tests
 */
export function openScratchSessions(state: WorkspaceState, live: readonly ScratchSession[]): ScratchSession[] {
  return [
    ...live,
    ...state.nodes.flatMap(({ id, conversationId, orchestratedBy }) => [
      { nodeId: id, ...(conversationId ? { conversationId } : {}) },
      ...(orchestratedBy ? [{ nodeId: orchestratedBy.nodeId, conversationId: orchestratedBy.conversationId }] : [])
    ])
  ]
}

/** Starts the startup cleanup in the background, once, a while after the call; the result stops it. */
export function scheduleScratchCleanup(options: ScratchCleanupOptions): () => void {
  let thread: ScratchCleanupThread | undefined
  let stopped = false

  const answer = async (): Promise<ScratchSessionsAnswer> => {
    try {
      const state = await options.workspace()
      return state ? { sessions: openScratchSessions(state, options.liveSessions()) } : {}
    } catch {
      return {}
    }
  }

  const start = async (): Promise<void> => {
    const projects = (await options.workspace())?.projects.map(({ path }) => path) ?? []
    if (stopped || projects.length === 0) return
    const running = options.createThread({ projects, sources: options.sources })
    thread = running
    running.on('error', (error) => options.log(`the cleanup failed: ${errorMessage(error)}`))
    running.on('message', (message) => {
      if (message.type === 'sessions') void answer().then((sessions) => running.postMessage(sessions))
      else options.log(message.message)
    })
    running.unref()
  }

  const timer = setTimeout(() => {
    void start().catch((error: unknown) => options.log(`the cleanup did not start: ${errorMessage(error)}`))
  }, options.delayMs ?? START_DELAY_MS)
  timer.unref()

  return () => {
    stopped = true
    clearTimeout(timer)
    void thread?.terminate()
  }
}
