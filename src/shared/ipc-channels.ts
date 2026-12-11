/**
 * The single home of every IPC channel name crossing the privilege seam. Main registers on these,
 * preload invokes/sends/subscribes on them, and nothing else may spell a channel out: a typo is a
 * type error at the one definition instead of a silent runtime no-op on one side of the seam.
 * Grouped per capability, mirroring the `*Api` contract each group carries.
 */

export const ADAPTER_CHANNELS = {
  state: 'adapters:state',
  check: 'adapters:check',
  select: 'adapters:select',
  changed: 'adapters:changed'
} as const

export const PROJECT_CHANNELS = {
  pick: 'project:pick',
  avatarChoose: 'project:avatar-choose',
  avatarRead: 'project:avatar-read',
  avatarRemove: 'project:avatar-remove'
} as const

export const SHELL_CHANNELS = {
  openExternal: 'shell:open-external',
  showItemInFolder: 'shell:show-item-in-folder',
  openLocalFile: 'shell:open-local-file',
  saveImage: 'shell:save-image'
} as const

export const WORKSPACE_CHANNELS = {
  load: 'workspace:load',
  save: 'workspace:save',
  fileIndex: 'workspace:file-index'
} as const

export const TERMINAL_CHANNELS = {
  create: 'terminal:create',
  write: 'terminal:write',
  resize: 'terminal:resize',
  kill: 'terminal:kill',
  scrollback: 'terminal:scrollback',
  scrollbackRemove: 'terminal:scrollback-remove',
  data: 'terminal:data',
  exit: 'terminal:exit'
} as const

export const AGENT_CHANNELS = {
  create: 'agent:create',
  prompt: 'agent:prompt',
  steerWhenBusy: 'agent:steer-when-busy',
  setMode: 'agent:set-mode',
  setModel: 'agent:set-model',
  setEffort: 'agent:set-effort',
  authenticate: 'agent:authenticate',
  submitAuthCode: 'agent:submit-auth-code',
  openAuthLink: 'agent:open-auth-link',
  approval: 'agent:approval',
  elicitation: 'agent:elicitation',
  cancel: 'agent:cancel',
  kill: 'agent:kill',
  event: 'agent:event'
} as const

export const TERMINAL_CONTEXT_CHANNELS = {
  /** Full-set replace of the canvas's terminal-context edges; see `shared/terminal-context.ts`. */
  replaceEdges: 'terminal-context:replace-edges'
} as const

export const USAGE_CHANNELS = {
  rateLimits: 'usage:rate-limits'
} as const

export const WORKTREE_CHANNELS = {
  create: 'worktree:create',
  status: 'worktree:status',
  remove: 'worktree:remove',
  discover: 'worktree:discover',
  diff: 'worktree:diff',
  diffFile: 'worktree:diff-file',
  currentBranch: 'worktree:current-branch',
  listBranches: 'worktree:list-branches',
  checkoutBranch: 'worktree:checkout-branch'
} as const

export const CONVERSATION_CHANNELS = {
  list: 'conversation:list',
  exists: 'conversation:exists',
  setTitle: 'conversation:set-title',
  setForkedFrom: 'conversation:set-forked-from'
} as const

export const REMOTE_CHANNELS = {
  state: 'remote:state',
  applySettings: 'remote:apply-settings',
  regenerateToken: 'remote:regenerate-token',
  publishWorkspace: 'remote:publish-workspace',
  stateChanged: 'remote:state-changed',
  /** Main asks the renderer to spawn on this; the renderer answers on `spawnChatResult`. */
  spawnChat: 'remote:spawn-chat',
  spawnChatResult: 'remote:spawn-chat-result',
  openHistory: 'remote:open-history',
  openHistoryResult: 'remote:open-history-result',
  /**
   * A phone reached a chat's content. One way only: the canvas applies its own read and republishes
   * the projection, which is the answer the phone is already polling for.
   */
  markChatRead: 'remote:mark-chat-read',
  /** Main asks the renderer to close a chat node on this; the renderer answers on `closeChatResult`. */
  closeChat: 'remote:close-chat',
  closeChatResult: 'remote:close-chat-result',
  /** The settings dialog's "Send test notification" (#2); answers with how many phones it reached. */
  sendTestNotification: 'remote:send-test-notification',
  /** Turns phone notifications off for every subscribed phone. */
  clearNotifications: 'remote:clear-notifications'
} as const

