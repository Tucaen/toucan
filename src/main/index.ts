import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell
} from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join, normalize, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node-pty'
import {
  ADAPTER_CHANNELS,
  ORCHESTRATION_SETTINGS_CHANNELS,
  ORCHESTRATOR_CHANNELS,
  SESSION_MESSAGING_CHANNELS,
  USAGE_CHANNELS
} from '../shared/ipc-channels'
import { latestTurnAnswer } from '../shared/session-messaging'
import { pathIdentity } from '../shared/paths'
import {
  isTicketSessionCanvasResult,
  isTicketSessionProgress,
  orchestratorProvider,
  type OrchestratorLink,
  type OrchestrationControlRequest,
  orchestrationControlState,
  type TicketSessionCanvasRequest,
  type TicketSessionCanvasResult
} from '../shared/ticket-session-spawn'
import { autoUpdater } from 'electron-updater'
import { createAcpSessionManager, resolveToucanSkillsRoot, type AcpSessionManager } from './acp-session-manager'
import { createOrchestrationStore } from './orchestration-store'
import { createOrchestratorConversations, withOrchestratorRoles } from './orchestrator-conversations'
import { createOrchestrationConfigStore } from './orchestration-config-store'
import { loadOrchestrationPacingConfig } from './orchestration-pacing-config'
import { defaultMaxActiveTicketSessions } from '../shared/orchestration-pacing'
import { commandGuardFiles } from './command-guard'
import { createCommandGuardSettingsStore } from './command-guard-settings-store'
import { registerCommandGuardSettingsIpc } from './command-guard-settings-ipc'
import { createPluginRegistry } from './plugin-registry'
import { registerPluginIpc } from './plugin-ipc'
import { registerOrchestrationSettingsIpc } from './orchestration-settings-ipc'
import { createJevRouter } from './jev-router'
import { createOrchestrationWaker } from './orchestration-wake'
import { ORCHESTRATOR_ROLE, type OrchestrationRecord } from '../shared/orchestration'
import { createOrchestrationController, type OrchestrationSession } from './orchestration-control'
import { createOrchestratorEndpoint } from './orchestrator-endpoint'
import { createMessagingEndpoint } from './messaging-endpoint'
import { chatNodeIds, createMessagingDirectory } from './session-messaging-directory'
import { createSessionMessageStore, createSessionMessagingSettingsReader } from './session-messaging-store'
import { createSessionMessenger } from './session-messenger'
import { createOrchestrationStartNow } from './orchestration-start-now'
import { createOrchestrationCleanup } from './orchestration-cleanup'
import { createOrchestrationMerge } from './orchestration-merge'
import type { TicketCleanupRequest, TicketCleanupResult } from '../shared/orchestration-cleanup'
import { createSetupCommandRunner } from './setup-command'
import { installPushGuard } from './ticket-push-guard'
import { ensureScratchDirectory } from './scratch-directory'
import { scheduleScratchCleanup } from './scratch-cleanup-host'
import createScratchCleanupThread from './scratch-cleanup-worker?nodeWorker'
import { createTicketSpawner, type TicketSpawner } from './ticket-spawner'
import { createWindowRequests, type WindowRequests } from './window-requests'
import { createTicketSessionRequests } from './ticket-session-requests'
import { createAgentModelCatalogueStore } from './agent-model-catalogue-store'
import { createAgentEffortCatalogueStore } from './agent-effort-catalogue-store'
import { createAppUpdater, type AppUpdater } from './app-update'
import { forwardAppUpdateChanges, registerAppUpdateIpc } from './app-update-ipc'
import { createVoiceModelStore, type VoiceModelStore } from './voice-model-store'
import { MAIN_WINDOW_CHROME } from './window-chrome'
import { createCommandLookup } from './command-lookup'
import { createMainLog } from './main-log'
import { createConversationLineageStore } from './conversation-lineage-store'
import { createVoiceModelPort } from './voice-model-download'
import { forwardVoiceModelChanges, registerVoiceModelIpc } from './voice-model-ipc'
import { createDictationCleaner } from './dictation-cleanup'
import { registerDictationCleanupIpc } from './dictation-cleanup-ipc'
import { APP_INDEX_URL, APP_ISOLATION_HEADERS, APP_SCHEME, appContentType, appRequestTarget } from './app-protocol'
import { createAgentEventBroker } from './agent-event-broker'
import { createFileView, type FileView } from './file-view'
import { createImageArtifactSaver } from './image-save'
import { createLocalFileOpener } from './local-file-open'
import { createWorkspaceContainment } from './workspace-containment'
import { registerFileViewIpc } from './file-view-ipc'
import { createPrettierFileFormatter } from './file-formatter'
import { createGithubIssueReader } from './github-issues'
import { registerGithubIssuesIpc } from './github-issues-ipc'
import { registerTicketIpc } from './ticket-ipc'
import { createTicketLibrary } from './ticket-library'
import { createTicketSkillScaffold } from './ticket-skill-scaffold'
import { createTicketSteering } from './ticket-steering'
import { createTicketChangeWatcher, type TicketChangeWatcher } from './ticket-watcher'
import { createClaudeUsageReader } from './claude-usage'
import { claudeConfigRoot } from './claude-config'
import { claudeConversationTranscriptPath, createConversationHistory } from './conversation-history'
import { createConversationTitleStore } from './conversation-title-store'
import { createCodexRateLimitReader } from './codex-rate-limits'
import { createProviderUsage, type ProviderUsage } from './provider-usage'
import { collectQuitActivity, createQuitGuard, describeQuitRisk, type QuitActivity } from './quit-guard'
import {
  createMachineWideTicketSessionCounter,
  createProviderWideTicketSessionCounter,
  createWorkingSessionCounter
} from './orchestrated-ticket-sessions'
import { createRemoteAccessStore } from './remote/remote-access-store'
import { createSafeStorageVault } from './remote/token-vault'
import { forwardRemoteStateChanges, registerRemoteIpc } from './remote/remote-ipc'
import { createRemoteCanvasRequests, type RemoteCanvasRequests } from './remote/canvas-requests'
import { createRemoteAccessServer, type RemoteAccessServer } from './remote/remote-server'
import { createPushNotifications } from './push/push-notifications'
import { createPushStore } from './push/push-store'
import { createRemoteFileReader } from './remote/remote-file-reader'
import { createRemoteHistory } from './remote/remote-history'
import { createVoiceTranscriber } from './voice-transcription'
import { loadWhisperEngine, VOICE_MODEL_MISSING_MESSAGE } from './whisper-engine'
import { createSessionOutcomeIndexer } from './session-outcome-indexer'
import { createSessionOutcomeStore } from './session-outcome-store'
import { worktreeContainerDirectory, worktreePathKey } from '../shared/worktree'
import { createTerminalShell } from './terminal-shell'
import { createAdapterManager } from './adapter-manager'
import { createAdapterInstaller } from './adapter-installer'
import { registerAdapterManagementIpc } from './adapter-management-ipc'
import { createTerminalContextRegistry, registerTerminalContextIpc } from './terminal-context-registry'
import { createTerminalContextMcp } from './terminal-context-mcp'
import { createTerminalLivenessStore } from './terminal-liveness-store'
import { createTerminalManager, type TerminalManager } from './terminal-manager'
import { createTerminalScrollbackStore } from './terminal-scrollback-store'
import { registerTerminalIpc } from './terminal-ipc'
import { registerConversationIpc } from './conversation-ipc'
import { createProjectAvatarStore } from './project-avatar-store'
import { registerProjectIpc } from './project-ipc'
import { createProjectPrettier } from './project-prettier'
import { createWorktreeManager, runGitWithExecFile } from './git-worktree'
import { releaseFolder } from './process-tree'
import { createWorkspaceFileIndex } from './workspace-file-index'
import { createWorkspaceStore } from './workspace-store'
import { projectFor, ticketsDirectoryFor, ticketsRelativeDirectoryFor } from './ticket-directory'
import { githubStatusLabelsFor, type GithubStatusLabels } from '../shared/github-issues'
import { registerAgentIpc } from './register-agent-ipc'
import { registerWorktreeIpc } from './worktree-ipc'
import { registerWorkspaceFileIpc } from './workspace-file-ipc'
import { isAgentProvider } from '../shared/agent-provider'

// Has to run before the app is ready, which is why it is here and not inside a function. The
// privileges are what make the packaged renderer's origin behave like an HTTP one - a secure
// context that `fetch`, the Cache API and cross-origin isolation all accept. See `app-protocol.ts`.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
])

