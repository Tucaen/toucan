import { parentPort, workerData } from 'node:worker_threads'
import { errorMessage } from '../shared/text'
import { runGitWithExecFile } from './git-worktree'
import { runScratchCleanup } from './scratch-cleanup'
import type { ScratchReferenceSources } from './scratch-references'
import type { ScratchSession } from './scratch-selection'

/**
 * The thread the startup cleanup runs in, started once per app start by `scratch-cleanup-host.ts`.
 * It cannot see the live sessions, so it asks main for them each time and waits for the answer.
 */

export interface ScratchCleanupTask {
  projects: string[]
  sources: ScratchReferenceSources
}

export type ScratchCleanupMessage = { type: 'sessions' } | { type: 'log'; message: string }

/** Main's answer to `sessions`; without the list, main could not tell and nothing may be deleted. */
export interface ScratchSessionsAnswer {
  sessions?: ScratchSession[]
}

const port = parentPort
if (port) {
  const send = (message: ScratchCleanupMessage): void => port.postMessage(message)
  const sessions = (): Promise<ScratchSession[]> =>
    new Promise((resolve, reject) => {
      port.once('message', ({ sessions: open }: ScratchSessionsAnswer) =>
        open ? resolve(open) : reject(new Error('Toucan could not say which sessions are open'))
      )
      send({ type: 'sessions' })
    })
  const log = (message: string): void => send({ type: 'log', message })
  void runScratchCleanup({ ...(workerData as ScratchCleanupTask), sessions, runGit: runGitWithExecFile, log })
    .catch((error: unknown) => log(`the cleanup failed: ${errorMessage(error)}`))
    // The listener for answers is what would keep the thread alive.
    .finally(() => port.close())
}
