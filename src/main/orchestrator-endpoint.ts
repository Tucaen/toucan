import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AgentDecisionRequest, AgentDecisionResponseContent, AgentPromptResult } from '../shared/agent'
import { AGENT_PROVIDERS, type AgentProvider } from '../shared/agent-provider'
import type { AgentChatStatus } from '../shared/agent-transcript'
import {
  addOrchestrationQuestion,
  applyPlan,
  applyTicketUpdate,
  decisionAnswerFromText,
  openOrchestrationQuestions,
  type OrchestrationQuestionInput,
  ORCHESTRATOR_COMMANDS,
  ORCHESTRATOR_TOKEN_ENV,
  ORCHESTRATOR_URL_ENV,
  isTicketSettled,
  parseCleanupInput,
  parseEscalateInput,
  parseFollowupInput,
  parseMergeInput,
  parseOutcomeInput,
  parsePlanInput,
  parseQuestionAddInput,
  parseQuestionListInput,
  parseQuestionResolveInput,
  parseRouteInput,
  parseSpawnInput,
  parseTicketUpdate,
  abandonTicketSession,
  attemptLocation,
  discardTicketRun,
  parseDiscardInput,
  duplicateSpawnMessage,
  recordForcedSpawn,
  recordTicketRoute,
  recordTicketSession,
  sameOrchestration,
  reserveSpawn,
  resolveOrchestrationQuestion,
  resumeOrchestration,
  spawnBudget,
  ticketRunProvider,
  unresolvedAttempt,
  updateTicketSession,
  type DifficultyTier,
  type OrchestrationPacingForced,
  type OrchestrationRecord,
  type OrchestrationTicket,
  type OrchestratorCommand,
  type SpawnInput,
  type SpawnReservation,
  type TicketRoute,
  type TicketRunStart,
  type TicketRunState,
  type TicketSession,
  type TicketStartWake,
  type UnresolvedAttempt
} from '../shared/orchestration'
import { questionOptionsFromDecision } from '../shared/orchestration-question-answer'
import type { OrchestratorUsageResponse } from '../shared/orchestrator-usage'
import {
  decideOrchestrationPacing,
  usageOutlook,
  type OrchestrationUsageOutlook,
  type WorkingSessions,
  type OrchestrationPacingPolicy,
  type OrchestrationPacingRecommendation,
  type OrchestrationUsageFreshness
} from '../shared/orchestration-pacing'
import {
  escalateRoute,
  resolveTier,
  ROUTE_REVIEW_CONFIDENCE,
  type OfferedModels,
  type OrchestrationConfig,
  type TierMapping
} from '../shared/orchestration-routing'
import { routingReport, ticketRunHistory, type RoutingRunOutcome } from '../shared/orchestration-report'
import { sessionOutcomeKey, type SessionOutcomeIdentity, type SessionOutcomeRecord } from '../shared/session-outcome'
import { pathIdentity } from '../shared/paths'
import { isRecord } from '../shared/record'
import { errorMessage } from '../shared/text'
import type { JevRouter } from './jev-router'
import type { OrchestrationConfigLoad } from './orchestration-config-store'
import type { OrchestrationKey, OrchestrationStore } from './orchestration-store'
import {
  createOrchestrationPacingCoordinator,
  type OrchestrationPacingCoordinator
} from './orchestration-pacing-coordinator'
import type { TicketBinding } from './ticket-binding'
import { createPairingToken, pairingTokenMatches, presentedPairingToken } from './remote/pairing'
import type { TicketSpawner } from './ticket-spawner'
import type { UnrecordedAttempt } from '../shared/orchestration-cleanup'
import type { DiscardTarget, OrchestrationCleanup } from './orchestration-cleanup'
import type { OrchestrationMerge } from './orchestration-merge'
import type { ProviderUsage, ProviderUsageReadResult } from './provider-usage'
import { createSerialQueue } from './serial-queue'

/**
 * The local endpoint an orchestrator's CLI talks to (#33; plan in
 * `docs/plans/orchestrator-mode.md`). Plain JSON over a 127.0.0.1 listener in main, built on the
 * terminal-context listener's two rules (`terminal-context-mcp.ts`): it binds lazily - the first
 * orchestrator launch opens the port, and here the last revoke closes it again, so no orchestrator
 * means no open port - and holding a token is never the capability by itself: every call is checked
 * at call time against a *live* grant and scoped to that orchestrator's project.
 *
 * A grant is minted per orchestrator node at launch and travels in its adapter environment beside
 * `TOUCAN_NODE_ID`; stopping the session (closing the node, a restart, the adapter exiting) revokes
 * it through the handle, and a relaunch mints a fresh one. The handle revokes only its own token,
 * so a kill-then-recreate whose old child exits late cannot revoke the new session's grant.
 */

/** @internal exported for tests */
export const ORCHESTRATOR_ENDPOINT_PATH = '/orchestrate'

export interface OrchestratorScope {
  provider: AgentProvider
  /** The orchestrator's project checkout: the only project its calls may touch. */
  projectPath: string
}

export interface OrchestratorGrant {
  /** The two variables the adapter process is launched with. */
  environment: Record<typeof ORCHESTRATOR_URL_ENV | typeof ORCHESTRATOR_TOKEN_ENV, string>
  /**
   * The orchestrator's conversation, once its session has opened. The record is keyed by it, so a
   * call arriving before it is known is refused rather than written under a guess.
   */
  setConversation(conversationId: string): void
  revoke(): void
}

export interface OrchestratorEndpoint {
  /** Never throws: a listener that cannot bind costs the session its token, never its launch. */
  grant(nodeId: string, scope: OrchestratorScope): Promise<OrchestratorGrant | undefined>
  /** Whether the listener is bound - the "no orchestrator, no open port" check. */
  listening(): boolean
  /**
   * The orchestration a live orchestrator session holds, once its conversation is known. Only a
   * session launched with the role is granted, so this answers as surely as the token does - and
   * before the canvas has saved the node, which a just-opened orchestrator's has not (Tucaen/toucan#1).
   */
  orchestrationInNode(nodeId: string): OrchestrationKey | undefined
  /** The node a live orchestrator session holding this orchestration runs in, if one does. */
  nodeHoldingOrchestration(key: OrchestrationKey): string | undefined
  /** Re-evaluates deferred work after a provider ticket enters or leaves the live count. */
  pacingActivityChanged(provider: AgentProvider): void
  /** A session on this machine ended or closed; a spawn deferred by the machine session limit may reopen. */
  machineSessionsChanged(): void
  /** Retries a coalesced pacing wake when its orchestrator session becomes ready. */
  pacingSessionReady(nodeId: string): void
  /** Settles once every spawn's start running so far has settled and been recorded; for tests. */
  idle(): Promise<void>
  close(): Promise<void>
}

/** What a live ticket session shows the orchestrator (#35): its state and what it waits on. */
export interface TicketSessionState {
  status: AgentChatStatus
  /** A pending tool-permission prompt; only the human answers it. */
  permission?: { title: string }
  /** Pending provider-native questions, the head first; `followup` may answer the head one. */
  questions: AgentDecisionRequest[]
  /** Background work the session has running; absent when Toucan does not say. */
  backgroundTasks?: number
}

/** Main's reach into ticket sessions for `status`, `outcome` and `followup` (#35). */
export interface TicketSessionControl {
  /** A running session's state by node id; undefined when Toucan is not running it. */
  state(nodeId: string): TicketSessionState | undefined
  /** Starts a turn and reports delivery only, never the turn's end. */
  startPrompt(nodeId: string, text: string): AgentPromptResult
  /** Prompts an idle session, or queues the text for a working one's next boundary; never steers. */
  promptWhenIdle(nodeId: string, text: string): Promise<AgentPromptResult>
  answerQuestion(nodeId: string, requestId: string, content: AgentDecisionResponseContent): AgentPromptResult
  /**
   * Stops a ticket session for `spawn --replace` (#2). `starting` is true for a session the canvas
   * may still be bringing up, which the broker does not know yet: it is closed on the canvas too.
   */
  stop?(nodeId: string, options: { starting: boolean }): void
  /** The conversation's session outcome record and where it is on disk. */
  outcome(identity: SessionOutcomeIdentity): Promise<{ path: string; record: SessionOutcomeRecord } | undefined>
  /**
   * The session's latest final answer, untruncated, as the live transcript holds it - the report the
   * outcome record keeps only an excerpt of. Undefined when Toucan is not running the session.
   */
  finalReport?(nodeId: string): string | undefined
}

/** What routing by difficulty tier needs (#36): the configuration, the picker's models, and Jev. */
export interface OrchestratorRouting {
  /** The effective tier mapping and implementation skill for a project, read afresh at every call. */
  config(provider: AgentProvider, projectPath: string): Promise<OrchestrationConfigLoad>
  /** What this provider's model picker offers, as main last saw it. */
  offered(provider: AgentProvider): OfferedModels
  jev: Pick<JevRouter, 'judge'>
}