export const ORCHESTRATOR_CHANNELS = {
  cleanupTicket: 'orchestrator:cleanup-ticket',
  cleanupTicketResult: 'orchestrator:cleanup-ticket-result',
  /** Main asks the renderer to put a ticket session on the canvas; the answer comes on `ticketSessionResult`. */
  startTicketSession: 'orchestrator:start-ticket-session',
  ticketSessionResult: 'orchestrator:ticket-session-result',
  /** The renderer put the session's node on the canvas, before it is up: `(requestId, progress)` (#1). */
  ticketSessionProgress: 'orchestrator:ticket-session-progress',
  /** Toucan treats a ticket session's start as failed; the renderer closes the node, which stops its session. */
  cancelTicketSession: 'orchestrator:cancel-ticket-session',
  /** Whether Jev can route an orchestration, asked by an orchestrator node before its task is sent (#36). */
  jevReachability: 'orchestrator:jev-reachability',
  state: 'orchestrator:state',
  resume: 'orchestrator:resume',
  stop: 'orchestrator:stop',
  /** The orchestrator node's Continue (+20) at a spawn checkpoint. */
  continueSpawns: 'orchestrator:continue-spawns',
  /** The orchestrator node's Start now: a one-shot force grant for one ticket. */
  forceStart: 'orchestrator:force-start',
  /** The human resolved a pinned question (#2); main wakes the orchestrator. */
  resolveQuestion: 'orchestrator:resolve-question',
  changed: 'orchestrator:changed'
} as const

/** The orchestration settings panel (#39): the configuration files, a save, and their changes on disk. */
export const ORCHESTRATION_SETTINGS_CHANNELS = {
  state: 'orchestration-settings:state',
  save: 'orchestration-settings:save',
  changed: 'orchestration-settings:changed'
} as const

/** The command guard settings (ticket 03): the user's preferences and a save that validates the patterns. */
export const COMMAND_GUARD_SETTINGS_CHANNELS = {
  state: 'command-guard-settings:state',
  save: 'command-guard-settings:save'
} as const

/** The plugin registry (#55): plugins, their per-project enablement, and what each contributes. */
export const PLUGIN_CHANNELS = {
  list: 'plugins:list',
  pick: 'plugins:pick',
  add: 'plugins:add',
  remove: 'plugins:remove',
  enable: 'plugins:enable',
  disable: 'plugins:disable',
  contributions: 'plugins:contributions'
} as const

export const TICKET_CHANNELS = {
  list: 'tickets:list',
  setStatus: 'tickets:set-status',
  remove: 'tickets:remove',
  isGitRepository: 'tickets:is-git-repository',
  reveal: 'tickets:reveal',
  changed: 'tickets:changed',
  skillState: 'tickets:skill-state',
  writeSkill: 'tickets:write-skill',
  revealSkill: 'tickets:reveal-skill'
} as const

/** Sibling-session messaging (#2): open messages on request, every change pushed as it happens. */
export const SESSION_MESSAGING_CHANNELS = {
  open: 'session-messaging:open',
  event: 'session-messaging:event'
} as const

export const GITHUB_ISSUES_CHANNELS = {
  availability: 'github-issues:availability',
  list: 'github-issues:list'
} as const

export const FILE_VIEW_CHANNELS = {
  read: 'file-view:read',
  write: 'file-view:write',
  watch: 'file-view:watch',
  unwatch: 'file-view:unwatch',
  changed: 'file-view:changed'
} as const

export const APP_UPDATE_CHANNELS = {
  state: 'app-update:state',
  check: 'app-update:check',
  restart: 'app-update:restart',
  changed: 'app-update:changed'
} as const

export const VOICE_MODEL_CHANNELS = {
  state: 'voice-model:state',
  ensure: 'voice-model:ensure',
  transcribe: 'voice-model:transcribe',
  changed: 'voice-model:changed'
} as const

export const DICTATION_CLEANUP_CHANNELS = {
  clean: 'dictation-cleanup:clean',
  cancel: 'dictation-cleanup:cancel'
} as const