/**
 * Plan usage moves slowly and a Claude read boots a CLI, so this caps how often that happens
 * regardless of how frequently the renderer asks.
 */
const PROVIDER_USAGE_TTL_MS = 5 * 60_000

/** Shows the OS open dialog owned by the window that asked; the first path chosen, or null on cancel. */
async function pickPath(sender: unknown, options: Electron.OpenDialogOptions): Promise<string | null> {
  const owner = BrowserWindow.fromWebContents(sender as Electron.WebContents)
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
}

function localCalendarDate(): string {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function registerUsageIpc(usage: ProviderUsage): void {
  ipcMain.handle(USAGE_CHANNELS.rateLimits, (_event, options: unknown) => {
    const request = options as { force?: unknown; provider?: unknown } | undefined
    const provider = request?.provider
    return usage.read({
      force: Boolean(request?.force),
      ...(isAgentProvider(provider) ? { provider } : {})
    })
  })
}

/**
 * Packaged Windows builds take their icon from the executable electron-builder stamps, so
 * this only has to cover `electron-vite dev`, where the app root still holds build/icon.ico.
 */
function developmentWindowIcon(): string | undefined {
  const icon = join(app.getAppPath(), 'build', 'icon.ico')
  return existsSync(icon) ? icon : undefined
}

function createWindow(
  terminalManager: TerminalManager,
  agentManager: AcpSessionManager,
  ticketChanges: TicketChangeWatcher,
  fileView: FileView,
  remote: RemoteAccessServer,
  canvasRequests: RemoteCanvasRequests,
  ticketSessions: Pick<WindowRequests<TicketSessionCanvasRequest, TicketSessionCanvasResult>, 'attach'>,
  ticketCleanup: Pick<WindowRequests<TicketCleanupRequest, TicketCleanupResult>, 'attach'>,
  appUpdater: AppUpdater,
  voiceModel: VoiceModelStore,
  guardClose: (window: BrowserWindow) => void
): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0b0d12',
    icon: developmentWindowIcon(),
    show: false,
    autoHideMenuBar: true,
    ...MAIN_WINDOW_CHROME,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Chromium's spellchecker loads one dictionary, picked from the OS locale - so a German
      // install underlines every English word in a prompt, and an English install does the same to
      // German. Prompts are written in both languages, often mixed inside one sentence, so there is
      // no single dictionary that is right here. Off app-wide rather than per-textarea.
      spellcheck: false
    }
  })

  window.once('ready-to-show', () => window.show())
  guardClose(window)
  const contents = window.webContents
  // The settings dialog has to see a listener that failed or died on its own, not only the state
  // it last asked for, so the window subscribes for as long as it exists.
  const stopForwardingRemoteState = forwardRemoteStateChanges(remote, contents)
  // A download finishes minutes after the window last asked, so the header subscribes for as long
  // as the window exists rather than polling the release feed.
  const stopForwardingUpdates = forwardAppUpdateChanges(appUpdater, contents)
  // A 1.6 GB model download outlives any single request, so progress is pushed for the window's lifetime.
  const stopForwardingVoiceModel = forwardVoiceModelChanges(voiceModel, contents)
  // A phone's canvas requests - spawning a chat, reporting one read - are performed by a window,
  // so the window has to be reachable from the host, and detaching on destroy is what turns "the
  // desktop closed mid-spawn" into a refusal the phone can read rather than a request that waits
  // out its timeout.
  const detachCanvasWindow = canvasRequests.attach(contents)
  // An orchestrator's ticket session is put on the canvas by a window for the same reason.
  const detachTicketSessionWindow = ticketSessions.attach(contents)
  const detachTicketCleanupWindow = ticketCleanup.attach(contents)
  contents.on('destroyed', () => {
    stopForwardingRemoteState()
    stopForwardingUpdates()
    stopForwardingVoiceModel()
    detachCanvasWindow()
    detachTicketSessionWindow()
    detachTicketCleanupWindow()
    terminalManager.disconnectOwner(contents)
    agentManager.killOwned(contents)
    ticketChanges.disconnectOwner(contents)
    fileView.disconnectOwner(contents)
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    const rendererUrl = new URL(process.env.ELECTRON_RENDERER_URL)
    void window.loadURL(rendererUrl.toString())
  } else {
    void window.loadURL(APP_INDEX_URL)
  }
}

function registerVoicePermissions(): void {
  // Dictation: allow Toucan's own window to request microphone audio, never camera video.
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      permission === 'media' &&
      details.mediaType === 'audio' &&
      contents !== null &&
      BrowserWindow.fromWebContents(contents) !== null
  )
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined
    callback(
      permission === 'media' &&
        mediaTypes?.length === 1 &&
        mediaTypes[0] === 'audio' &&
        BrowserWindow.fromWebContents(contents) !== null
    )
  })
}

/**
 * Serves the packaged renderer on one cross-origin-isolated origin. See `app-protocol.ts` for why
 * this is not `file:`; the dev server sets the same two isolation headers itself
 * (`electron.vite.config.ts`), so both runs are isolated the same way.
 */
function registerAppProtocol(rendererRoot: string): void {
  protocol.handle(APP_SCHEME, async (request) => {
    const target = appRequestTarget(request.url)
    const path = target === null ? null : join(rendererRoot, ...target.split('/'))
    if (!path) return new Response('Not found', { status: 404, headers: APP_ISOLATION_HEADERS })
    const response = await net.fetch(pathToFileURL(path).toString(), { bypassCustomProtocolHandlers: true })
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(APP_ISOLATION_HEADERS)) headers.set(name, value)
    // A custom scheme has no server behind it to label what it serves, and Chromium will not run a
    // module script or stream a WebAssembly compile off a guessed type.
    const contentType = appContentType(path)
    if (contentType) headers.set('Content-Type', contentType)
    return new Response(response.body, { status: response.status, headers })
  })
}