export interface OrchestratorEndpointOptions {
  records: OrchestrationStore
  /** The shared provider-usage cache. Usage never starts an agent turn. */
  providerUsage?: ProviderUsage
  /**
   * Provider-wide live ticket work, read from persisted provenance and the session broker. It is
   * intentionally not scoped to this grant's project: provider limits are account-wide.
   */
  pacing?: {
    activeTicketSessions(provider: AgentProvider): number | Promise<number>
    /**
     * Live ticket sessions on the whole machine, every provider and project, with the cap on them:
     * the hardware guard, applied even when `enforce` is off and never bypassed by `--force`.
     */
    activeMachineTicketSessions?(): number | Promise<number>
    maxActiveTicketSessions?: number
    /** Mid-turn sessions by kind, for the outlook `usage` and a deferral show the orchestrator. */
    workingSessions?(provider: AgentProvider): WorkingSessions | Promise<WorkingSessions>
    policy?: OrchestrationPacingPolicy
    /** Shadow mode is the compatibility default; production opts into atomic enforcement. */
    enforce?: boolean
    wake?(orchestratorNodeId: string, prompt: string): Promise<AgentPromptResult>
    changed?(record: OrchestrationRecord): void
    schedule?(callback: () => void, ms: number): () => void
  }
  /** Absent, `route`, `escalate` and `spawn --tier` are refused and spawns use the default skill. */
  routing?: OrchestratorRouting
  /** Starts ticket sessions for `spawn`; absent, `spawn` is refused as unavailable. */
  spawner?: TicketSpawner
  cleanup?: OrchestrationCleanup
  /** Absent, `merge` is refused and the orchestrator merges with its own Git. */
  merge?: OrchestrationMerge
  /** Absent, `status` reports no live state and `outcome` and `followup` are refused as unavailable. */
  ticketSessions?: TicketSessionControl
  /**
   * A ticket session is linked to its ticket - as soon as the canvas holds it, before it is up
   * (#1) - so the orchestrator wake starts reporting its events. Called again once its
   * conversation id is known; the binding replaces the earlier one. `starting` until the start has
   * settled; an adopted session is not.
   */
  onTicketSpawned?(nodeId: string, binding: TicketBinding, options: { starting: boolean }): void
  /** A start Toucan treated as failed was unlinked: the wake stops reporting that session. */
  onTicketAbandoned?(nodeId: string): void
  /**
   * A spawn's start has settled, long after its `spawn` call answered (Tucaen/toucan#3): the
   * orchestrator is woken with a failed one, or one on another model or effort than asked. A normal
   * one is only recorded, for `status`. A cancelled start - its attempt replaced or discarded - is
   * not reported.
   */
  onTicketStartSettled?(binding: TicketBinding, outcome: TicketStartWake): void
  /** A spawn wrote its session into the record or hit its budget; the orchestrator node's controls re-read it. */
  spawned?(record: OrchestrationRecord): void
  /** A question was pinned or resolved, by a command or a settled ticket; the pinned strip re-reads it. */
  questionsChanged?(record: OrchestrationRecord): void
  /**
   * Lifts a reactive usage pause for `spawn --force`, as Resume now does but without waking the
   * orchestrator that is making the call. Absent, the record's pause is simply cleared.
   */
  resumePaused?(key: OrchestrationKey, orchestratorNodeId: string): Promise<unknown>
  /**
   * An orchestrator session opened its conversation: the moment that conversation is known to be an
   * orchestrator's, and the moment its node's controls can first be answered - whether the node is
   * new, restored or reopened from History (Tucaen/toucan#1).
   */
  onOrchestratorConversation?(nodeId: string, key: OrchestrationKey): void
  /**
   * How long `followup` waits for a working session to take the text before it answers "queued":
   * a working session only takes it when its turn ends, which can be an hour.
   */
  followupAckMs?: number
  now?(): string
  log?(message: string): void
}

interface LiveGrant extends OrchestratorScope {
  nodeId: string
  token: string
  conversationId?: string
}

/** One call's answer: an HTTP status and the JSON line the CLI prints. */
interface Reply {
  status: number
  body: { ok: true; [key: string]: unknown } | { ok: false; error: string; [key: string]: unknown }
}

const refused = (status: number, error: string): Reply => ({ status, body: { ok: false, error } })

/**
 * A refused spawn reservation. Reaching the spawn budget is no failure of the call: `budgetReached`
 * tells the orchestrator to end its turn and wait for the human's Continue.
 */
/**
 * The refusal text for a spawn the machine session limit deferred. A paused orchestration holds no
 * deferral (a reactive pause owns its own resume wake), so a forced spawn refused there gets no wake.
 */
const machineDeferralMessage = (machine: { active: number; limit: number }, paused: boolean): string =>
  `spawn deferred by the machine session limit: ${machine.active} of ${machine.limit} ticket sessions are live ` +
  'on this machine (every provider and project). `--force` does not bypass it, because it guards the hardware, ' +
  'not the usage window. ' +
  (paused
    ? 'This orchestration is paused, so the refusal is not held and no wake follows for it: end the turn and ' +
      'spawn with --force again once a session has ended or the pause has lifted. '
    : 'End the turn; Toucan wakes you when a session ends. ') +
  'Do not sleep or poll'

const reservationRefusal = (reservation: SpawnReservation & { error: string }): Reply =>
  reservation.budgetReached
    ? { status: 429, body: { ok: false, error: reservation.error, budgetReached: true } }
    : refused(429, reservation.error)

/** What a spawn runs on, and anything about its routing the caller should hear. */
interface SpawnRoute {
  route: TicketRoute & { model: string; effort: string }
  warnings: string[]
}

const MAX_REQUEST_BYTES = 1024 * 1024

/** The one refusal `followup` gives while a ticket session waits on a tool-permission prompt. */
const permissionStaysWithHuman = (ticketId: string, title: string): Reply =>
  refused(
    409,
    `ticket ${ticketId} is waiting on a tool-permission prompt ("${title}"), which only the human answers; ` +
      'a followup cannot answer it or reach the session until they do. List it for them.'
  )

const UNAUTHORIZED = refused(
  401,
  'the orchestrator token is missing, wrong or revoked; only an orchestrator session holds one, so a ticket session cannot spawn or orchestrate'
)

