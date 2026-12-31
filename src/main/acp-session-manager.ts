import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { shell } from 'electron'
import {
  client,
  methods,
  ndJsonStream,
  type AuthMethod,
  type AvailableCommand,
  type ClientConnection,
  type ClientContext,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type McpServer,
  type RequestPermissionResponse,
  type SessionConfigOption
} from '@agentclientprotocol/sdk'
import type {
  AgentAuthMethod,
  AgentCommand,
  AgentCreateRequest,
  AgentCreateResult,
  AgentDecisionQuestion,
  AgentDecisionResponseContent,
  AgentEffortState,
  AgentEvent,
  AgentEventEnvelope,
  AgentModeState,
  AgentMessagePresentation,
  AgentModelState,
  AgentPermissionOption,
  AgentPromptBlock,
  AgentPromptTextBlock,
  AgentPromptContent,
  AgentPromptResult
} from '../shared/agent'
import { MODEL_CHANGE_WHILE_BUSY, type AgentModel } from '../shared/agent'
import type { AgentProvider } from '../shared/agent-provider'
import {
  activityFromUpdate,
  imageContentFrom,
  isFileWritingToolKind,
  type AgentFileWrite
} from '../shared/agent-activity'
import { agentPermissionTitle } from '../shared/agent-permission'
import { effortSelectorFromConfigOptions } from '../shared/agent-effort'
import { modelSelectorFromConfigOptions } from '../shared/agent-models'
import { withCodexSessionConfig } from '../shared/codex-config'
import { pathIdentity } from '../shared/paths'
import { openApprovals } from '../shared/agent-transcript'
import {
  PROJECT_DIRECTORY_ENV,
  expandEnvironmentReferences,
  pluginInstruction,
  type CodexMcpServer
} from '../shared/plugins'
import { PROJECT_SKILLS_DIRECTORY } from '../shared/project-skills'
import {
  CHAT_KEEP_FILES_RULE,
  ORCHESTRATE_CLI_PATH,
  ORCHESTRATE_SKILL_PATH,
  ORCHESTRATOR_ROLE,
  ORCHESTRATOR_TOKEN_ENV,
  ORCHESTRATOR_URL_ENV,
  orchestratorInstruction
} from '../shared/orchestration'
import { SESSION_RECORDS_CLI_PATH, sessionOutcomeIndexInstruction } from '../shared/session-outcome'
import {
  MESSAGING_TOKEN_ENV,
  MESSAGING_URL_ENV,
  SESSION_MESSAGING_CLI_PATH,
  SESSION_MESSAGING_SKILL_DIRECTORY,
  sessionMessagingInstruction
} from '../shared/session-messaging'
import {
  appliedClaudeDelegation,
  appliedCodexDelegation,
  claudeDelegationSessionMeta,
  withCodexDelegationEnvironment,
  type AgentRoutineDelegation,
  type ClaudeDelegationSessionMeta,
  type RoutineDelegationRequest
} from '../shared/routine-delegation'
import { createAgentEventBroker, type AgentEventBroker } from './agent-event-broker'
import { buildAgentProcessLaunch, spawnAgentProcess, type AgentProcessLaunch } from './agent-process'
import { createProviderAuthentication, type ProviderAuthentication } from './provider-authentication'
import type { ProviderAuthenticationState } from '../shared/provider-authentication'
import { readCachedCodexModels } from './codex-model-cache'
import {
  codexCommandGuardEnvironment,
  commandGuardFiles,
  commandGuardSettings,
  resolveBundledCodex,
  type CommandGuardFiles,
  type CommandGuardSettings
} from './command-guard'
import { createPromptWakeGate, type PromptWakeGate } from './prompt-wake-gate'
import {
  endOwnedProcesses,
  killProcessTree,
  killProcessTreesNow,
  newProcessOwner,
  PROCESS_OWNER_ENV,
  type KillableProcess,
  type OwnedProcessesEnd
} from './process-tree'
import type { TerminalContextMcp } from './terminal-context-mcp'
import type { OrchestratorEndpoint, OrchestratorGrant } from './orchestrator-endpoint'
import type { ScratchDirectoryResult } from './scratch-directory'
import type { MessagingEndpoint, MessagingGrant } from './messaging-endpoint'
import type { SessionOutcomeIndexer, SessionOutcomeWatch } from './session-outcome-indexer'
import type { PluginRegistry, SessionPlugin } from './plugin-registry'
import { AGENT_CHANNELS } from '../shared/ipc-channels'
import { openWebUrl } from './open-web-url'
import type { WebContentsOwner } from './web-contents-owner'

interface PendingApproval {
  optionIds: Set<string>
  resolve(response: RequestPermissionResponse): void
}

interface PendingElicitation {
  resolve(response: CreateElicitationResponse): void
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function enumOptions(schema: Record<string, unknown>): Array<{ value: string; label: string; description?: string }> {
  const choices = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.enum)
        ? (schema.enum as unknown[]).map((value) => ({ const: value }))
        : []
  return choices.flatMap((choice) => {
    const item = record(choice)
    if (!item) return []
    const value = item.const
    if (typeof value !== 'string') return []
    return [
      {
        value,
        label: typeof item.title === 'string' ? item.title : value,
        ...(typeof item.description === 'string' ? { description: item.description } : {})
      }
    ]
  })
}

/** Suffixes that pair a free-text field with the question it belongs to when no marker says so. */
const CUSTOM_ANSWER_SUFFIXES = ['__other', '_custom']

/**
 * The question a free-text "Other" or note field belongs to, or null when the field is a question
 * of its own. Each adapter marks the pairing its own way: claude-agent-acp keys it
 * `question_<n>_custom` (and marks it only for JetBrains AIR), codex-acp marks it as a `user_note`.
 */
function customAnswerQuestionId(
  id: string,
  property: Record<string, unknown> | null,
  properties: Record<string, unknown>
): string | null {
  const meta = record(property?._meta)
  const air = record(record(record(meta?.jetbrains)?.air)?.customAnswer)
  const legacy = record(meta?._askUserQuestionCustomAnswer)
  for (const marker of [legacy, air]) {
    if (marker?.isCustomAnswer === true && typeof marker.questionId === 'string') return marker.questionId
  }
  const codex = record(meta?.codex)
  if (codex?.role === 'user_note' && typeof codex.questionId === 'string') return codex.questionId
  const suffix = CUSTOM_ANSWER_SUFFIXES.find((candidate) => id.endsWith(candidate))
  const questionId = suffix ? id.slice(0, -suffix.length) : null
  return questionId && record(properties[questionId]) ? questionId : null
}

/** The paired free-text field, with the adapter's own explanation of what typing into it means. */
function customAnswerSlot(
  customAnswerId: string | undefined,
  properties: Record<string, unknown>
): Pick<AgentDecisionQuestion, 'customAnswerId' | 'customAnswerHint'> {
  if (!customAnswerId) return {}
  const hint = record(properties[customAnswerId])?.description
  return { customAnswerId, ...(typeof hint === 'string' ? { customAnswerHint: hint } : {}) }
}

/** @internal exported for tests */
export function decisionQuestions(request: CreateElicitationRequest): AgentDecisionQuestion[] {
  if (request.mode !== 'form' || !('requestedSchema' in request)) return []
  const schema = record(request.requestedSchema)
  const properties = record(schema?.properties) ?? {}
  const required = new Set(
    Array.isArray(schema?.required)
      ? (schema.required as unknown[]).filter((id): id is string => typeof id === 'string')
      : []
  )
  const customFor = new Map<string, string>()
  for (const [id, value] of Object.entries(properties)) {
    const questionId = customAnswerQuestionId(id, record(value), properties)
    if (questionId) customFor.set(questionId, id)
  }
  return Object.entries(properties).flatMap(([id, value]) => {
    const property = record(value)
    if (!property || [...customFor.values()].includes(id)) return []
    const multiSelect = property.type === 'array'
    const optionSchema = multiSelect ? (record(property.items) ?? {}) : property
    const options = enumOptions(optionSchema)
    const input =
      options.length > 0
        ? 'select'
        : property.type === 'string'
          ? 'text'
          : property.type === 'number' || property.type === 'integer'
            ? 'number'
            : property.type === 'boolean'
              ? 'boolean'
              : null
    if (!input) return []
    return [
      {
        id,
        ...(typeof property.title === 'string' ? { title: property.title } : {}),
        question: typeof property.description === 'string' ? property.description : request.message,
        options,
        input,
        multiSelect,
        ...(required.has(id) ? { required: true } : {}),
        ...customAnswerSlot(customFor.get(id), properties)
      }
    ]
  })
}

/**
 * The per-session settings object Toucan hands claude-agent-acp in `_meta.claudeCode.options.settings`
 * (the SDK's programmatic layer: above the user's, project's and local files, below managed policy,
 * and never written to any of them). One bag, so the command guard's hooks and the keyword switch
 * are merged into it rather than one replacing the other.
 */
interface ClaudeSessionSettings extends Partial<CommandGuardSettings> {
  /** Claude Code's `workflowKeywordTriggerEnabled`: `false` makes the word `ultracode` plain text. */
  workflowKeywordTriggerEnabled?: boolean
}

interface SessionSkillsConfiguration {
  additionalDirectories?: string[]
  _meta?: {
    claudeCode?: {
      options: {
        plugins?: Array<{ type: 'local'; path: string }>
        agents?: ClaudeDelegationSessionMeta['claudeCode']['options']['agents']
        settings?: ClaudeSessionSettings
        disallowedTools?: string[]
      }
      emitRawSDKMessages?: typeof FORWARDED_SDK_MESSAGES
    }
    systemPrompt?: ClaudeDelegationSessionMeta['systemPrompt']
  }
}

/**
 * Resolves unpacked application skills so native provider processes can read packaged builds.
 * @internal exported for tests
 */
export function resolveToucanSkillsRoot(appPath: string, pathExists = existsSync): string | undefined {
  const roots = [appPath]
  if (appPath.endsWith('app.asar')) roots.unshift(join(dirname(appPath), 'app.asar.unpacked'))
  return roots.find((root) => pathExists(join(root, PROJECT_SKILLS_DIRECTORY, 'skills')))
}

/**
 * Toucan-owned skills are session-scoped and never installed into global agent configuration.
 * Codex uses an additional root for them; Claude receives each skill directory as a local plugin.
 */
export function sessionSkillsConfiguration(
  provider: AgentCreateRequest['provider'],
  cwd: string,
  toucanRoot?: string,
  pathExists = existsSync
): SessionSkillsConfiguration {
  if (provider === 'codex') {
    return toucanRoot && toucanRoot !== cwd ? { additionalDirectories: [toucanRoot] } : {}
  }
  const plugins = [...new Set([cwd, toucanRoot].filter((root): root is string => Boolean(root)))]
    .map((root) => join(root, PROJECT_SKILLS_DIRECTORY))
    .filter((path) => pathExists(join(path, 'skills')))
    .map((path) => ({ type: 'local' as const, path }))
  return plugins.length > 0 ? { _meta: { claudeCode: { options: { plugins } } } } : {}
}

/**
 * Layers the routine worker into a Claude session's `_meta`, beside the skills plugins. The SDK
 * options object is one bag, so a delegating session's `agents` and the skills' `plugins` travel
 * in the same `claudeCode.options`; the routing instruction goes through `withSessionInstruction`
 * like every other Toucan instruction, so layering this before or after another one gives the same
 * session either way - a caller cannot silently drop a sibling instruction by reordering.
 * @internal exported for tests
 */
export function withClaudeDelegation(
  configuration: SessionSkillsConfiguration,
  worker: RoutineDelegationRequest
): SessionSkillsConfiguration {
  const meta = claudeDelegationSessionMeta(worker)
  return withSessionInstruction(withClaudeCodeOptions(configuration, meta.claudeCode.options), meta.systemPrompt.append)
}

type ClaudeCodeOptions = NonNullable<NonNullable<SessionSkillsConfiguration['_meta']>['claudeCode']>['options']

/**
 * Layers options into a Claude session's `_meta.claudeCode.options`, keeping every one already
 * there: the SDK options are one bag the skills plugins, the routine worker, the command guard and
 * the orchestrator's tool limits all write into.
 */
function withClaudeCodeOptions(
  configuration: SessionSkillsConfiguration,
  options: ClaudeCodeOptions
): SessionSkillsConfiguration {
  return {
    ...configuration,
    _meta: {
      ...configuration._meta,
      claudeCode: {
        ...configuration._meta?.claudeCode,
        options: { ...configuration._meta?.claudeCode?.options, ...options }
      }
    }
  }
}

/**
 * Adds a request's own additional directories to the skills configuration, deduplicated and in order.
 * @internal exported for tests
 */
export function withAdditionalDirectories(
  configuration: SessionSkillsConfiguration,
  directories: readonly string[] | undefined
): SessionSkillsConfiguration {
  const merged = [...new Set([...(configuration.additionalDirectories ?? []), ...(directories ?? [])])]
  return merged.length > 0 ? { ...configuration, additionalDirectories: merged } : configuration
}

/**
 * Loads each enabled plugin (#55) into a Claude session as a local plugin, after the skills
 * plugins, and tells the session every plugin's root. Claude reads a plugin's skills, MCP servers
 * and hooks out of the folder itself; a folder already loaded as a skills plugin is not loaded twice.
 */
function withClaudePlugins(
  configuration: SessionSkillsConfiguration,
  plugins: readonly SessionPlugin[]
): SessionSkillsConfiguration {
  const instruction = pluginInstruction(plugins)
  if (!instruction) return configuration
  const loaded = configuration._meta?.claudeCode?.options.plugins ?? []
  const known = new Set(loaded.map((plugin) => pathIdentity(plugin.path)))
  const added = plugins
    .filter((plugin) => !known.has(pathIdentity(plugin.root)))
    .map((plugin) => ({ type: 'local' as const, path: plugin.root }))
  return withSessionInstruction(withClaudeCodeOptions(configuration, { plugins: [...loaded, ...added] }), instruction)
}

/**
 * The MCP servers a Codex session's plugins declare, as codex-acp takes them on `mcpServers` - which
 * it turns into that session's `mcp_servers.<name>` config - after the ones Toucan itself serves. Not
 * through `CODEX_CONFIG`: codex-acp replaces that table whenever a session also has `mcpServers` (the
 * terminal-context server), and Codex applies a dotted `mcp_servers.<name>` override beside a whole
 * table in no fixed order, dropping it in about half the runs (codex-acp 2.2.2, Codex 0.159.0).
 *
 * Every name is claimed once, Toucan's own servers first, because codex-acp keeps the last server of
 * a name. The `${VAR}` references Claude would expand are filled in from the adapter's environment,
 * the one Claude expands them in.
 */
function codexPluginMcpServers(
  plugins: readonly SessionPlugin[],
  toucanServers: readonly McpServer[],
  environment: NodeJS.ProcessEnv
): { servers: McpServer[]; notices: string[] } {
  const claimedBy = new Map(toucanServers.map((server) => [server.name, 'Toucan serves one']))
  const lookup = environmentLookup(environment)
  const servers: McpServer[] = []
  const notices: string[] = []
  for (const plugin of plugins) {
    for (const server of plugin.codex?.mcpServers ?? []) {
      const notice = (text: string): void =>
        void notices.push(`Plugin "${plugin.id}": MCP server "${server.name}" ${text}`)
      const claimant = claimedBy.get(server.name)
      if (claimant !== undefined) {
        notice(`was skipped for Codex: ${claimant} by that name.`)
        continue
      }
      claimedBy.set(server.name, `plugin "${plugin.id}" declares one`)
      const translated = codexMcpServer(server, lookup)
      const unset = [...new Set(translated.unset)].map((name) => `\${${name}}`)
      if (unset.length > 0) notice(`uses ${unset.join(', ')}, unset here, so Codex gets it as written.`)
      servers.push(translated.server)
    }
  }
  return { servers, notices }
}

function codexMcpServer(
  server: CodexMcpServer,
  lookup: (name: string) => string | undefined
): { server: McpServer; unset: string[] } {
  const unset: string[] = []
  const expand = (value: string): string => {
    const expanded = expandEnvironmentReferences(value, lookup)
    unset.push(...expanded.unset)
    return expanded.value
  }
  const pairs = (map: Record<string, string>): Array<{ name: string; value: string }> =>
    Object.entries(map).map(([name, value]) => ({ name, value: expand(value) }))
  const translated: McpServer =
    server.transport === 'stdio'
      ? { name: server.name, command: expand(server.command), args: server.args.map(expand), env: pairs(server.env) }
      : { type: 'http', name: server.name, url: expand(server.url), headers: pairs(server.headers) }
  return { server: translated, unset }
}