void app.whenReady().then(async () => {
  // Diagnostics land in a file as well as the console: an installed Toucan.exe has no console.
  const mainLog = createMainLog({ file: join(app.getPath('logs'), 'main.log') })
  registerVoicePermissions()
  const codexHome = process.env.CODEX_HOME ?? join(app.getPath('home'), '.codex')
  const commands = createCommandLookup({
    fallbackDirectories: [join(process.env.APPDATA ?? '', 'npm'), join(app.getPath('home'), '.local', 'bin')]
  })
  const terminalShell = createTerminalShell({
    environment: process.env,
    // The one caller that cannot await: a shell is chosen inside a synchronous terminal create.
    resolveCommand: (command) => commands.findSync(command)
  })
  const scrollback = createTerminalScrollbackStore({
    directory: join(app.getPath('userData'), 'terminal-scrollback')
  })
  const liveness = createTerminalLivenessStore({
    path: join(app.getPath('userData'), 'terminal-liveness.json'),
    log: mainLog('terminal liveness')
  })
  const manager = createTerminalManager({
    shell: terminalShell,
    scrollback,
    liveness,
    spawn: (launch, request, cwd) =>
      spawn(launch.executable, launch.args, {
        name: 'xterm-256color',
        cols: Math.max(2, request.cols),
        rows: Math.max(1, request.rows),
        cwd,
        env: { ...process.env, TERM: 'xterm-256color' }
      })
  })
  // Sessions publish their events here; the renderer subscribes per session at create, and the
  // remote server will subscribe the same way. Created at the composition root so both can share it.
  const agentEvents = createAgentEventBroker()
  const adapterDirectory = join(app.getPath('userData'), 'adapters')
  const adapters = await createAdapterManager({
    appPath: app.getAppPath(),
    directory: adapterDirectory,
    installer: createAdapterInstaller({ directory: join(adapterDirectory, 'installer') }),
    log: mainLog('adapters')
  })
  registerAdapterManagementIpc(ipcMain, adapters)
  adapters.onChange((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(ADAPTER_CHANNELS.changed, snapshot)
    }
  })
  // What providers have been seen to offer, kept across restarts. It exists for one reason: a
  // surface that has to choose a model before any session is running - the phone's new-chat form -
  // has nothing else to offer, because a model list is advertised by a live ACP session.
  const modelCatalogue = createAgentModelCatalogueStore({
    path: join(app.getPath('userData'), 'agent-models.json'),
    log: mainLog('agent models')
  })
  // And the efforts each of those models offers, which only a session on that model reveals: what a
  // routed ticket's effort is settled against (#36).
  const effortCatalogue = createAgentEffortCatalogueStore({
    path: join(app.getPath('userData'), 'agent-model-efforts.json'),
    log: mainLog('agent efforts')
  })
  const workspace = createWorkspaceStore(join(app.getPath('userData'), 'prototype-workspace.json'))
  // A file node may read anywhere inside a registered project or one of its worktrees and nowhere
  // else. The roots come from the snapshot per call, so a project added a moment ago is readable
  // and one removed a moment ago is not - fail closed.
  // Worktrees main created itself count too: the snapshot naming them is saved on a debounce, and
  // a worktree's first chat launches before that save lands (see `registerWorktreeIpc`).
  // So does each project's `<project>-worktrees` folder: agents in a worktree put shared artifacts
  // there, and a worktree created outside Toucan (`git worktree add`) usually lands there as well.
  const createdWorktreeRoots = new Set<string>()
  const workspaceRoots = async (): Promise<string[]> => {
    const state = (await workspace.load()).state
    return [
      ...(state?.projects.map(({ path }) => path) ?? []),
      ...(state?.projects.map(({ path }) => worktreeContainerDirectory(path)) ?? []),
      ...(state?.worktrees.map(({ path }) => path) ?? []),
      ...createdWorktreeRoots
    ]
  }
  const containment = createWorkspaceContainment({ roots: workspaceRoots })
  const conversationTitles = createConversationTitleStore(
    join(app.getPath('userData'), 'conversation-titles.json'),
    mainLog('conversation titles')
  )
  const conversationLineage = createConversationLineageStore(
    join(app.getPath('userData'), 'conversation-lineage.json'),
    mainLog('conversation lineage')
  )
  // What each conversation was asked for and where it stands, extracted from the same transcript
  // snapshots the broker already keeps. No UI and no IPC by design: a later session asks an agent
  // to read the folder (see `docs/plans/session-outcome-index.md`).
  const sessionOutcomesDirectory = join(app.getPath('userData'), 'session-outcomes')
  // Created up front rather than at the first record: every session is handed this folder as an
  // additional directory, and a provider sandbox cannot grant a path that is not there yet.
  mkdirSync(sessionOutcomesDirectory, { recursive: true })
  // One manager for every git question main asks: the delete confirmation asks git the same thing
  // worktree discovery does, and the outcome index reads HEAD through it, so none of them shells out
  // on its own.
  // A worktree is deleted only once whatever a session left running in it has been ended.
  const releaseWorktreeFolder = (path: string) => releaseFolder(path, mainLog('worktree processes'))
  const worktrees = createWorktreeManager({ releaseFolder: releaseWorktreeFolder })
  // The main checkout behind a worktree directory, so a worktree session's record files under
  // the project name a reader will glob for (Tucaen/toucan#18), and an orchestrator's grant is
  // scoped to its project rather than to the directory it happens to run in. A directory that is
  // no worktree answers undefined.
  const checkoutPathFor = async (projectPath: string): Promise<string | undefined> => {
    const state = (await workspace.load()).state
    const worktree = state?.worktrees.find((entry) => worktreePathKey(entry.path) === worktreePathKey(projectPath))
    return worktree ? state?.projects.find((project) => project.id === worktree.projectId)?.path : undefined
  }
  const sessionOutcomeStore = createSessionOutcomeStore({ directory: sessionOutcomesDirectory })
  const sessionOutcomes = createSessionOutcomeIndexer({
    broker: agentEvents,
    store: sessionOutcomeStore,
    // The node/worktree association lives only in the persisted canvas snapshot, so that is where
    // the record's `worktree` attribute is read from.
    worktreeIdForNode: async (nodeId) =>
      (await workspace.load()).state?.nodes.find((node) => node.id === nodeId)?.worktreeId,
    // A ticket session's route (#36), found the way the orchestrator wake finds its ticket: by the
    // node's orchestrated-by link and its orchestrator's record. Late-bound, like the spawner.
    routeForNode: async (nodeId) => {
      const link = (await workspace.load()).state?.nodes.find((node) => node.id === nodeId)?.orchestratedBy
      if (!link) return undefined
      const record = await orchestrationRecords.read({
        provider: orchestratorProvider(link),
        conversationId: link.conversationId
      })
      return record?.tickets.find((ticket) => ticket.session?.nodeId === nodeId)?.route
    },
    // The same durable title every other surface shows, so a record cannot name the conversation
    // something the user renamed away from.
    titleFor: async (provider, conversationId) => (await conversationTitles.get(provider, conversationId))?.title,
    // HEAD of the session's own directory - its worktree where it runs in one - so a later session
    // can tell whether a recorded failure predates the code it is looking at
    // (Tucaen/toucan#17).
    codeStateFor: (projectPath) => worktrees.headState(projectPath),
    checkoutPathFor,
    transcriptPathFor: (provider, conversationId, projectPath) =>
      Promise.resolve(
        provider === 'claude'
          ? claudeConversationTranscriptPath(app.getPath('home'), process.env, projectPath, conversationId)
          : undefined
      ),
    log: mainLog('session outcomes')
  })
  // Main's copy of the canvas's terminal-context edges, and the MCP server that answers reads
  // against it (docs/plans/terminal-context-edge.md). The registry is the call-time capability
  // check; the server's localhost listener starts lazily with the first session that has an edge.
  const terminalContextEdges = createTerminalContextRegistry()
  const terminalContextMcp = createTerminalContextMcp({
    registry: terminalContextEdges,
    readOutput: (agentId, terminalSessionId, readOptions) =>
      manager.readOutput(agentId, terminalSessionId, readOptions),
    log: mainLog('terminal context')
  })
  // The orchestrator's local endpoint and its records (docs/plans/orchestrator-mode.md): one record
  // per orchestrator conversation, and a 127.0.0.1 listener that exists only while an orchestrator
  // session holds a token.
  const orchestrationRecords = createOrchestrationStore({
    directory: join(app.getPath('userData'), 'orchestrations'),
    log: mainLog('orchestrations')
  })
  // Which conversations are orchestrators' (Tucaen/toucan#1): what History and a restored canvas
  // ask, so a conversation comes back as an orchestrator whichever node it comes back in.
  const orchestratorConversations = createOrchestratorConversations({
    path: join(app.getPath('userData'), 'orchestrator-conversations.json'),
    records: orchestrationRecords,
    log: mainLog('orchestrator conversations')
  })
  let providerUsage: ProviderUsage
  // The orchestration is the conversation: a live orchestrator holding it is where its tickets report,
  // even when a link still names the node it has since been reopened out of (Tucaen/toucan#1).
  const orchestratorNodeFor = (link: OrchestratorLink): string =>
    orchestratorEndpoint.nodeHoldingOrchestration({
      provider: orchestratorProvider(link),
      conversationId: link.conversationId
    }) ?? link.nodeId
  const orchestrationSessionForNode = async (nodeId: string): Promise<OrchestrationSession | null | undefined> => {
    // A live orchestrator answers from its grant: a node just opened - new, or reopened from
    // History - is not in the saved canvas until the next debounced save lands.
    const live = orchestratorEndpoint.orchestrationInNode(nodeId)
    if (live) return { provider: live.provider, key: live, orchestratorNodeId: nodeId }
    const node = (await workspace.load()).state?.nodes.find((candidate) => candidate.id === nodeId)
    if (!node) return undefined
    if (node.orchestratedBy) {
      if (!isAgentProvider(node.kind)) return undefined
      const key: OrchestrationSession['key'] = {
        provider: orchestratorProvider(node.orchestratedBy),
        conversationId: node.orchestratedBy.conversationId
      }
      const record = await orchestrationRecords.read(key)
      if (!record?.tickets.some((ticket) => ticket.session?.nodeId === nodeId)) return undefined
      return {
        provider: node.kind,
        key,
        orchestratorNodeId: orchestratorNodeFor(node.orchestratedBy),
        ticketNodeId: nodeId
      }
    }
    if (node.role === ORCHESTRATOR_ROLE && node.conversationId && isAgentProvider(node.kind)) {
      return {
        provider: node.kind,
        key: { provider: node.kind, conversationId: node.conversationId },
        orchestratorNodeId: nodeId
      }
    }
    return null
  }
  // Phone notifications re-read pinned questions and the Continue checkpoint on every orchestration
  // change; assigned once they exist, further down.
  let notifyOrchestrationChanged = (): void => undefined
  const publishOrchestrationState = (record: OrchestrationRecord): void => {
    notifyOrchestrationChanged()
    const state = orchestrationControlState(record)
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(ORCHESTRATOR_CHANNELS.changed, state)
    }
  }
  const orchestrationController = createOrchestrationController({
    records: orchestrationRecords,
    resolve: orchestrationSessionForNode,
    readUsage: async (provider) => (await providerUsage.read({ force: true, provider }))[provider]?.status ?? null,
    promptWhenIdle: (nodeId, text) => agentManager.promptWhenIdle(nodeId, text),
    kill: (nodeId) => agentManager.kill(nodeId),
    changed: (record) => {
      publishOrchestrationState(record)
      if (record.lifecycle?.status === 'stopped') orchestrationWaker.orchestrationStopped(record)
    },
    log: mainLog('orchestration control')
  })
  // Wakes an orchestrator when its ticket sessions finish, fail or ask (#35). Every session's
  // events pass the broker's observer; a ticket session this process did not spawn - one resumed
  // after a restart - is recognised by its node's orchestrated-by link and its orchestrator's record.
  const orchestrationWaker = createOrchestrationWaker({
    deliver: (orchestratorNodeId, text) => agentManager.promptWhenIdle(orchestratorNodeId, text),
    resolve: async (nodeId) => {
      const node = (await workspace.load()).state?.nodes.find((candidate) => candidate.id === nodeId)
      if (!node) return undefined
      if (!node.orchestratedBy) return null
      if (!isAgentProvider(node.kind)) return undefined
      const link = node.orchestratedBy
      const orchestration = { provider: orchestratorProvider(link), conversationId: link.conversationId }
      const record = await orchestrationRecords.read(orchestration)
      const ticket = record?.tickets.find((candidate) => candidate.session?.nodeId === nodeId)
      return ticket
        ? {
            orchestratorNodeId: orchestratorNodeFor(link),
            orchestration,
            // The orchestration record follows the link's provider; the outcome belongs to the
            // ticket session itself. They normally match, but both identities stay explicit when
            // a persisted canvas is recovered after a restart.
            provider: node.kind,
            ticketId: ticket.id,
            ...(ticket.session?.conversationId ? { conversationId: ticket.session.conversationId } : {})
          }
        : undefined
    },
    outcome: async (identity) => {
      const found = await sessionOutcomeStore.find(identity)
      return found ? { path: found.path, files: found.record.filesTouched.length } : undefined
    },
    mayWake: (orchestratorNodeId) => orchestrationController.mayWake(orchestratorNodeId),
    stall: {
      records: orchestrationRecords,
      session: (nodeId) => {
        const snapshot = agentEvents.snapshot(nodeId)
        return snapshot
          ? {
              status: snapshot.status,
              backgroundTasks: snapshot.backgroundTasks,
              waiting: snapshot.approval !== null || snapshot.decisionRequests.length > 0
            }
          : undefined
      }
    },
    log: mainLog('orchestrator wake')
  })
  // Routing by difficulty tier (#36): the user's tier mapping, the provider's picker as last seen, and
  // Jev, asked from main with main's own TYPESAFE_API_KEY so the key never leaves this process.
  const orchestrationConfig = createOrchestrationConfigStore({ userDataPath: app.getPath('userData') })
  const pacingConfigLoad = await loadOrchestrationPacingConfig({ userDataPath: app.getPath('userData') })
  if (pacingConfigLoad.error) {
    mainLog('orchestration pacing')(
      `${pacingConfigLoad.error}; proactive spawn pacing is disabled until the file is fixed and Toucan restarts`
    )
  }
  // The settings panel (#39) edits the same files; an edit from anywhere - an agent, a text editor -
  // reaches an open panel through the watch.
  registerOrchestrationSettingsIpc(ipcMain, {
    store: orchestrationConfig,
    models: (provider) => modelCatalogue.read()[provider] ?? [],
    efforts: (provider, modelId) => effortCatalogue.efforts(provider, modelId)
  })
  orchestrationConfig.watch(() => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(ORCHESTRATION_SETTINGS_CHANNELS.changed)
    }
  })
  // The machine-wide cap on live ticket sessions is a hardware guard: it applies even when the pacing
  // file is invalid or disables usage pacing, and falls back to the core count.
  const maxActiveTicketSessions =
    pacingConfigLoad.config?.maxActiveTicketSessions ?? defaultMaxActiveTicketSessions(availableParallelism())
  mainLog('orchestration pacing')(`machine-wide ticket session limit: ${maxActiveTicketSessions}`)
  const jevRouter = createJevRouter({ environment: () => process.env })
  const orchestrationStartNow = createOrchestrationStartNow({
    records: orchestrationRecords,
    orchestratorFor: async (nodeId) => {
      const session = await orchestrationSessionForNode(nodeId)
      return session && session.ticketNodeId === undefined && session.orchestratorNodeId === nodeId
        ? { key: session.key, orchestratorNodeId: nodeId }
        : undefined
    },
    wake: (nodeId, prompt) => agentManager.promptWhenIdle(nodeId, prompt),
    log: mainLog('orchestration start now')
  })
  const orchestratorEndpoint = createOrchestratorEndpoint({
    records: orchestrationRecords,
    providerUsage: {
      read: (options) => providerUsage.read(options),
      readProvider: (provider, options) => providerUsage.readProvider(provider, options),
      peekProvider: (provider) => providerUsage.peekProvider(provider),
      samples: (provider) => providerUsage.samples(provider)
    },
    pacing: {
      activeTicketSessions: createProviderWideTicketSessionCounter({ workspace, broker: agentEvents }),
      activeMachineTicketSessions: createMachineWideTicketSessionCounter({ workspace, broker: agentEvents }),
      maxActiveTicketSessions,
      workingSessions: createWorkingSessionCounter({ workspace, broker: agentEvents }),
      enforce: pacingConfigLoad.config?.enabled ?? false,
      ...(pacingConfigLoad.config
        ? {
            policy: {
              fiveHour: pacingConfigLoad.config.fiveHour,
              unavailableUsage: pacingConfigLoad.config.unavailableUsage
            }
          }
        : {}),
      wake: (nodeId, prompt) => agentManager.promptWhenIdle(nodeId, prompt),
      changed: publishOrchestrationState
    },
    routing: {
      config: (provider, projectPath) => orchestrationConfig.load(provider, projectPath),
      offered: (provider) => ({
        models: (modelCatalogue.read()[provider] ?? []).map((model) => model.id),
        efforts: (modelId) => effortCatalogue.efforts(provider, modelId)
      }),
      jev: jevRouter
    },
    // Late-bound: the spawner needs the window requests and the model catalogue wired below.
    spawner: { spawn: (request) => ticketSpawner.spawn(request) },
    cleanup: {
      run: (record, ticketId) => orchestrationCleanup.run(record, ticketId),
      answeredRefusal: (record, ticket) => orchestrationCleanup.answeredRefusal(record, ticket),
      unrecorded: (record) => orchestrationCleanup.unrecorded(record),
      discard: (record, target) => orchestrationCleanup.discard(record, target)
    },
    merge: createOrchestrationMerge({ runGit: runGitWithExecFile, containment }),
    ticketSessions: {
      state: (nodeId) => {
        const snapshot = agentEvents.snapshot(nodeId)
        return snapshot
          ? {
              status: snapshot.status,
              ...(snapshot.approval ? { permission: { title: snapshot.approval.title } } : {}),
              questions: snapshot.decisionRequests,
              backgroundTasks: snapshot.backgroundTasks
            }
          : undefined
      },
      startPrompt: (nodeId, text) => agentManager.startPrompt(nodeId, text),
      promptWhenIdle: (nodeId, text) => agentManager.promptWhenIdle(nodeId, text),
      answerQuestion: (nodeId, requestId, content) => agentManager.resolveElicitation(nodeId, requestId, content),
      stop: (nodeId, { starting }) => {
        agentManager.kill(nodeId)
        // A session the canvas is still bringing up is not the broker's yet: close its node too.
        if (starting) ticketSessions.cancel(nodeId)
      },
      outcome: async (identity) => (await sessionOutcomeStore.find(identity)) ?? undefined,
      finalReport: (nodeId) => {
        const snapshot = agentEvents.snapshot(nodeId)
        return snapshot ? latestTurnAnswer(snapshot) : undefined
      }
    },
    onTicketSpawned: (nodeId, binding, options) => orchestrationWaker.bind(nodeId, binding, options),
    onTicketAbandoned: (nodeId) => orchestrationWaker.unbind(nodeId),
    // A failed start's session is unbound by then, so the wake is addressed by its own binding.
    onTicketStartSettled: (binding, outcome) => orchestrationWaker.report(binding, outcome),
    spawned: publishOrchestrationState,
    questionsChanged: publishOrchestrationState,
    resumePaused: (key, orchestratorNodeId) => orchestrationController.resumeForForce(key, orchestratorNodeId),
    // An orchestrator's conversation is open (Tucaen/toucan#1): it is remembered as one, its ticket
    // sessions' wakes follow it into this node, and its node's controls and pinned questions get the
    // record - whatever they asked on mount may have been refused, before the canvas was saved.
    onOrchestratorConversation: (nodeId, key) => {
      void orchestratorConversations
        .remember(key)
        .catch((error: unknown) => mainLog('orchestrator conversations')(`could not remember: ${String(error)}`))
      orchestrationWaker.relocate(key, nodeId)
      void orchestrationController
        .state(key, nodeId)
        .then((record) => {
          if (record) publishOrchestrationState(record)
        })
        .catch((error: unknown) => mainLog('orchestration control')(`could not read on connect: ${String(error)}`))
    },
    log: mainLog('orchestrator endpoint')
  })
  // Sibling-session messaging (#2): a session asks another chat of its project a question through
  // its CLI, and the answer wakes it later. The messenger decides delivery from the broker's live
  // state; the endpoint's per-node token tells it which session is calling.
  const sessionMessenger = createSessionMessenger({
    store: createSessionMessageStore({
      path: join(app.getPath('userData'), 'session-messages.json'),
      log: mainLog('session messaging')
    }),
    settings: createSessionMessagingSettingsReader({
      path: join(app.getPath('userData'), 'session-messaging.json'),
      log: mainLog('session messaging')
    }),
    sessions: {
      state: (nodeId) => {
        const snapshot = agentEvents.snapshot(nodeId)
        return snapshot
          ? {
              status: snapshot.status,
              waitingOnHuman: snapshot.approval !== null || snapshot.decisionRequests.length > 0
            }
          : undefined
      },
      startPrompt: (nodeId, text) => agentManager.startPrompt(nodeId, text),
      finalText: (nodeId) => {
        const snapshot = agentEvents.snapshot(nodeId)
        return snapshot ? latestTurnAnswer(snapshot) : undefined
      }
    },
    directory: createMessagingDirectory({
      workspace: async () => (await workspace.load()).state,
      ticketIdFor: async (node) => {
        if (!node.orchestratedBy) return undefined
        const record = await orchestrationRecords.read({
          provider: orchestratorProvider(node.orchestratedBy),
          conversationId: node.orchestratedBy.conversationId
        })
        return record?.tickets.find((ticket) => ticket.session?.nodeId === node.id)?.id
      },
      branchOf: async (path) => (await worktrees.currentBranch(path)).branch,
      updatedAtFor: async (node) =>
        node.conversationId && isAgentProvider(node.kind)
          ? (await sessionOutcomeStore.find({ provider: node.kind, conversationId: node.conversationId }))?.record
              .updatedAt
          : undefined
    }),
    publish: (event) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.webContents.isDestroyed()) window.webContents.send(SESSION_MESSAGING_CHANNELS.event, event)
      }
    },
    log: mainLog('session messaging')
  })
  // Before any session runs: a question whose turn the last run cut short is answered now, and an
  // ask whose target left the canvas meanwhile is closed.
  await sessionMessenger.restore()
  const restoredWorkspace = (await workspace.load().catch(() => undefined))?.state
  if (restoredWorkspace) sessionMessenger.nodesChanged(chatNodeIds(restoredWorkspace))
  const messagingEndpoint = createMessagingEndpoint({
    messenger: sessionMessenger,
    log: mainLog('session messaging')
  })
  ipcMain.handle(SESSION_MESSAGING_CHANNELS.open, () => sessionMessenger.open())
  // The user's command guard preferences (ticket 03), asked by every session as it opens.
  const commandGuardStore = createCommandGuardSettingsStore({
    userDataPath: app.getPath('userData'),
    bundled: commandGuardFiles(resolveToucanSkillsRoot(app.getAppPath()) ?? app.getAppPath()),
    log: mainLog('command guard')
  })
  registerCommandGuardSettingsIpc(ipcMain, commandGuardStore)
  // Plugins (#55): which plugins each project enabled, asked by every session as it opens.
  const plugins = createPluginRegistry({ userDataPath: app.getPath('userData'), log: mainLog('plugins') })
  registerPluginIpc(ipcMain, plugins, checkoutPathFor, (sender) =>
    pickPath(sender, { title: 'Add plugin folder', properties: ['openDirectory'] })
  )
  const agentManager = createAcpSessionManager({
    appPath: app.getAppPath(),
    commandGuard: commandGuardStore,
    appVersion: app.getVersion(),
    resolveAdapter: adapters.resolve,
    codexHome,
    environment: process.env,
    log: mainLog('agent sessions'),
    broker: agentEvents,
    onModelsAdvertised: (provider, models) => modelCatalogue.record(provider, models),
    onEffortsAdvertised: (provider, modelId, efforts) => effortCatalogue.record(provider, modelId, efforts),
    sessionOutcomes,
    sessionOutcomesDirectory,
    terminalContext: terminalContextMcp,
    orchestrator: orchestratorEndpoint,
    messaging: messagingEndpoint,
    projectPathFor: checkoutPathFor,
    scratchDirectory: (projectPath) => ensureScratchDirectory(projectPath, runGitWithExecFile),
    plugins
  })
  agentEvents.observe((id, event) => {
    orchestrationController.observe(id, event)
    orchestrationWaker.observe(id, event)
    sessionMessenger.observe(id, event)
    // Output from a ticket session still starting (adapter progress, a first message) is a sign of
    // life: its spawn keeps waiting rather than timing out on a slow setup (#1).
    ticketSessions.activity(id)
    if (event.type === 'status' && event.status === 'ready') orchestratorEndpoint.pacingSessionReady(id)
    if (event.type === 'status' && event.status === 'exited') {
      orchestratorEndpoint.machineSessionsChanged()
      void orchestrationSessionForNode(id)
        .then((session) => {
          if (session?.ticketNodeId) orchestratorEndpoint.pacingActivityChanged(session.provider)
        })
        .catch((error: unknown) => mainLog('orchestration pacing')(`could not resolve activity: ${String(error)}`))
    }
  })
  // A stopped session publishes nothing on its way out; messaging must still drop its turn state.
  agentEvents.onClosed((id) => {
    sessionMessenger.sessionClosed(id)
    orchestrationWaker.sessionClosed(id)
    // A stopped ticket session leaves the machine-wide count without an `exited` event.
    orchestratorEndpoint.machineSessionsChanged()
  })
  // The snapshot is the only place a project's `ticketsDirectory` is recorded, so it is read per
  // call rather than cached: a project whose folder setting changed is read from the new folder on
  // the very next listing. Which folder that is, is decided in `ticket-directory.ts`.
  const ticketsFolderFor = async (projectPath: string): Promise<string> => {
    const folder = ticketsDirectoryFor(projectPath, (await workspace.load()).state?.projects ?? [])
    if (!(await containment.contains(folder))) throw new Error('Tickets directory is outside the workspace.')
    return folder
  }
  // Same reasoning for the GitHub label mapping: a per-project workspace setting, read per listing.
  const githubLabelsFor = async (projectPath: string): Promise<GithubStatusLabels> =>
    githubStatusLabelsFor(
      projectFor(projectPath, (await workspace.load()).state?.projects ?? [])?.githubInProgressLabel
    )
  const ticketLibrary = createTicketLibrary({ directoryFor: ticketsFolderFor, today: localCalendarDate })
  // The scaffolded skill names the folder the way the *project* writes it, so it reads the same
  // setting the board does, one step before it is resolved against the checkout.
  const ticketSkill = createTicketSkillScaffold({
    directoryFor: async (projectPath) =>
      ticketsRelativeDirectoryFor(projectPath, (await workspace.load()).state?.projects ?? []),
    today: localCalendarDate
  })
  // The board is not the only reader of a ticket-folder change: a file an agent just wrote that
  // this listing cannot parse is fed back to that agent, through the same listing the board
  // renders, so generation and rendering can never be held to two different schemas.
  const ticketSteering = createTicketSteering({
    diagnosticsFor: async (projectPath) => (await ticketLibrary.list(projectPath)).diagnostics,
    recentWrites: () => agentManager.recentWrites(),
    steer: (agentId, text) => agentManager.promptWhenIdle(agentId, text),
    log: mainLog('tickets')
  })
  const ticketChanges = createTicketChangeWatcher({
    directoryFor: ticketsFolderFor,
    onChanged: (projectPath) => void ticketSteering.check(projectPath)
  })
  const fileView = createFileView({
    roots: workspaceRoots,
    formatter: createPrettierFileFormatter({ roots: workspaceRoots, projectPrettier: createProjectPrettier() })
  })
  // Opening an artifact with its associated application answers to the same roots, through the
  // same containment rule - it is the one path action that can run something.
  const openLocalFile = createLocalFileOpener({
    contains: containment.contains,
    openPath: (path) => shell.openPath(path)
  })
  // Spawning is the one remote operation main cannot perform alone: the canvas owns node identity,
  // geometry and working-directory resolution, so a phone's "New chat" is a request the desktop
  // window runs through its own add-node path and reports the verdict on.
  // The speech engine and its checkpoint are not in the installer: the store downloads both into
  // userData the first time dictation is asked for (pins in `shared/whisper-assets.ts`).
  const voiceModel = createVoiceModelStore({
    rootDirectory: join(app.getPath('userData'), 'models', 'whisper'),
    port: createVoiceModelPort(),
    log: mainLog('voice model')
  })
  registerAppProtocol(join(__dirname, '..', 'renderer'))
  const canvasRequests = createRemoteCanvasRequests()
  // An orchestrator's `spawn` (#34): main creates, guards and sets up the worktree, then asks the
  // canvas for the chat and waits for its session to come up.
  const ticketSessions = createTicketSessionRequests()
  // Before an orchestrator's task is sent (#36): the service answering, never the key.
  ipcMain.handle(ORCHESTRATOR_CHANNELS.jevReachability, () => jevRouter.status())
  const controlRequest = (value: unknown): OrchestrationControlRequest | undefined => {
    const request = value as Partial<OrchestrationControlRequest> | null
    return request &&
      isAgentProvider(request.provider) &&
      typeof request.conversationId === 'string' &&
      request.conversationId.length > 0 &&
      typeof request.nodeId === 'string' &&
      request.nodeId.length > 0
      ? (request as OrchestrationControlRequest)
      : undefined
  }
  ipcMain.handle(ORCHESTRATOR_CHANNELS.state, async (_event, value: unknown) => {
    const request = controlRequest(value)
    if (!request) return null
    const record = await orchestrationController.state(request, request.nodeId)
    return record ? orchestrationControlState(record) : null
  })
  ipcMain.handle(ORCHESTRATOR_CHANNELS.resume, async (_event, value: unknown) => {
    const request = controlRequest(value)
    if (!request) return null
    const record = await orchestrationController.resumeNow(request, request.nodeId)
    return record ? orchestrationControlState(record) : null
  })
  ipcMain.handle(ORCHESTRATOR_CHANNELS.continueSpawns, async (_event, value: unknown) => {
    const request = controlRequest(value)
    if (!request) return null
    const record = await orchestrationController.continueSpawns(request, request.nodeId)
    return record ? orchestrationControlState(record) : null
  })
  ipcMain.handle(ORCHESTRATOR_CHANNELS.stop, async (_event, value: unknown) => {
    const request = controlRequest(value)
    if (!request) return null
    const record = await orchestrationController.stop(request, request.nodeId)
    return record ? orchestrationControlState(record) : null
  })
  ipcMain.handle(ORCHESTRATOR_CHANNELS.forceStart, async (_event, value: unknown) => {
    const request = controlRequest(value)
    const ticketId = (value as { ticketId?: unknown } | null)?.ticketId
    if (!request || typeof ticketId !== 'string' || ticketId.length === 0) {
      return { ok: false, message: 'Invalid start request.' }
    }
    return orchestrationStartNow({ key: request, nodeId: request.nodeId, ticketId })
  })
  ipcMain.handle(ORCHESTRATOR_CHANNELS.resolveQuestion, async (_event, value: unknown) => {
    const request = controlRequest(value)
    const { questionId, note } = (value ?? {}) as { questionId?: unknown; note?: unknown }
    if (!request || typeof questionId !== 'string' || questionId.length === 0) return null
    const trimmed = typeof note === 'string' && note.trim() !== '' ? note.trim() : undefined
    const record = await orchestrationController.resolveQuestion(request, request.nodeId, questionId, trimmed)
    return record ? orchestrationControlState(record) : null
  })
  ipcMain.on(ORCHESTRATOR_CHANNELS.ticketSessionResult, (_event, requestId: unknown, result: unknown) => {
    if (typeof requestId === 'string' && isTicketSessionCanvasResult(result)) ticketSessions.complete(requestId, result)
  })
  ipcMain.on(ORCHESTRATOR_CHANNELS.ticketSessionProgress, (_event, requestId: unknown, progress: unknown) => {
    if (typeof requestId === 'string' && isTicketSessionProgress(progress)) ticketSessions.progress(requestId, progress)
  })
  const runSetupCommand = createSetupCommandRunner({ shell: terminalShell })
  const ticketCleanup = createWindowRequests<TicketCleanupRequest, TicketCleanupResult>({
    channel: ORCHESTRATOR_CHANNELS.cleanupTicket,
    messages: {
      noWindow: 'Open the desktop to clean up ticket worktrees.',
      windowGone: 'The desktop closed during ticket cleanup.',
      timeout: 'The desktop did not finish ticket cleanup; retry cleanup to reconcile it.'
    },
    refuse: (message) => ({ ok: false, message }),
    timeoutMs: 10_000
  })
  ipcMain.on(ORCHESTRATOR_CHANNELS.cleanupTicketResult, (_event, requestId: unknown, result: unknown) => {
    if (typeof requestId !== 'string' || !result || typeof result !== 'object') return
    const reply = result as Record<string, unknown>
    if (reply.ok === true) ticketCleanup.complete(requestId, { ok: true })
    else if (reply.ok === false && typeof reply.message === 'string') {
      ticketCleanup.complete(requestId, { ok: false, message: reply.message })
    }
  })
  const orchestrationCleanup = createOrchestrationCleanup({
    runGit: runGitWithExecFile,
    worktrees,
    containment,
    canvas: async (request) => {
      const snapshot = agentEvents.snapshot(request.session.nodeId)
      if (
        request.phase === 'retire' &&
        snapshot &&
        (snapshot.approval || snapshot.decisionRequests.length > 0 || !['ready', 'exited'].includes(snapshot.status))
      ) {
        return { ok: false, message: 'The ticket session is busy or waiting for an answer.' }
      }
      const result = await ticketCleanup.request(request)
      if (result.ok && request.phase === 'retire') agentManager.kill(request.session.nodeId)
      return result
    },
    liveSessions: () => agentManager.liveSessions(),
    releaseFolder: releaseWorktreeFolder,
    // A killed agent's shells and installs can keep their cwd in the folder for minutes.
    folderRetry: { schedule: (retry, ms) => void setTimeout(() => void retry(), ms) },
    log: mainLog('orchestration cleanup')
  })
  const ticketSpawner: TicketSpawner = createTicketSpawner({
    worktrees,
    runGit: runGitWithExecFile,
    installGuard: (path) => installPushGuard(path, runGitWithExecFile),
    scratchDirectory: (projectPath) => ensureScratchDirectory(projectPath, runGitWithExecFile),
    project: async (projectPath) => {
      const project = (await workspace.load()).state?.projects.find(
        (candidate) => pathIdentity(candidate.path) === pathIdentity(projectPath)
      )
      return project && { id: project.id, setupCommand: project.setupCommand }
    },
    runSetup: runSetupCommand,
    canvas: {
      startTicketSession: (request, observer) => ticketSessions.request(request, observer),
      cancelTicketSession: (nodeId) => ticketSessions.cancel(nodeId)
    },
    session: (nodeId) => {
      const snapshot = agentEvents.snapshot(nodeId)
      return snapshot
        ? {
            model: snapshot.models?.currentModelId,
            effort: snapshot.efforts?.currentEffortId
          }
        : undefined
    },
    offeredModels: (provider) => (modelCatalogue.read()[provider] ?? []).map((model) => model.id),
    offeredEfforts: (provider, modelId) => effortCatalogue.efforts(provider, modelId),
    // The same registration a renderer-created worktree gets (`registerWorktreeIpc`), so the ticket
    // session's first launch is not refused as outside the workspace before the snapshot names it.
    onWorktreeCreated: (path) => createdWorktreeRoots.add(containment.comparable(resolve(path)))
  })
  // Every recording lands here - the composer's over IPC, a phone's over `/api/transcribe` - and
  // main decodes it with one whisper-server child, loaded lazily: a 1.6 GB model is not paid for
  // by a desktop nobody dictates to.
  const voiceTranscriber = createVoiceTranscriber({
    loadEngine: async (signal) => {
      await voiceModel.ensure()
      const paths = voiceModel.paths()
      if (!paths) throw new Error(VOICE_MODEL_MISSING_MESSAGE)
      // The signal is what reaches the child when the load is given up on or Toucan quits.
      return loadWhisperEngine({ ...paths, log: mainLog('speech engine'), signal })
    }
  })
  registerVoiceModelIpc(ipcMain, voiceModel, voiceTranscriber)
  const stopDictationCleanup = registerDictationCleanupIpc(ipcMain, createDictationCleaner())
  // One usage cache for both surfaces. The desktop header polls it over IPC and the phone reads it
  // over `/api/usage`, so two clients asking about the same account still cost one provider read
  // per TTL rather than one per client - which is the whole reason this sits in main at all.
  providerUsage = createProviderUsage({
    readers: {
      claude: createClaudeUsageReader({
        cwd: app.getPath('home'),
        log: mainLog('claude usage')
      }),
      codex: createCodexRateLimitReader({
        homeDirectory: app.getPath('home'),
        environment: process.env,
        command: await commands.find('codex'),
        appPath: app.getAppPath(),
        appVersion: app.getVersion(),
        log: mainLog('codex usage')
      })
    },
    ttlMs: PROVIDER_USAGE_TTL_MS
  })
  // Self-updating from the public releases repo. Constructed before the window so the header is
  // subscribed to the very first check, and started after it so a slow feed never delays the UI.
  const appUpdater = createAppUpdater({
    updater: autoUpdater,
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    environment: process.env,
    log: mainLog('update')
  })
  // What closing or restarting would cost right now; the desktop's guard and the phone's restart
  // both read it, so the two warnings name the same sessions.
  const quitActivity = async (): Promise<QuitActivity> => {
    const labels = new Map<string, string>()
    try {
      for (const node of (await workspace.load()).state?.nodes ?? []) labels.set(node.id, node.label)
    } catch {
      // Names are a courtesy; the warning stands without them.
    }
    return collectQuitActivity(agentManager.backgroundWork(), agentManager.workingSessions(), (id) => labels.get(id))
  }
  // Closing the window, quitting, and restarting into an update all end every hosted session, so
  // all three ask the same guard whether that costs background tasks or a turn in flight first.
  const quitGuard = createQuitGuard({
    activity: quitActivity,
    ask: async (warning) => {
      const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        title: warning.title,
        message: warning.message,
        detail: warning.detail,
        buttons: [warning.proceedLabel, 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      }
      const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
      return result.response === 0
    }
  })
  const conversationHistory = createConversationHistory({
    homeDirectory: app.getPath('home'),
    environment: process.env,
    titles: conversationTitles,
    lineage: conversationLineage,
    orchestrators: orchestratorConversations
  })
  // "Toucan needs you" on a paired phone (#2). Opt-in per phone, and only while the listener is up.
  // Someone actively at the desktop (a Toucan window focused and input within the last minute) is
  // not paged: the canvas's own attention badges already reach them.
  // Every `remote.*` below runs from a timer or a request, never during construction: `remote` is
  // declared after this, and reading it synchronously here would throw.
  const pushLog = mainLog('phone notifications')
  const pushNotifications = createPushNotifications({
    store: createPushStore({
      path: join(app.getPath('userData'), 'push-notifications.json'),
      vault: createSafeStorageVault(safeStorage, pushLog),
      log: pushLog
    }),
    workspace: () => remote.workspace(),
    orchestration: () => remote.orchestration,
    listening: () => remote.state().listening,
    attended: () => BrowserWindow.getFocusedWindow() !== null && powerMonitor.getSystemIdleTime() < 60,
    log: pushLog
  })
  agentEvents.observe((id, event) => pushNotifications.observe(id, event))
  notifyOrchestrationChanged = () => pushNotifications.orchestrationChanged()
  const remote = createRemoteAccessServer({
    push: pushNotifications,
    history: createRemoteHistory({
      history: conversationHistory,
      workspace: async () => (await workspace.load()).state,
      restore: (request) => canvasRequests.openHistory(request)
    }),
    store: createRemoteAccessStore({
      path: join(app.getPath('userData'), 'remote-access.json'),
      // The one place Electron's keyring is named; everything below this takes a vault. A host
      // without one (a Linux desktop with no keyring) keeps the token in the clear rather than
      // refusing to have a token, and says so in the log.
      vault: createSafeStorageVault(safeStorage, mainLog('remote access')),
      log: mainLog('remote access')
    }),
    // The mobile client is built beside the main and renderer bundles, so the same path resolves
    // in `electron-vite dev` and inside a packaged build.
    clientRoot: join(app.getAppPath(), 'out', 'mobile'),
    // Live chats are read straight off the session broker: the phone is just another subscriber
    // to the same fan-out the desktop renderer receives.
    chats: agentEvents,
    // What a paired phone may drive. `startPrompt` rather than `prompt` on purpose: the phone
    // needs to know its message was delivered, which is decided immediately, not when the turn it
    // started finally ends. And it is the non-steering path; the remote server queues a mid-turn phone message
    // itself and calls this once the turn ends, so nothing is injected into a turn under way.
    // Answering is the reason the phone is useful at all: without it a remote chat stalls at the
    // first permission request. Both answer paths are the *same* manager operations the desktop's
    // own cards call, so the pending-request map decides a race between the two devices.
    sessions: {
      prompt: (id, text) => agentManager.startPrompt(id, text),
      approve: (id, approvalId, optionId) => agentManager.resolveApproval(id, approvalId, optionId),
      answerDecision: (id, decisionId, content) => agentManager.resolveElicitation(id, decisionId, content),
      // The same operation the desktop's own model picker calls, so both surfaces change one
      // selection and both learn about it from the session's `models` event.
      setModel: (id, modelId) => agentManager.setModel(id, modelId)
    },
    authentication: {
      state: (id) => agentManager.authenticationState(id),
      start: (id, methodId) => agentManager.startAuthentication(id, methodId),
      cancel: (id, attemptId) => agentManager.cancelAuthentication(id, attemptId),
      submit: (id, attemptId, code) => agentManager.submitAuthenticationCode(id, attemptId, code)
    },
    spawn: (request) => canvasRequests.spawn(request),
    // The desktop's own orchestration controller, reached by node id like its IPC handlers are, so
    // Continue (+20) from a phone is the very operation the canvas button runs.
    orchestration: {
      checkpoint: async (chatId) => {
        const session = await orchestrationSessionForNode(chatId)
        if (!session || session.ticketNodeId !== undefined) return undefined
        const record = await orchestrationController.state(session.key, chatId)
        return record ? orchestrationControlState(record).spawnCheckpoint : undefined
      },
      continueSpawns: async (chatId) => {
        const session = await orchestrationSessionForNode(chatId)
        if (!session || session.ticketNodeId !== undefined)
          return { ok: false, message: 'That chat is not an orchestrator.' }
        const record = await orchestrationController.continueSpawns(session.key, chatId)
        return record ? { ok: true } : { ok: false, message: 'Toucan could not continue that orchestration.' }
      },
      openQuestions: async (chatId) => {
        const session = await orchestrationSessionForNode(chatId)
        if (!session || session.ticketNodeId !== undefined) return undefined
        const record = await orchestrationController.state(session.key, chatId)
        return record ? orchestrationControlState(record).openQuestions : undefined
      },
      resolveQuestion: async (chatId, questionId, note) => {
        const session = await orchestrationSessionForNode(chatId)
        if (!session || session.ticketNodeId !== undefined)
          return { ok: false, message: 'That chat is not an orchestrator.' }
        const record = await orchestrationController.resolveQuestion(session.key, chatId, questionId, note)
        if (!record) return { ok: false, message: 'Toucan could not resolve that question.' }
        return record.openQuestions?.some((question) => question.id === questionId)
          ? { ok: true }
          : { ok: false, message: 'That question is not in this orchestration.' }
      }
    },
    // Reading a chat on the phone has to retire its badge everywhere, and the attention records
    // behind that badge are the canvas's - so this is a request to the window, like spawning, and
    // not something main applies on its own.
    read: (chatId) => canvasRequests.markRead(chatId),
    // Closing is the canvas's remove path too, so a phone's close is the same as Delete on the node.
    close: (chatId) => canvasRequests.close(chatId),
    // The header chip's updater, unchanged. Only the restart differs: the phone has already shown its
    // reader the guard's warning and had it confirmed, so the exit is cleared rather than asked again
    // in a desktop modal nobody may be looking at.
    appUpdate: {
      snapshot: () => appUpdater.snapshot(),
      check: () => appUpdater.check(),
      restartWarning: async () => describeQuitRisk(await quitActivity(), 'update'),
      restart: () => {
        quitGuard.allowExit()
        if (!appUpdater.quitAndInstall()) quitGuard.reset()
      }
    },
    // Read per request: a provider that advertises a new model is offered the moment a session has
    // seen it, without the listener knowing anything happened.
    models: () => modelCatalogue.read(),
    // Read without `force`, which is the whole rate story of this route. It does not mean no
    // provider CLI ever runs for a phone - an expired cache starts a real read, and a desktop
    // nobody is sitting at has nothing else keeping it warm - it means the *rate* is
    // `PROVIDER_USAGE_TTL_MS` and is the host's to set. A paired client cannot raise it by asking
    // more often, which is the property a network surface needs.
    usage: () => providerUsage.read(),
    transcriber: voiceTranscriber,
    // A tapped image link reads through the same containment rule as a file node, so a phone can
    // see exactly the files the desktop's own canvas could open, and no others.
    files: createRemoteFileReader({ contains: containment.contains })
  })
  // Off unless the user turned it on and the setting survived a restart; `start` only ever binds
  // what the stored settings already asked for.
  await remote.start()

  registerTerminalIpc(ipcMain, manager, scrollback, liveness, containment)
  registerAgentIpc(ipcMain, agentManager, containment)
  registerTerminalContextIpc(ipcMain, terminalContextEdges)
  registerConversationIpc(ipcMain, conversationHistory, conversationTitles, conversationLineage, containment)
  registerTicketIpc(ipcMain, {
    containment,
    library: ticketLibrary,
    changes: ticketChanges,
    skill: ticketSkill,
    reveal: (path) => shell.showItemInFolder(normalize(path)),
    isGitRepository: (projectPath) => worktrees.isRepository(projectPath)
  })
  registerGithubIssuesIpc(
    ipcMain,
    createGithubIssueReader({ resolveCommand: (command) => commands.find(command), statusLabelsFor: githubLabelsFor }),
    containment
  )
  registerWorktreeIpc(ipcMain, worktrees, containment, createdWorktreeRoots)
  registerFileViewIpc(ipcMain, fileView)
  registerWorkspaceFileIpc(ipcMain, createWorkspaceFileIndex(), containment)
  registerUsageIpc(providerUsage)
  registerProjectIpc(ipcMain, {
    containment,
    // A saved canvas is how main learns a chat node was closed: an ask still waiting on it is
    // answered "target closed" (#2).
    workspace: {
      // A chat saved without the role its conversation has - the History reopen of Tucaen/toucan#1 -
      // gets it back before the canvas restores it, so it relaunches as the orchestrator it is.
      load: async () => withOrchestratorRoles(await workspace.load(), orchestratorConversations),
      save: async (state) => {
        const result = await workspace.save(state)
        if (result.ok) sessionMessenger.nodesChanged(chatNodeIds(state))
        return result
      }
    },
    pickProjectDirectory: (sender) => pickPath(sender, { title: 'Add project folder', properties: ['openDirectory'] }),
    openExternal: (url) => shell.openExternal(url),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    openLocalFile,
    // Saving an image out of the transcript answers to the user's own pick, not to the workspace
    // roots: the bytes are already in the renderer's hands, and where a copy of them may be put
    // is exactly what the save dialog is for.
    saveImage: createImageArtifactSaver({
      showSaveDialog: async (sender, defaultName) => {
        const owner = BrowserWindow.fromWebContents(sender as Electron.WebContents)
        const options: Electron.SaveDialogOptions = { title: 'Save image', defaultPath: defaultName }
        const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
        return result.canceled || !result.filePath ? null : result.filePath
      },
      writeFile: (path, bytes) => writeFile(path, bytes)
    }),
    // Upload-and-copy semantics and their reasoning live in `shared/project-avatar.ts`; this is
    // only the Electron wiring. The filter offers exactly what nativeImage decodes (PNG and JPEG)
    // so the picker never advertises a format the decoder would refuse.
    avatars: createProjectAvatarStore({
      directory: join(app.getPath('userData'), 'project-avatars'),
      pickImageFile: (sender) =>
        pickPath(sender, {
          title: 'Choose avatar image',
          properties: ['openFile'],
          filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }]
        }),
      decodeImage: (path) => {
        const image = nativeImage.createFromPath(path)
        if (image.isEmpty()) return Promise.resolve(null)
        const { width, height } = image.getSize()
        return Promise.resolve({
          width,
          height,
          toPng: (rect, edge) => image.crop(rect).resize({ width: edge, height: edge, quality: 'best' }).toPNG()
        })
      }
    })
  })
  registerRemoteIpc(ipcMain, remote, canvasRequests, pushNotifications)
  registerAppUpdateIpc(ipcMain, appUpdater, () => quitGuard.confirm('update'))
  const guardWindowClose = (window: BrowserWindow): void => {
    window.on('close', (event) => {
      if (quitGuard.cleared()) return
      event.preventDefault()
      void quitGuard.confirm('quit').then((proceed) => {
        if (proceed && !window.isDestroyed()) window.close()
      })
    })
    // A logoff or restart is not the user's to veto from a dialog: holding it would only stall the OS.
    window.on('session-end', () => quitGuard.allowExit())
  }
  powerMonitor.on('shutdown', () => quitGuard.allowExit())
  createWindow(
    manager,
    agentManager,
    ticketChanges,
    fileView,
    remote,
    canvasRequests,
    ticketSessions,
    ticketCleanup,
    appUpdater,
    voiceModel,
    guardWindowClose
  )
  void appUpdater.check()
  // Old files of finished sessions are cleared from the projects' scratch folders in a worker thread.
  // Installed builds only: a development build shares the user's data folder, and code still being
  // worked on must not delete files that no git history holds.
  const claudeHomes = [claudeConfigRoot(app.getPath('home')), join(app.getPath('home'), '.claude')]
  const codexHomes = [codexHome, join(app.getPath('home'), '.codex')]
  const stopScratchCleanup = app.isPackaged
    ? scheduleScratchCleanup({
        createThread: (task) => createScratchCleanupThread({ workerData: task }),
        sources: {
          transcripts: [
            { provider: 'claude', directories: claudeHomes.map((home) => join(home, 'projects')) },
            {
              provider: 'codex',
              directories: codexHomes.flatMap((home) => [join(home, 'sessions'), join(home, 'archived_sessions')])
            }
          ],
          recordsDirectory: join(app.getPath('userData'), 'orchestrations'),
          outcomesDirectory: sessionOutcomesDirectory,
          files: [
            join(app.getPath('userData'), 'prototype-workspace.json'),
            join(app.getPath('userData'), 'session-messages.json')
          ]
        },
        workspace: async () => (await workspace.load()).state,
        liveSessions: () => agentManager.liveSessions(),
        log: mainLog('scratch cleanup')
      })
    : (): void => undefined

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      // A window closed on macOS took its sessions with it; the new one starts uncleared.
      quitGuard.reset()
      createWindow(
        manager,
        agentManager,
        ticketChanges,
        fileView,
        remote,
        canvasRequests,
        ticketSessions,
        ticketCleanup,
        appUpdater,
        voiceModel,
        guardWindowClose
      )
    }
  })
  app.on('before-quit', (event) => {
    if (!quitGuard.cleared()) {
      event.preventDefault()
      void quitGuard.confirm('quit').then((proceed) => {
        if (proceed) app.quit()
      })
      return
    }
    stopScratchCleanup()
    manager.killAll()
    agentManager.killAll()
    void orchestratorEndpoint.close()
    void messagingEndpoint.close()
    ticketChanges.shutdown()
    fileView.shutdown()
    pushNotifications.dispose()
    void remote.shutdown()
    voiceTranscriber.shutdown()
    stopDictationCleanup()
  })
})

app.on('window-all-closed', () => app.quit())