export function createOrchestratorEndpoint(options: OrchestratorEndpointOptions): OrchestratorEndpoint {
  const now = options.now ?? (() => new Date().toISOString())
  const nowMs = (): number => {
    const timestamp = Date.parse(now())
    return Number.isFinite(timestamp) ? timestamp : Date.now()
  }
  const grants = new Set<LiveGrant>()
  let startedServer: Promise<HttpServer> | undefined
  /**
   * Starts still running after their `spawn` answered (Tucaen/toucan#3), by attempt branch - fresh
   * for every attempt - so `--replace` and `discard` can cancel one that has no node yet.
   */
  const startsInFlight = new Map<string, { cancel(): Promise<void>; settled: Promise<void> }>()

  const pacingEnforced = options.pacing?.enforce === true
  const pacingCoordinator: OrchestrationPacingCoordinator | undefined =
    options.pacing && options.providerUsage
      ? createOrchestrationPacingCoordinator({
          records: options.records,
          usage: options.providerUsage,
          enabled: pacingEnforced,
          activeTicketSessions: options.pacing.activeTicketSessions,
          activeMachineTicketSessions: options.pacing.activeMachineTicketSessions,
          maxActiveTicketSessions: options.pacing.maxActiveTicketSessions,
          wake:
            options.pacing.wake ??
            (() => Promise.resolve({ ok: false, message: 'the orchestrator session is not ready', undelivered: true })),
          policy: options.pacing.policy,
          changed: options.pacing.changed,
          schedule: options.pacing.schedule,
          now: nowMs,
          log: options.log
        })
      : undefined

  const pacingFreshness = (result: ProviderUsageReadResult): OrchestrationUsageFreshness =>
    result.entry ? (result.entry.stale ? 'stale' : 'fresh') : 'unavailable'

  /** Reads a recommendation only; caller decides whether to await it. */
  const pace = async (
    provider: AgentProvider,
    result: ProviderUsageReadResult
  ): Promise<OrchestrationPacingRecommendation> => {
    if (pacingCoordinator) return pacingCoordinator.recommend(provider, result)
    const activeTicketSessions = await Promise.resolve(options.pacing?.activeTicketSessions(provider) ?? 0).catch(
      () => 0
    )
    return decideOrchestrationPacing(
      {
        action: 'spawn',
        usage: result.entry ?? null,
        freshness: pacingFreshness(result),
        now: nowMs(),
        activeTicketSessions
      },
      options.pacing?.policy
    )
  }

  /** What the orchestrator weighs before forcing past a deferral; see `usageOutlook`. */
  const outlook = async (
    provider: AgentProvider,
    result: ProviderUsageReadResult | undefined
  ): Promise<OrchestrationUsageOutlook> => {
    const working = await Promise.resolve(
      options.pacing?.workingSessions?.(provider) ?? { tickets: 0, orchestrators: 0, chats: 0 }
    ).catch(() => ({ tickets: 0, orchestrators: 0, chats: 0 }))
    return usageOutlook({
      // The latest reading even past its cache TTL: the deferral's own admission read just made it.
      usage: result?.entry ?? null,
      samples: options.providerUsage?.samples(provider) ?? [],
      working,
      now: nowMs()
    })
  }

  /** Spawn pacing is observational: it reads no provider and never holds the spawn path open. */
  const logSpawnPacing = (provider: AgentProvider): void => {
    const result = options.providerUsage?.peekProvider(provider) ?? { state: 'missing' as const }
    void pace(provider, result)
      .then((pacing) =>
        options.log?.(
          `shadow pacing spawn provider=${provider} state=${pacing.state} freshness=${pacing.freshness} active=${pacing.activeTicketSessions}` +
            ` reason=${pacing.reason} window=${pacing.constrainingWindow}`
        )
      )
      .catch(() => options.log?.(`shadow pacing spawn provider=${provider} state=unavailable`))
  }

  /** Constant-time per candidate, like the remote server's pairing gate; the set stays tiny. */
  const grantForToken = (presented: string | null): LiveGrant | undefined => {
    let found: LiveGrant | undefined
    for (const grant of grants) if (pairingTokenMatches(grant.token, presented)) found = grant
    return found
  }

  const stopListening = (): void => {
    const pending = startedServer
    startedServer = undefined
    void pending?.then((server) => new Promise<void>((resolve) => server.close(() => resolve()))).catch(() => undefined)
  }

  const revoke = (grant: LiveGrant): void => {
    if (!grants.delete(grant)) return
    if (grants.size === 0) stopListening()
  }

  /** Why a record this grant reaches is not its own to touch, or undefined when it is. */
  const outOfScope = (grant: LiveGrant, record: OrchestrationRecord | undefined): string | undefined =>
    record && pathIdentity(record.projectPath) !== pathIdentity(grant.projectPath)
      ? `this orchestration belongs to another project (${record.projectPath})`
      : undefined

  /**
   * The effective configuration (#36), or the refusal to give when the user's file cannot be used:
   * routing on a mapping the user did not write is worse than not routing. Without routing wired
   * in, there is no configuration and spawns use the default skill.
   */
  const loadConfig = async (
    grant: LiveGrant
  ): Promise<{ config?: OrchestrationConfig; load?: OrchestrationConfigLoad } | { refusal: Reply }> => {
    if (!options.routing) return {}
    const load = await options.routing.config(grant.provider, grant.projectPath)
    if (!load.config) return { refusal: refused(409, load.error ?? 'the orchestration configuration cannot be used') }
    return { config: load.config, load }
  }

  /**
   * The model and effort a spawn runs on, and the route recorded for it (#36): an explicit model is
   * the orchestrator's own choice; a tier goes through the mapping; neither takes the ticket's
   * recorded route. A tier other than the recorded one is the orchestrator's judgement, not Jev's.
   */
  const spawnRoute = (
    request: SpawnInput,
    ticket: OrchestrationTicket,
    config: OrchestrationConfig | undefined,
    provider: AgentProvider
  ): SpawnRoute | { refusal: Reply } => {
    const recorded = ticket.route
    if (request.model !== undefined) {
      // The orchestrator's own route: Jev's confidence and review mark judged a model the mapping
      // would have picked, so they do not travel with one it did not.
      return {
        route: {
          ...(recorded?.tier ? { tier: recorded.tier } : {}),
          model: request.model,
          effort: request.effort!,
          routedBy: 'orchestrator',
          escalated: recorded?.escalated ?? false
        },
        warnings: []
      }
    }
    const routing = options.routing
    if (!routing || !config) {
      return { refusal: refused(501, 'this Toucan cannot route by tier; pass --model and --effort') }
    }
    const tier = request.tier ?? recorded?.tier
    if (!tier) {
      return {
        refusal: refused(
          409,
          `ticket ${ticket.id} has no route yet; run route first, or spawn it with --tier <tier> or --model <id> --effort <level>`
        )
      }
    }
    const same = request.tier === undefined || request.tier === recorded?.tier
    const offered = routing.offered(provider)
    // A recorded model the picker has dropped since `route` is resolved again, falling back as usual.
    const stillOffered = recorded?.model && (offered.models.length === 0 || offered.models.includes(recorded.model))
    if (same && stillOffered && recorded.model && recorded.effort) {
      return { route: { ...recorded, model: recorded.model, effort: request.effort ?? recorded.effort }, warnings: [] }
    }
    const resolved = resolveTier(tier, same ? recorded?.depth : undefined, config, offered)
    if (resolved.error !== undefined) return { refusal: refused(409, resolved.error) }
    const route = same
      ? { ...recorded, ...resolved.route }
      : { ...resolved.route, routedBy: 'orchestrator' as const, escalated: false }
    return { route: { ...route, effort: request.effort ?? route.effort }, warnings: resolved.warnings }
  }

  const lastRunStarting = (ticket: OrchestrationTicket): boolean => ticket.runs?.at(-1)?.state === 'starting'

  /**
   * The live state of a ticket's recorded session. An attempt still `starting` with no node yet is
   * one whose setup runs here - unless no start of this Toucan's is running it any more (Toucan
   * was restarted mid-setup), which leaves it as dead as an exited session.
   */
  const liveSession = (ticket: OrchestrationTicket): { status: string } | undefined => {
    const session = ticket.session
    if (session?.nodeId) return options.ticketSessions?.state(session.nodeId)
    if (lastRunStarting(ticket) && !(session?.branch && startsInFlight.has(session.branch))) return { status: 'exited' }
    return undefined
  }

  /** Cancels the start still running for this attempt branch, if one is; resolves once its setup stopped. */
  const cancelStart = async (branch: string | undefined): Promise<void> => {
    if (branch) await startsInFlight.get(branch)?.cancel()
  }

  /** The ticket's latest attempt while it is unresolved (see `unresolvedAttempt`), read against the live session. */
  const duplicateAttempt = (ticket: OrchestrationTicket): UnresolvedAttempt | undefined =>
    unresolvedAttempt(ticket, liveSession(ticket))

  const duplicateRefusal = (ticketId: string, attempt: UnresolvedAttempt): Reply => ({
    status: 409,
    body: { ok: false, error: duplicateSpawnMessage(ticketId, attempt), duplicate: true, attempt }
  })

  /**
   * `spawn --adopt <worktree>` (#4): links an unrecorded worktree - and the live session running in
   * it, if there is one - to the ticket as its current attempt. Nothing is created, so no spawn is
   * counted and pacing is not consulted; the duplicate guard still applies, so an unresolved attempt
   * has to be discarded (or replaced) first.
   */
  const adopt = async (grant: LiveGrant, key: OrchestrationKey, ticketId: string, worktree: string): Promise<Reply> => {
    if (!options.cleanup) return refused(501, 'this Toucan cannot look for unrecorded ticket worktrees')
    const own = await ownRecord(grant, key)
    if ('status' in own) return own
    const planned = ticketIn(own.record, ticketId)
    if ('status' in planned) return planned
    if (isTicketSettled(planned.mergeStatus))
      return refused(409, `ticket ${ticketId} is already ${planned.mergeStatus}`)
    const duplicate = duplicateAttempt(planned)
    if (duplicate) return duplicateRefusal(ticketId, duplicate)
    let found: UnrecordedAttempt | undefined
    try {
      found = (await options.cleanup.unrecorded(own.record)).find(
        (attempt) => attempt.path !== undefined && pathIdentity(attempt.path) === pathIdentity(worktree)
      )
    } catch (error) {
      return refused(502, `could not read the ticket worktrees: ${errorMessage(error)}`)
    }
    if (!found?.path) {
      return refused(404, `${worktree} is not an unrecorded ticket worktree; status lists them under unrecorded`)
    }
    if (found.ticket !== ticketId) {
      return refused(409, `${worktree} (branch ${found.branch}) belongs to ticket ${found.ticket}, not ${ticketId}`)
    }
    const session: TicketSession = {
      ...(found.nodeId ? { nodeId: found.nodeId } : {}),
      ...(found.conversationId ? { conversationId: found.conversationId } : {}),
      worktreePath: found.path,
      branch: found.branch
    }
    const written = await options.records.update<{ refusal: Reply } | { record: OrchestrationRecord }>(
      key,
      (current) => {
        const refuse = (reply: Reply) => ({ value: current, result: { refusal: reply } })
        if (!current) return refuse(refused(404, 'there is no plan yet; run plan set first'))
        const scope = outOfScope(grant, current)
        if (scope) return refuse(refused(403, scope))
        const latest = current.tickets.find((candidate) => candidate.id === ticketId)
        if (!latest) return refuse(refused(400, `the plan has no ticket "${ticketId}"`))
        // The guard again inside the write, so an adopt racing a spawn cannot both link.
        const again = duplicateAttempt(latest)
        if (again) return refuse(duplicateRefusal(ticketId, again))
        const record = recordTicketSession(current, ticketId, session, now(), latest.route, 'started')
        return { value: record, result: { record } }
      }
    )
    if ('refusal' in written) return written.refusal
    options.spawned?.(written.record)
    if (session.nodeId) {
      options.onTicketSpawned?.(
        session.nodeId,
        {
          orchestratorNodeId: grant.nodeId,
          ticketId,
          provider: grant.provider,
          orchestration: key,
          ...(session.conversationId ? { conversationId: session.conversationId } : {})
        },
        { starting: false }
      )
    }
    const adopted = written.record.tickets.find((candidate) => candidate.id === ticketId)
    return {
      status: 200,
      body: {
        ok: true,
        ticket: ticketId,
        adopted: true,
        attempt: Math.max(adopted?.runs?.length ?? 1, 1),
        session,
        liveSession: found.liveSession,
        ahead: found.ahead
      }
    }
  }

  /**
   * `discard` (#4): stops the attempt's session, removes its worktree and force-deletes its branch,
   * unmerged commits included. A recorded attempt is addressed by `--ticket --attempt <n>` and
   * recorded as discarded; an unrecorded one (status lists them) by `--branch`, with no record to
   * mark - or by adopting it first.
   */
  const discard = async (grant: LiveGrant, key: OrchestrationKey, args: unknown): Promise<Reply> => {
    const parsed = parseDiscardInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const own = await ownRecord(grant, key)
    if ('status' in own) return own
    const cleanup = options.cleanup
    if (!cleanup) return refused(501, 'this Toucan cannot discard ticket attempts')
    const request = parsed.discard
    let target: DiscardTarget
    let starting = false
    let attempt: number | undefined
    if ('branch' in request) {
      let found: UnrecordedAttempt | undefined
      try {
        found = (await cleanup.unrecorded(own.record)).find((candidate) => candidate.branch === request.branch)
      } catch (error) {
        return refused(502, `could not read the ticket worktrees: ${errorMessage(error)}`)
      }
      if (!found) {
        return refused(
          404,
          `${request.branch} is not an unrecorded attempt. A recorded attempt is discarded with --ticket <id> --attempt <n>`
        )
      }
      target = {
        ticket: found.ticket,
        branch: found.branch,
        ...(found.path ? { worktreePath: found.path } : {}),
        ...(found.nodeId ? { nodeId: found.nodeId } : {}),
        ...(found.conversationId ? { conversationId: found.conversationId } : {})
      }
    } else {
      const ticket = ticketIn(own.record, request.ticketId)
      if ('status' in ticket) return ticket
      if (isTicketSettled(ticket.mergeStatus)) {
        return refused(409, `ticket ${ticket.id} is already ${ticket.mergeStatus}; use cleanup --ticket ${ticket.id}`)
      }
      const location = attemptLocation(ticket, request.attempt)
      if (!location) return refused(404, `ticket ${ticket.id} has no attempt ${request.attempt}`)
      if (location.discarded) {
        return refused(409, `attempt ${request.attempt} of ticket ${ticket.id} is already discarded`)
      }
      if (!location.branch) {
        return refused(
          409,
          `attempt ${request.attempt} of ticket ${ticket.id} has no recorded branch (it predates Toucan keeping it); discard it with --branch`
        )
      }
      attempt = request.attempt
      starting = location.state === 'starting'
      target = {
        ticket: ticket.id,
        branch: location.branch,
        ...(location.worktreePath ? { worktreePath: location.worktreePath } : {}),
        ...(location.nodeId ? { nodeId: location.nodeId } : {}),
        ...(location.conversationId ? { conversationId: location.conversationId } : {})
      }
    }
    // A start still setting up is stopped before its worktree is removed under it.
    await cancelStart(target.branch)
    if (target.nodeId) {
      if (options.ticketSessions?.state(target.nodeId) || starting) {
        const stop = options.ticketSessions?.stop
        if (!stop)
          return refused(501, 'this Toucan cannot stop ticket sessions, so it cannot discard a running attempt')
        stop(target.nodeId, { starting })
      }
      options.onTicketAbandoned?.(target.nodeId)
    }
    const result = await cleanup.discard(own.record, target)
    if (!result.ok) {
      return refused(
        409,
        `could not discard ${target.branch}: ${result.error}. Nothing was marked discarded; fix the cause and discard again`
      )
    }
    if (attempt !== undefined) {
      const discarded = attempt
      const updated = await options.records.update(key, (current) => {
        const value = current && discardTicketRun(current, target.ticket, discarded, now())
        return { value, result: value }
      })
      if (updated) options.spawned?.(updated)
    }
    return {
      status: 200,
      body: {
        ok: true,
        ticket: target.ticket,
        ...(attempt !== undefined ? { attempt } : {}),
        branch: target.branch,
        ...(target.worktreePath ? { worktree: target.worktreePath } : {}),
        removedWorktree: result.removedWorktree,
        deletedBranch: result.deletedBranch,
        discardedCommits: result.ahead
      }
    }
  }

  /**
   * One ticket session (#34). Everything that can be refused without creating anything is refused
   * first; then the spawn is counted against the record, and only then does the spawner create the
   * worktree and the session - so the cap also bounds spawns that fail halfway.
   */
  const spawn = async (
    grant: LiveGrant,
    key: { provider: AgentProvider; conversationId: string },
    args: unknown
  ): Promise<Reply> => {
    const parsed = parseSpawnInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const request = parsed.spawn
    if (request.projectPath !== undefined && pathIdentity(request.projectPath) !== pathIdentity(grant.projectPath)) {
      return refused(403, `spawn cannot reach another project; this orchestrator works in ${grant.projectPath}`)
    }
    if (request.provider !== undefined && request.provider !== grant.provider) {
      return refused(400, `ticket provider must match its orchestrator (${grant.provider})`)
    }
    if (request.adopt !== undefined) return adopt(grant, key, request.ticketId, request.adopt)
    const spawner = options.spawner
    if (!spawner) return refused(501, 'this Toucan cannot spawn ticket sessions')
    const configured = await loadConfig(grant)
    if ('refusal' in configured) return configured.refusal

    // Everything that can be rejected without provider coordination is checked first. This call
    // does not persist reserveSpawn's returned clone; the real reservation remains below the gate.
    const current = await options.records.read(key)
    if (!current) return refused(404, 'there is no plan yet; run plan set first')
    const scope = outOfScope(grant, current)
    if (scope) return refused(403, scope)
    const planned = current.tickets.find((candidate) => candidate.id === request.ticketId)
    if (!planned) return refused(400, `the plan has no ticket "${request.ticketId}"`)
    const preflightRoute = spawnRoute(request, planned, configured.config, grant.provider)
    if ('refusal' in preflightRoute) return preflightRoute.refusal
    // A forced spawn starts regardless of the usage limits, so a reactive pause does not refuse it.
    const gated = request.force ? resumeOrchestration(current, now()) : current
    const preflightReservation = reserveSpawn(gated, request.ticketId, now())
    if (preflightReservation.error !== undefined) {
      // The canvas shows the checkpoint from the record, so a restarted orchestrator's refusal
      // re-publishes it rather than trusting that an earlier spawn's push is still on screen.
      if (preflightReservation.budgetReached) options.spawned?.(current)
      return reservationRefusal(preflightReservation)
    }
    if (!request.replace) {
      const duplicate = duplicateAttempt(planned)
      if (duplicate) return duplicateRefusal(request.ticketId, duplicate)
    }

    const forced: OrchestrationPacingForced | undefined = request.force
      ? { ticketId: request.ticketId, by: grant.nodeId, at: now(), reason: request.forceReason! }
      : undefined
    if (!pacingEnforced && !forced) logSpawnPacing(grant.provider)
    // The attempt `--replace` stops once admitted: it must not count against the machine limit.
    const admissionRequest = {
      key,
      orchestratorNodeId: grant.nodeId,
      ...(request.replace ? { replacingNodeId: duplicateAttempt(planned)?.nodeId } : {})
    }
    const admission = forced
      ? await pacingCoordinator?.force(admissionRequest)
      : pacingCoordinator
        ? await pacingCoordinator.admit(admissionRequest)
        : undefined
    if (admission && !admission.admitted) {
      return {
        status: 429,
        body: {
          ok: false,
          error: admission.machine
            ? machineDeferralMessage(admission.machine, current.lifecycle?.status === 'paused')
            : `spawn deferred by provider pacing (${admission.state}: ${admission.reason}). Weigh \`outlook\`: ` +
              'if the window will not run out before its reset with one more session working, spawn again with ' +
              '--force --reason <why>; otherwise end the turn and Toucan wakes you after a fresh recheck. ' +
              'Do not sleep or poll',
          deferred: true,
          provider: admission.provider,
          state: admission.state,
          reason: admission.reason,
          ...(admission.retryAt !== undefined ? { retryAt: admission.retryAt } : {}),
          ...(admission.machine ? { machine: admission.machine } : {}),
          outlook: await outlook(grant.provider, options.providerUsage?.peekProvider(grant.provider))
        }
      }
    }

    let routed: SpawnRoute | undefined
    // The admission holds its provisional active slot until the start settles, not only until
    // `spawn` answers: the session it admitted is not in the live count before then.
    let handedOff = false
    try {
      // Resumed only once the spawn is admitted: a forced spawn the machine limit refuses must not
      // have cleared a reactive pause it never started a ticket under.
      if (forced && current.lifecycle?.status === 'paused') {
        await options.resumePaused?.(key, grant.nodeId)
      }
      // `--replace` stops the old attempt before anything of the new one exists. Past admission, so
      // a spawn that is deferred or refused never costs the attempt it was meant to replace.
      if (request.replace) {
        const latest = (await options.records.read(key))?.tickets.find((candidate) => candidate.id === request.ticketId)
        const old = latest && duplicateAttempt(latest)
        const stop = options.ticketSessions?.stop
        if (old?.nodeId && !stop) {
          return refused(501, 'this Toucan cannot stop ticket sessions, so it cannot replace an attempt')
        }
        // One still setting up is stopped there; its worktree stays, like any replaced attempt's.
        void cancelStart(old?.branch)
        if (old?.nodeId) {
          stop!(old.nodeId, { starting: old.state === 'starting' })
          options.onTicketAbandoned?.(old.nodeId)
        }
      }
      const reservation = await options.records.update<{ refusal: Reply } | { record: OrchestrationRecord }>(
        key,
        (current) => {
          const refuse = (reply: Reply) => ({ value: current, result: { refusal: reply } })
          if (!current) return refuse(refused(404, 'there is no plan yet; run plan set first'))
          const scope = outOfScope(grant, current)
          if (scope) return refuse(refused(403, scope))
          const planned = current.tickets.find((candidate) => candidate.id === request.ticketId)
          if (!planned) return refuse(refused(400, `the plan has no ticket "${request.ticketId}"`))
          // Resolved before the spawn is counted, so a ticket that cannot be routed costs no spawn.
          const resolved = spawnRoute(request, planned, configured.config, grant.provider)
          if ('refusal' in resolved) return refuse(resolved.refusal)
          routed = resolved
          // The guard again inside the write, so two concurrent plain spawns cannot both pass it.
          const duplicate = !request.replace && duplicateAttempt(planned)
          if (duplicate) return refuse(duplicateRefusal(request.ticketId, duplicate))
          const counted = reserveSpawn(forced ? resumeOrchestration(current, now()) : current, request.ticketId, now())
          if (counted.error !== undefined) return refuse(reservationRefusal(counted))
          const routedRecord = recordTicketRoute(counted.record, request.ticketId, resolved.route, now())
          const record = forced ? recordForcedSpawn(routedRecord, forced, now()) : routedRecord
          return { value: record, result: { record } }
        }
      )
      if ('refusal' in reservation) return reservation.refusal
      const reserved = reservation.record
      const ticket = reserved.tickets.find((candidate) => candidate.id === request.ticketId)!
      const { route: spawnedRoute, warnings: routeWarnings } = routed!
      // The attempt is recorded as soon as its worktree exists (Tucaen/toucan#3), and its session as
      // soon as the canvas holds it (#1): a start that is slow, or that Toucan then gives up on,
      // must never be an unlinked attempt.
      const before = { session: ticket.session, runs: ticket.runs }
      let recorded: { session: TicketSession; attempt: number } | undefined
      // One record write at a time, in the order they were reported.
      const inOrder = createSerialQueue()
      /** Set once the attempt was replaced or discarded: nothing more of it is recorded or reported. */
      let cancelled = false
      const releaseSlot = (): void => {
        if (admission?.admitted) admission.release()
      }
      // The start is tracked from the moment its attempt is recorded, so no spawn reads that
      // attempt as one nothing runs any more. A cancel that comes before `spawn` answered is applied
      // once it has.
      let stopStart: Promise<(() => Promise<void>) | undefined> | undefined
      let ended!: () => void
      const start = {
        settled: new Promise<void>((resolve) => {
          ended = resolve
        }),
        cancel: async (): Promise<void> => {
          cancelled = true
          // A cancelled start may never answer, so its slot and its entry go now.
          end()
          await (
            await stopStart
          )?.()
        }
      }
      let branch: string | undefined
      const end = (): void => {
        if (branch && startsInFlight.get(branch) === start) startsInFlight.delete(branch)
        releaseSlot()
        ended()
      }
      const bindingFor = (session: TicketSession): TicketBinding => ({
        orchestratorNodeId: grant.nodeId,
        ticketId: ticket.id,
        provider: grant.provider,
        orchestration: key,
        ...(session.conversationId ? { conversationId: session.conversationId } : {})
      })
      const link = (session: TicketSession, state: TicketRunState, start?: TicketRunStart): Promise<void> => {
        const write = async (): Promise<void> => {
          if (cancelled) return
          const written = await options.records.update(key, (current) => {
            const value =
              current &&
              (recorded
                ? updateTicketSession(current, ticket.id, session, now(), state, start)
                : recordTicketSession(current, ticket.id, session, now(), spawnedRoute, state))
            return { value, result: value }
          })
          // The first write appended this attempt's run, so its number is the count of runs.
          const runs = written?.tickets.find((candidate) => candidate.id === ticket.id)?.runs
          recorded = {
            session: { ...recorded?.session, ...session },
            attempt: recorded?.attempt ?? Math.max(runs?.length ?? 1, 1)
          }
          if (written) options.spawned?.(written)
          if (session.nodeId) {
            // The session is on the canvas, and counted live, from here on.
            releaseSlot()
            options.onTicketSpawned?.(session.nodeId, bindingFor(session), { starting: state === 'starting' })
          }
        }
        return inOrder(write)
      }
      const abandon = (): Promise<void> =>
        inOrder(async () => {
          if (!recorded) return
          const attempt = recorded.session
          const restored = await options.records.update(key, (current) => {
            const value = current && abandonTicketSession(current, ticket.id, attempt, before, now())
            return { value, result: value }
          })
          if (restored) options.spawned?.(restored)
          if (attempt.nodeId) options.onTicketAbandoned?.(attempt.nodeId)
        })
      const spawning = spawner.spawn({
        orchestrator: { nodeId: grant.nodeId, conversationId: key.conversationId, provider: grant.provider },
        projectPath: grant.projectPath,
        targetBranch: reserved.targetBranch,
        ticket,
        model: spawnedRoute.model,
        effort: spawnedRoute.effort,
        ...(configured.config ? { implementationSkill: configured.config.implementationSkill } : {}),
        ...(configured.config?.startTimeoutSeconds !== undefined
          ? { startTimeoutMs: configured.config.startTimeoutSeconds * 1_000 }
          : {}),
        onAttempt: (attempt) => {
          branch = attempt.branch
          startsInFlight.set(attempt.branch, start)
          return link(attempt, 'starting')
        },
        onSession: (session) => link(session, 'starting')
      })
      stopStart = spawning.then((result) => (result.ok ? result.cancel : undefined))
      const spawned = await spawning
      const spawnsLeft = spawnBudget(reserved) - (reserved.spawnCount ?? 0)
      if (!spawned.ok) {
        // Nothing of the attempt is left to track: the ticket is free to spawn again.
        await abandon()
        end()
        return { status: 502, body: { ok: false, error: spawned.error } }
      }

      // What the start comes to is recorded, and reported, long after this call answered. A record
      // that cannot be written is logged; a wake goes out regardless.
      const recording = async (what: string, write: () => Promise<void>): Promise<void> => {
        try {
          await write()
        } catch (error) {
          options.log?.(`could not record ${what} of ticket ${ticket.id}: ${errorMessage(error)}`)
        }
      }
      void spawned.settled
        .then(async (outcome) => {
          if (cancelled) return
          if (outcome.ok) {
            const started: TicketRunStart = {
              ...(outcome.model ? { model: outcome.model } : {}),
              ...(outcome.effort ? { effort: outcome.effort } : {}),
              warnings: outcome.warnings
            }
            await recording('the started session', () => link(outcome.session, 'started', started))
            options.onTicketStartSettled?.(bindingFor(outcome.session), {
              kind: 'started',
              ...(outcome.mismatch ? { mismatch: true } : {}),
              ...started
            })
          } else if (!outcome.cancelled) {
            await recording('the failed start', abandon)
            options.onTicketStartSettled?.(bindingFor({}), {
              kind: 'start-failed',
              reason: outcome.error,
              cleanup: outcome.cleanup
            })
          }
        })
        .catch((error) => options.log?.(`could not settle the ticket session's start: ${errorMessage(error)}`))
        .finally(end)
      handedOff = true

      return {
        status: 200,
        body: {
          ok: true,
          ticket: ticket.id,
          state: 'starting',
          attempt: recorded?.attempt ?? 1,
          session: { ...spawned.attempt, ...recorded?.session },
          route: spawnedRoute,
          warnings: routeWarnings,
          spawnsLeft,
          ...(forced ? { forced } : {})
        }
      }
    } finally {
      if (admission?.admitted && !handedOff) admission.release()
    }
  }

  /**
   * `route` (#36). With no arguments, every unrouted ticket goes to Jev in one request and each tier
   * is resolved through the mapping; with `--ticket --tier`, the orchestrator supplies the tier
   * itself and the route is tagged so. A Jev that cannot be asked is reported, never guessed around.
   */
  const route = async (grant: LiveGrant, key: OrchestrationKey, args: unknown): Promise<Reply> => {
    const parsed = parseRouteInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const routing = options.routing
    if (!routing) return refused(501, 'this Toucan cannot route tickets')
    const configured = await loadConfig(grant)
    if ('refusal' in configured) return configured.refusal
    const config = configured.config!
    const own = await ownRecord(grant, key)
    if ('status' in own) return own

    const judgements: { ticketId: string; tier: DifficultyTier; confidence?: number; depth?: number }[] = []
    const { ticketId, tier } = parsed.route
    if (ticketId !== undefined && tier !== undefined) {
      const ticket = ticketIn(own.record, ticketId)
      if ('status' in ticket) return ticket
      judgements.push({ ticketId, tier })
    } else {
      const unrouted = own.record.tickets.filter(
        (ticket) => !ticket.route?.tier && !ticket.session && ticket.mergeStatus === 'pending'
      )
      if (unrouted.length > 0) {
        const judged = await routing.jev.judge(
          unrouted.map((ticket) => ({
            id: ticket.id,
            title: ticket.title,
            ...(ticket.body ? { body: ticket.body } : {}),
            ...(ticket.source ? { source: ticket.source } : {})
          }))
        )
        if (!judged.ok) {
          return {
            status: 503,
            body: {
              ok: false,
              jevUnavailable: true,
              error:
                `Jev is unavailable: ${judged.reason}. Judge each ticket's tier yourself with the same criteria and ` +
                'record it with route --ticket <id> --tier <tier>; those routes are tagged routedBy: orchestrator.'
            }
          }
        }
        judgements.push(...judged.judgements)
      }
    }

    const offered = routing.offered(grant.provider)
    const warnings: string[] = []
    const routes = new Map<string, TicketRoute>()
    for (const judgement of judgements) {
      const byJev = judgement.confidence !== undefined
      const resolved = resolveTier(judgement.tier, judgement.depth, config, offered)
      warnings.push(...resolved.warnings.map((warning) => `#${judgement.ticketId}: ${warning}`))
      if (resolved.error !== undefined) warnings.push(`#${judgement.ticketId}: ${resolved.error}`)
      routes.set(judgement.ticketId, {
        tier: judgement.tier,
        ...(resolved.route ? { model: resolved.route.model, effort: resolved.route.effort } : {}),
        ...(byJev ? { confidence: judgement.confidence, depth: judgement.depth } : {}),
        routedBy: byJev ? 'jev' : 'orchestrator',
        escalated: false,
        ...(byJev && judgement.confidence! < ROUTE_REVIEW_CONFIDENCE ? { reviewRequired: true } : {})
      })
    }
    if (routes.size > 0) {
      await options.records.update(key, (current) => {
        if (!current) return { value: current, result: undefined }
        let next = current
        for (const [id, ticketRoute] of routes) {
          const ticket = next.tickets.find((candidate) => candidate.id === id)
          // A Jev route never replaces one written while Jev was answering; the orchestrator's own does.
          if (!ticket || (ticketRoute.routedBy === 'jev' && ticket.route?.tier)) continue
          next = recordTicketRoute(next, id, ticketRoute, now())
        }
        return { value: next, result: undefined }
      })
    }
    return {
      status: 200,
      body: {
        ok: true,
        routes: [...routes].map(([id, ticketRoute]) => ({
          ticket: id,
          ...ticketRoute,
          reviewRequired: ticketRoute.reviewRequired ?? false
        })),
        warnings,
        config: { user: configured.load!.userPath, project: configured.load!.projectPath ?? null }
      }
    }
  }

  /** `escalate` (#36): one tier up, re-resolved; past `frontier` the ticket belongs on the review list. */
  const escalate = async (grant: LiveGrant, key: OrchestrationKey, args: unknown): Promise<Reply> => {
    const parsed = parseEscalateInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const routing = options.routing
    if (!routing) return refused(501, 'this Toucan cannot route tickets')
    const configured = await loadConfig(grant)
    if ('refusal' in configured) return configured.refusal
    const offered = routing.offered(grant.provider)
    return options.records.update(key, (current) => {
      const refuse = (reply: Reply) => ({ value: current, result: reply })
      if (!current) return refuse(refused(404, 'there is no plan yet; run plan set first'))
      const scope = outOfScope(grant, current)
      if (scope) return refuse(refused(403, scope))
      const ticket = current.tickets.find((candidate) => candidate.id === parsed.ticketId)
      if (!ticket) return refuse(refused(400, `the plan has no ticket "${parsed.ticketId}"`))
      const escalated = escalateRoute(ticket.route, configured.config!, offered)
      if (escalated.error !== undefined) return refuse(refused(409, `ticket ${ticket.id}: ${escalated.error}`))
      const record = recordTicketRoute(current, ticket.id, escalated.route, now())
      return {
        value: record,
        result: {
          status: 200,
          body: { ok: true, ticket: ticket.id, route: escalated.route, warnings: escalated.warnings }
        }
      }
    })
  }

  /**
   * `report` (#40): the routing report over every orchestration record of the grant's project, the
   * current one included, with each ticket session's turns and `route:` fields from its outcome
   * record. Read-only: the mappings it proposes against are only read, and a broken configuration
   * costs that provider's proposals, never the counts. Each provider's mapping is read when the
   * grant's own provider is it or one of its ticket sessions ran here (#47).
   */
  const report = async (grant: LiveGrant, args: unknown): Promise<Reply> => {
    if (args !== undefined) return refused(400, 'report takes no arguments')
    const project = pathIdentity(grant.projectPath)
    const records = (await options.records.list()).filter((record) => pathIdentity(record.projectPath) === project)
    const runs = records.flatMap((record) => record.tickets.flatMap(ticketRunHistory))
    const outcomes = new Map<string, RoutingRunOutcome>()
    const sessions = options.ticketSessions
    if (sessions) {
      const conversations = new Map(
        runs.flatMap((run) => {
          if (!run.conversationId) return []
          const provider = ticketRunProvider(run)
          const identity = { provider, conversationId: run.conversationId }
          return [[sessionOutcomeKey(provider, run.conversationId), identity] as const]
        })
      )
      for (const [key, identity] of conversations) {
        // An outcome record that cannot be read costs that run its turns, never the report.
        const found = await sessions.outcome(identity).catch(() => undefined)
        if (found) {
          outcomes.set(key, {
            turns: found.record.turns,
            ...(found.record.route ? { route: found.record.route } : {})
          })
        }
      }
    }
    const mappings: Partial<Record<AgentProvider, TierMapping | null>> = {}
    const mappingErrors: Partial<Record<AgentProvider, string>> = {}
    const config: Partial<Record<AgentProvider, { user: string; project: string | null }>> = {}
    const routing = options.routing
    if (routing) {
      const used = new Set([grant.provider, ...runs.map(ticketRunProvider)])
      for (const provider of AGENT_PROVIDERS.filter((candidate) => used.has(candidate))) {
        const load = await routing.config(provider, grant.projectPath)
        mappings[provider] = load.config?.tiers ?? null
        if (!load.config) mappingErrors[provider] = load.error ?? 'the orchestration configuration cannot be used'
        config[provider] = { user: load.userPath, project: load.projectPath ?? null }
      }
    }
    const usable = Object.fromEntries(Object.entries(mappings).filter(([, mapping]) => mapping))
    return {
      status: 200,
      body: {
        ok: true,
        ...routingReport(records, outcomes, usable),
        forcedSpawns: records.flatMap((record) =>
          record.pacing?.forced ? [{ conversationId: record.conversationId, ...record.pacing.forced }] : []
        ),
        mappings,
        ...(Object.keys(mappingErrors).length > 0 ? { mappingErrors } : {}),
        ...(routing ? { config } : {})
      }
    }
  }

  /** The grant's own record, or the refusal to give instead. */
  const ownRecord = async (
    grant: LiveGrant,
    key: OrchestrationKey
  ): Promise<{ record: OrchestrationRecord } | Reply> => {
    const record = await options.records.read(key)
    if (!record) return refused(404, 'there is no plan yet; run plan set first')
    const scope = outOfScope(grant, record)
    return scope ? refused(403, scope) : { record }
  }

  const ticketIn = (record: OrchestrationRecord, ticketId: string): OrchestrationTicket | Reply =>
    record.tickets.find((ticket) => ticket.id === ticketId) ?? refused(400, `the plan has no ticket "${ticketId}"`)

  /** Why a ticket's session has not settled with nothing pending, or undefined once it has. */
  const sessionUnsettled = (ticket: OrchestrationTicket, then: string): Reply | undefined => {
    const live = ticket.session?.nodeId ? options.ticketSessions?.state(ticket.session.nodeId) : undefined
    if (live && live.status !== 'ready' && live.status !== 'exited')
      return refused(409, `ticket ${ticket.id}'s session is ${live.status}; ${then} once it has settled`)
    if (live?.permission || (live && live.questions.length > 0))
      return refused(409, `ticket ${ticket.id}'s session is still waiting on an answer`)
    return undefined
  }

  /**
   * The tested fast-forward merge and push, run by Toucan so it never waits on the orchestrator's
   * own permission check. Only a pushed merge is recorded `merged`; the ticket is then cleaned up
   * at once, as `cleanup --ticket` would. A refusal names its `stage` so the orchestrator knows
   * whether anything moved.
   */
  const mergeTicket = async (grant: LiveGrant, key: OrchestrationKey, args: unknown): Promise<Reply> => {
    const parsed = parseMergeInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const { ticketId, tested } = parsed.merge
    const own = await ownRecord(grant, key)
    if ('status' in own) return own
    const ticket = ticketIn(own.record, ticketId)
    if ('status' in ticket) return ticket
    if (!options.merge) return refused(501, 'this Toucan cannot merge ticket branches')
    if (isTicketSettled(ticket.mergeStatus)) return refused(409, `ticket ${ticketId} is already ${ticket.mergeStatus}`)
    const blockers = ticket.blockedBy.filter((id) => {
      const blocker = own.record.tickets.find((candidate) => candidate.id === id)
      return !blocker || !isTicketSettled(blocker.mergeStatus)
    })
    if (blockers.length > 0) return refused(409, `ticket ${ticketId} has unmerged blockers: ${blockers.join(', ')}`)
    const unsettled = sessionUnsettled(ticket, 'merge it')
    if (unsettled) return unsettled
    const merged = await options.merge.run(own.record, ticket, tested)
    if (!merged.ok) {
      const { ok: _ok, ...refusal } = merged
      return { status: 409, body: { ok: false, ticket: ticketId, ...refusal } }
    }
    let moved = false
    const recorded = await options.records.update(key, (current) => {
      if (!current) return { value: current, result: undefined }
      const applied = applyTicketUpdate(current, ticketId, { mergeStatus: 'merged' }, now())
      if (applied.error !== undefined) return { value: current, result: undefined }
      moved = questionsMoved(current, applied.record)
      return { value: applied.record, result: applied.record }
    })
    if (recorded && moved) options.questionsChanged?.(recorded)
    if (!recorded) {
      return refused(
        500,
        `${merged.commit} is pushed to ${merged.upstream}, but Toucan could not record ticket ${ticketId} merged; ` +
          'record it with ticket update and run cleanup --ticket'
      )
    }
    const cleanup = options.cleanup
      ? await options.cleanup
          .run(recorded, ticketId)
          .catch((error: unknown) => ({ removed: [], retained: [{ ticket: ticketId, reason: errorMessage(error) }] }))
      : null
    return {
      status: 200,
      body: { ok: true, ticket: ticketId, commit: merged.commit, upstream: merged.upstream, cleanup }
    }
  }

  /**
   * `answered` is evidence, not the orchestrator's say-so: the session has settled with nothing
   * pending, and Git shows a clean worktree and no commit the target lacks. Undefined accepts it.
   */
  const answeredRefusal = async (
    grant: LiveGrant,
    key: OrchestrationKey,
    ticketId: string
  ): Promise<Reply | undefined> => {
    const own = await ownRecord(grant, key)
    if ('status' in own) return own
    const ticket = ticketIn(own.record, ticketId)
    if ('status' in ticket) return ticket
    if (!options.cleanup) return refused(501, 'this Toucan cannot verify an answered ticket')
    const unsettled = sessionUnsettled(ticket, 'record it answered')
    if (unsettled) return unsettled
    const evidence = await options.cleanup.answeredRefusal(own.record, ticket)
    return evidence ? refused(409, evidence) : undefined
  }

  const status = async (record: OrchestrationRecord): Promise<Reply> => {
    // Git's view against the record's: worktrees and branches no recorded attempt accounts for.
    let unrecorded: UnrecordedAttempt[] = []
    let unrecordedError: string | undefined
    try {
      unrecorded = (await options.cleanup?.unrecorded(record)) ?? []
    } catch (error) {
      unrecordedError = errorMessage(error)
      options.log?.(`status could not look for unrecorded ticket worktrees: ${unrecordedError}`)
    }
    const tickets = record.tickets.map((ticket) => {
      const live = ticket.session?.nodeId ? options.ticketSessions?.state(ticket.session.nodeId) : undefined
      const dead = liveSession(ticket)?.status === 'exited' && !live
      return {
        id: ticket.id,
        title: ticket.title,
        ...(ticket.kind ? { kind: ticket.kind } : {}),
        blockedBy: ticket.blockedBy,
        attempts: ticket.attempts,
        mergeStatus: ticket.mergeStatus,
        session: ticket.session ?? null,
        route: ticket.route ?? null,
        // An attempt still setting up, or whose canvas node is still coming up, has no live status yet.
        state: !ticket.session
          ? 'not spawned'
          : (live?.status ?? (lastRunStarting(ticket) && !dead ? 'starting' : 'not running')),
        // No wake follows a normal start or a turn that left background work running; both are read here.
        start: (ticket.session && ticket.runs?.at(-1)?.start) ?? null,
        backgroundTasks: live?.backgroundTasks ?? 0,
        permissionPrompt: live?.permission ? { title: live.permission.title, answeredBy: 'human' } : null,
        questions: live?.questions ?? []
      }
    })
    return {
      status: 200,
      body: {
        ok: true,
        tickets,
        unrecorded,
        ...(unrecordedError ? { unrecordedError } : {}),
        pacing: record.pacing ?? null,
        pendingPermissionPrompts: tickets.filter((ticket) => ticket.permissionPrompt).map((ticket) => ticket.id),
        openQuestions: openOrchestrationQuestions(record)
      }
    }
  }

  /** Whether a write changed the record's questions; an untouched list is the same array. */
  const questionsMoved = (before: OrchestrationRecord, after: OrchestrationRecord): boolean =>
    before.openQuestions !== after.openQuestions

  /**
   * `question add --options-from-session`: the options of the ticket session's head pending request.
   * Refused, never guessed, when there is no live session or pending request or it is not one select question.
   */
  const optionsFromSession = (
    record: OrchestrationRecord,
    ticketId: string
  ): Pick<OrchestrationQuestionInput, 'options' | 'multiSelect'> | Reply => {
    const nodeId = record.tickets.find((ticket) => ticket.id === ticketId)?.session?.nodeId
    if (!nodeId) return refused(409, `ticket ${ticketId} has no ticket session yet, so there is no question to copy`)
    const live = options.ticketSessions?.state(nodeId)
    if (!live || live.status === 'exited') return refused(409, `ticket ${ticketId}'s session is not running`)
    const [request] = live.questions
    if (!request) {
      return refused(
        409,
        `ticket ${ticketId}'s session has no pending question; pin it without --options-from-session, or pass --options`
      )
    }
    const copied = questionOptionsFromDecision(request)
    return 'error' in copied ? refused(409, copied.error) : copied
  }

  /** `question add`, `question resolve` and `question list` (#2): the human's pinned questions. */
  const question = async (
    grant: LiveGrant,
    key: OrchestrationKey,
    command: 'question add' | 'question resolve' | 'question list',
    args: unknown
  ): Promise<Reply> => {
    if (command === 'question list') {
      const parsed = parseQuestionListInput(args)
      if (parsed.error !== undefined) return refused(400, parsed.error)
      const own = await ownRecord(grant, key)
      if ('status' in own) return own
      const questions = parsed.list.all ? (own.record.openQuestions ?? []) : openOrchestrationQuestions(own.record)
      return { status: 200, body: { ok: true, questions } }
    }
    const adding = command === 'question add' ? parseQuestionAddInput(args) : undefined
    const resolving = command === 'question resolve' ? parseQuestionResolveInput(args) : undefined
    const invalid = adding?.error ?? resolving?.error
    if (invalid !== undefined) return refused(400, invalid)
    const written = await options.records.update<{ reply: Reply; record?: OrchestrationRecord }>(key, (current) => {
      const refuse = (reply: Reply) => ({ value: current, result: { reply } })
      if (!current) return refuse(refused(404, 'there is no plan yet; run plan set first'))
      const scope = outOfScope(grant, current)
      if (scope) return refuse(refused(403, scope))
      if (adding?.add) {
        const { ticketId } = adding.add
        if (ticketId !== undefined && !current.tickets.some((ticket) => ticket.id === ticketId)) {
          return refuse(refused(400, `the plan has no ticket "${ticketId}"`))
        }
        let input: OrchestrationQuestionInput = adding.add
        if (adding.add.optionsFromSession) {
          const copied = optionsFromSession(current, ticketId!)
          if ('status' in copied) return refuse(copied)
          input = { ...adding.add, ...copied }
        }
        const added = addOrchestrationQuestion(current, input, now())
        if (added.error !== undefined) return refuse(refused(409, added.error))
        const reply = { status: 200, body: { ok: true as const, question: added.question } }
        return { value: added.record, result: { reply, record: added.record } }
      }
      const { id, note } = resolving!.resolve!
      const resolved = resolveOrchestrationQuestion(current, id, now(), note)
      if (resolved.error !== undefined) return refuse(refused(404, resolved.error))
      const reply = { status: 200, body: { ok: true as const, question: resolved.question, changed: resolved.changed } }
      return { value: resolved.record, result: { reply, ...(resolved.changed ? { record: resolved.record } : {}) } }
    })
    if (written.record) options.questionsChanged?.(written.record)
    return written.reply
  }

  const outcome = async (record: OrchestrationRecord, args: unknown): Promise<Reply> => {
    const parsed = parseOutcomeInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const ticket = ticketIn(record, parsed.outcome.ticketId)
    if ('status' in ticket) return ticket
    const conversationId = ticket.session?.conversationId
    if (!conversationId) return refused(409, `ticket ${ticket.id} has no ticket session yet`)
    const sessions = options.ticketSessions
    if (!sessions) return refused(501, 'this Toucan cannot read session outcome records')
    const latest = [...ticketRunHistory(ticket)].reverse().find((run) => run.conversationId === conversationId)
    const found = await sessions.outcome({ provider: ticketRunProvider(latest), conversationId })
    if (!found) {
      return refused(
        404,
        `ticket ${ticket.id}'s session has no outcome record yet; one is written at its first turn end`
      )
    }
    const { key: _key, provider: _provider, conversationId: _conversationId, ...fields } = found.record
    const body = { ok: true as const, ticket: ticket.id, path: found.path, fields }
    if (!parsed.outcome.full) return { status: 200, body }
    const report = ticket.session?.nodeId ? sessions.finalReport?.(ticket.session.nodeId) : undefined
    return {
      status: 200,
      body: report
        ? { ...body, report }
        : {
            ...body,
            report: null,
            reportUnavailable:
              `ticket ${ticket.id}'s session is not running in Toucan or has no final answer yet, so only the ` +
              "outcome record's excerpts (fields.mainResult, fields.lastResult) are available"
          }
    }
  }

  /**
   * Answers a ticket session's question or prompts it - never its tool-permission prompt, which is
   * checked first: one agent granting another rights the human did not grant is escalation.
   */
  const followup = async (record: OrchestrationRecord, args: unknown): Promise<Reply> => {
    const parsed = parseFollowupInput(args)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    const ticket = ticketIn(record, parsed.followup.ticketId)
    if ('status' in ticket) return ticket
    const sessions = options.ticketSessions
    if (!sessions) return refused(501, 'this Toucan cannot reach ticket sessions')
    const nodeId = ticket.session?.nodeId
    if (!nodeId) return refused(409, `ticket ${ticket.id} has no ticket session yet`)
    const live = sessions.state(nodeId)
    if (!live || live.status === 'exited') return refused(409, `ticket ${ticket.id}'s session is not running`)
    if (live.permission) return permissionStaysWithHuman(ticket.id, live.permission.title)
    const text = parsed.followup.text
    const delivered = (how: string, result: AgentPromptResult): Reply =>
      result.ok
        ? { status: 200, body: { ok: true, ticket: ticket.id, delivered: how } }
        : refused(409, result.message ?? `ticket ${ticket.id}'s session did not take the followup`)
    const [question] = live.questions
    if (question) {
      const answer = decisionAnswerFromText(question, text)
      if (answer.error !== undefined) return refused(409, answer.error)
      return delivered('answered', sessions.answerQuestion(nodeId, question.id, answer.content))
    }
    if (live.status !== 'working') return delivered('prompt', sessions.startPrompt(nodeId, text))
    // Queued, never steered (`AcpSessionManager.promptWhenIdle` says why): the text is taken when
    // the turn ends, and the CLI must not sit in a tool call for that long. A delivery that settles
    // inside the wait means the turn ended and the text ran as a prompt.
    let timer: ReturnType<typeof setTimeout> | undefined
    const delivery = sessions
      .promptWhenIdle(nodeId, text)
      .catch((error: unknown): AgentPromptResult => ({ ok: false, message: errorMessage(error) }))
    const acknowledged = await Promise.race([
      delivery,
      new Promise<'queued'>((resolve) => {
        timer = setTimeout(() => resolve('queued'), options.followupAckMs ?? 5_000)
      })
    ]).finally(() => clearTimeout(timer))
    if (acknowledged === 'queued') return { status: 200, body: { ok: true, ticket: ticket.id, delivered: 'queued' } }
    return delivered('prompt', acknowledged)
  }

  const execute = async (grant: LiveGrant, command: OrchestratorCommand, args: unknown): Promise<Reply> => {
    const conversationId = grant.conversationId
    if (!conversationId) return refused(409, 'the orchestrator session has not opened its conversation yet')
    const key = { provider: grant.provider, conversationId }
    const identity = { ...key, projectPath: grant.projectPath }
    if (command === 'usage') {
      if (args !== undefined) return refused(400, 'usage takes no arguments')
      if (!options.providerUsage) return refused(501, 'this Toucan cannot read provider usage')
      const result = await options.providerUsage.readProvider(grant.provider, { force: true })
      const pacing = await pace(grant.provider, result)
      const body: OrchestratorUsageResponse = {
        provider: grant.provider,
        usage: result.entry ?? null,
        state: result.state,
        pacing,
        outlook: await outlook(grant.provider, result)
      }
      return { status: 200, body: { ok: true, ...body } }
    }
    if (command === 'plan show') {
      const record = await options.records.read(key)
      const scope = outOfScope(grant, record)
      return scope ? refused(403, scope) : { status: 200, body: { ok: true, record: record ?? null } }
    }
    if (command === 'plan set') {
      const parsed = parsePlanInput(args)
      if (parsed.error !== undefined) return refused(400, parsed.error)
      return options.records.update(key, (current) => {
        const scope = outOfScope(grant, current)
        if (scope) return { value: current, result: refused(403, scope) }
        const applied = applyPlan(current, parsed.plan, identity, now())
        if (applied.error !== undefined) return { value: current, result: refused(400, applied.error) }
        return { value: applied.record, result: { status: 200, body: { ok: true, record: applied.record } } }
      })
    }
    if (command === 'spawn') return spawn(grant, key, args)
    if (command === 'discard') return discard(grant, key, args)
    if (command === 'route') return route(grant, key, args)
    if (command === 'escalate') return escalate(grant, key, args)
    if (command === 'report') return report(grant, args)
    if (command === 'merge') return mergeTicket(grant, key, args)
    if (command === 'question add' || command === 'question resolve' || command === 'question list') {
      return question(grant, key, command, args)
    }
    if (command === 'cleanup') {
      const parsed = parseCleanupInput(args)
      if (parsed.error !== undefined) return refused(400, parsed.error)
      const own = await ownRecord(grant, key)
      if ('status' in own) return own
      if (!options.cleanup) return refused(501, 'this Toucan cannot clean up ticket worktrees')
      if (
        parsed.cleanup.ticketId !== undefined &&
        !own.record.tickets.some((ticket) => ticket.id === parsed.cleanup.ticketId)
      ) {
        return refused(404, `the plan has no ticket "${parsed.cleanup.ticketId}"`)
      }
      return {
        status: 200,
        body: { ok: true, ...(await options.cleanup.run(own.record, parsed.cleanup.ticketId)) }
      }
    }
    if (command === 'status' || command === 'outcome' || command === 'followup') {
      const own = await ownRecord(grant, key)
      if ('status' in own) return own
      if (command === 'status') return await status(own.record)
      return command === 'outcome' ? outcome(own.record, args) : followup(own.record, args)
    }
    const update = isRecord(args) ? args : {}
    if (typeof update.id !== 'string' || update.id.trim() === '') return refused(400, 'ticket update needs a ticket id')
    const ticketId = update.id.trim()
    const parsed = parseTicketUpdate(update.fields)
    if (parsed.error !== undefined) return refused(400, parsed.error)
    if (parsed.patch.mergeStatus === 'answered') {
      const refusal = await answeredRefusal(grant, key, ticketId)
      if (refusal) return refusal
    }
    let moved: OrchestrationRecord | undefined
    const reply = await options.records.update<Reply>(key, (current) => {
      if (!current) return { value: current, result: refused(404, 'there is no plan yet; run plan set first') }
      const scope = outOfScope(grant, current)
      if (scope) return { value: current, result: refused(403, scope) }
      const applied = applyTicketUpdate(current, ticketId, parsed.patch, now())
      if (applied.error !== undefined) return { value: current, result: refused(400, applied.error) }
      if (questionsMoved(current, applied.record)) moved = applied.record
      const ticket = applied.record.tickets.find((candidate) => candidate.id === ticketId)
      return { value: applied.record, result: { status: 200, body: { ok: true as const, ticket } } }
    })
    if (moved) options.questionsChanged?.(moved)
    return reply
  }

  const respond = (response: ServerResponse, reply: Reply): void => {
    const text = JSON.stringify(reply.body)
    response.writeHead(reply.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
    response.end(text)
  }

  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== ORCHESTRATOR_ENDPOINT_PATH) {
      respond(response, refused(404, 'not found'))
      return
    }
    // Resolved again when the body has arrived: a grant revoked mid-request refuses too.
    const token = presentedPairingToken(request.headers)
    if (!grantForToken(token)) {
      respond(response, UNAUTHORIZED)
      return
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      respond(response, refused(405, 'use POST'))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        respond(response, refused(413, 'request too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (response.writableEnded) return
      let message: unknown
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        respond(response, refused(400, 'the request body is not JSON'))
        return
      }
      const grant = grantForToken(token)
      if (!grant) {
        respond(response, UNAUTHORIZED)
        return
      }
      const command = isRecord(message) ? message.command : undefined
      if (!ORCHESTRATOR_COMMANDS.includes(command as OrchestratorCommand)) {
        respond(response, refused(400, `unknown command ${JSON.stringify(command)}`))
        return
      }
      execute(grant, command as OrchestratorCommand, isRecord(message) ? message.args : undefined).then(
        (reply) => respond(response, reply),
        (error: unknown) => {
          options.log?.(`orchestrator call failed: ${errorMessage(error)}`)
          respond(response, refused(500, `Toucan could not complete the call: ${errorMessage(error)}`))
        }
      )
    })
  }

  const ensureListening = (): Promise<HttpServer> => {
    startedServer ??= new Promise((resolve, reject) => {
      const server = createServer(handleRequest)
      // The listener must never be what keeps the process alive - sessions are.
      server.unref()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve(server))
    })
    return startedServer
  }

  return {
    async grant(nodeId, scope) {
      const grant: LiveGrant = { ...scope, nodeId, token: createPairingToken() }
      // Registered before the await, so a revoke of another grant meanwhile cannot see an empty set
      // and close the listener this grant is about to hand out.
      grants.add(grant)
      // One live token per node: a relaunch replaces the grant it had, without bouncing the port.
      for (const existing of grants) if (existing !== grant && existing.nodeId === nodeId) revoke(existing)
      try {
        const server = await ensureListening()
        if (!grants.has(grant)) return undefined
        const port = (server.address() as AddressInfo).port
        return {
          environment: {
            [ORCHESTRATOR_URL_ENV]: `http://127.0.0.1:${port}${ORCHESTRATOR_ENDPOINT_PATH}`,
            [ORCHESTRATOR_TOKEN_ENV]: grant.token
          },
          setConversation: (conversationId) => {
            grant.conversationId = conversationId
            void pacingCoordinator
              ?.restore({ provider: grant.provider, conversationId }, grant.nodeId)
              .catch((error: unknown) => options.log?.(`provider pacing restore failed: ${errorMessage(error)}`))
            options.onOrchestratorConversation?.(grant.nodeId, { provider: grant.provider, conversationId })
          },
          revoke: () => revoke(grant)
        }
      } catch (error) {
        options.log?.(`orchestrator endpoint failed to listen: ${errorMessage(error)}`)
        startedServer = undefined
        revoke(grant)
        return undefined
      }
    },
    listening() {
      return startedServer !== undefined
    },
    orchestrationInNode(nodeId) {
      for (const grant of grants) {
        if (grant.nodeId === nodeId && grant.conversationId) {
          return { provider: grant.provider, conversationId: grant.conversationId }
        }
      }
      return undefined
    },
    nodeHoldingOrchestration(key) {
      for (const grant of grants) {
        const { provider, conversationId } = grant
        if (conversationId && sameOrchestration({ provider, conversationId }, key)) return grant.nodeId
      }
      return undefined
    },
    pacingActivityChanged(provider) {
      pacingCoordinator?.activityChanged(provider)
    },
    machineSessionsChanged() {
      pacingCoordinator?.machineActivityChanged()
    },
    pacingSessionReady(nodeId) {
      pacingCoordinator?.ready(nodeId)
    },
    async idle() {
      while (startsInFlight.size > 0) await Promise.all([...startsInFlight.values()].map((start) => start.settled))
    },
    async close() {
      pacingCoordinator?.close()
      grants.clear()
      const pending = startedServer
      startedServer = undefined
      if (!pending) return
      const server = await pending.catch(() => undefined)
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