/** Environment names are case-insensitive on Windows, where `${Path}` must still find `PATH`. */
function environmentLookup(environment: NodeJS.ProcessEnv): (name: string) => string | undefined {
  if (process.platform !== 'win32') return (name) => environment[name]
  const folded = new Map(Object.entries(environment).map(([key, value]) => [key.toUpperCase(), value]))
  return (name) => environment[name] ?? folded.get(name.toUpperCase())
}

/**
 * Appends a Toucan-owned instruction to a Claude session's system prompt, after whatever is already
 * there. It is a `claude_code` preset append, so it is a system prompt rather than a transcript
 * message - the session is told the thing without a user message it might answer. Appending rather
 * than assigning is what lets the delegation policy and the outcome-index pointer travel together
 * on the one `_meta.systemPrompt` the protocol gives a session.
 *
 * Codex's counterpart is `developer_instructions` in `CODEX_CONFIG` (`shared/codex-config.ts`),
 * layered at adapter launch rather than here, because that is where its environment is built.
 * @internal exported for tests
 */
export function withSessionInstruction(
  configuration: SessionSkillsConfiguration,
  instruction: string
): SessionSkillsConfiguration {
  const existing = configuration._meta?.systemPrompt?.append
  return {
    ...configuration,
    _meta: {
      ...configuration._meta,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: [existing, instruction].filter(Boolean).join('\n\n')
      }
    }
  }
}

/**
 * The raw SDK messages a Claude session forwards as `_claude/sdkMessage`, which is the only way
 * Toucan learns that an *autonomous* cycle ended. claude-agent-acp settles `session/prompt` at the
 * user turn's own result, so when the agent then wakes on its own - a background task's
 * `<task-notification>`, chiefly - the work it does belongs to no `session/prompt` and the adapter
 * reports no boundary for it. Without one there is no `turn_complete`: the outcome record keeps
 * the earlier turn's result, the orchestrator is never woken, and the renderer leaves the cycle's
 * answer a provisional progress message. The adapter deliberately keeps such results off the
 * user-turn lifecycle, so this opt-in is the boundary's only carrier: every result (Toucan, not the
 * filter, decides which are autonomous - see `autonomousTurnSignal`) and the SDK's idle transition
 * as a fallback for a cycle whose result never comes.
 *
 * The same channel says whether such a cycle is still to come: `background_tasks_changed` is the
 * SDK's full set of live background tasks on every change (see `backgroundTaskCount`). The adapter's
 * own `async_task_*` session updates would say it too, but it sends those only to a client that
 * declares itself JetBrains AIR, which also strips the `_meta.claudeCode` subagent attribution
 * Toucan reads off nested tool calls.
 *
 * `system/init` is deliberately not forwarded to reset the count: the adapter documents that the CLI
 * re-emits it every turn, so it would zero live tasks whenever the user prompts again, and a CLI
 * that dies takes the adapter's query stream with it (the session cannot be prompted again).
 */
const FORWARDED_SDK_MESSAGES = [
  { type: 'result' },
  { type: 'system', subtype: 'session_state_changed' },
  { type: 'system', subtype: 'background_tasks_changed' }
] as const

const CLAUDE_SDK_MESSAGE_NOTIFICATION = '_claude/sdkMessage'

/**
 * Registers the dangerous-command guard on a Claude session through its per-session settings, never
 * the user's own. See `command-guard.ts`.
 * @internal exported for tests
 */
export function withCommandGuard(
  configuration: SessionSkillsConfiguration,
  settings: CommandGuardSettings
): SessionSkillsConfiguration {
  return withClaudeSessionSettings(configuration, settings)
}

/** Merges keys into the session's settings object, keeping every one already there. */
function withClaudeSessionSettings(
  configuration: SessionSkillsConfiguration,
  settings: ClaudeSessionSettings
): SessionSkillsConfiguration {
  return withClaudeCodeOptions(configuration, {
    settings: { ...configuration._meta?.claudeCode?.options.settings, ...settings }
  })
}

/**
 * Turns Claude Code's `ultracode` keyword trigger off for a session whose prompts Toucan composes.
 * claude-agent-acp stamps every `session/prompt` `origin: { kind: 'human' }` (since 0.93.0), the
 * only origin the keyword honours, and offers no per-prompt override - so text Toucan sends for an
 * orchestrator (a ticket's first prompt, a followup, a wake) that happens to contain the word would
 * otherwise start a dynamic workflow of up to 16 parallel subagents. The switch is per session
 * settings, never the user's settings files. It also covers a human typing the word into such a
 * session; an ordinary chat is untouched.
 * @internal exported for tests
 */
export function withWorkflowKeywordTriggerOff(configuration: SessionSkillsConfiguration): SessionSkillsConfiguration {
  return withClaudeSessionSettings(configuration, { workflowKeywordTriggerEnabled: false })
}

/**
 * Claude's file-editing tools and in-turn subagents, withheld from an orchestrator. It coordinates; every change to the
 * project is a ticket, so a long implementation turn never queues the wakes and messages behind it.
 * Its shell stays, because Git, read-only inspection and the CLI run there - so this stops the habit, not every
 * write. Codex offers no launch setting that withholds `apply_patch`; there only the instruction holds.
 */
const ORCHESTRATOR_DISALLOWED_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent']

function withOrchestratorToolLimits(configuration: SessionSkillsConfiguration): SessionSkillsConfiguration {
  return withClaudeCodeOptions(configuration, { disallowedTools: [...ORCHESTRATOR_DISALLOWED_TOOLS] })
}

/** Opts a Claude session into the raw messages `FORWARDED_SDK_MESSAGES` names. @internal exported for tests */
export function withForwardedSdkMessages(configuration: SessionSkillsConfiguration): SessionSkillsConfiguration {
  return {
    ...configuration,
    _meta: {
      ...configuration._meta,
      claudeCode: { options: {}, ...configuration._meta?.claudeCode, emitRawSDKMessages: FORWARDED_SDK_MESSAGES }
    }
  }
}

/** What one raw SDK message says about an autonomous cycle, if anything. */
export type AutonomousTurnSignal =
  { end: 'result'; failed: boolean; stopReason: string; message?: string } | { end: 'idle' }

/**
 * Reads a forwarded raw SDK message as the end of an autonomous cycle. Whether a cycle is actually
 * open is the session manager's call (a result while `session/prompt` is in flight is the user
 * turn's own); this only says what the message would end it with. A `num_turns: 0` result is one of
 * the placeholders CLI 2.1.274+ emits for queued notifications ahead of the one shared follow-up
 * that answers them all, so it ends nothing.
 * @internal exported for tests
 */
export function autonomousTurnSignal(message: unknown): AutonomousTurnSignal | null {
  if (typeof message !== 'object' || message === null) return null
  const sdk = message as {
    type?: unknown
    subtype?: unknown
    state?: unknown
    num_turns?: unknown
    is_error?: unknown
    stop_reason?: unknown
    result?: unknown
  }
  if (sdk.type === 'system' && sdk.subtype === 'session_state_changed') {
    return sdk.state === 'idle' ? { end: 'idle' } : null
  }
  if (sdk.type !== 'result' || sdk.num_turns === 0) return null
  const failed = sdk.is_error === true || (typeof sdk.subtype === 'string' && sdk.subtype !== 'success')
  return {
    end: 'result',
    failed,
    stopReason: typeof sdk.stop_reason === 'string' && sdk.stop_reason ? sdk.stop_reason : 'end_turn',
    ...(failed && typeof sdk.result === 'string' && sdk.result ? { message: sdk.result } : {})
  }
}

/**
 * The `byType` key of Codex's own background shells (Claude's are `task_type`s such as `local_bash`).
 * @internal exported for tests
 */
export const CODEX_SHELL_TASK_TYPE = 'shell'

/**
 * What one live Codex tool-call report says about a shell command: `live` while it is pending or
 * running, `settled` once it completed, failed or its terminal exited, null when it says nothing
 * about a shell. `known` is whether the call is already followed, because ACP updates are patches
 * and a later one may omit the `kind` that identified the call. A call opened without a status is
 * pending, as ACP defines it.
 *
 * Best guess, by design: codex-acp reports a backgrounded command to AIR clients only, which
 * Toucan deliberately is not, so a shell still open when its turn ends is assumed to be one. A call
 * left open for another reason (an interrupted turn, a cancelled permission) is counted too, and
 * stays counted until a late update settles it or the session ends - a false positive costs one
 * extra confirmation, a false negative would kill the work without a word.
 * @internal exported for tests
 */
export function codexShellReport(
  update: {
    sessionUpdate?: string
    kind?: string | null
    status?: string | null
    _meta?: { [key: string]: unknown } | null
  },
  known: boolean
): 'live' | 'settled' | null {
  const meta = update._meta
  if (!known && update.kind !== 'execute' && !meta?.terminal_info) return null
  if (update.status === 'completed' || update.status === 'failed' || meta?.terminal_exit) return 'settled'
  if (update.status === 'pending' || update.status === 'in_progress') return 'live'
  return update.sessionUpdate === 'tool_call' && !update.status ? 'live' : null
}

/**
 * How many background tasks a forwarded `background_tasks_changed` reports live - backgrounded
 * shells and subagents alike - or null for any other message. The level has REPLACE semantics, so
 * the latest count is the whole truth and a lost edge cannot leave a task counted forever.
 * @internal exported for tests
 */
export function backgroundTaskCount(message: unknown): number | null {
  return backgroundTaskList(message)?.length ?? null
}

/** The live tasks of one `background_tasks_changed`, or null for any other message. */
function backgroundTaskList(message: unknown): unknown[] | null {
  if (typeof message !== 'object' || message === null) return null
  const sdk = message as { type?: unknown; subtype?: unknown; tasks?: unknown }
  if (sdk.type !== 'system' || sdk.subtype !== 'background_tasks_changed' || !Array.isArray(sdk.tasks)) return null
  return sdk.tasks as unknown[]
}

/**
 * The same level split by `task_type` (`local_bash`, `local_agent`, `local_monitor`, ...), or null
 * for any other message. Every type counts toward the total - closing Toucan kills them all - and a
 * task that names no type is tallied as `unknown` rather than dropped.
 * @internal exported for tests
 */
export function backgroundTaskTypes(message: unknown): Record<string, number> | null {
  const tasks = backgroundTaskList(message)
  if (!tasks) return null
  const types: Record<string, number> = {}
  for (const task of tasks) {
    const type = (task as { task_type?: unknown } | null)?.task_type
    const key = typeof type === 'string' && type ? type : 'unknown'
    types[key] = (types[key] ?? 0) + 1
  }
  return types
}

/** Whether a forwarded SDK message says the session started running a cycle. */
function isSdkRunning(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const sdk = message as { type?: unknown; subtype?: unknown; state?: unknown }
  return sdk.type === 'system' && sdk.subtype === 'session_state_changed' && sdk.state === 'running'
}

interface RunningAgent {
  request: AgentCreateRequest
  owner: AgentEventOwner
  process: ChildProcessWithoutNullStreams
  connection: ClientConnection
  context: ClientContext
  adapterPath: string
  authProcess?: (args: string[]) => AgentProcessLaunch
  authentication?: ProviderAuthentication
  authMethods: AgentAuthMethod[]
  environment: NodeJS.ProcessEnv
  /**
   * The routine-delegation policy this agent launched with. The carrier is fixed at launch (the
   * `CODEX_CONFIG` environment for Codex, the session `_meta` for Claude), so a preference changed
   * after launch cannot alter it - every open of this agent reports this record, never the current
   * preference. A Claude record can still turn `unavailable` once the session lists its models.
   */
  routineDelegation?: AgentRoutineDelegation
  /**
   * The orchestrator token this agent was launched with - only an orchestrator node's
   * session has one. Revoked through this handle when the agent stops or its adapter exits, which
   * revokes this launch's token and never a relaunch's.
   */
  orchestratorGrant?: OrchestratorGrant
  /** The scratch folder an orchestrator's instruction names, fixed at launch like its grant (#3). */
  scratchPath?: string
  /**
   * The session-messaging token this agent was launched with (#2), revoked through this handle like
   * the orchestrator's: a late-exiting old child cannot revoke a relaunch's token.
   */
  messagingGrant?: MessagingGrant
  /**
   * The mark (`PROCESS_OWNER_ENV`) this launch's processes inherit - only a ticket session's
   * adapter has one, fresh per launch - by which its stop finds what it left running (#4).
   */
  processOwner?: string
  /**
   * The command guard files this agent was created with, or null when it runs unguarded: the node
   * opted out (`request.commandGuard === false`, ticket 04) or the user switched the guard off for
   * every new session (ticket 03). Either one wins, so a globally-off guard is never turned back on
   * by a node. Asked once, before the spawn, because a Codex session's guard rides its launch; a
   * Claude session's rides the session settings.
   */
  commandGuard: CommandGuardFiles | null
  /**
   * The plugins this agent was created with (#55), resolved once before the spawn because a Codex
   * session's instruction rides its launch. Fixed for the life of the agent like the guard.
   */
  plugins: SessionPlugin[]
  /**
   * What this launch skipped of its plugins, told as one notice when the session first opens - one,
   * because each `error` event replaces the last on the node - and null once told.
   */
  pluginNotices: string[] | null
  cachedModels?: AgentModelState
  /** Whether the agent's `initialize` handshake advertised `promptCapabilities.image`. */
  imageSupport: boolean
  /** Whether the agent's `initialize` handshake advertised `sessionCapabilities.fork`. */
  forkSupport: boolean
  /** Whether the adapter can inject a prompt into the active turn at its own safe boundary. */
  steeringSupport: boolean
  /** The conversation this agent is *running*: set only once `session/new` or `session/load` has
   *  answered, because every caller reads it as "there is a session to prompt". */
  sessionId?: string
  /**
   * The child `session/fork` produced, which is a transcript on disk rather than a live session -
   * so it is deliberately not `sessionId`. Kept because the load that follows can fail (needing an
   * account is the normal way), and the reopen must load this child rather than copy the parent
   * again: two forked transcripts, the first orphaned, and a node on a conversation id nobody was
   * told about. Only the fork branch of `openSession` reads it.
   */
  forkedSessionId?: string
  modelConfigId?: string
  effortConfigId?: string
  cachedEfforts?: AgentEffortState
  /**
   * The slash commands and skills this session last advertised. Kept so reopening an existing
   * agent (which skips the handshake that produced the notification) can hand them back rather
   * than leaving the composer's completion empty until the agent happens to publish again.
   */
  cachedCommands?: AgentCommand[]
  /** Events emitted synchronously by `session/load`, held until `agent:create` returns. */
  replayEvents?: AgentEvent[]
  /** Identity cursor for adapters whose replay chunks omit ACP message IDs. */
  replayMessageSequence?: number
  replayMessageKey?: string
  replayMessageId?: string
  pendingApprovals: Map<string, PendingApproval>
  pendingElicitations: Map<string, PendingElicitation>
  /**
   * The files this session's tool calls reported changing, newest last and bounded: the evidence
   * behind "which session wrote this file", which is the only attribution Toucan has for work an
   * agent did on disk. Paths are resolved against the session's `cwd` as they arrive, so a
   * comparison later never has to know where the session was running.
   */
  recentWrites: Array<{ path: string; at: number }>
  /**
   * This session's handle on the outcome index, where one is wired. Held on the running agent so
   * the tool-call seam can report a write without the index having to re-classify the call.
   */
  sessionOutcomes?: SessionOutcomeWatch
  busy: boolean
  /**
   * An autonomous cycle the agent started on its own while no `session/prompt` was in flight (see
   * `FORWARDED_SDK_MESSAGES`). Deliberately not `busy`: the adapter queues a prompt sent
   * during such a cycle, so refusing one would only cost the user their message. A prompt that is
   * accepted meanwhile takes the cycle over - its own boundary settles everything before it.
   */
  autonomousTurn?: {
    turnId: string
    cancelRequested: boolean
    /** Opened by the CLI's `running` and no agent output since: an `idle` ends it without a boundary. */
    quiet: boolean
  }
  /** The live background tasks the latest `background_tasks_changed` reported (see `backgroundTaskCount`). */
  backgroundTasks: number
  /** The same level by `task_type`, kept for `AcpSessionManager.backgroundWork` (see `backgroundTaskTypes`). */
  backgroundTaskTypes: Record<string, number>
  /**
   * Codex only (see `codexShellReport`): the shell tool calls still open in the turn in flight, and
   * the ones a finished turn left running. The second set is the Codex background-task count - the
   * adapter reports async tasks to JetBrains AIR clients alone, so this is Toucan's own best guess.
   */
  openShellCalls: Set<string>
  backgroundShellCalls: Set<string>
  stopping: boolean
  /**
   * Set when `create` itself failed and stopped the session. The adapter dying mid-handshake
   * rejects the pending request, and that teardown can run before Node reports the exit - so this,
   * not `stopping`, is what still lets the exit be logged in exactly the "Exited on restore" case.
   */
  openFailed?: boolean
  /**
   * Set once an `auth_required` event has been sent for this agent and cleared only when a
   * fresh `openSession` succeeds (reauth completes). While true, `runPrompt` short-circuits
   * instead of re-attempting the prompt: without this, a wake-gate queue built up while the
   * agent was `working` drains straight through the same broken credential, re-sending an
   * identical `auth`/`auth_required` event pair (and flashing `status: 'working'` in between)
   * once per queued message — the sign-in affordance the user needs never settles long enough
   * to read or click.
   */
  authRequired: boolean
  /**
   * True from launch until `openSession` settles (and again for each reopen). Adapter
   * stderr is surfaced as `starting` progress only while this holds: stderr and stdout are separate
   * pipes, so a diagnostic logged during `session/load` (claude-agent-acp's `[session/load]` timing
   * line, say) routinely lands *after* the response that made the session ready. Publishing it as
   * `starting` then would pin the renderer's composer disabled forever (GitHub issue #158).
   */
  opening: boolean
  /**
   * The mode the adapter last reported through `current_mode_update`. A requested mode may not be
   * the one applied - claude-agent-acp runs Auto as Accept edits on a model without Auto - and the
   * report arrives before the `session/set_mode` answer, which says nothing about the mode itself.
   */
  reportedModeId?: string
  wakeGate?: PromptWakeGate<AgentPromptContent>
}

