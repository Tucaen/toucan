import { render, waitFor } from '@testing-library/react'
import { expect, vi } from 'vitest'
import App from '../../src/renderer/src/App'
import type { WorkspaceState } from '../../src/shared/workspace'
import { createMockAppUpdateApi } from './app-update-api-mock'
import { createMockRemoteApi } from './remote-api-mock'

/**
 * Mounting the whole `App` is how the panel and sidebar tests reach their subject, and each of them
 * used to carry its own copy of the ~40 lines that make that possible: a saved workspace, a
 * `window` full of preload bridges, a ResizeObserver, and a render that waits for the workspace. The
 * copies drifted - a new member on a bridge is a crash in every screen test, and the fix landed in
 * whichever copy the author was in. `tests/dom/setup.ts` and `tests/dom/xterm-mock.ts` already
 * solved that for one API and for xterm; this is the rest of it (#238).
 *
 * The default bridges answer and stay quiet, so a test only names the one it is actually about.
 */

export interface HarnessProject {
  id: string
  name: string
  path: string
  color: string
  avatarVersion?: number
}

export const DEFAULT_PROJECT: HarnessProject = {
  id: 'toucan',
  name: 'Toucan',
  path: 'D:\\Development\\Toucan',
  color: '#71a9ff'
}

/** A version-3 workspace holding one project and nothing on the canvas. */
export function savedWorkspace(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: 3,
    projects: [DEFAULT_PROJECT],
    activeProjectId: DEFAULT_PROJECT.id,
    sidebarCollapsed: false,
    nodes: [],
    worktrees: [],
    ...overrides
  }
}

export interface AppHarness {
  /** The workspace `loadWorkspace` answers with. */
  state: WorkspaceState
  /** Every snapshot that reached `saveWorkspace`, in the order it arrived. */
  saved: WorkspaceState[]
}

export interface AppHarnessOptions {
  state?: WorkspaceState
  /**
   * Per-bridge overrides, merged member by member over the defaults - so a test can replace one
   * spy (`copyText`) without restating the bridge, and a bridge with no default (`ticketsApi`) is
   * installed as given. Every mock here is a plain object literal, which is what makes the merge
   * total.
   */
  apis?: Record<string, Record<string, unknown>>
  /** Defaults to 1920. A resize mid-test goes through `setWindowWidth`. */
  windowWidth?: number
}

/** jsdom keeps `innerWidth` at 1024, which is narrower than several panels' minimum. */
export function setWindowWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
}

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/**
 * Installs the preload bridges on `window` and returns the harness state. Call it directly only
 * when the test needs something between installing the bridges and rendering; otherwise use
 * `renderApp`, which does both.
 */
export function installWindowApis(options: AppHarnessOptions = {}): AppHarness {
  const state = options.state ?? savedWorkspace()
  const saved: WorkspaceState[] = []

  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  setWindowWidth(options.windowWidth ?? 1920)

  const defaults: Record<string, Record<string, unknown>> = {
    workspaceApi: {
      loadWorkspace: vi.fn(async () => ({ state, recovered: false, unrecoverable: false })),
      saveWorkspace: vi.fn(async (snapshot: WorkspaceState) => {
        saved.push(snapshot)
        return { ok: true }
      })
    },
    shellApi: {
      openExternal: vi.fn(),
      showItemInFolder: vi.fn(),
      copyText: vi.fn()
    },
    terminalApi: {
      create: vi.fn(async (request: { sessionId?: string }) => ({
        ok: true,
        sessionId: request.sessionId,
        incarnationId: `incarnation-${request.sessionId}`,
        liveness: 'live'
      })),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      scrollback: vi.fn(async () => null),
      removeScrollback: vi.fn(async () => true),
      onData: () => () => undefined,
      onExit: () => () => undefined
    },
    usageApi: { rateLimits: vi.fn(async () => ({})) },
    worktreeApi: {
      discover: vi.fn(async () => ({ worktrees: [] })),
      status: vi.fn(async () => null)
    },
    conversationApi: { setTitle: vi.fn(async () => null), setForkedFrom: vi.fn(async () => true) },
    agentApi: { onEvent: () => () => undefined },
    terminalContextApi: { replaceEdges: vi.fn() },
    appUpdateApi: createMockAppUpdateApi() as unknown as Record<string, unknown>,
    remoteApi: createMockRemoteApi() as unknown as Record<string, unknown>,
    orchestratorApi: {
      onCleanupTicket: () => () => undefined,
      completeCleanupTicket: vi.fn(),
      onStartTicketSession: () => () => undefined,
      completeTicketSession: vi.fn(),
      progressTicketSession: vi.fn(),
      onCancelTicketSession: () => () => undefined,
      jevReachability: vi.fn(async () => ({ state: 'reachable' as const })),
      orchestrationState: vi.fn(async () => null),
      resumeOrchestration: vi.fn(async () => null),
      stopOrchestration: vi.fn(async () => null),
      continueSpawns: vi.fn(async () => null),
      resolveQuestion: vi.fn(async () => null),
      onOrchestrationState: () => () => undefined
    }
  }

  const names = new Set([...Object.keys(defaults), ...Object.keys(options.apis ?? {})])
  for (const name of names) {
    Object.defineProperty(window, name, {
      configurable: true,
      value: { ...defaults[name], ...options.apis?.[name] }
    })
  }

  return { state, saved }
}

/**
 * Waits until the saved workspace is on screen. The sidebar's own buttons are no sign of that: they
 * render before the load settles, and until a project is restored the app ignores a right-click on
 * the canvas - a test that got there first lost its menu for good, on a slow CI runner only.
 */
export async function waitForWorkspace(): Promise<void> {
  await waitFor(() => expect(document.querySelector('.app-header .target-chip')).not.toBeNull())
}

/** Installs the bridges, mounts `App`, and waits for the saved workspace, which must hold a project. */
export async function renderApp(options: AppHarnessOptions = {}): Promise<AppHarness> {
  const harness = installWindowApis(options)
  render(<App />)
  await waitForWorkspace()
  return harness
}