/**
 * The adapter diagnostics that carry nothing a user could act on, so they are never published as
 * `starting` progress. claude-agent-acp probes `claude auth status --json` while the session opens
 * and logs every failed read to stderr; the probe is advisory - the session's own account info is
 * what the header and the sign-in affordance read - so a probe that times out, fails, or returns
 * output it cannot parse changes nothing on screen except a Claude node wearing an alarming hint.
 */
const IGNORED_ADAPTER_DIAGNOSTICS = [/^claude auth status\b/i]

/** How much adapter stderr an unexpected exit is logged with. */
const ADAPTER_STDERR_TAIL_CHARS = 4 * 1024

/**
 * The main-log line for an adapter that exited without being stopped: enough to tell which node
 * and conversation it was, how it ended, and what it said last.
 */
function describeAdapterExit(exit: {
  provider: AgentProvider
  nodeId: string
  conversationId?: string
  forkFromConversationId?: string
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
}): string {
  const conversation = exit.conversationId
    ? `conversation ${exit.conversationId}`
    : exit.forkFromConversationId
      ? `fork of conversation ${exit.forkFromConversationId}`
      : 'new conversation'
  const ending = exit.code !== null ? `code ${exit.code}` : `signal ${exit.signal ?? 'unknown'}`
  const tail = exit.stderrTail.trim()
  return `${exit.provider} adapter for node ${exit.nodeId} (${conversation}) exited with ${ending}${
    tail ? `; stderr tail:\n${tail}` : '; no stderr'
  }`
}

/**
 * The progress text one stderr chunk is worth: its lines minus the ignored diagnostics. A chunk can
 * carry several lines, so the filter is per line rather than per chunk, and a chunk left with
 * nothing publishes no status at all.
 * @internal exported for tests
 */
export function startingProgressFrom(chunk: string): string | undefined {
  const kept = chunk
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !IGNORED_ADAPTER_DIAGNOSTICS.some((pattern) => pattern.test(line)))
  return kept.length > 0 ? kept.join('\n') : undefined
}

/**
 * Normalizes a prompt submission (plain text, or a mix of text/image content blocks) into the ACP content-block array.
 * @internal exported for tests
 */
export function toPromptBlocks(content: AgentPromptContent): AgentPromptBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

/**
 * The text of the user message main publishes for an accepted prompt: its text blocks, and only
 * those. Images stay desktop-local render state (`AgentChatMessage.images`) - a phone cannot attach
 * them and the snapshot should not carry their bytes - so an image-only prompt yields `''` and no
 * user message is published for it.
 * @internal exported for tests
 */
export function promptText(content: AgentPromptContent): string {
  return toPromptBlocks(content)
    .filter((block): block is AgentPromptTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Blocks `runPrompt` from sending an `image` content block to an agent whose `initialize`
 * handshake never advertised `promptCapabilities.image`. Pulled out as a pure function (mirroring
 * `promptGuard`) so the gating is directly testable without spinning up the full ACP connection.
 * @internal exported for tests
 */
export function imageCapabilityGuard(
  running: { imageSupport: boolean },
  blocks: AgentPromptBlock[]
): AgentPromptResult | null {
  if (running.imageSupport) return null
  if (!blocks.some((block) => block.type === 'image')) return null
  return { ok: false, message: 'This agent does not support image attachments.' }
}

/**
 * Blocks `runPrompt` from re-attempting delivery while the agent is already parked in
 * `auth_required`. Pulled out as a pure function (mirroring `promptFailure`) so the
 * no-retry-storm behavior is directly testable without spinning up the full ACP connection.
 * @internal exported for tests
 */
export function promptGuard(running: { authRequired: boolean }): AgentPromptResult | null {
  if (!running.authRequired) return null
  return { ok: false, message: 'Sign in to Claude to continue this conversation.' }
}

/**
 * Answers an elicitation Toucan could not put in front of the human. An error, never `decline`:
 * claude-agent-acp reads `decline` as the human's own refusal - the model is told the user skipped
 * the question - while an error reaches the model as a request the user never saw ("Could not
 * present the question to the user") and an MCP server as `cancel`.
 */
function elicitationNotShown(reason: string): never {
  throw new Error(`Toucan could not show this request to the user: ${reason}.`)
}

type SteeringResponse = { outcome?: 'injected' | 'startedNewTurn' | 'promptRequired' | 'failed' }

/**
 * Toucan's answer to the race inherent in steering: the turn can end between `steerWhenBusy`'s
 * `running.busy` check and the steering round trip. This opt-in asks the adapter to leave such a
 * follow-up host-owned - claude-agent-acp answers `promptRequired` without pushing the content
 * anywhere - so the prompt can go back through the one path that owns a turn lifecycle. An adapter
 * that does not honour it (codex-acp ignores the `_meta` entirely) starts a detached turn instead
 * and answers `startedNewTurn`.
 */
const STEERING_IDLE_BEHAVIOR = { steering: { idleBehavior: 'promptRequired' } } as const

/**
 * The refusal for a steering call the adapter answered by starting a turn of its own. It is a
 * delivery *failure* rather than an `ok`, because Toucan owns no part of that turn: there is no
 * `session/prompt` response for `settleAgentTurn` to wait on and neither adapter notifies a turn
 * boundary, so accepting it would leave `running.busy` false, publish no `status: 'working'` and
 * no `turn_complete` - both surfaces reading ready for the whole turn, the outcome indexer missing
 * the boundary, and `beginTurn` free to accept a second concurrent prompt. Re-running it through
 * `runPrompt` is not available either: the content was already delivered, so the wording says so
 * and leaves the resend to the user.
 */
const STEERING_STARTED_NEW_TURN: AgentPromptResult = {
  ok: false,
  message:
    'The turn ended before this could be queued, and the agent started a new turn with it that Toucan is not tracking. Check the transcript before sending it again.'
}

/**
 * What one steering round trip settled on. Three outcomes rather than a boolean, because the
 * continuations genuinely differ: an injected message is accepted here, a host-owned one has to be
 * re-run as a turn of its own, and everything else is a refusal whose wording a phone shows
 * verbatim.
 */
type SteeredDelivery =
  { outcome: 'injected' } | { outcome: 'promptRequired' } | { outcome: 'refused'; result: AgentPromptResult }

/**
 * Injects a queued message into an in-flight ACP turn via the adapter's steering extension.
 * @internal exported for tests
 */
export async function deliverSteeredPrompt(
  request: (
    method: string,
    params: { sessionId: string; prompt: ContentBlock[]; _meta: typeof STEERING_IDLE_BEHAVIOR }
  ) => Promise<SteeringResponse>,
  sessionId: string,
  content: AgentPromptContent
): Promise<SteeredDelivery> {
  try {
    const response = await request('_session/steering', {
      sessionId,
      prompt: toPromptBlocks(content),
      _meta: STEERING_IDLE_BEHAVIOR
    })
    if (response.outcome === 'injected') return { outcome: 'injected' }
    if (response.outcome === 'promptRequired') return { outcome: 'promptRequired' }
    if (response.outcome === 'startedNewTurn') return { outcome: 'refused', result: STEERING_STARTED_NEW_TURN }
    // The adapter refused the content outright, so it never reached the agent - unlike
    // `startedNewTurn`, whose content is already in a turn and must not be sent twice.
    return {
      outcome: 'refused',
      result: { ok: false, message: 'The agent could not accept the queued message.', undelivered: true }
    }
  } catch (error) {
    return { outcome: 'refused', result: { ok: false, message: errorMessage(error), undelivered: true } }
  }
}

/**
 * Why an answer to a pending request did not land. Both readings matter to a remote client: it
 * lost a race against another device (or against the desktop), or the session it was answering is
 * no longer running at all. The wording is what a phone shows verbatim.
 */
const REQUEST_ALREADY_ANSWERED: AgentPromptResult = {
  ok: false,
  message: 'That request was already answered.'
}
const SESSION_NOT_RUNNING: AgentPromptResult = { ok: false, message: 'This agent session is not running.' }
const SESSION_NOT_READY: AgentPromptResult = {
  ok: false,
  message: 'The agent session is not ready.',
  undelivered: true
}

/**
 * Sends one browser paste-back code to the terminal authentication helper without ever putting
 * the credential into an event, log, or command line. The trailing newline is the Enter key the
 * underlying Claude CLI is waiting for.
 * @internal exported for tests
 */
export function writeAuthCode(input: Writable | undefined, code: string): Promise<AgentPromptResult> {
  const trimmed = code.trim()
  if (!trimmed) return Promise.resolve({ ok: false, message: 'Paste the sign-in code first.' })
  if (trimmed.length > 8_192 || /[\r\n]/.test(trimmed)) {
    return Promise.resolve({ ok: false, message: 'Paste one sign-in code without line breaks.' })
  }
  if (!input || !input.writable || input.destroyed || input.writableEnded) {
    return Promise.resolve({ ok: false, message: 'No sign-in process is waiting for a code.' })
  }
  return new Promise((resolve) => {
    try {
      input.write(`${trimmed}\n`, (error) =>
        resolve(error ? { ok: false, message: 'Toucan could not send the sign-in code.' } : { ok: true })
      )
    } catch {
      resolve({ ok: false, message: 'Toucan could not send the sign-in code.' })
    }
  })
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string')
    return (error as { message: string }).message
  return String(error)
}

/**
 * The ACP protocol's own `-32000` code is the primary signal, but the Claude adapter does not
 * always use it: an OAuth session that expires mid-turn (refresh failed) surfaces as a generic
 * `-32603` internal error whose `data.errorKind` is the SDK's own `"authentication_failed"`
 * marker (see `@anthropic-ai/claude-agent-sdk`'s `SDKAssistantMessageError` type and
 * `claude-agent-acp`'s `errorKindData` helper, which documents this as "a convention for ACP
 * clients to dispatch on without having to pattern-match the human-readable message text").
 * Without this check that failure fell through to the generic-error branch with no way to
 * re-authenticate, unlike every other auth-required case.
 */
function isAuthRequired(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { code?: unknown }).code === -32000) return true
  const data = (error as { data?: unknown }).data
  return (
    typeof data === 'object' && data !== null && (data as { errorKind?: unknown }).errorKind === 'authentication_failed'
  )
}

/** Adapter-owned machine-readable failure kind, when ACP carried one. */
function agentErrorKind(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const data = (error as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  const kind = (data as { errorKind?: unknown }).errorKind
  return typeof kind === 'string' && kind.length > 0 ? kind : undefined
}

/**
 * Filters out internal notification wrappers that leak into the chat view on session resume.
 * @internal exported for tests
 */
export function isInternalNotificationText(text: string): boolean {
  const trimmed = text.trimStart()
  return trimmed.startsWith('<task-notification>') || trimmed.startsWith('<system-reminder>')
}

/**
 * Codex keeps progress commentary and the final answer in the same ACP update type and can tag the
 * distinction in replay-stable adapter metadata. Two shapes exist: `_meta.codex.phase` (codex-acp
 * before 2.0.0) and `_meta.jetbrains.air.phase` (since 2.0.0, upstream PR #530, sent only to a
 * client that declares JetBrains AIR). Toucan declares neither AIR nor an older adapter, so today
 * codex-acp 2.x sends no phase at all and Codex text is classified at its turn boundary like
 * Claude's, which never carries one. Both shapes are read so an upstream opt-in that does reach
 * Toucan works without a code change.
 */
function assistantPresentationFromMeta(meta: unknown): AgentMessagePresentation | undefined {
  const phase = record(record(meta)?.codex)?.phase ?? record(record(record(meta)?.jetbrains)?.air)?.phase
  if (phase === 'commentary') return 'progress'
  if (phase === 'final_answer') return 'final'
  return undefined
}

/**
 * Some adapter replay formats omit message IDs. During the finite `session/load` stream, adjacent
 * chunks with the same role/phase belong together; a role, phase, or non-message boundary starts a
 * new synthetic identity. Live traffic retains the long-standing per-role fallback because its turn
 * boundary is supplied separately by the prompt lifecycle.
 */
function messageIdForUpdate(
  running: RunningAgent,
  messageId: string | null | undefined,
  role: 'user' | 'assistant' | 'thought',
  presentation?: AgentMessagePresentation
): string {
  if (messageId) {
    running.replayMessageKey = undefined
    running.replayMessageId = undefined
    return messageId
  }
  if (!running.replayEvents) return `${role}-current`

  const key = `${role}:${presentation ?? 'unphased'}`
  if (running.replayMessageKey === key && running.replayMessageId) return running.replayMessageId

  const sequence = (running.replayMessageSequence ?? 0) + 1
  const syntheticId = `replay-${role}-${sequence}`
  running.replayMessageSequence = sequence
  running.replayMessageKey = key
  running.replayMessageId = syntheticId
  return syntheticId
}

function markReplayMessageBoundary(running: RunningAgent): void {
  if (!running.replayEvents) return
  running.replayMessageKey = undefined
  running.replayMessageId = undefined
}

function simplifyAuthMethod(method: AuthMethod): AgentAuthMethod {
  return {
    id: method.id,
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    type: 'type' in method ? method.type : 'agent',
    ...('args' in method && method.args ? { args: method.args } : {})
  }
}

/**
 * Narrows the protocol's `AvailableCommand` to what the composer's completion actually renders,
 * and drops anything unnamed so a malformed entry can never occupy a row nothing can insert.
 * `input` is what distinguishes a command that expects arguments from one that doesn't.
 * @internal exported for tests
 */
export function simplifyAvailableCommands(commands: AvailableCommand[] | null | undefined): AgentCommand[] {
  if (!commands) return []
  return commands
    .filter((command) => typeof command.name === 'string' && command.name.length > 0)
    .map((command) => ({
      name: command.name,
      description: command.description ?? '',
      ...(command.input ? { input: { hint: command.input.hint ?? '' } } : {})
    }))
}

/**
 * The permission mode a fresh session starts in when its caller names none. Claude's Auto, not a
 * mode the adapter takes from the user's settings: a session silently starting in Bypass is what
 * this rules out. Codex has no Auto, and its adapter default asks before leaving the workspace.
 */
const DEFAULT_START_MODE: Partial<Record<AgentProvider, string>> = { claude: 'auto' }

function simplifyModes(
  modes:
    | {
        currentModeId: string
        availableModes: Array<{ id: string; name: string; description?: string | null }>
      }
    | null
    | undefined
): AgentModeState | undefined {
  if (!modes) return undefined
  return {
    currentModeId: modes.currentModeId,
    availableModes: modes.availableModes.map((mode) => ({
      id: mode.id,
      name: mode.name,
      ...(mode.description ? { description: mode.description } : {})
    }))
  }
}

export interface AcpSessionManagerOptions {
  appPath: string
  /** Toucan's own version, reported to adapters as `clientInfo.version`; absent reads as dev. */
  appVersion?: string
  /** Chosen once per process; running sessions and their auth launches keep that installation. */
  resolveAdapter?: (provider: AgentCreateRequest['provider']) => string
  codexHome?: string
  /** Environment inherited by both adapters and the provider processes they launch. */
  environment?: NodeJS.ProcessEnv
  /**
   * The main-log sink. An adapter that exits on its own is recorded here with its exit code and
   * stderr tail: the node's transcript is the only other place that is said, and it is gone the
   * moment the node is closed - which is how an "Exited on restore" came to be undiagnosable (#240).
   */
  log?: (message: string) => void
  /**
   * The provider-neutral point the user's command guard preferences reach a session through
   * (ticket 03): the script and pattern list its hook should run, or null when the guard is off and
   * no hook is registered. Absent, the shipped files are used. Asked per creation, so a change
   * applies to sessions started afterwards and never to a running one.
   */
  commandGuard?: { launch(): Promise<CommandGuardFiles | null> }
  /** Seam for tests to observe adapter and terminal-auth helper launches. */
  spawnAgent?: (launch: AgentProcessLaunch) => ChildProcessWithoutNullStreams
  /** Ends what a stopped ticket session's launches left running; `endOwnedProcesses` when absent. */
  endOwnedProcesses?: OwnedProcessesEnd
  /**
   * The fan-out every session publishes its `AgentEvent`s to. The creating renderer is only
   * subscriber #1; injecting the broker lets other hosts (the remote server) subscribe to the
   * same sessions and read the same live transcript snapshots.
   */
  broker?: AgentEventBroker
  /**
   * Told what a session just advertised as its available models, every time a session advertises
   * anything. The manager keeps this per running session already (`cachedModels`); this is the seam
   * that lets it outlive the session, which is the only way a surface choosing a model *before* a
   * session exists has anything to offer. Injected rather than owned so the manager keeps no disk
   * of its own - see `agent-model-catalogue-store.ts`.
   */
  onModelsAdvertised?: (provider: AgentProvider, models: readonly AgentModel[]) => void
  /**
   * Told which efforts the session's current model offers, every time a session advertises its
   * effort selector or drops it (an empty list). Efforts are per model and only a session running
   * that model reveals them, so routing a ticket to a model (#36) settles its effort against what
   * this seam last recorded.
   */
  onEffortsAdvertised?: (provider: AgentProvider, modelId: string, efforts: readonly string[]) => void
  /**
   * The session outcome index, watching each session's fan-out for its turn boundaries. Injected
   * like the broker so the manager keeps no disk of its own, and optional because indexing is
   * observation: a session runs identically without it.
   */
  sessionOutcomes?: SessionOutcomeIndexer
  /**
   * Where the session outcome index keeps its records. Every session is granted it as an additional
   * directory and told it exists, which is the whole of agent retrieval: a later session greps the
   * folder with the tools it already has, inside a sandbox that already allows it, and needs no IPC
   * surface of Toucan's (see `docs/plans/session-outcome-index.md`). Separate from
   * `sessionOutcomes` because a session is granted the folder whether or not it is itself indexed.
   */
  sessionOutcomesDirectory?: string
  /**
   * The terminal-context MCP server (`terminal-context-mcp.ts`), asked per session creation
   * whether this agent has a terminal edge right now: an entry back rides `session/new`/
   * `session/load` `mcpServers`, undefined keeps the session at zero extra tokens. The seam never
   * throws - a listener that cannot bind costs the tool, not the session.
   */
  terminalContext?: Pick<TerminalContextMcp, 'serverFor'>
  /**
   * The orchestrator endpoint (`orchestrator-endpoint.ts`), asked for a grant when an orchestrator
   * node's session launches. Its token and URL ride the adapter environment beside
   * `TOUCAN_NODE_ID`; no other session is ever given one.
   */
  orchestrator?: Pick<OrchestratorEndpoint, 'grant'>
  /**
   * The session-messaging endpoint (`messaging-endpoint.ts`, #2), asked for a grant by every
   * session's launch: its token names the node, so the endpoint knows which session calls. Absent,
   * sessions carry neither the token nor the messaging instruction.
   */
  messaging?: Pick<MessagingEndpoint, 'grant'>
  /**
   * The project checkout behind a session's cwd - the main checkout when it runs in a worktree.
   * An orchestrator's grant is scoped to it, so a relaunch in a worktree still reaches its record;
   * every session gets it as `TOUCAN_PROJECT_DIR` and gets the plugins it enabled.
   */
  projectPathFor?: (cwd: string) => Promise<string | undefined>
  /**
   * The project's scratch folder in its main checkout, prepared on demand (#3). Asked once per
   * orchestrator launch, for the instruction's save-here sentence; a failure or its absence costs
   * the sentence, never the launch. Wired at all, it also gives every ordinary chat
   * `CHAT_KEEP_FILES_RULE`.
   */
  scratchDirectory?: (projectPath: string) => Promise<ScratchDirectoryResult>
  /**
   * The plugin registry (`plugin-registry.ts`, #55), asked once per creation which plugins the
   * session's project enabled - a creation, like a resume, picks up a change made since. Absent,
   * sessions carry no plugins.
   */
  plugins?: Pick<PluginRegistry, 'forSession'>
}

/** Authority follows the fixed node role, independently of its chat provider. */
function isOrchestrator(request: AgentCreateRequest): boolean {
  return request.role === ORCHESTRATOR_ROLE
}

/** A chat the human runs directly; an orchestrator and its ticket sessions carry their own file rules. */
function isOrdinaryChat(request: AgentCreateRequest): boolean {
  return !isOrchestrator(request) && !request.orchestrated
}

/**
 * The orchestration instruction, naming the CLI by absolute path: the orchestrator's cwd is the
 * user's project, where the skill's relative path means nothing.
 * @internal exported for tests
 */
export function orchestratorInstructionFor(skillsRoot: string, scratchPath?: string, nodeId?: string): string {
  return orchestratorInstruction({
    cliPath: join(skillsRoot, PROJECT_SKILLS_DIRECTORY, ...ORCHESTRATE_CLI_PATH),
    skillPath: join(skillsRoot, PROJECT_SKILLS_DIRECTORY, ...ORCHESTRATE_SKILL_PATH),
    ...(scratchPath ? { scratchPath } : {}),
    ...(nodeId ? { nodeId } : {})
  })
}

/**
 * The outcome-record pointer, naming the query CLI by absolute path for the same reason the
 * orchestrator's is: a session's cwd is the user's project, not Toucan's checkout.
 * @internal exported for tests
 */
export function sessionOutcomeInstructionFor(directory: string, skillsRoot: string): string {
  return sessionOutcomeIndexInstruction(
    directory,
    join(skillsRoot, PROJECT_SKILLS_DIRECTORY, ...SESSION_RECORDS_CLI_PATH)
  )
}

/**
 * The messaging pointer, naming the CLI by absolute path for the same reason the outcome pointer
 * does: a session's cwd is the user's project, not Toucan's checkout.
 */
function sessionMessagingInstructionFor(skillsRoot: string): string {
  return sessionMessagingInstruction(join(skillsRoot, PROJECT_SKILLS_DIRECTORY, ...SESSION_MESSAGING_CLI_PATH))
}

/**
 * The environment an agent runs in. The node's identity travels with it so work the agent
 * starts outside Toucan's sight - a worktree it creates for itself - can name the node that
 * asked for it. One function builds it, because a node id that reaches only the record kept
 * beside the process and not the process itself is exactly as good as no node id at all.
 * @internal exported for tests
 */
export function agentProcessEnvironment(
  environment: NodeJS.ProcessEnv,
  nodeId: string,
  launch: {
    orchestrator?: OrchestratorGrant['environment']
    messaging?: MessagingGrant['environment']
    /** The project's main checkout (`PROJECT_DIRECTORY_ENV`); the session's cwd may be a worktree. */
    projectDirectory?: string
    /** A ticket session an orchestrator spawned (`AgentStartRequest.orchestrated`). */
    orchestrated?: boolean
    /** This launch's owner mark (`PROCESS_OWNER_ENV`), for a session whose stop sweeps by it. */
    processOwner?: string
  } = {}
): NodeJS.ProcessEnv {
  // Removed first, always: a Toucan started from an orchestrator's own shell (a dev build under
  // test) inherits that orchestrator's token, and must never hand it to an ordinary session - nor
  // the messaging token of whichever session started it, which would let it speak as that node,
  // nor the project that session ran in, nor the owner mark of the session Toucan itself runs
  // under, which would make this session's processes that one's to end.
  const {
    [ORCHESTRATOR_URL_ENV]: _inheritedUrl,
    [ORCHESTRATOR_TOKEN_ENV]: _inheritedToken,
    [MESSAGING_URL_ENV]: _inheritedMessagingUrl,
    [MESSAGING_TOKEN_ENV]: _inheritedMessagingToken,
    [PROJECT_DIRECTORY_ENV]: _inheritedProjectDirectory,
    [PROCESS_OWNER_ENV]: _inheritedProcessOwner,
    ...inherited
  } = environment
  return {
    // A ticket session's builds leave no MSBuild worker nodes idling in its worktree for minutes,
    // where another ticket's build could pick one up just before the worktree's removal ends it.
    // A value the user set themselves still wins.
    ...(launch.orchestrated ? { MSBUILDDISABLENODEREUSE: '1' } : {}),
    ...inherited,
    TOUCAN_NODE_ID: nodeId,
    ...(launch.projectDirectory ? { [PROJECT_DIRECTORY_ENV]: launch.projectDirectory } : {}),
    ...(launch.processOwner ? { [PROCESS_OWNER_ENV]: launch.processOwner } : {}),
    ...launch.orchestrator,
    ...launch.messaging
  }
}

export function promptFailure(
  error: unknown,
  authMethods: AgentAuthMethod[],
  turnId: string
): { events: AgentEvent[]; result: AgentPromptResult } {
  const message = errorMessage(error)
  if (isAuthRequired(error)) {
    return {
      events: [
        { type: 'auth', methods: authMethods },
        { type: 'status', status: 'auth_required', message }
      ],
      result: { ok: false, message }
    }
  }
  const errorKind = agentErrorKind(error)
  return {
    events: [
      { type: 'turn_failed', turnId, message, ...(errorKind ? { errorKind } : {}) },
      { type: 'status', status: 'ready' }
    ],
    result: { ok: false, message }
  }
}

/**
 * Waits for the provider-owned ACP turn to reach its real terminal boundary. Elapsed wall-clock
 * time is deliberately absent: a long-running turn is still live until the provider completes,
 * rejects, exits, or the user explicitly cancels it.
 * @internal exported for tests
 */
export async function settleAgentTurn(
  turnId: string,
  providerTurn: Promise<{ stopReason: string }>,
  authMethods: AgentAuthMethod[]
): Promise<{ events: AgentEvent[]; result: AgentPromptResult; authRequired: boolean }> {
  try {
    const response = await providerTurn
    return {
      events: [
        response.stopReason === 'cancelled'
          ? { type: 'turn_cancelled', turnId, message: 'Stopped by you.' }
          : { type: 'turn_complete', stopReason: response.stopReason },
        { type: 'status', status: 'ready' }
      ],
      result: { ok: true },
      authRequired: false
    }
  } catch (error) {
    return { ...promptFailure(error, authMethods, turnId), authRequired: isAuthRequired(error) }
  }
}

/** One live session with background tasks running (see `AcpSessionManager.backgroundWork`). */
export interface BackgroundWork {
  /** The canvas node the session belongs to. */
  id: string
  tasks: number
  /** Tasks per SDK `task_type`: `local_bash`, `local_agent`, `local_monitor`, ... */
  byType: Record<string, number>
}

/** The renderer (or in-process stand-in) a live session pushes its event stream to. */
export type AgentEventOwner = WebContentsOwner<AgentEventEnvelope>

export interface AcpSessionManager {
  create(request: AgentCreateRequest, owner: AgentEventOwner): Promise<AgentCreateResult>
  /**
   * The human's send from a desktop composer that reads idle; settles when the turn it starts ends.
   * That reading can be a moment old - a message queued from the phone, or a sibling session's,
   * starts its turn at the same boundary the composer's own queue drains on - so a send that finds
   * the session taken waits its turn like `promptWhenIdle`, neither failing nor steering.
   */
  prompt(id: string, content: AgentPromptContent): Promise<AgentPromptResult>
  /**
   * Accepts or refuses a prompt without waiting for the turn it starts. `prompt`'s promise settles
   * at the *end* of the turn, which is the wrong answer for a client asking "did my message get
   * through?" - a phone composer would hold its text for the whole turn and then read a failed
   * turn as a failed send. This reports delivery only; the turn reports itself through events.
   */
  startPrompt(id: string, content: AgentPromptContent): AgentPromptResult
  /**
   * Prompts an idle session at once, and queues behind the turn in flight otherwise: the queued
   * prompt starts as a turn of its own at the boundary (`PromptWakeGate`). It never steers. A
   * steer is an interrupt: claude-agent-acp injects it at priority `now`, which aborts the running
   * cycle, and Claude Code records the tool call it cut off - typically one still in a PreToolUse
   * hook - as "The user doesn't want to take this action right now. STOP ...". Every prompt no
   * human typed at this node (orchestrator wakes, orchestrator followups, usage and pacing
   * notices, ticket-board steers) goes through here, so Toucan never interrupts a session in the
   * human's name.
   */
  promptWhenIdle(id: string, content: AgentPromptContent): Promise<AgentPromptResult>
  /**
   * The human's own follow-up to a working session, from the desktop composer: steered into the
   * turn in flight where the adapter supports it, otherwise `promptWhenIdle`. The steer interrupts
   * the running cycle (see `promptWhenIdle`), which is what the human asked for by sending now.
   */
  steerWhenBusy(id: string, content: AgentPromptContent): Promise<AgentPromptResult>
  setMode(id: string, modeId: string): Promise<AgentPromptResult>
  setModel(id: string, modelId: string): Promise<AgentPromptResult>
  setEffort(id: string, effortId: string): Promise<AgentPromptResult>
  authenticate(id: string, methodId: string): Promise<AgentCreateResult>
  authenticationState(id: string): ProviderAuthenticationState | undefined
  startAuthentication(id: string, methodId: string): AgentPromptResult
  cancelAuthentication(id: string, attemptId: string): AgentPromptResult
  submitAuthenticationCode(id: string, attemptId: string, code: string): Promise<AgentPromptResult>
  submitAuthCode(id: string, code: string): Promise<AgentPromptResult>
  openAuthLink(url: string): Promise<void>
  /**
   * Answers a pending tool permission, and reports whether *this* answer is the one that landed.
   * The pending map is the race key: whichever client gets here first removes the entry and
   * resolves the provider's request, and every later answer for the same id is refused rather than
   * sent twice. The desktop ignores the verdict (it answered its own visible card); a remote
   * client needs it, which is why this reports instead of returning void.
   */
  resolveApproval(id: string, approvalId: string, optionId?: string): AgentPromptResult
  resolveElicitation(id: string, requestId: string, content?: AgentDecisionResponseContent): AgentPromptResult
  /**
   * Every live session's `AgentFileWrite`s (that type's docblock carries what one is), newest last
   * per session and bounded per session by `RECENT_WRITE_LIMIT`. Live writes only: a `session/load`
   * replay describes what a conversation once did, not what is on disk now. `ticket-steering.ts`
   * reads this to decide whose ticket file the board could not parse.
   */
  recentWrites(): AgentFileWrite[]
  /**
   * The live sessions that have background tasks running right now - the ones closing Toucan or
   * restarting for an update would silently kill. Sessions with none are omitted, so `.length` is
   * "how many". Every task type counts (`byType` is keyed by the SDK's `task_type`); a Codex
   * session's count is Toucan's own best guess (`CODEX_SHELL_TASK_TYPE`, see `codexShellReport`).
   * Live state only: nothing here survives a restart of Toucan.
   */
  backgroundWork(): BackgroundWork[]
  /**
   * The canvas nodes of live sessions that are mid-turn right now (a prompted turn or an
   * autonomous cycle), for the same quit/update warning as `backgroundWork`.
   */
  workingSessions(): string[]
  /** Every live session and the directory it runs in, for matching sessions to worktrees. */
  liveSessions(): { nodeId: string; cwd: string; conversationId?: string }[]
  cancel(id: string): void
  /**
   * Stops a session whose node stays on the canvas: everyone showing it hears that it exited, and it
   * keeps its transcript until the node resumes or leaves.
   */
  stop(id: string): void
  /**
   * Stops a session and retires its channel without a word: for the node itself, which is leaving,
   * going dormant or relaunching. A node that stays would show the last status it heard for good.
   */
  kill(id: string): void
  killOwned(owner: AgentEventOwner): void
  killAll(): void
}

/**
 * How many write locations one session is remembered by. Attribution only ever asks about a file
 * the watcher saw change moments ago, so this is a ring rather than a log: it has to outlast a
 * turn's worth of edits and nothing more, and a session editing a large tree must not grow a
 * record of every file it has ever touched.
 */
const RECENT_WRITE_LIMIT = 100

/**
 * Wall clock, but never twice the same value across every session in the process. `Date.now()` has
 * millisecond granularity and two sessions can report a write inside one of them, which would
 * leave "who wrote it last" decided by map iteration order rather than by arrival. Still a real
 * timestamp, because staleness is judged against it too.
 */
let lastWriteStamp = 0
function nextWriteStamp(): number {
  lastWriteStamp = Math.max(Date.now(), lastWriteStamp + 1)
  return lastWriteStamp
}

/**
 * Records the files one tool call changed, as evidence of who wrote them. Reads and searches
 * report `locations` too and are deliberately excluded (`isFileWritingToolKind`): having looked at
 * a file is not having produced it, and steering the wrong session about a file it only read is
 * worse than steering nobody. A shell redirect is the gap this leaves - neither adapter reports
 * `locations` for an `execute` call, so such a write is noticed but attributed to no session.
 *
 * Returns the absolute paths it recorded, so the session outcome index can accumulate its own
 * unbounded-by-the-ring write set off the same classification rather than duplicating it.
 */
function recordWrittenLocations(
  running: RunningAgent,
  update: { kind?: string | null; locations?: ReadonlyArray<{ path: string }> | null }
): string[] {
  if (!isFileWritingToolKind(update.kind) || !update.locations?.length) return []
  const written = update.locations.map((location) => resolve(running.request.cwd, location.path))
  // The ring is read as "this session produced what is on disk right now", inside a window
  // (`lastWriterOf` in `shared/ticket-conformance.ts`). A `session/load` replay reports every
  // write the conversation ever made, so stamping those with the resume's wall clock would have a
  // hand edit of a file written days ago steered at the session that merely resumed. The returned
  // paths are deliberately unaffected: the outcome index wants the whole write set, replay
  // included, because it is a record of the conversation rather than an attribution window.
  if (!running.replayEvents) {
    const at = nextWriteStamp()
    for (const path of written) running.recentWrites.push({ path, at })
    if (running.recentWrites.length > RECENT_WRITE_LIMIT) {
      running.recentWrites.splice(0, running.recentWrites.length - RECENT_WRITE_LIMIT)
    }
  }
  return written
}

const STOPPED_WHILE_STARTING: AgentCreateResult = {
  ok: false,
  status: 'error',
  message: 'The session was stopped while it was starting.'
}

export function createAcpSessionManager(options: AcpSessionManagerOptions): AcpSessionManager {
  const environment = options.environment ?? process.env
  const agents = new Map<string, RunningAgent>()
  /** Bumped by every `stop`, so a launch awaiting its orchestrator grant can tell it was closed meanwhile. */
  const stopCounts = new Map<string, number>()
  const endOwned: OwnedProcessesEnd = options.endOwnedProcesses ?? ((owners) => endOwnedProcesses(owners, options.log))
  /**
   * The owner marks of a node's launches whose adapter exited on its own: whatever their shells
   * left running is still the session's, and the node's next stop ends it.
   */
  const exitedOwners = new Map<string, string[]>()
  /**
   * The model list the last Claude session advertised. The Claude worker has to be named before
   * `session/new` answers with the models, so the previous session's list is the only pre-launch
   * evidence there is; the first Claude session of a process launches on trust and is verified
   * against its own list once it opens.
   */
  /**
   * What the most recently opened Claude session listed as models: the only evidence available
   * before the next Claude launch. Process-wide by nature, so after an account switch it is stale
   * until the next Claude session opens and refreshes it.
   */
  let lastClaudeSessionModelIds: string[] | undefined
  const broker = options.broker ?? createAgentEventBroker()
  const toucanSkillsRoot = resolveToucanSkillsRoot(options.appPath)
  const sessionOutcomesDirectory = options.sessionOutcomesDirectory

  /**
   * The one place a session's advertised model list is written down. Every assignment to
   * `cachedModels` goes through here so that what outlives the session (the catalogue) cannot
   * drift from what the session itself believes - and so a fourth site added later inherits the
   * recording for free rather than silently skipping it.
   */
  const rememberModels = (running: RunningAgent, models: AgentModelState): AgentModelState => {
    running.cachedModels = models
    options.onModelsAdvertised?.(running.request.provider, models.availableModels)
    return models
  }

  /**
   * The effort counterpart of `rememberModels`: every write to `cachedEfforts` goes through here.
   * `advertised` is false when the session merely did not restate its options: that clears the
   * session's cache but is no evidence the model offers no effort, so nothing is recorded.
   */
  const rememberEfforts = (running: RunningAgent, efforts: AgentEffortState | undefined, advertised = true): void => {
    running.cachedEfforts = efforts
    const modelId = running.cachedModels?.currentModelId
    if (modelId && advertised) {
      options.onEffortsAdvertised?.(
        running.request.provider,
        modelId,
        (efforts?.availableEfforts ?? []).map((effort) => effort.id)
      )
    }
  }

  const send = (running: RunningAgent, event: AgentEvent): void => {
    // A stopped session's channel is closed; a straggler (late stderr, a rejected in-flight
    // request) publishing after that would lazily resurrect a ghost channel nothing ever closes.
    if (running.stopping) return
    if (running.replayEvents) {
      // Replay stays off the live channel (it travels inside the create result), but the broker's
      // snapshot must still learn what it restored, or a late subscriber would miss the history.
      running.replayEvents.push(event)
      broker.fold(running.request.id, event)
      return
    }
    broker.publish(running.request.id, event)
  }

  /**
   * Records the live background-task level and, when the count moved, tells every subscriber - this
   * is what keeps the node reading Background after a turn ended, and Idle once the last task does.
   * Only a change publishes (the SDK repeats the level for task detail changes), and only into a
   * session that is open: while it opens or signs in, the status those phases publish wins and the
   * next `ready` carries the count. The count rides a status event re-asserting the status the
   * session is already in, so a client that predates the field folds it as the no-op it is.
   */
  const setBackgroundTasks = (running: RunningAgent, types: Record<string, number>): void => {
    const total = Object.values(types).reduce((sum, count) => sum + count, 0)
    const changed = total !== running.backgroundTasks
    running.backgroundTasks = total
    running.backgroundTaskTypes = types
    if (!changed || running.stopping || running.opening || running.authRequired || !running.sessionId) return
    send(running, {
      type: 'status',
      status: running.busy || running.autonomousTurn ? 'working' : 'ready',
      backgroundTasks: total
    })
  }

  /** The session is gone (stopped or exited) and took its tasks with it. */
  const clearBackgroundTasks = (running: RunningAgent): void => {
    running.backgroundTasks = 0
    running.backgroundTaskTypes = {}
    running.openShellCalls.clear()
    running.backgroundShellCalls.clear()
  }

  /**
   * Ends one prompt, answered or not, and tells every subscriber: the card and the "Needs approval"
   * badge stand until its `*_resolved` arrives.
   */
  const settleApproval = (
    running: RunningAgent,
    approvalId: string,
    outcome: RequestPermissionResponse['outcome'] = { outcome: 'cancelled' }
  ): void => {
    const pending = running.pendingApprovals.get(approvalId)
    if (!pending) return
    running.pendingApprovals.delete(approvalId)
    pending.resolve({ outcome })
    send(running, { type: 'approval_resolved', approvalId })
  }

  const settleElicitation = (
    running: RunningAgent,
    requestId: string,
    response: CreateElicitationResponse = { action: 'cancel' }
  ): void => {
    const pending = running.pendingElicitations.get(requestId)
    if (!pending) return
    running.pendingElicitations.delete(requestId)
    pending.resolve(response)
    send(running, { type: 'decision_resolved', requestId })
  }

  /**
   * Ends a prompt the agent withdrew (`$/cancel_request`): both adapters do when the turn that asked
   * is stopped, and then wait for no answer. A withdrawal read together with the request it names has
   * already aborted the signal, which then fires no event.
   */
  const onWithdrawn = (signal: AbortSignal, settle: () => void): void => {
    if (signal.aborted) settle()
    else signal.addEventListener('abort', settle, { once: true })
  }

  /** The session is gone (stopped or exited), so nobody waits on what it asked any more. */
  const cancelPendingPrompts = (running: RunningAgent): void => {
    for (const approvalId of [...running.pendingApprovals.keys()]) settleApproval(running, approvalId)
    for (const requestId of [...running.pendingElicitations.keys()]) settleElicitation(running, requestId)
  }

  const publishShellCount = (running: RunningAgent): void => {
    const count = running.backgroundShellCalls.size
    setBackgroundTasks(running, count > 0 ? { [CODEX_SHELL_TASK_TYPE]: count } : {})
  }

  /**
   * Follows one live Codex shell call (see `codexShellReport`). While a turn is in flight it only
   * opens the call; the turn's end decides whether it was backgrounded (`settleCodexShells`). A
   * call that reports live with no turn in flight is already past that moment - a late update for a
   * call the adapter released - so it counts at once. Never fed replay: a transcript only says what
   * a command once did, and a restored session starts at 0.
   */
  const trackCodexShell = (
    running: RunningAgent,
    update: Parameters<typeof codexShellReport>[0] & { toolCallId: string }
  ): void => {
    if (running.request.provider !== 'codex' || running.replayEvents) return
    const id = update.toolCallId
    const report = codexShellReport(update, running.openShellCalls.has(id) || running.backgroundShellCalls.has(id))
    if (report === 'settled') {
      running.openShellCalls.delete(id)
      if (running.backgroundShellCalls.delete(id)) publishShellCount(running)
    } else if (report === 'live' && !running.backgroundShellCalls.has(id)) {
      if (running.busy) {
        running.openShellCalls.add(id)
      } else {
        running.backgroundShellCalls.add(id)
        publishShellCount(running)
      }
    }
  }

  /**
   * A Codex turn's boundary decides what its open shells were: a completed turn left them running in
   * the background, while a cancelled or failed one leaves them unknowable, so they are not counted.
   * Whatever an earlier turn already counted stays either way - codex-acp's cancel is a
   * `turn/interrupt` and ends no background terminal (that is a separate terminate request), and a
   * count that hid a running shell would let a quit kill it unwarned. Runs before the boundary is
   * published, so the count is on the status stream before the turn reads as over.
   */
  const settleCodexShells = (running: RunningAgent, event: AgentEvent): void => {
    if (running.request.provider !== 'codex') return
    if (event.type !== 'turn_complete' && event.type !== 'turn_failed' && event.type !== 'turn_cancelled') return
    if (event.type === 'turn_complete') for (const id of running.openShellCalls) running.backgroundShellCalls.add(id)
    running.openShellCalls.clear()
    publishShellCount(running)
  }

  /**
   * Publishes a turn boundary, a completed one naming the background work still running past it:
   * that work's result comes with a later, notification-driven turn. Codex's boundary never says so:
   * nothing wakes a Codex agent when its background process exits, so a consumer that holds a peer's
   * question open for "the boundary that cycle reaches" would wait forever. Its count travels on the
   * live status event alone.
   */
  const sendBoundary = (running: RunningAgent, event: AgentEvent): void => {
    const { backgroundTasks } = running
    const carries = event.type === 'turn_complete' && backgroundTasks > 0 && running.request.provider !== 'codex'
    send(running, carries ? { ...event, backgroundTasks } : event)
  }

  const adapterPath = (provider: AgentCreateRequest['provider']): string =>
    join(
      options.appPath,
      'node_modules',
      '@agentclientprotocol',
      provider === 'codex' ? 'codex-acp' : 'claude-agent-acp',
      'dist',
      'index.js'
    )

  /** A conversation's saved model is a preference, so a rejected switch must not sink the session. */
  const applySavedModel = async (
    running: RunningAgent,
    models: AgentModelState
  ): Promise<{ models: AgentModelState; configOptions?: SessionConfigOption[] | null }> => {
    const modelId = running.request.modelId
    if (
      !running.modelConfigId ||
      !modelId ||
      modelId === models.currentModelId ||
      !models.availableModels.some((model) => model.id === modelId)
    )
      return { models }
    try {
      const response = await running.context.request(methods.agent.session.setConfigOption, {
        sessionId: running.sessionId!,
        configId: running.modelConfigId,
        value: modelId
      })
      return { models: { ...models, currentModelId: modelId }, configOptions: response.configOptions }
    } catch (error) {
      send(running, { type: 'error', message: `Could not select the saved model: ${errorMessage(error)}` })
      return { models }
    }
  }

  /** Applies a saved effort only when the active provider/model advertises that exact value. */
  const applySavedEffort = async (running: RunningAgent, efforts: AgentEffortState): Promise<AgentEffortState> => {
    const effortId = running.request.effortId
    if (
      !running.effortConfigId ||
      !effortId ||
      effortId === efforts.currentEffortId ||
      !efforts.availableEfforts.some((effort) => effort.id === effortId)
    )
      return efforts
    try {
      await running.context.request(methods.agent.session.setConfigOption, {
        sessionId: running.sessionId!,
        configId: running.effortConfigId,
        value: effortId
      })
      return { ...efforts, currentEffortId: effortId }
    } catch (error) {
      send(running, { type: 'error', message: `Could not select the saved effort: ${errorMessage(error)}` })
      return efforts
    }
  }

  /** Every create result also lands in the broker snapshot, mirroring the renderer's own fold. */
  const openSession = async (running: RunningAgent): Promise<AgentCreateResult> => {
    running.opening = true
    try {
      const result = await openProviderSession(running)
      // Whatever the open came to, a session stopped meanwhile did not open: applying a saved model
      // outlives a closed connection. Its channel is over, like for `send`, or already its relaunch's.
      if (running.stopping) return STOPPED_WHILE_STARTING
      broker.applyCreateResult(running.request.id, result)
      return result
    } finally {
      running.opening = false
    }
  }

  const openProviderSession = async (running: RunningAgent): Promise<AgentCreateResult> => {
    send(running, { type: 'status', status: 'starting' })
    try {
      let modes: AgentModeState | undefined
      let models: AgentModelState | undefined
      let efforts: AgentEffortState | undefined
      const configureOptions = (configOptions?: SessionConfigOption[] | null): void => {
        const modelSelector = modelSelectorFromConfigOptions(configOptions)
        running.modelConfigId = modelSelector?.configId
        models = modelSelector?.models
        const effortSelector = effortSelectorFromConfigOptions(configOptions)
        running.effortConfigId = effortSelector?.configId
        efforts = effortSelector?.efforts
      }
      const configure = (response: {
        modes?: Parameters<typeof simplifyModes>[0]
        configOptions?: SessionConfigOption[] | null
      }): void => {
        modes = simplifyModes(response.modes)
        configureOptions(response.configOptions)
      }
      const baseConfiguration = withAdditionalDirectories(
        sessionSkillsConfiguration(running.request.provider, running.request.cwd, toucanSkillsRoot),
        [
          ...(running.request.additionalDirectories ?? []),
          ...(isOrchestrator(running.request)
            ? [join(toucanSkillsRoot ?? options.appPath, PROJECT_SKILLS_DIRECTORY, 'skills', 'orchestrate')]
            : []),
          ...(sessionOutcomesDirectory
            ? [
                sessionOutcomesDirectory,
                join(toucanSkillsRoot ?? options.appPath, PROJECT_SKILLS_DIRECTORY, 'skills', 'session-records')
              ]
            : []),
          ...(options.messaging
            ? [
                join(
                  toucanSkillsRoot ?? options.appPath,
                  PROJECT_SKILLS_DIRECTORY,
                  ...SESSION_MESSAGING_SKILL_DIRECTORY
                )
              ]
            : []),
          // A Codex session's plugin skills: codex-acp finds skills only under an additional
          // directory's `.agents/skills`, which these Toucan-owned roots link to the plugin's own.
          ...running.plugins.flatMap((plugin) => (plugin.codex?.skillsRoot ? [plugin.codex.skillsRoot] : []))
        ]
      )
      // Codex carries the same instruction in its launch-scoped CODEX_CONFIG instead.
      const pluginConfiguration =
        running.request.provider === 'claude'
          ? withClaudePlugins(baseConfiguration, running.plugins)
          : baseConfiguration
      // Not an orchestrator's: it may not hold its turn with subagents (`ORCHESTRATOR_DISALLOWED_TOOLS`).
      const delegatingConfiguration =
        running.request.provider === 'claude' &&
        running.routineDelegation?.status === 'configured' &&
        !isOrchestrator(running.request)
          ? withClaudeDelegation(pluginConfiguration, running.routineDelegation)
          : pluginConfiguration
      // The Codex half of the same pointer rides on `CODEX_CONFIG` at launch instead, which is why
      // this one is Claude-only rather than a provider-neutral step.
      const skillsConfiguration =
        running.request.provider === 'claude' && sessionOutcomesDirectory
          ? withSessionInstruction(
              delegatingConfiguration,
              sessionOutcomeInstructionFor(sessionOutcomesDirectory, toucanSkillsRoot ?? options.appPath)
            )
          : delegatingConfiguration
      // Every Claude session when messaging is wired, the orchestrator's included: it may ask, even
      // though it is never asked. Codex carries the same pointer in its CODEX_CONFIG at launch.
      const messagingConfiguration =
        running.request.provider === 'claude' && options.messaging
          ? withSessionInstruction(
              skillsConfiguration,
              sessionMessagingInstructionFor(toucanSkillsRoot ?? options.appPath)
            )
          : skillsConfiguration
      // An orchestrator's first prompt is its task; what to do with it rides the system prompt, so
      // no slash command is needed. Carried by role, even if the grant failed: the CLI then says
      // plainly that the token is missing rather than the session not knowing it orchestrates.
      // Codex carries the same instruction in its launch-scoped CODEX_CONFIG instead.
      const orchestratingConfiguration =
        running.request.provider === 'claude' && isOrchestrator(running.request)
          ? withOrchestratorToolLimits(
              withSessionInstruction(
                messagingConfiguration,
                orchestratorInstructionFor(toucanSkillsRoot ?? options.appPath, running.scratchPath, running.request.id)
              )
            )
          : running.request.provider === 'claude' && options.scratchDirectory && isOrdinaryChat(running.request)
            ? withSessionInstruction(messagingConfiguration, CHAT_KEEP_FILES_RULE)
            : messagingConfiguration
      // Every Claude session, not only ticket sessions: the outcome record and the renderer's final
      // answer depend on the boundary of an autonomous cycle as much as the orchestrator's wake does.
      // The guard alone is optional (`RunningAgent.commandGuard`). The forwarded messages are not a
      // safety feature and stay either way.
      // An orchestrator and its ticket sessions are prompted with text Toucan composed, which the
      // adapter stamps as human-typed: the `ultracode` keyword must not start a workflow in them.
      const guardedConfiguration = running.commandGuard
        ? withCommandGuard(orchestratingConfiguration, commandGuardSettings(process.execPath, running.commandGuard))
        : orchestratingConfiguration
      const sessionConfiguration =
        running.request.provider === 'claude'
          ? withForwardedSdkMessages(
              isOrchestrator(running.request) || running.request.orchestrated
                ? withWorkflowKeywordTriggerOff(guardedConfiguration)
                : guardedConfiguration
            )
          : orchestratingConfiguration
      // Included only when a terminal edge stands at this creation; a session without one carries
      // zero extra tokens. An edge drawn later is adopted by a canvas-driven restart at a safe
      // boundary, and removal forces nothing - the registry already refuses at call time.
      const terminalContextServer = await options.terminalContext?.serverFor(running.request.id)
      const toucanServers: McpServer[] = terminalContextServer ? [terminalContextServer] : []
      // Empty for Claude, which starts a plugin's servers from its folder.
      const pluginServers = codexPluginMcpServers(running.plugins, toucanServers, running.environment)
      const mcpServers: McpServer[] = [...toucanServers, ...pluginServers.servers]
      // Fork-then-load: `session/fork` copies the parent's transcript to a new session id and
      // returns only that id - it registers no live session - so the child is opened by falling
      // into the very load path a resume takes (same replay capture, same configure), and owns a
      // distinct conversation id by construction. A reopen of an already-forked launch (the
      // reauth path) loads the child it already has rather than forking a second copy.
      let loadSessionId = running.request.sessionId ?? running.sessionId
      if (running.request.forkFromSessionId) {
        loadSessionId =
          running.forkedSessionId ??
          (
            await running.context.request(methods.agent.session.fork, {
              sessionId: running.request.forkFromSessionId,
              cwd: running.request.cwd,
              mcpServers,
              ...sessionConfiguration
            })
          ).sessionId
        if (!loadSessionId) throw new Error('The agent did not return a session ID for the fork.')
        // Recorded *before* the load, which is the only order the reopen above can rely on - and
        // onto `forkedSessionId`, not `sessionId`, because what exists at this point is a
        // transcript the adapter copied, not a session anything may be prompted through.
        running.forkedSessionId = loadSessionId
      }
      let resumed = false
      let replay: AgentEvent[] | undefined
      if (loadSessionId) {
        replay = []
        running.replayEvents = replay
        running.replayMessageSequence = 0
        markReplayMessageBoundary(running)
        let response
        try {
          response = await running.context.request(methods.agent.session.load, {
            sessionId: loadSessionId,
            cwd: running.request.cwd,
            mcpServers,
            ...sessionConfiguration
          })
        } finally {
          running.replayEvents = undefined
        }
        running.sessionId = loadSessionId
        configure(response)
        resumed = true
      }
      if (!resumed) {
        const response = await running.context.request(methods.agent.session.new, {
          cwd: running.request.cwd,
          mcpServers,
          ...sessionConfiguration
        })
        running.sessionId = response.sessionId
        configure(response)
      }
      const sessionId = running.sessionId
      if (!sessionId) throw new Error('The agent did not return a session ID.')
      running.orchestratorGrant?.setConversation(sessionId)
      // A fresh session or a fork is given a mode: a fork is a new conversation, and inheriting its
      // source's mode would carry a Bypass over unnoticed. A session loaded as itself - resumed, or
      // reopened by a restart - continues in the mode its own transcript carries.
      // The default never replaces Manual: it is stricter than Auto, and what claude-agent-acp starts
      // a model without Auto in - asking for Auto there would run it as Accept edits.
      const startMode =
        resumed && !running.request.forkFromSessionId
          ? undefined
          : (running.request.permissionMode ??
            (modes?.currentModeId === 'default' ? undefined : DEFAULT_START_MODE[running.request.provider]))
      if (
        startMode &&
        modes?.availableModes.some((mode) => mode.id === startMode) &&
        modes.currentModeId !== startMode
      ) {
        running.reportedModeId = undefined
        await running.context.request(methods.agent.session.setMode, { sessionId, modeId: startMode })
        modes = { ...modes, currentModeId: running.reportedModeId ?? startMode }
      }
      if (models) {
        const applied = await applySavedModel(running, models)
        models = applied.models
        if (applied.configOptions) configureOptions(applied.configOptions)
      }
      if (efforts) efforts = await applySavedEffort(running, efforts)
      if (models) rememberModels(running, models)
      if (efforts) rememberEfforts(running, efforts)
      if (running.request.provider === 'claude' && models) {
        lastClaudeSessionModelIds = models.availableModels.map((model) => model.id)
        // The one check that could not happen before launch: a worker the session does not list
        // would be substituted by the CLI, so the record turns unavailable and says so.
        if (running.routineDelegation?.status === 'configured')
          running.routineDelegation = appliedClaudeDelegation(
            running.routineDelegation,
            lastClaudeSessionModelIds,
            environment
          )
      }
      running.authRequired = false
      send(running, { type: 'session', sessionId })
      if (modes) send(running, { type: 'modes', modes })
      if (models) send(running, { type: 'models', models })
      if (efforts) send(running, { type: 'efforts', efforts })
      // Reopening an existing agent never replays the notification that first advertised these.
      if (running.cachedCommands?.length) send(running, { type: 'commands', commands: running.cachedCommands })
      // Reopening an agent whose background tasks outlived the renderer that watched them: the
      // `starting` above reset the count for every subscriber, so this is what restores it.
      send(running, {
        type: 'status',
        status: 'ready',
        ...(running.backgroundTasks > 0 ? { backgroundTasks: running.backgroundTasks } : {})
      })
      // After `ready`, so the status line keeps showing it: a plugin the user enabled and the session
      // does without is theirs to hear about, but never a reason not to launch. Told once per launch;
      // a reopen of the same agent has nothing new to say.
      if (running.pluginNotices) {
        const notices = [...running.pluginNotices, ...pluginServers.notices]
        if (notices.length > 0) send(running, { type: 'error', message: notices.join(' ') })
        running.pluginNotices = null
      }
      return {
        ok: true,
        status: 'ready',
        sessionId,
        imageSupport: running.imageSupport,
        forkSupport: running.forkSupport,
        ...(modes ? { modes } : {}),
        ...(models ? { models } : {}),
        ...(efforts ? { efforts } : {}),
        ...(running.cachedCommands?.length ? { commands: running.cachedCommands } : {}),
        ...(running.routineDelegation ? { routineDelegation: running.routineDelegation } : {}),
        ...(terminalContextServer ? { terminalContext: true } : {}),
        ...(replay?.length ? { replay } : {})
      }
    } catch (error) {
      if (isAuthRequired(error)) {
        running.authRequired = true
        const models = running.cachedModels
        const efforts = running.cachedEfforts
        send(running, { type: 'auth', methods: running.authMethods })
        if (models) send(running, { type: 'models', models })
        if (efforts) send(running, { type: 'efforts', efforts })
        send(running, { type: 'status', status: 'auth_required' })
        return {
          ok: false,
          status: 'auth_required',
          authMethods: running.authMethods,
          imageSupport: running.imageSupport,
          forkSupport: running.forkSupport,
          ...(models ? { models } : {}),
          ...(efforts ? { efforts } : {}),
          ...(running.routineDelegation ? { routineDelegation: running.routineDelegation } : {})
        }
      }
      const message = running.authentication?.active() ? 'Sign-in did not restore this session.' : errorMessage(error)
      send(running, { type: 'error', message })
      return { ok: false, status: 'error', message }
    }
  }

  /**
   * `terminate` ends the adapter's process tree; teardown collects them to end all at once. Then a
   * ticket session's marked processes are ended in the background (`endOwnedProcesses`): the
   * orphans no walk from the adapter reaches, whether or not a worktree is removed - unless
   * `sweep` is false, for a quit after which the sweep could not finish. A quit therefore leaves
   * such orphans, as does a restart for those of launches before it: the marks live in memory
   * only, so the worktree's removal (`releaseFolder`) is what ends them then.
   *
   * `ended` is for a node that stays on the canvas: its channel is not retired but told this as the
   * session's exit, like that of an adapter that fell over on its own.
   */
  const stop = (
    id: string,
    terminate: (child: KillableProcess) => unknown = killProcessTree,
    { sweep = true, ended }: { sweep?: boolean; ended?: string } = {}
  ): void => {
    stopCounts.set(id, (stopCounts.get(id) ?? 0) + 1)
    const running = agents.get(id)
    // Before the channel goes or the session reads as exited: nothing after this could tell a client
    // that its prompts are over.
    if (running) cancelPendingPrompts(running)
    if (ended === undefined) {
      // Unconditional: an exited or stopped agent is already out of `agents`, but its channel
      // (snapshot and subscribers, the owner's forwarding among them) must still be retired, or the
      // renderer's kill-then-recreate cycle would stack a second owner subscription per restart.
      broker.close(id)
    } else {
      // A launch still waiting for its grants has a channel but no agent yet; one that already
      // exited has said so itself.
      const status = broker.snapshot(id)?.status
      if (status !== undefined && status !== 'exited') broker.end(id, ended)
      running?.sessionOutcomes?.finalize()
    }
    const owners = [...(exitedOwners.get(id) ?? []), ...(running?.processOwner ? [running.processOwner] : [])]
    exitedOwners.delete(id)
    const endLeftovers = (): void => {
      if (sweep && owners.length > 0) void endOwned(owners).catch(() => undefined)
    }
    if (!running) {
      endLeftovers()
      return
    }
    running.wakeGate?.dispose()
    running.stopping = true
    clearBackgroundTasks(running)
    running.authentication?.dispose()
    running.orchestratorGrant?.revoke()
    running.messagingGrant?.revoke()
    // The whole tree, not the adapter alone: the dev servers and watchers its tool shells started
    // would otherwise outlive the session, on Windows even while their parents still run. Ended
    // before the pipe closes: an adapter that exits on its closed input takes its CLI with it, and
    // the shells below are then orphans no walk from the adapter reaches.
    const connection = running.connection
    void Promise.resolve(terminate(running.process))
      .finally(() => connection.close())
      .finally(endLeftovers)
    agents.delete(id)
  }

  /**
   * Splits a prompt into its two genuinely different moments: whether the session *accepts* it,
   * which is decided synchronously here, and how the resulting turn ends, which can be minutes
   * later. Callers that want a delivery acknowledgement (`startPrompt`) must not be made to wait
   * for a turn outcome, and callers that want the outcome (`prompt`) must not have to re-derive
   * acceptance - so both read this one decision. Marking the session busy is part of accepting,
   * and it happens before this returns, so two concurrent prompts cannot both be accepted.
   */
  const beginTurn = (
    id: string,
    content: AgentPromptContent
  ): { refusal: AgentPromptResult } | { turn: Promise<AgentPromptResult> } => {
    const running = agents.get(id)
    if (!running?.sessionId) return { refusal: SESSION_NOT_READY }
    const guard = promptGuard(running)
    if (guard) return { refusal: { ...guard, undelivered: true } }
    if (running.busy) return { refusal: { ok: false, message: 'The agent session is busy.', undelivered: true } }
    const blocks = toPromptBlocks(content)
    const imageGuard = imageCapabilityGuard(running, blocks)
    if (imageGuard) return { refusal: imageGuard }
    running.busy = true
    // The adapter runs this prompt once the autonomous cycle in flight is over, so the prompt's own
    // boundary is the one that settles both; closing the cycle here would report it finished early.
    running.autonomousTurn = undefined
    publishUserMessage(running, content)
    send(running, { type: 'status', status: 'working' })
    return { turn: settleTurn(running, running.sessionId, blocks) }
  }

  /**
   * Agent output with no `session/prompt` in flight is an autonomous cycle (see
   * `FORWARDED_SDK_MESSAGES`): reported as working, like any turn, so `status` stops reading
   * ready while the agent is plainly at work. Opened only by output the agent authors - a message, a
   * thought, a new tool call - never by a late `tool_call_update` or usage report, which can trail a
   * turn that already ended and would leave a cycle open that no result will ever close. The CLI's
   * own `running` (`quiet`) opens one too, so a finished task's wake never reads Idle in the gap
   * before the agent's first output; that cycle only becomes a turn once the agent produces
   * output or a result - a `running` that goes straight back to `idle` reports no boundary.
   */
  const openAutonomousTurn = (running: RunningAgent, quiet = false): void => {
    if (running.busy || running.replayEvents || !running.sessionId) return
    if (running.autonomousTurn) {
      if (!quiet) running.autonomousTurn.quiet = false
      return
    }
    running.autonomousTurn = { turnId: crypto.randomUUID(), cancelRequested: false, quiet }
    send(running, { type: 'status', status: 'working' })
  }

  /** Ends the open autonomous cycle with the same events a prompted turn's boundary publishes. */
  const closeAutonomousTurn = (running: RunningAgent, signal: AutonomousTurnSignal): void => {
    const turn = running.autonomousTurn
    if (!turn || running.busy) return
    running.autonomousTurn = undefined
    if (turn.quiet && signal.end === 'idle') {
      // Nothing happened: no answer to record and nobody to wake, only the status to settle.
      send(running, { type: 'status', status: 'ready' })
      running.wakeGate?.flush()
      return
    }
    const boundary: AgentEvent = turn.cancelRequested
      ? { type: 'turn_cancelled', turnId: turn.turnId, message: 'Stopped by you.' }
      : signal.end === 'result' && signal.failed
        ? {
            type: 'turn_failed',
            turnId: turn.turnId,
            message: signal.message ?? 'The agent could not finish the work it resumed on its own.'
          }
        : { type: 'turn_complete', stopReason: signal.end === 'result' ? signal.stopReason : 'end_turn' }
    sendBoundary(running, boundary)
    send(running, { type: 'status', status: 'ready' })
    running.wakeGate?.flush()
  }

  /**
   * Main is the author of the user message. Neither adapter replays a live prompt back as a
   * `user_message_chunk` (only `session/load` does), and the desktop's own bubble is renderer-local
   * state no other client can see - so the one place every accepted prompt passes through, whatever
   * its origin (renderer IPC, the remote socket), publishes it once to the broker. It is published
   * at acceptance, ahead of `status: 'working'`, so every host folds it into the same transcript
   * position; the desktop consumes it as the echo of its optimistic bubble (`pendingSentRef`).
   */
  const publishUserMessage = (running: RunningAgent, content: AgentPromptContent): void => {
    const text = promptText(content)
    if (text.length === 0) return
    send(running, { type: 'message', role: 'user', messageId: crypto.randomUUID(), text })
  }

  const settleTurn = async (
    running: RunningAgent,
    sessionId: string,
    blocks: AgentPromptBlock[]
  ): Promise<AgentPromptResult> => {
    try {
      const turn = await settleAgentTurn(
        crypto.randomUUID(),
        running.context.request(methods.agent.session.prompt, {
          sessionId,
          prompt: blocks
        }),
        running.authMethods
      )
      if (turn.authRequired) running.authRequired = true
      for (const event of turn.events) {
        settleCodexShells(running, event)
        sendBoundary(running, event)
      }
      return turn.result
    } finally {
      running.busy = false
      running.wakeGate?.flush()
    }
  }

  const runPrompt = async (id: string, content: AgentPromptContent): Promise<AgentPromptResult> => {
    const started = beginTurn(id, content)
    return 'refusal' in started ? started.refusal : started.turn
  }

  const promptWhenIdle = async (id: string, content: AgentPromptContent): Promise<AgentPromptResult> => {
    const running = agents.get(id)
    if (!running?.sessionId) return SESSION_NOT_READY
    if (!running.wakeGate || !running.busy) return runPrompt(id, content)
    return running.wakeGate.enqueue(content)
  }

  return {
    async create(request, owner): Promise<AgentCreateResult> {
      // Refused before anything is spawned or subscribed: resuming a session and forking one are
      // two different launches, and a request naming both has no readable intent.
      if (request.sessionId && request.forkFromSessionId) {
        return {
          ok: false,
          status: 'error',
          message: 'A session cannot both resume and fork: pass sessionId or forkFromSessionId, never both.'
        }
      }
      const existing = agents.get(request.id)
      if (existing) {
        const result = await openSession(existing)
        // A reloaded window starts from an empty transcript while the agent still waits. Sent to that
        // window alone: publishing them again would wake the orchestrator for the same question.
        const waiting = broker.snapshot(request.id)
        const tell = (event: AgentEvent): void => {
          if (!owner.isDestroyed()) owner.send(AGENT_CHANNELS.event, { id: request.id, event })
        }
        for (const { id, ...approval } of waiting ? openApprovals(waiting) : [])
          tell({ type: 'approval', approvalId: id, ...approval })
        for (const decision of waiting?.decisionRequests ?? []) tell({ type: 'decision_request', request: decision })
        return result
      }

      let path: string
      try {
        path = options.resolveAdapter?.(request.provider) ?? adapterPath(request.provider)
      } catch (error) {
        return { ok: false, status: 'error', message: error instanceof Error ? error.message : String(error) }
      }
      if (!existsSync(path)) {
        return { ok: false, status: 'error', message: `The ${request.provider} ACP adapter is not installed.` }
      }

      // An exited session keeps its channel until its node relaunches, and a reloaded window does so
      // without the `kill` that retires it: left standing, this window would hear every event twice.
      if (broker.snapshot(request.id)?.status === 'exited') broker.close(request.id)

      // Subscriber #1: the creating renderer, receiving the same fanned-out stream any other
      // client would. Retired by the broker.close of the node's `kill`.
      broker.subscribe(request.id, (event) => {
        if (!owner.isDestroyed()) owner.send(AGENT_CHANNELS.event, { id: request.id, event })
      })

      // Subscriber #2 where the index is wired: another reader of the same stream, retired by the
      // same `broker.close`. Its context is read per boundary rather than captured here, because
      // the provider's conversation id only exists once the session has opened.
      const outcomeWatch = options.sessionOutcomes?.watch(request.id, () => {
        const running = agents.get(request.id)
        return running
          ? {
              provider: running.request.provider,
              conversationId: running.sessionId ?? null,
              projectPath: running.request.cwd
            }
          : null
      })

      // Read before launch: the delegation policy consults the same account model cache the
      // pre-auth model list is seeded from, and the policy travels only in the launch environment.
      const cachedModels =
        request.provider === 'codex' && options.codexHome
          ? readCachedCodexModels(options.codexHome, request.modelId)
          : undefined
      const delegation = !request.routineDelegation
        ? undefined
        : request.provider === 'codex'
          ? appliedCodexDelegation(
              request.routineDelegation,
              cachedModels?.availableModels.map((model) => model.id)
            )
          : appliedClaudeDelegation(request.routineDelegation, lastClaudeSessionModelIds, environment)
      // The conditional awaits keep a launch with neither an orchestrator grant nor a guard-preferences
      // seam spawning synchronously within `create`, which the launch tests observe.
      const stopsBeforeGrant = stopCounts.get(request.id) ?? 0
      const stoppedSince = (): boolean => (stopCounts.get(request.id) ?? 0) !== stopsBeforeGrant
      /** This launch failed or broke, unless it was stopped already: its id may be a relaunch's by now. */
      const fail = (message: string): void => {
        if (!stoppedSince()) stop(request.id, undefined, { ended: message })
      }
      // The main checkout when the session runs in a worktree. A canvas that cannot be read costs
      // the distinction, not the launch.
      const projectDirectory = options.projectPathFor
        ? ((await options.projectPathFor(request.cwd).catch(() => undefined)) ?? request.cwd)
        : request.cwd
      // A worktree inherits its project's plugins. The registry already turns every plugin it
      // cannot use into a notice; this catch is for the seam itself.
      const sessionPlugins = options.plugins
        ? await options.plugins
            .forSession({ provider: request.provider, projectPath: projectDirectory })
            .catch((error: unknown) => ({
              plugins: [],
              notices: [`Plugins were skipped for this session: ${errorMessage(error)}`]
            }))
        : { plugins: [], notices: [] }
      const guardFiles =
        request.commandGuard === false
          ? null
          : options.commandGuard
            ? await options.commandGuard.launch()
            : commandGuardFiles(toucanSkillsRoot ?? options.appPath)
      const orchestratorGrant = isOrchestrator(request)
        ? await options.orchestrator?.grant(request.id, { provider: request.provider, projectPath: projectDirectory })
        : undefined
      const scratch =
        isOrchestrator(request) && options.scratchDirectory
          ? await options.scratchDirectory(projectDirectory).catch(() => undefined)
          : undefined
      const scratchPath = scratch?.ok ? scratch.path : undefined
      const messagingGrant = options.messaging ? await options.messaging.grant(request.id) : undefined
      // The node was closed while its guard preferences or grants were pending: nothing holds the
      // handles to revoke the grants.
      if (stoppedSince()) {
        orchestratorGrant?.revoke()
        messagingGrant?.revoke()
        return STOPPED_WHILE_STARTING
      }
      const processOwner = request.orchestrated ? newProcessOwner() : undefined
      const baseEnvironment = agentProcessEnvironment(environment, request.id, {
        orchestrator: orchestratorGrant?.environment,
        messaging: messagingGrant?.environment,
        projectDirectory,
        orchestrated: request.orchestrated,
        processOwner
      })
      const delegatingEnvironment =
        request.provider === 'codex' && delegation?.status === 'configured'
          ? withCodexDelegationEnvironment(baseEnvironment, delegation)
          : baseEnvironment
      // Layered second, so a user's own `developer_instructions` stay first and the delegation
      // policy keeps its place; `withCodexSessionConfig` appends rather than replaces.
      const outcomeEnvironment =
        request.provider === 'codex' && sessionOutcomesDirectory
          ? withCodexSessionConfig(delegatingEnvironment, {
              developer_instructions: sessionOutcomeInstructionFor(
                sessionOutcomesDirectory,
                toucanSkillsRoot ?? options.appPath
              )
            })
          : delegatingEnvironment
      const messagingEnvironment =
        request.provider === 'codex' && options.messaging
          ? withCodexSessionConfig(outcomeEnvironment, {
              developer_instructions: sessionMessagingInstructionFor(toucanSkillsRoot ?? options.appPath)
            })
          : outcomeEnvironment
      const orchestratingEnvironment =
        request.provider === 'codex' && isOrchestrator(request)
          ? withCodexSessionConfig(messagingEnvironment, {
              developer_instructions: orchestratorInstructionFor(
                toucanSkillsRoot ?? options.appPath,
                scratchPath,
                request.id
              )
            })
          : request.provider === 'codex' && options.scratchDirectory && isOrdinaryChat(request)
            ? withCodexSessionConfig(messagingEnvironment, { developer_instructions: CHAT_KEEP_FILES_RULE })
            : messagingEnvironment
      // Claude's half of the same lines rides `_meta.systemPrompt` with the plugin folders.
      const pluginLines = request.provider === 'codex' ? pluginInstruction(sessionPlugins.plugins) : undefined
      const pluginEnvironment = pluginLines
        ? withCodexSessionConfig(orchestratingEnvironment, { developer_instructions: pluginLines })
        : orchestratingEnvironment
      // Beside `CODEX_CONFIG`, not in it: Codex ignores hooks there (`command-guard.ts`). Without a
      // bundled binary the adapter's own `codex.js` cannot start Codex either, so the launch goes
      // ahead and fails the way it always has rather than for a new reason.
      const bundledCodex = request.provider === 'codex' && guardFiles ? resolveBundledCodex(path) : null
      const agentEnvironment =
        bundledCodex && guardFiles
          ? {
              ...pluginEnvironment,
              ...codexCommandGuardEnvironment({ runtime: process.execPath, codex: bundledCodex, files: guardFiles })
            }
          : pluginEnvironment
      const launch = buildAgentProcessLaunch(process.execPath, path, request.cwd, agentEnvironment)
      const child = (options.spawnAgent ?? spawnAgentProcess)(launch)
      const pendingApprovals = new Map<string, PendingApproval>()
      const pendingElicitations = new Map<string, PendingElicitation>()
      let running: RunningAgent
      const app = client({ name: 'Toucan' })
        .onNotification(methods.client.session.update, ({ params }) => {
          const update = params.update
          if (
            update.sessionUpdate !== 'user_message_chunk' &&
            update.sessionUpdate !== 'agent_message_chunk' &&
            update.sessionUpdate !== 'agent_thought_chunk'
          )
            markReplayMessageBoundary(running)
          if (
            update.sessionUpdate === 'agent_message_chunk' ||
            update.sessionUpdate === 'agent_thought_chunk' ||
            update.sessionUpdate === 'tool_call'
          )
            openAutonomousTurn(running)
          if (
            update.sessionUpdate === 'user_message_chunk' &&
            update.content.type === 'text' &&
            // Only `session/load` replay may author user messages from the adapter's side: a live
            // one would be a second copy of the prompt `publishUserMessage` already published for
            // this turn, and dropping it here spares every client a dedupe of its own.
            running.replayEvents &&
            !isInternalNotificationText(update.content.text)
          ) {
            send(running, {
              type: 'message',
              role: 'user',
              messageId: messageIdForUpdate(running, update.messageId, 'user'),
              text: update.content.text
            })
          } else if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            const presentation = assistantPresentationFromMeta(update._meta)
            send(running, {
              type: 'message',
              role: 'assistant',
              messageId: messageIdForUpdate(running, update.messageId, 'assistant', presentation),
              text: update.content.text,
              ...(presentation ? { presentation } : {})
            })
          } else if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'image') {
            // An assistant's own picture arrives as a chunk of the same message its prose does,
            // just with `image` content - so it folds onto that message rather than becoming one
            // of its own, and contributes no text (issue #174).
            const presentation = assistantPresentationFromMeta(update._meta)
            send(running, {
              type: 'message',
              role: 'assistant',
              messageId: messageIdForUpdate(running, update.messageId, 'assistant', presentation),
              text: '',
              images: [imageContentFrom(update.content)],
              ...(presentation ? { presentation } : {})
            })
          } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
            send(running, {
              type: 'message',
              role: 'thought',
              messageId: messageIdForUpdate(running, update.messageId, 'thought'),
              text: update.content.text
            })
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            // Recorded first and forwarded second: `a?.b(f())` would skip `f()` entirely whenever
            // no index is wired, taking the session's own write attribution down with it.
            const written = recordWrittenLocations(running, update)
            if (written.length) running.sessionOutcomes?.recordWrites(written)
            trackCodexShell(running, update)
            send(running, { type: 'activity', activity: activityFromUpdate(update) })
          } else if (update.sessionUpdate === 'plan') {
            send(running, { type: 'plan', entries: update.entries })
          } else if (update.sessionUpdate === 'current_mode_update') {
            running.reportedModeId = update.currentModeId
            send(running, {
              type: 'modes',
              modes: {
                currentModeId: update.currentModeId,
                availableModes: []
              }
            })
          } else if (update.sessionUpdate === 'config_option_update') {
            const modelSelector = modelSelectorFromConfigOptions(update.configOptions)
            if (modelSelector) {
              running.modelConfigId = modelSelector.configId
              rememberModels(running, modelSelector.models)
              send(running, { type: 'models', models: modelSelector.models })
            }
            const effortSelector = effortSelectorFromConfigOptions(update.configOptions)
            if (effortSelector) {
              running.effortConfigId = effortSelector.configId
              rememberEfforts(running, effortSelector.efforts)
              send(running, { type: 'efforts', efforts: effortSelector.efforts })
            } else if (running.effortConfigId || running.cachedEfforts) {
              running.effortConfigId = undefined
              rememberEfforts(running, undefined)
              send(running, { type: 'efforts', efforts: null })
            }
          } else if (update.sessionUpdate === 'available_commands_update') {
            running.cachedCommands = simplifyAvailableCommands(update.availableCommands)
            send(running, { type: 'commands', commands: running.cachedCommands })
          } else if (update.sessionUpdate === 'usage_update') {
            send(running, {
              type: 'usage',
              used: update.used,
              size: update.size,
              ...(update.cost ? { cost: { amount: update.cost.amount, currency: update.cost.currency } } : {})
            })
          }
        })
        .onNotification(
          CLAUDE_SDK_MESSAGE_NOTIFICATION,
          (params: unknown) => params as { message?: unknown },
          ({ params }) => {
            const message = params?.message
            const types = backgroundTaskTypes(message)
            if (types) setBackgroundTasks(running, types)
            // The cycle a finished task wakes opens on the CLI's own `running`, not on the agent's
            // first output: the count has just dropped, and the gap until that output would read
            // Idle between Background and Working.
            if (isSdkRunning(message)) openAutonomousTurn(running, true)
            const signal = autonomousTurnSignal(message)
            if (signal) closeAutonomousTurn(running, signal)
          }
        )
        .onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
          const approvalId = crypto.randomUUID()
          // Not `options`: that is the manager's own construction argument in every enclosing
          // scope here, and shadowing it hides the very seam these handlers are injected through.
          const permissionOptions: AgentPermissionOption[] = params.options.map((option) => ({
            id: option.optionId,
            label: option.name,
            kind: option.kind
          }))
          send(running, {
            type: 'approval',
            approvalId,
            title: agentPermissionTitle(params.toolCall),
            options: permissionOptions,
            activity: activityFromUpdate(params.toolCall)
          })
          return new Promise((resolve) => {
            pendingApprovals.set(approvalId, {
              resolve,
              optionIds: new Set(permissionOptions.map((option) => option.id))
            })
            onWithdrawn(signal, () => settleApproval(running, approvalId))
          })
        })
        .onRequest(methods.client.elicitation.create, async ({ params, signal }) => {
          const elicitation = params
          if (elicitation.mode === 'url' && 'url' in elicitation && typeof elicitation.url === 'string') {
            const authentication = running.authentication?.elicit(elicitation.url, elicitation.message)
            if (authentication) return authentication
            if (!(await openWebUrl(elicitation.url, (url) => shell.openExternal(url))))
              return elicitationNotShown('its link could not be opened in a browser')
            send(running, { type: 'status', status: 'starting', message: elicitation.message })
            send(running, { type: 'auth_link', url: elicitation.url })
            return { action: 'accept' as const }
          }
          if (elicitation.mode === 'form' && 'requestedSchema' in elicitation) {
            const questions = decisionQuestions(elicitation)
            if (questions.length === 0) return elicitationNotShown('it has no question that can be rendered')
            const requestId = crypto.randomUUID()
            send(running, {
              type: 'decision_request',
              request: { id: requestId, message: elicitation.message, questions }
            })
            return new Promise((resolve) => {
              pendingElicitations.set(requestId, { resolve })
              onWithdrawn(signal, () => settleElicitation(running, requestId))
            })
          }
          return elicitationNotShown('its elicitation mode is not supported')
        })

      const stream = ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
      )
      const connection = app.connect(stream)
      running = {
        request,
        owner,
        process: child,
        connection,
        context: connection.agent,
        adapterPath: path,
        authMethods: [],
        // The very environment the adapter was launched with, so a terminal sign-in re-launch
        // and the running adapter cannot disagree about who this node is.
        environment: agentEnvironment,
        ...(processOwner ? { processOwner } : {}),
        ...(delegation ? { routineDelegation: delegation } : {}),
        ...(orchestratorGrant ? { orchestratorGrant } : {}),
        ...(scratchPath ? { scratchPath } : {}),
        ...(messagingGrant ? { messagingGrant } : {}),
        commandGuard: guardFiles,
        plugins: sessionPlugins.plugins,
        pluginNotices: sessionPlugins.notices,
        cachedModels,
        pendingApprovals,
        pendingElicitations,
        recentWrites: [],
        ...(outcomeWatch ? { sessionOutcomes: outcomeWatch } : {}),
        busy: false,
        backgroundTasks: 0,
        backgroundTaskTypes: {},
        openShellCalls: new Set(),
        backgroundShellCalls: new Set(),
        stopping: false,
        authRequired: false,
        opening: true,
        imageSupport: false,
        forkSupport: false,
        steeringSupport: false
      }
      running.wakeGate = createPromptWakeGate<AgentPromptContent>({
        deliver: (content) => runPrompt(request.id, content),
        busy: () => running.busy
      })
      agents.set(request.id, running)

      // Only the tail is kept: it is what an unexpected exit is logged with, and an adapter that
      // chatters on stderr for hours must not grow this without bound.
      let stderrTail = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (data: string) => {
        // Login diagnostics can contain a device code, URL or a provider's echoed callback.
        // They belong only to the ephemeral sign-in state, never exit logs or progress events.
        if (running.authentication?.active()) return
        stderrTail = (stderrTail + data).slice(-ADAPTER_STDERR_TAIL_CHARS)
        // Only the opening phase reports stderr as progress; see `RunningAgent.opening`.
        if (!running.opening) return
        const message = startingProgressFrom(data)
        if (message) send(running, { type: 'status', status: 'starting', message })
      })
      // `ChildProcess` emits `'error'` for a spawn that never happened (EMFILE/EAGAIN/EACCES) and
      // for a `kill()` the OS refused. `src/main` installs no `uncaughtException` handler, so an
      // unlistened emit is a crash dialog over the whole app rather than one node reporting that
      // its adapter could not start - and `'exit'` does not necessarily follow, so this reports
      // and tears down itself.
      running.authentication = createProviderAuthentication({
        provider: request.provider,
        methods: () => running.authMethods,
        required: () => running.authRequired,
        canStart: () =>
          !running.busy &&
          !running.opening &&
          !running.stopping &&
          ![...agents.values()].some(
            (other) =>
              other !== running && other.request.provider === request.provider && other.authentication?.active()
          ),
        launchTerminal: (method) =>
          (options.spawnAgent ?? spawnAgentProcess)(
            running.authProcess?.(method.args ?? []) ??
              buildAgentProcessLaunch(
                process.execPath,
                running.adapterPath,
                running.request.cwd,
                running.environment,
                method.args
              )
          ),
        authenticateAgent: (methodId) => running.context.request(methods.agent.authenticate, { methodId }),
        reopen: () => openSession(running),
        publish: (event) => send(running, event),
        openLink: (url) => {
          // A missing desktop browser handler costs only auto-open; the actionable link remains.
          void openWebUrl(url, (target) => shell.openExternal(target)).catch(() => false)
        },
        writeCode: writeAuthCode
      })
      child.on('error', (error) => {
        // No `stopping` guard of its own: `send` drops a publish of a stopped session and `fail`
        // leaves one alone, so a `kill()` the OS refused during teardown costs one no-op rather
        // than a second error in the transcript.
        const message = errorMessage(error)
        send(running, { type: 'error', message })
        fail(message)
      })
      child.on('exit', (code, signal) => {
        running.authentication?.dispose()
        if (agents.get(request.id) === running) agents.delete(request.id)
        // The adapter took its shells and subagents with it. The `exited` below resets every
        // subscriber's count (the reducer zeroes it on any status past ready/working).
        clearBackgroundTasks(running)
        cancelPendingPrompts(running)
        // A token outlives nothing: no process, no orchestrator to act for, no session to speak as.
        running.orchestratorGrant?.revoke()
        running.messagingGrant?.revoke()
        if (!running.stopping && running.processOwner) {
          exitedOwners.set(request.id, [...(exitedOwners.get(request.id) ?? []), running.processOwner])
        }
        // An adapter that fell over on its own retires no broker channel, so this is the only
        // place the index hears that the session is over. A stopped one has been finalized already,
        // by `stop` or its `broker.close`, and a second call changes nothing.
        running.sessionOutcomes?.finalize()
        if (!running.stopping || running.openFailed) {
          options.log?.(
            describeAdapterExit({
              provider: request.provider,
              nodeId: request.id,
              conversationId: request.sessionId,
              forkFromConversationId: request.forkFromSessionId,
              code,
              signal,
              stderrTail
            })
          )
        }
        if (!running.stopping) {
          send(running, {
            type: 'status',
            status: 'exited',
            message: `ACP adapter exited with code ${code ?? 'unknown'}.`
          })
        }
      })

      try {
        const initialized = await running.context.request(methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: {
            auth: { terminal: true },
            elicitation: { form: {}, url: {} },
            plan: {},
            // Not ACP's `terminal` capability (which would make us host live terminals for the
            // agent): this `_meta` flag is what both adapters gate their `terminal_output` /
            // `terminal_exit` notifications on. Without it claude-agent-acp folds a Bash result
            // into a fenced code block and reports no exit code at all, and the shell tool card
            // has nothing to show but prose. See `terminalChunkOf` in `shared/agent-activity.ts`.
            _meta: { terminal_output: true }
          },
          clientInfo: { name: 'toucan', title: 'Toucan', version: options.appVersion ?? '0.0.0-dev' }
        })
        running.authMethods = (initialized.authMethods ?? []).map(simplifyAuthMethod)
        running.imageSupport = initialized.agentCapabilities?.promptCapabilities?.image ?? false
        // `{}` advertises support; omitted or `null` both mean the adapter cannot fork.
        running.forkSupport = initialized.agentCapabilities?.sessionCapabilities?.fork != null
        const initializeMeta = initialized._meta as { steering?: { supported?: boolean } } | undefined
        // Codex ACP can answer steering by starting a turn outside `session/prompt`, which gives
        // Toucan no lifecycle to track and can race a second prompt into the same session. Keep its
        // follow-ups host-owned on the wake gate; Claude's adapter honours the idle-behaviour
        // contract above and retains its supported in-turn steering path.
        running.steeringSupport = running.request.provider === 'claude' && initializeMeta?.steering?.supported === true
        return await openSession(running)
      } catch (error) {
        const message = errorMessage(error)
        send(running, { type: 'error', message })
        running.openFailed = true
        fail(message)
        return { ok: false, status: 'error', message }
      }
    },

    prompt: promptWhenIdle,

    startPrompt(id, content): AgentPromptResult {
      const started = beginTurn(id, content)
      if ('refusal' in started) return started.refusal
      // Nothing awaits the turn: its outcome reaches every subscriber - the desktop renderer and
      // any remote client - as `turn_complete`/`turn_failed` events on the broker, which is where
      // a caller that only sent a message should be reading it from anyway.
      void started.turn.catch(() => {
        /* Every failure mode already reported itself as an event; there is no second channel. */
      })
      return { ok: true }
    },

    promptWhenIdle,

    async steerWhenBusy(id: string, content: AgentPromptContent): Promise<AgentPromptResult> {
      const running = agents.get(id)
      if (!running?.sessionId || !running.wakeGate || !running.busy || !running.steeringSupport) {
        return promptWhenIdle(id, content)
      }
      const { sessionId, wakeGate } = running
      const delivery = await deliverSteeredPrompt(
        (method, params) => running.context.request<SteeringResponse, typeof params>(method, params),
        sessionId,
        content
      )
      // Injected into the turn in flight, so accepted here rather than through `beginTurn` - and
      // only once the adapter has said so, since a published message cannot be taken back. The
      // cost is that assistant text streamed during that round trip lands ahead of it in the
      // shared transcript, where the desktop's optimistic bubble sits before it.
      if (delivery.outcome === 'injected') {
        publishUserMessage(running, content)
        return { ok: true }
      }
      // The adapter kept its hands off the content because the turn it was meant for had ended,
      // so this is no longer a follow-up to anything: it is an ordinary prompt, and it has to go
      // through the one path that marks the session busy, publishes the message and settles a
      // turn. It cannot call `runPrompt` outright, though - Toucan's own `session/prompt`
      // response travels the same stream and may be a microtask behind this one, leaving `busy`
      // briefly still set - so it parks on the same wake gate a steering-less adapter uses, and
      // is flushed from here too for the case where the boundary has already passed. `flush` is
      // a no-op while a delivery is in flight, so the two cannot double-send.
      if (delivery.outcome === 'promptRequired') {
        const queued = wakeGate.enqueue(content)
        if (!running.busy) wakeGate.flush()
        return queued
      }
      return delivery.result
    },

    async setMode(id, modeId): Promise<AgentPromptResult> {
      const running = agents.get(id)
      if (!running?.sessionId) return { ok: false, message: 'The agent session is not ready.' }
      try {
        await running.context.request(methods.agent.session.setMode, {
          sessionId: running.sessionId,
          modeId
        })
        return { ok: true }
      } catch (error) {
        const message = errorMessage(error)
        send(running, { type: 'error', message })
        return { ok: false, message }
      }
    },

    async setModel(id, modelId): Promise<AgentPromptResult> {
      const running = agents.get(id)
      if (!running) return { ok: false, message: 'The agent session is not running.' }
      if (!running.sessionId) {
        if (!running.cachedModels?.availableModels.some((model) => model.id === modelId)) {
          return { ok: false, message: 'That model is unavailable.' }
        }
        running.request.modelId = modelId
        send(running, {
          type: 'models',
          models: rememberModels(running, { ...running.cachedModels, currentModelId: modelId })
        })
        return { ok: true }
      }
      if (!running.modelConfigId) return { ok: false, message: 'This agent does not expose model selection.' }
      // Refused mid-turn, and refused *here* so both surfaces inherit one rule rather than each
      // greying out its own picker. Two things are wrong with swapping models under a running
      // turn. The provider's prompt cache is model-scoped, so the next request re-reads the whole
      // conversation uncached; worse, a thinking block is bound to the model that produced it, so
      // the incoming model picks the turn up without the reasoning behind the tool calls already
      // in it. Waiting for the boundary costs nothing - the turn is what is about to end anyway.
      if (running.busy) return { ok: false, message: MODEL_CHANGE_WHILE_BUSY }
      try {
        const response = await running.context.request(methods.agent.session.setConfigOption, {
          sessionId: running.sessionId,
          configId: running.modelConfigId,
          value: modelId
        })
        // Setting a model can reshape the agent's other selectors (effort levels, fast mode).
        const modelSelector = modelSelectorFromConfigOptions(response.configOptions)
        if (modelSelector) running.modelConfigId = modelSelector.configId
        // An accepted change is *always* published, exactly as an accepted effort change is. An
        // adapter that answers without restating its config options has still changed the model,
        // and a client with no renderer-local fold of its own - the phone - would otherwise be left
        // rendering the old one against a session running the new one, which is this selector's
        // whole failure mode (#185). The advertised list is carried over from the cache, since a
        // response that said nothing about the options did not retire any of them either.
        const models =
          modelSelector?.models ??
          (running.cachedModels ? { ...running.cachedModels, currentModelId: modelId } : undefined)
        if (models) {
          rememberModels(running, models)
          send(running, { type: 'models', models })
        }
        const effortSelector = effortSelectorFromConfigOptions(response.configOptions)
        if (effortSelector) {
          running.effortConfigId = effortSelector.configId
          rememberEfforts(running, effortSelector.efforts)
          send(running, { type: 'efforts', efforts: effortSelector.efforts })
        } else {
          running.effortConfigId = undefined
          rememberEfforts(running, undefined, Boolean(response.configOptions))
          send(running, { type: 'efforts', efforts: null })
        }
        running.request.modelId = modelId
        return { ok: true }
      } catch (error) {
        const message = errorMessage(error)
        send(running, { type: 'error', message })
        return { ok: false, message }
      }
    },

    async setEffort(id, effortId): Promise<AgentPromptResult> {
      const running = agents.get(id)
      if (!running?.sessionId) return { ok: false, message: 'The agent session is not ready.' }
      if (!running.effortConfigId || !running.cachedEfforts) {
        return { ok: false, message: 'This agent does not expose effort selection.' }
      }
      if (!running.cachedEfforts.availableEfforts.some((effort) => effort.id === effortId)) {
        return { ok: false, message: 'That effort is unavailable for the selected model.' }
      }
      try {
        const response = await running.context.request(methods.agent.session.setConfigOption, {
          sessionId: running.sessionId,
          configId: running.effortConfigId,
          value: effortId
        })
        const selector = effortSelectorFromConfigOptions(response.configOptions)
        const efforts = selector?.efforts ?? { ...running.cachedEfforts, currentEffortId: effortId }
        if (selector) running.effortConfigId = selector.configId
        running.request.effortId = effortId
        rememberEfforts(running, efforts)
        send(running, { type: 'efforts', efforts })
        return { ok: true }
      } catch (error) {
        const message = errorMessage(error)
        send(running, { type: 'error', message })
        return { ok: false, message }
      }
    },

    async authenticate(id, methodId): Promise<AgentCreateResult> {
      return (
        agents.get(id)?.authentication?.run(methodId) ?? {
          ok: false,
          status: 'error',
          message: 'The agent session is not running.'
        }
      )
    },

    authenticationState(id) {
      return agents.get(id)?.authentication?.state()
    },

    startAuthentication(id, methodId) {
      return agents.get(id)?.authentication?.start(methodId) ?? SESSION_NOT_RUNNING
    },

    cancelAuthentication(id, attemptId) {
      return agents.get(id)?.authentication?.cancel(attemptId) ?? SESSION_NOT_RUNNING
    },

    submitAuthenticationCode(id, attemptId, code) {
      return agents.get(id)?.authentication?.submit(code, attemptId) ?? Promise.resolve(SESSION_NOT_RUNNING)
    },

    submitAuthCode(id, code): Promise<AgentPromptResult> {
      return agents.get(id)?.authentication?.submit(code) ?? Promise.resolve(SESSION_NOT_RUNNING)
    },

    async openAuthLink(url): Promise<void> {
      await openWebUrl(url, (target) => shell.openExternal(target))
    },

    resolveApproval(id, approvalId, optionId): AgentPromptResult {
      const running = agents.get(id)
      if (!running) return SESSION_NOT_RUNNING
      const pending = running.pendingApprovals.get(approvalId)
      if (!pending) return REQUEST_ALREADY_ANSWERED
      if (optionId !== undefined && !pending.optionIds.has(optionId))
        return { ok: false, message: 'That option was not offered for this approval.' }
      settleApproval(running, approvalId, optionId ? { outcome: 'selected', optionId } : undefined)
      return { ok: true }
    },

    resolveElicitation(id, requestId, content): AgentPromptResult {
      const running = agents.get(id)
      if (!running) return SESSION_NOT_RUNNING
      if (!running.pendingElicitations.has(requestId)) return REQUEST_ALREADY_ANSWERED
      settleElicitation(running, requestId, content ? { action: 'accept', content } : undefined)
      return { ok: true }
    },

    recentWrites: () =>
      [...agents].flatMap(([agentId, running]) => running.recentWrites.map(({ path, at }) => ({ agentId, path, at }))),

    backgroundWork: () =>
      [...agents]
        .filter(([, running]) => running.backgroundTasks > 0)
        .map(([id, running]) => ({
          id,
          tasks: running.backgroundTasks,
          byType: { ...running.backgroundTaskTypes }
        })),

    workingSessions: () =>
      [...agents].filter(([, running]) => running.busy || running.autonomousTurn).map(([id]) => id),

    liveSessions: () =>
      [...agents].map(([nodeId, running]) => ({
        nodeId,
        cwd: running.request.cwd,
        ...(running.sessionId ? { conversationId: running.sessionId } : {})
      })),

    cancel(id): void {
      const running = agents.get(id)
      if (!running?.sessionId) return
      if (running.autonomousTurn) running.autonomousTurn.cancelRequested = true
      // Queued messages are not dropped by a stop: the cancelled prompt's `finally` flushes the
      // wake gate once cancellation settles, so they run as the next turn rather than vanishing.
      void running.context.notify(methods.agent.session.cancel, { sessionId: running.sessionId })
    },

    stop: (id) => stop(id, undefined, { ended: 'Toucan stopped this session.' }),
    kill: (id) => stop(id),
    // Teardown: a closing window or a quitting Toucan runs nothing after this, so the trees are
    // ended before it returns rather than in the background (`killProcessTreesNow`).
    killOwned(owner): void {
      const children: KillableProcess[] = []
      for (const [id, running] of agents) if (running.owner === owner) stop(id, (child) => children.push(child))
      killProcessTreesNow(children)
    },
    killAll(): void {
      const children: KillableProcess[] = []
      for (const id of [...agents.keys()]) stop(id, (child) => children.push(child), { sweep: false })
      killProcessTreesNow(children)
    }
  }
}
