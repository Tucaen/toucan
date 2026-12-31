import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  EMPTY_REMOTE_WORKSPACE_SNAPSHOT,
  parseRemoteQuestionResolveBody,
  REMOTE_QUESTION_RESOLVE_BODY_LIMIT,
  remoteAccessPortProblem,
  remoteBindHostProblem,
  type RemoteAccessAddress,
  type RemoteAccessSettings,
  type RemoteAccessState,
  type RemoteChatSummary,
  type RemoteWorkspaceProjection,
  type RemoteWorkspaceSnapshot
} from '../../shared/remote-access'
import {
  decisionContentProblem,
  parseRemoteChatClientMessage,
  promptTextProblem,
  REMOTE_CHAT_PROMPT_LIMIT,
  REMOTE_CHAT_PROTOCOL,
  tokenFromWebSocketProtocols,
  type RemoteChatClientMessage,
  type RemoteChatServerMessage
} from '../../shared/remote-chat'
import {
  parseRemoteChatSpawnRequest,
  remoteChatSpawnProblem,
  REMOTE_SPAWN_BODY_LIMIT,
  type RemoteChatSpawnRequest,
  type RemoteChatSpawnResult
} from '../../shared/remote-spawn'
import type { RemoteChatCloseResult } from '../../shared/remote-close'
import { isRemoteHistoryIdentifier, parseRemoteHistoryOpen } from '../../shared/remote-history'
import type { RemoteHistory } from './remote-history'
import { createRemotePromptQueue } from './remote-prompt-queue'
import {
  parseProviderAuthenticationAction,
  PROVIDER_AUTH_BODY_LIMIT,
  type ProviderAuthenticationState
} from '../../shared/provider-authentication'
import {
  decodePcm16,
  isRemoteVoiceContentType,
  REMOTE_VOICE_BODY_LIMIT,
  REMOTE_VOICE_CONTENT_TYPE,
  REMOTE_VOICE_TOO_LONG_MESSAGE,
  remoteVoiceBodyProblem
} from '../../shared/remote-voice'
import type {
  AgentActivity,
  AgentDecisionResponseContent,
  AgentPromptResult,
  ProviderUsageReport
} from '../../shared/agent'
import type { AgentTranscriptState } from '../../shared/agent-transcript'
import { isOrchestrationQuestionId } from '../../shared/orchestration'
import type { OrchestrationOpenQuestion } from '../../shared/ticket-session-spawn'
import type { AppUpdateSnapshot } from '../../shared/app-update'
import {
  parseRemoteRestartRequest,
  REMOTE_APP_UPDATE_BODY_LIMIT,
  type RemoteRestartReply,
  type RemoteRestartWarning
} from '../../shared/remote-app-update'
import { parseRemotePing, type RemotePong, type RemoteWorkspaceFrame } from '../../shared/remote-live-socket'
import { slimAgentEvent, slimTranscriptPage, slimTranscriptState } from '../../shared/remote-activity'
import { transcriptPage, transcriptWindow, type RemoteTranscriptPage } from '../../shared/remote-transcript-page'
import { catalogueOffers, type AgentModelCatalogue } from '../../shared/agent-model-catalogue'
import type { AgentEventBroker } from '../agent-event-broker'
import { describeHostAddresses } from './host-addresses'
import { pairingTokenMatches, presentedPairingToken } from './pairing'
import {
  compressBody,
  compressStatic,
  isCompressibleContentType,
  REMOTE_COMPRESSION_MIN_BYTES,
  REMOTE_SOCKET_COMPRESSION_THRESHOLD,
  requestEncoding
} from './remote-compression'
import {
  clientContentType,
  REMOTE_CORS_HEADERS,
  REMOTE_SHELL_SECURITY_HEADERS,
  resolveClientAsset,
  resolveRemoteRoute,
  resolveRemoteSocketRoute,
  routeRequiresPairing
} from './remote-routes'
import type { RemoteAccessStore } from './remote-access-store'
import type { RemoteFileRead } from './remote-file-reader'
import type { VoiceTranscriber } from '../voice-transcription'
import {
  parseRemotePushSubscribeRequest,
  parseRemotePushUnsubscribeRequest,
  REMOTE_PUSH_BODY_LIMIT
} from '../../shared/remote-push'
import type { PushNotifications } from '../push/push-notifications'

/**
 * Toucan's only network surface: an HTTP listener the phone talks to, off unless the user turned
 * it on.
 *
 * Three properties define it. It is **off by default** and every transition goes through
 * `applySettings`, so one place decides whether a socket is open. It **binds all interfaces by
 * default**, because reachability is Tailscale's job - a user who wants less may name one address
 * (`RemoteAccessSettings.bindHost`), and a host that no longer owns that address refuses to listen
 * rather than widening back out. And it is **gated by one pairing token** rather than by network
 * location: a device on the tailnet is reachable, not trusted, so every `/api` request presents
 * the token as a bearer header and an unauthorized one learns nothing but `401`.
 *
 * Two smaller rules cover what the gate cannot. Every live socket is pinged (`HEARTBEAT_MS`), so a
 * phone that walked out of signal is reaped instead of holding a subscription and a shutdown; and
 * every refused upgrade is written to a socket this module listens to for `'error'` itself, since
 * Node has already removed its own by then.
 *
 * The workspace projection is *pushed in* rather than read out. The canvas is the authority on
 * what nodes exist, what they are called and what they are doing, so the renderer publishes a
 * snapshot whenever that changes and this module only serves the latest one. That keeps the host
 * from growing a second, quietly diverging model of the canvas.
 */
export interface RemoteAccessServer {
  state(): RemoteAccessState
  /** Brings the listener into line with the stored settings; the boot path calls this. */
  start(): Promise<RemoteAccessState>
  applySettings(settings: RemoteAccessSettings): Promise<RemoteAccessState>
  regenerateToken(): Promise<RemoteAccessState>
  /** The desktop's latest canvas projection. Replaces the previous one wholesale. */
  publishWorkspace(projection: RemoteWorkspaceProjection): void
  /** The projection last published, as the phone is served it (orchestration state not folded in). */
  workspace(): RemoteWorkspaceProjection
  /**
   * Messages queued from a phone that are still waiting, over the chats the desktop still lists -
   * one whose node is gone can no longer be sent. They are not persisted, so quitting loses them.
   */
  queuedPromptCount(): number
  /**
   * The orchestration seam this host reads for phones, so a main-side reader of the same state
   * (phone notifications) asks exactly what the phone routes ask rather than a second copy.
   */
  readonly orchestration?: RemoteOrchestration
  onChange(listener: (state: RemoteAccessState) => void): () => void
  shutdown(): Promise<void>
}

export interface RemoteAccessServerOptions {
  store: RemoteAccessStore
  /** Directory holding the built mobile client, served at `/`. */
  clientRoot: string
  /**
   * Where live chats are read from: the same broker every session publishes to, so a phone and the
   * desktop renderer observe one stream. Without it every chat socket is refused as not found.
   */
  chats?: Pick<AgentEventBroker, 'subscribe' | 'snapshot'> & Partial<Pick<AgentEventBroker, 'observe'>>
  /**
   * What a phone may *do* to a chat. Narrow on purpose: the remote surface reaches the session
   * manager through this one seam, so the set of operations a paired device can perform is
   * readable in a single type rather than inferred from call sites. Absent, chats are read-only.
   */
  sessions?: RemoteChatSessionOperations
  /**
   * How a chat that does not exist yet is brought into being. Separate from `sessions` because it
   * is not a session operation at all: node identity and geometry are the canvas's, so this seam
   * round-trips through the desktop renderer. Absent, the host cannot start chats and says so.
   */
  spawn?: RemoteChatSpawn
  history?: RemoteHistory
  /** Orchestration state and controls for orchestrator chats. Absent, the phone sees and does neither. */
  orchestration?: RemoteOrchestration
  /** The desktop's own updater and its restart, for the phone's update card. Absent, the phone has neither. */
  appUpdate?: RemoteAppUpdate
  /** Runtime sign-in state and commands. Never folded into the workspace projection. */
  authentication?: RemoteProviderAuthentication
  /**
   * How "a phone read this chat" reaches the attention records behind its unread badge. Separate
   * from `sessions` for the same reason `spawn` is: the record set is the canvas's, not the session
   * manager's, so this seam round-trips through the desktop renderer. Absent, a read frame is
   * accepted and dropped - the phone is told nothing either way, and the badge simply stays.
   */
  read?: RemoteChatRead
  /**
   * How a phone closes a chat. A canvas request like `spawn`, for the same reason: removing a node
   * is the canvas's path, not the session manager's. Absent, the host cannot close chats and says so.
   */
  close?: RemoteChatClose
  /**
   * What each provider was last seen to advertise, for clients that must name a model *before* a
   * session exists. Read per request rather than captured, so a provider that advertises something
   * new is offered without restarting the listener. Absent, `/api/models` reports an empty
   * catalogue - which every client must already handle, since it is also the state of a desktop
   * that has not run that provider yet.
   */
  models?: () => AgentModelCatalogue
  /**
   * What each provider's account has left, for `GET /api/usage`. Read per request like `models`,
   * so a phone sees whatever the desktop has since learnt without the listener being restarted.
   *
   * Deliberately a nullary read with no `force`: the desktop's own chip may bypass the usage cache
   * because a click is a person asking, but a forced read *boots a provider CLI process* and a
   * paired client must not be able to spawn one at whatever rate it likes.
   *
   * What that buys is a **bound, not an absence**. Wired to `ProviderUsage.read()`, a request that
   * finds the cache warm costs nothing, and one that finds it expired does start a provider read -
   * so a phone polling a desktop nobody is sitting at drives at most one CLI read per TTL
   * (`PROVIDER_USAGE_TTL_MS`), whatever cadence it asks at. That is the property worth having:
   * the rate is the host's to decide and cannot be raised from the network.
   *
   * Absent, the route reports nothing - the same state as a desktop whose providers have not been
   * read yet, which every client already renders.
   */
  usage?: () => ProviderUsageReport | Promise<ProviderUsageReport>
  /**
   * Transcribes a phone's recording with the desktop's own speech model, for phones whose browser
   * has no recognizer of its own. Absent, the route says the host does not transcribe.
   */
  transcriber?: Pick<VoiceTranscriber, 'transcribe'>
  /**
   * Reads one local image a chat linked to, for `GET /api/file`. The reader owns every rule about
   * *which* files - absolute, an image, inside the workspace, under the size bound - so this module
   * only gates the token and writes the verdict. Absent, the route says the host serves no files.
   */
  files?: (path: string) => Promise<RemoteFileRead>
  /**
   * Phone notifications (#2): the VAPID key and the subscriptions behind `/api/push*`. Absent, those
   * routes say the host does not send notifications and the dialog shows nothing about them.
   */
  push?: RemotePush
  addresses?: () => RemoteAccessAddress[]
  now?: () => number
  /**
   * How often a live socket is pinged. Injectable for tests only; the default is the one a
   * phone is actually served with.
   */
  heartbeatMs?: number
  /** How often orchestration state is re-read for live chat lists. Injectable for tests only. */
  orchestrationRefreshMs?: number
}

/**
 * The orchestrator controls a phone may reach, reusing the desktop's own controller behind them.
 * `checkpoint` is read for every orchestrator chat in a served workspace; `continueSpawns` is the
 * same operation the desktop's Continue (+20) calls, answering `ok: false` for a chat that is not
 * an orchestrator, or one no longer at its budget (a stale second press).
 */
export interface RemoteOrchestration {
  checkpoint(chatId: string): Promise<{ used: number; budget: number } | undefined>
  continueSpawns(chatId: string): Promise<AgentPromptResult>
  /** The orchestrator's open pinned questions (#2); absent, the phone sees none. */
  openQuestions?(chatId: string): Promise<OrchestrationOpenQuestion[] | undefined>
  /**
   * The same resolve the desktop's pinned strip runs, which wakes the orchestrator. `ok: false` for
   * a chat that is not an orchestrator or a question it does not have; a resolved one answers ok.
   */
  resolveQuestion?(chatId: string, questionId: string, note?: string): Promise<AgentPromptResult>
}

/**
 * The desktop's updater as a phone may drive it: the same snapshot and check the header chip uses,
 * and a restart that differs from the chip's in one way only - who is asked. `restartWarning` is
 * what the desktop's quit guard would show right now (null when nothing would be stopped), so the
 * phone can ask its own reader; `restart` then restarts *without* the desktop's modal, because the
 * reader who confirmed is holding the phone. False when there is nothing downloaded to restart into.
 */
export interface RemoteAppUpdate {
  snapshot(): AppUpdateSnapshot
  check(): Promise<AppUpdateSnapshot>
  restartWarning(): Promise<RemoteRestartWarning | null>
  restart(): void
}

/** What the remote surface needs of phone notifications; the policy behind them is not its business. */
export type RemotePush = Pick<
  PushNotifications,
  'status' | 'subscribe' | 'unsubscribe' | 'devices' | 'clear' | 'onDevicesChanged'
>

/** Performs one spawn and reports its verdict. Never rejects; a failure is `{ ok: false }`. */
export type RemoteChatSpawn = (request: RemoteChatSpawnRequest) => Promise<RemoteChatSpawnResult>

/**
 * Tells the canvas a paired reader reached this chat. No verdict, because there is none worth
 * having: the read is idempotent, the canvas decides which kinds a *view* clears, and the cleared
 * badge comes back to the phone in the next published projection.
 */
export type RemoteChatRead = (chatId: string) => void

/** Closes a chat through the canvas's own remove path and answers once it has. Never rejects. */
export type RemoteChatClose = (chatId: string) => Promise<RemoteChatCloseResult>

export interface RemoteProviderAuthentication {
  state(chatId: string): ProviderAuthenticationState | undefined
  start(chatId: string, methodId: string): AgentPromptResult
  cancel(chatId: string, attemptId: string): AgentPromptResult
  submit(chatId: string, attemptId: string, code: string): Promise<AgentPromptResult>
}

export interface RemoteChatSessionOperations {
  /**
   * Starts a turn with this text, or refuses - and answers as soon as that is decided, not when
   * the turn ends. It is the non-steering path: this is only called for an idle session, because a
   * prompt sent mid-turn waits in the host's own queue (`remote-prompt-queue.ts`) and reaches here
   * when the turn ends. A prompt is never injected into a turn in flight. Synchronous, so the queue
   * can never claim a second message while the first is still being decided.
   */
  prompt(chatId: string, text: string): AgentPromptResult
  /**
   * Answers a pending tool permission. Race safety is the host's, not the phone's: the operation
   * is keyed on the approval id, so whichever client arrives first is the one acted on and a
   * second answer for the same id is refused. An omitted `optionId` cancels, as on the desktop.
   */
  approve(chatId: string, approvalId: string, optionId?: string): AgentPromptResult | Promise<AgentPromptResult>
  /** Answers a structured question set, or skips it when `content` is omitted. Same race key rule. */
  answerDecision(
    chatId: string,
    decisionId: string,
    content?: AgentDecisionResponseContent
  ): AgentPromptResult | Promise<AgentPromptResult>
  /**
   * Runs the rest of the conversation on another model, or refuses. Deliberately the *same*
   * operation the desktop's picker calls rather than a remote-only variant: whether a model is
   * selectable, and whether this session exposes a model choice at all, is knowledge the session
   * manager holds, so the phone neither re-derives it nor gets a second answer to it. The change
   * is published to every client as the session's own `models` event, so a pick made here is a
   * pick the desktop's picker shows a moment later.
   */
  setModel(chatId: string, modelId: string): AgentPromptResult | Promise<AgentPromptResult>
}

/** The reason of last resort, for a refusal that brought none of its own. */
const UNDELIVERED = 'The host could not deliver it.'

/** Local close codes the phone can tell apart from a network drop. */
const CLOSE_SESSION_RETIRED = 4001
const CLOSE_UNAUTHORIZED = 1008

/**
 * How long a live socket may go without answering a ping before it is torn down.
 *
 * A phone that walks out of signal never closes its socket: TCP has nothing to report, so the
 * subscription and the `liveSockets` entry survive the reader by however long the OS takes to give
 * up - and until then `stop()` waits on a connection with nobody behind it, which is the settings
 * dialog sitting in "Applying". A ping the peer cannot answer is the only way to tell that apart
 * from a reader who is simply quiet, and 30s is short enough to make quitting prompt while being
 * far longer than any real round trip over a tailnet.
 */
const HEARTBEAT_MS = 30_000

/**
 * How often orchestration state is re-read while a phone has the live chat list open. Main's own
 * records announce nothing to this module, so this is a poll - the cadence phones polled the whole
 * workspace at before the list went live, and one read for all of them.
 */
const ORCHESTRATION_REFRESH_MS = 3_000

/**
 * How long the first list a phone is sent may wait for orchestration state. Normally that read takes
 * a few milliseconds and spares the phone a list without its checkpoints; past this, statuses go out.
 */
const ORCHESTRATION_JOIN_WAIT_MS = 250

const UNAUTHORIZED_BODY = JSON.stringify({ error: 'unauthorized' })

export function createRemoteAccessServer(options: RemoteAccessServerOptions): RemoteAccessServer {
  const readAddresses = options.addresses ?? describeHostAddresses
  const now = options.now ?? Date.now
  const listeners = new Set<(state: RemoteAccessState) => void>()
  let snapshot: RemoteWorkspaceSnapshot = EMPTY_REMOTE_WORKSPACE_SNAPSHOT
  let server: Server | null = null
  let boundPort: number | undefined
  let error: string | undefined

  const state = (): RemoteAccessState => {
    const record = options.store.read()
    return {
      settings: record.settings,
      token: record.token,
      tokenUpdatedAt: record.tokenUpdatedAt,
      listening: server !== null,
      addresses: readAddresses(),
      ...(options.push ? { pushDevices: options.push.devices() } : {}),
      ...(boundPort === undefined ? {} : { boundPort }),
      ...(error === undefined ? {} : { error })
    }
  }

  const publishState = (): RemoteAccessState => {
    const next = state()
    for (const listener of listeners) listener(next)
    return next
  }
  // A phone turning notifications on or off, or a push service dropping one, changes what the
  // settings dialog shows.
  const stopPushDevices = options.push?.onDevicesChanged(() => {
    publishState()
  })

  const authorized = (headers: IncomingMessage['headers']): boolean =>
    pairingTokenMatches(options.store.read().token, presentedPairingToken(headers))

  /**
   * `POST /api/chats`. The only request that changes the canvas rather than a session, and the one
   * place a phone learns about a chat before the workspace projection does.
   *
   * The order of the gates is the point. Shape and size are settled before anything is asked of the
   * desktop, so a malformed body never costs a round-trip; the project is checked against the
   * published projection, exactly as a chat socket checks the chat id, so the canvas stays the
   * authority on what a phone may address; and only then is the spawn performed. The response
   * carries an id only for a session that actually came up - a `201` here is the phone's licence to
   * navigate, so an optimistic one would be a chat that is not there.
   */
  const createChat = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const refuse = (status: number, message: string): void =>
      send(request, response, status, JSON.stringify({ error: message }), {
        'content-type': 'application/json; charset=utf-8'
      })

    const spawn = options.spawn
    if (!spawn) {
      refuse(503, 'This host is not accepting new chats.')
      return
    }
    const body = await readBoundedBody(request, REMOTE_SPAWN_BODY_LIMIT)
    if (body === null) {
      refuse(413, 'That request was too large to read.')
      return
    }
    const spawnRequest = parseRemoteChatSpawnRequest(body)
    if (!spawnRequest) {
      refuse(400, 'That request was not a chat this host knows how to start.')
      return
    }
    const problem = remoteChatSpawnProblem(spawnRequest)
    if (problem) {
      refuse(400, problem)
      return
    }
    if (!snapshot.projects.some((project) => project.id === spawnRequest.projectId)) {
      refuse(400, 'That project is not open on the desktop.')
      return
    }
    // A named model is checked against the same catalogue the client picked it from, exactly as the
    // project is checked against the same projection it listed. Omitting one is always fine - it
    // means "whatever the desktop would pick" - so this only ever refuses an id that was invented
    // or has gone stale, never a client that simply has no list.
    if (
      spawnRequest.modelId !== undefined &&
      !catalogueOffers(options.models?.() ?? {}, spawnRequest.kind, spawnRequest.modelId)
    ) {
      refuse(400, 'That model is not one this desktop has seen that agent offer.')
      return
    }

    const result = await spawn(spawnRequest)
    if (!result.ok) {
      // Everything past the gates above is the *desktop* being unable to comply - no window, a
      // window that closed, a session that died, a project the canvas dropped after the projection
      // said it was there. The request was well-formed and addressable when it was checked, so
      // this is 503 rather than a client error, with the reason passed through verbatim.
      refuse(503, result.message)
      return
    }
    send(request, response, 201, JSON.stringify({ chatId: result.chatId }), {
      'content-type': 'application/json; charset=utf-8'
    })
  }

  type OrchestrationFold = Pick<RemoteChatSummary, 'spawnCheckpoint' | 'openQuestions'>

  /** What each orchestrator last reported, so a live list can be sent without waiting on a read. */
  let orchestrationFolds: ReadonlyMap<string, OrchestrationFold> = new Map()
  let orchestrationReads = 0
  let newestOrchestrationRead = 0

  /**
   * Each orchestrator's spawn checkpoint and open pinned questions, read from main's own records
   * because the projection is the renderer's answer and neither is the canvas's to know. A failed
   * read costs that chat its button or strip, never the whole workspace. What it found is remembered
   * for the live lists, unless a read that started later has already answered.
   */
  const readOrchestrationFolds = async (): Promise<ReadonlyMap<string, OrchestrationFold>> => {
    const orchestration = options.orchestration
    if (!orchestration) return orchestrationFolds
    const read = ++orchestrationReads
    const folds = await Promise.all(
      snapshot.chats
        .filter((chat) => chat.orchestrator)
        .map(async (chat): Promise<[string, OrchestrationFold]> => {
          const [spawnCheckpoint, openQuestions] = await Promise.all([
            orchestration.checkpoint(chat.id).catch(() => undefined),
            orchestration.openQuestions?.(chat.id).catch(() => undefined)
          ])
          return [
            chat.id,
            {
              ...(spawnCheckpoint ? { spawnCheckpoint } : {}),
              ...(openQuestions && openQuestions.length > 0 ? { openQuestions } : {})
            }
          ]
        })
    )
    const found = new Map(folds)
    if (read > newestOrchestrationRead) {
      newestOrchestrationRead = read
      orchestrationFolds = found
    }
    return found
  }

  /** The published projection with that orchestration state folded in. */
  const foldedWorkspace = (folds: ReadonlyMap<string, OrchestrationFold>): RemoteWorkspaceSnapshot =>
    folds.size === 0
      ? snapshot
      : { ...snapshot, chats: snapshot.chats.map((chat) => ({ ...chat, ...folds.get(chat.id) })) }

  /** `POST /api/chats/:id/close`. Gated on the projection like every chat-addressed call. */
  const closeChat = async (request: IncomingMessage, response: ServerResponse, chatId: string): Promise<void> => {
    const reply = (status: number, body: unknown): void =>
      send(request, response, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' })
    const close = options.close
    if (!close) {
      reply(503, { error: 'This host does not close chats.' })
      return
    }
    if (!snapshot.chats.some((chat) => chat.id === chatId)) {
      reply(404, { error: 'That chat is not open on the desktop.' })
      return
    }
    const result = await close(chatId)
    if (result.ok) reply(200, { ok: true })
    else reply(503, { error: result.message })
  }

  /** `POST /api/chats/:id/continue-spawns`. Gated on the projection like every chat-addressed call. */
  const continueSpawns = async (request: IncomingMessage, response: ServerResponse, chatId: string): Promise<void> => {
    const reply = (status: number, body: unknown): void =>
      send(request, response, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' })
    const orchestration = options.orchestration
    if (!orchestration) {
      reply(503, { error: 'This host does not control orchestrations.' })
      return
    }
    if (!snapshot.chats.some((chat) => chat.id === chatId && chat.orchestrator)) {
      reply(404, { error: 'That orchestrator is not open on the desktop.' })
      return
    }
    try {
      const result = await orchestration.continueSpawns(chatId)
      if (result.ok) reply(200, { ok: true })
      else reply(409, { error: result.message ?? 'The orchestration is not at its spawn budget.' })
    } catch (cause) {
      reply(503, { error: cause instanceof Error ? cause.message : 'The host could not continue the orchestration.' })
    }
  }

  /** `POST /api/chats/:id/questions/:questionId/resolve`, gated on the projection like Continue. */
  const resolveQuestion = async (
    request: IncomingMessage,
    response: ServerResponse,
    chatId: string,
    questionId: string
  ): Promise<void> => {
    const reply = (status: number, body: unknown): void =>
      send(request, response, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' })
    const orchestration = options.orchestration
    if (!orchestration?.resolveQuestion) {
      reply(503, { error: 'This host does not control orchestrations.' })
      return
    }
    if (!snapshot.chats.some((chat) => chat.id === chatId && chat.orchestrator)) {
      reply(404, { error: 'That orchestrator is not open on the desktop.' })
      return
    }
    if (!isOrchestrationQuestionId(questionId)) {
      reply(400, { error: 'That is not a question id.' })
      return
    }
    const body = await readBoundedBody(request, REMOTE_QUESTION_RESOLVE_BODY_LIMIT)
    if (body === null) {
      reply(413, { error: 'That request was too large to read.' })
      return
    }
    const parsed = parseRemoteQuestionResolveBody(body)
    if (!parsed) {
      reply(400, { error: 'A resolve request carries at most a short note.' })
      return
    }
    try {
      const result = await orchestration.resolveQuestion(chatId, questionId, parsed.note)
      if (result.ok) reply(200, { ok: true })
      else reply(409, { error: result.message ?? 'The question could not be resolved.' })
    } catch (cause) {
      reply(503, { error: cause instanceof Error ? cause.message : 'The host could not resolve the question.' })
    }
  }

  const NO_APP_UPDATE = { error: 'This host does not update from here.' }
  const sendJson = (request: IncomingMessage, response: ServerResponse, status: number, body: unknown): void =>
    send(request, response, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' })

  const history = async (
    request: IncomingMessage,
    response: ServerResponse,
    route: Extract<ReturnType<typeof resolveRemoteRoute>, { kind: 'history' | 'open-history' }>
  ): Promise<void> => {
    if (!options.history) {
      sendJson(request, response, 503, {
        error: 'This host does not support mobile History. Update Toucan on the desktop.'
      })
      return
    }
    const body = route.kind === 'open-history' ? await readBoundedBody(request, 1024) : ''
    if (body === null) {
      sendJson(request, response, 413, { error: 'That request was too large to read.' })
      return
    }
    // A token can be revoked while a POST body is arriving. Check again before restoring anything.
    if (!authorized(request.headers)) {
      sendJson(request, response, 401, { error: 'unauthorized' })
      return
    }
    const open = route.kind === 'open-history' ? parseRemoteHistoryOpen(body) : null
    const projectId = route.kind === 'history' ? route.projectId : open?.projectId
    if (
      !isRemoteHistoryIdentifier(projectId) ||
      (route.kind === 'open-history' && !open) ||
      (route.kind === 'history' && (!/^\d{1,8}$/.test(route.offset) || Number(route.offset) > 1_000_000))
    ) {
      sendJson(request, response, 400, { error: 'Select a valid project and history entry.' })
      return
    }
    const visible = (): boolean => snapshot.projects.some((project) => project.id === projectId)
    if (!visible()) {
      sendJson(request, response, 404, { error: 'That project is not open on the desktop.' })
      return
    }
    try {
      const result =
        route.kind === 'history'
          ? await options.history.list(projectId, Number(route.offset))
          : await options.history.open(open!, () => authorized(request.headers) && visible())
      // Neither stale scope nor a revoked pairing may receive a listing or a restored id.
      if (!authorized(request.headers)) sendJson(request, response, 401, { error: 'unauthorized' })
      else if (!visible()) sendJson(request, response, 404, { error: 'That project is no longer open on the desktop.' })
      else if ('ok' in result)
        sendJson(
          request,
          response,
          result.ok ? 200 : 409,
          result.ok ? { chatId: result.chatId } : { error: result.message }
        )
      else sendJson(request, response, 200, result)
    } catch {
      sendJson(request, response, 503, { error: 'History could not be read. Reconnect or refresh and try again.' })
    }
  }

  /** `GET /api/app-update` and `POST /api/app-update/check`: the host's own snapshot, never a copy. */
  const appUpdateState = async (request: IncomingMessage, response: ServerResponse, check: boolean): Promise<void> => {
    const appUpdate = options.appUpdate
    if (!appUpdate) {
      sendJson(request, response, 503, NO_APP_UPDATE)
      return
    }
    // The check never rejects (see `AppUpdater.check`); a failed one is a snapshot in phase `error`.
    sendJson(request, response, 200, check ? await appUpdate.check() : appUpdate.snapshot())
  }

  /**
   * `POST /api/app-update/restart`. The gates run in the order a reader would want them: nothing to
   * restart into is refused, busy sessions without `confirmed` come back as the desktop's own
   * warning for the phone to show, and only then does the host restart - after its reply is out,
   * because the restart takes this listener down and the phone has to learn that the restart began
   * rather than that the host vanished.
   */
  const restartForUpdate = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const reply = (status: number, body: RemoteRestartReply | { error: string }): void =>
      sendJson(request, response, status, body)
    const appUpdate = options.appUpdate
    if (!appUpdate) {
      reply(503, NO_APP_UPDATE)
      return
    }
    const body = await readBoundedBody(request, REMOTE_APP_UPDATE_BODY_LIMIT)
    if (body === null) {
      reply(413, { error: 'That request was too large to read.' })
      return
    }
    const restartRequest = parseRemoteRestartRequest(body)
    if (!restartRequest) {
      reply(400, { error: 'That was not a restart request.' })
      return
    }
    if (appUpdate.snapshot().status.phase !== 'downloaded') {
      reply(409, { restarting: false, error: 'No update has been downloaded yet.' })
      return
    }
    if (!restartRequest.confirmed) {
      // A failed lookup restarts, as the desktop's guard does: it must never trap the reader.
      const warning = await appUpdate.restartWarning().catch(() => null)
      if (warning) {
        reply(409, { restarting: false, confirm: warning })
        return
      }
    }
    let restarted = false
    const restart = (): void => {
      if (restarted) return
      restarted = true
      appUpdate.restart()
    }
    response.once('finish', restart)
    response.once('close', restart)
    reply(202, { restarting: true })
  }

  /**
   * `GET /api/usage`'s reading, with the seam's failures absorbed. Wrapping in an async call
   * normalizes a synchronous reader and a synchronous throw alike, exactly as `provider-usage.ts`
   * does one layer down - a provider CLI is the single flakiest thing this host talks to, and it
   * does not get to decide whether the route answers.
   */
  const readUsage = async (): Promise<ProviderUsageReport> => {
    if (!options.usage) return {}
    try {
      return (await options.usage()) ?? {}
    } catch {
      return {}
    }
  }

  /**
   * `POST /api/transcribe`. A phone that cannot recognize speech itself sends what it heard as raw
   * PCM, and gets text back. The gates run cheapest first: the seam, the declared media type, the
   * byte bound while the body arrives (a body that stops arriving is refused the same way, as the
   * spawn route does), then the body's own shape - so the model is only ever handed audio this
   * contract already vouched for. What the model could not do is a 503 in its own words, like a spawn
   * the desktop could not perform: the request was well-formed, the desktop was not able.
   */
  const transcribe = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const refuse = (status: number, message: string): void =>
      send(request, response, status, JSON.stringify({ error: message }), {
        'content-type': 'application/json; charset=utf-8'
      })

    const transcriber = options.transcriber
    if (!transcriber) {
      refuse(503, 'This host does not transcribe dictation.')
      return
    }
    if (!isRemoteVoiceContentType(request.headers['content-type'])) {
      refuse(415, `Dictation must be sent as ${REMOTE_VOICE_CONTENT_TYPE}.`)
      return
    }
    const body = await readBoundedBytes(request, REMOTE_VOICE_BODY_LIMIT)
    if (body === null) {
      refuse(413, REMOTE_VOICE_TOO_LONG_MESSAGE)
      return
    }
    const problem = remoteVoiceBodyProblem(body.byteLength)
    if (problem) {
      refuse(400, problem)
      return
    }
    const result = await transcriber.transcribe(
      decodePcm16(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
    )
    if (!result.ok) {
      refuse(503, result.message)
      return
    }
    send(request, response, 200, JSON.stringify({ text: result.text }), {
      'content-type': 'application/json; charset=utf-8'
    })
  }

  /** `GET /api/file`. Every rule about the path is the reader's; see `remote-file-reader.ts`. */
  const sendFile = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    const read = options.files
      ? await options.files(path)
      : { ok: false as const, status: 503, message: 'This host does not serve files.' }
    if (!read.ok) {
      send(request, response, read.status, JSON.stringify({ error: read.message }), {
        'content-type': 'application/json; charset=utf-8'
      })
      return
    }
    send(request, response, 200, read.data, { 'content-type': read.contentType })
  }

  const authentication = async (
    request: IncomingMessage,
    response: ServerResponse,
    chatId: string,
    write: boolean
  ): Promise<void> => {
    const reply = (status: number, body: unknown): void =>
      send(request, response, status, JSON.stringify(body), {
        'content-type': 'application/json; charset=utf-8',
        'referrer-policy': 'no-referrer'
      })
    const auth = options.authentication
    if (!auth) {
      reply(503, { error: 'This host does not support mobile sign-in.' })
      return
    }
    const listed = (): boolean => snapshot.chats.some((chat) => chat.id === chatId)
    if (!listed()) {
      reply(404, { error: 'That chat is not open on the desktop.' })
      return
    }
    try {
      if (!write) {
        const state = auth.state(chatId)
        if (state) reply(200, state)
        else reply(409, { error: 'This session is not running. Open it on the desktop first.' })
        return
      }
      const body = await readBoundedBody(request, PROVIDER_AUTH_BODY_LIMIT)
      if (!authorized(request.headers)) {
        reply(401, { error: 'unauthorized' })
        return
      }
      if (!listed()) {
        reply(404, { error: 'That chat is not open on the desktop.' })
        return
      }
      if (body === null) {
        reply(413, { error: 'Sign-in request is too large.' })
        return
      }
      const action = parseProviderAuthenticationAction(body)
      if (!action) {
        reply(400, { error: 'Invalid sign-in request.' })
        return
      }
      const result =
        action.action === 'start'
          ? auth.start(chatId, action.methodId)
          : action.action === 'cancel'
            ? auth.cancel(chatId, action.attemptId)
            : await auth.submit(chatId, action.attemptId, action.code)
      if (!authorized(request.headers)) {
        reply(401, { error: 'unauthorized' })
        return
      }
      if (!listed()) {
        reply(404, { error: 'That chat is not open on the desktop.' })
        return
      }
      if (!result.ok) reply(409, { error: result.message ?? 'Sign-in request was refused.' })
      else reply(action.action === 'start' ? 202 : 200, auth.state(chatId) ?? { required: false, methods: [] })
    } catch {
      // Provider exceptions may include credentials or callback URLs. Never echo or log them.
      reply(503, { error: 'The host could not complete the sign-in request.' })
    }
  }

  /**
   * `GET /api/push`, `POST /api/push/subscribe` and `/unsubscribe`. A subscription only ever names a
   * push service on the allow-list (`pushEndpointProblem`), so a token holder cannot point the host's
   * outbound requests anywhere else.
   */
  const push = async (
    request: IncomingMessage,
    response: ServerResponse,
    route: Extract<
      ReturnType<typeof resolveRemoteRoute>,
      { kind: 'push-status' | 'push-subscribe' | 'push-unsubscribe' }
    >
  ): Promise<void> => {
    const notifications = options.push
    if (!notifications) {
      sendJson(request, response, 503, { error: 'This host does not send notifications.' })
      return
    }
    if (route.kind === 'push-status') {
      sendJson(request, response, 200, notifications.status(route.endpoint || undefined))
      return
    }
    const body = await readBoundedBody(request, REMOTE_PUSH_BODY_LIMIT)
    if (body === null) {
      sendJson(request, response, 413, { error: 'That request was too large to read.' })
      return
    }
    if (route.kind === 'push-unsubscribe') {
      const parsed = parseRemotePushUnsubscribeRequest(body)
      if (!parsed) {
        sendJson(request, response, 400, { error: 'That was not an unsubscribe request.' })
        return
      }
      notifications.unsubscribe(parsed.endpoint)
      send(request, response, 204, null)
      return
    }
    const parsed = parseRemotePushSubscribeRequest(body)
    if ('problem' in parsed) {
      sendJson(request, response, 400, { error: parsed.problem })
      return
    }
    notifications.subscribe(parsed)
    sendJson(request, response, 200, notifications.status(parsed.subscription.endpoint))
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const route = resolveRemoteRoute(request.method, request.url)
    if (routeRequiresPairing(route) && !authorized(request.headers)) {
      // Deliberately featureless: whether the token was missing, malformed or simply wrong is not
      // information an unauthorized caller gets to collect.
      send(request, response, 401, UNAUTHORIZED_BODY, {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': 'Bearer'
      })
      return
    }

    switch (route.kind) {
      case 'history':
      case 'open-history':
        await history(request, response, route)
        return
      case 'pairing':
        send(request, response, 204, null)
        return
      case 'workspace':
        send(request, response, 200, JSON.stringify(foldedWorkspace(await readOrchestrationFolds())), {
          'content-type': 'application/json; charset=utf-8'
        })
        return
      case 'models':
        // An empty catalogue is a normal answer, not an error: a desktop that has not run this
        // provider yet genuinely knows nothing, and a client has to render that either way.
        send(request, response, 200, JSON.stringify(options.models?.() ?? {}), {
          'content-type': 'application/json; charset=utf-8'
        })
        return
      case 'usage':
        // A reader that fails costs this reading and nothing else. "This desktop cannot read its
        // plan usage" is a state every client already handles, so it is reported as no reading
        // rather than as a broken host - and a provider CLI that is missing or hanging must never
        // be able to present itself to a phone as the whole remote surface being down.
        // `HEAD` pays for the same reading and then discards the body, as every other read route
        // here does; the cost is bounded by the same cache, so it is not worth a special case.
        send(request, response, 200, JSON.stringify(await readUsage()), {
          'content-type': 'application/json; charset=utf-8'
        })
        return
      case 'create-chat':
        await createChat(request, response)
        return
      case 'close-chat':
        await closeChat(request, response, route.chatId)
        return
      case 'authentication':
        await authentication(request, response, route.chatId, route.write)
        return
      case 'continue-spawns':
        await continueSpawns(request, response, route.chatId)
        return
      case 'resolve-question':
        await resolveQuestion(request, response, route.chatId, route.questionId)
        return
      case 'app-update':
      case 'app-update-check':
        await appUpdateState(request, response, route.kind === 'app-update-check')
        return
      case 'app-update-restart':
        await restartForUpdate(request, response)
        return
      case 'transcribe':
        await transcribe(request, response)
        return
      case 'file':
        await sendFile(request, response, route.path)
        return
      case 'push-status':
      case 'push-subscribe':
      case 'push-unsubscribe':
        await push(request, response, route)
        return
      case 'preflight':
        // The CORS headers themselves are added by `send`; what is left to say here is that the
        // question was understood and carries no body.
        send(request, response, 204, null)
        return
      case 'client':
        await sendClientAsset(request, response, options.clientRoot, route.pathname)
        return
      case 'method-not-allowed':
        send(request, response, 405, null, { allow: route.allow })
        return
      case 'not-found':
        send(request, response, 404, null)
    }
  }

  /**
   * The live sockets. `noServer` because the pairing gate must run before the WebSocket handshake
   * is even attempted; the accepted subprotocol is pinned so a client that offered one gets back
   * the one this host actually speaks.
   */
  const liveSockets = new Map<WebSocket, { answeredLastPing: boolean }>()
  let heartbeat: ReturnType<typeof setInterval> | null = null

  /**
   * What every live socket gets whatever it carries: a place in the heartbeat, in the shutdown and in
   * the token's revocation, and an answer to the page's own `ping` - which reads and drives nothing,
   * so it is answered even for a chat that has since been unlisted. Everything else is `receive`'s.
   */
  const adoptSocket = (connection: WebSocket, receive: (raw: string | null) => void, closed: () => void): void => {
    liveSockets.set(connection, { answeredLastPing: true })
    // A pong is the only evidence the peer is still there, so it is the one thing that resets the
    // flag the sweep below reads. `ws` answers a ping itself, so nothing on the client had to change.
    connection.on('pong', () => {
      const liveness = liveSockets.get(connection)
      if (liveness) liveness.answeredLastPing = true
    })
    connection.on('message', (data) => {
      const raw = frameText(data)
      const ping = parseRemotePing(raw)
      if (ping) sendPong(connection, ping.id)
      else receive(raw)
    })
    connection.on('close', () => {
      liveSockets.delete(connection)
      closed()
    })
    connection.on('error', () => {
      /* 'close' always follows; the socket is retired there. */
    })
  }

  /** Without an id this is the greeting that tells a client this host answers pings at all. */
  const sendPong = (connection: WebSocket, id?: string): void => {
    const pong: RemotePong = { type: 'pong', ...(id === undefined ? {} : { id }) }
    if (connection.readyState === connection.OPEN) connection.send(JSON.stringify(pong))
  }

  /**
   * The live chat lists. Statuses are why a phone opens the list, so a frame is sent from
   * the published projection and the orchestration state already known, and state read later follows
   * as another frame; only the first phone to join waits for that read, and only briefly. One frame is in flight per phone - whatever changes meanwhile collapses
   * into the next - so a slow or dead link is owed the present, never a backlog of the past.
   */
  const workspaceFeeds = new Map<WebSocket, { sent: string | null; sending: boolean }>()
  let orchestrationRefresh: ReturnType<typeof setInterval> | null = null
  let refreshingOrchestrations: Promise<void> | null = null

  const pushWorkspace = (connection: WebSocket): void => {
    const feed = workspaceFeeds.get(connection)
    if (!feed || feed.sending || connection.readyState !== connection.OPEN) return
    const message: RemoteWorkspaceFrame = { type: 'workspace', workspace: foldedWorkspace(orchestrationFolds) }
    const frame = JSON.stringify(message)
    if (frame === feed.sent) return
    feed.sent = frame
    feed.sending = true
    connection.send(frame, () => {
      feed.sending = false
      pushWorkspace(connection)
    })
  }

  const pushWorkspaces = (): void => {
    for (const connection of [...workspaceFeeds.keys()]) pushWorkspace(connection)
  }

  /** One read at a time: a record that hangs costs the lists its freshness, never their statuses. */
  const refreshOrchestrations = (): Promise<void> => {
    refreshingOrchestrations ??= readOrchestrationFolds()
      .then(pushWorkspaces)
      .finally(() => (refreshingOrchestrations = null))
    return refreshingOrchestrations
  }

  const attachWorkspaceSocket = (connection: WebSocket): void => {
    const first = workspaceFeeds.size === 0
    const feed = { sent: null, sending: false }
    workspaceFeeds.set(connection, feed)
    adoptSocket(
      connection,
      () => {
        /* The list is read-only: a frame that is not a ping asks for nothing this socket does. */
      },
      () => {
        workspaceFeeds.delete(connection)
        if (workspaceFeeds.size > 0 || !orchestrationRefresh) return
        clearInterval(orchestrationRefresh)
        orchestrationRefresh = null
      }
    )
    if (!options.orchestration) {
      pushWorkspace(connection)
      sendPong(connection)
      return
    }
    const refreshed = refreshOrchestrations()
    if (first) {
      // Nobody has kept this up to date since the last list closed, so it is not sent as the present.
      orchestrationFolds = new Map()
      feed.sending = true
      const waited = new Promise<void>((resolve) => setTimeout(resolve, ORCHESTRATION_JOIN_WAIT_MS).unref?.())
      void Promise.race([refreshed, waited]).then(() => {
        feed.sending = false
        pushWorkspace(connection)
      })
    } else pushWorkspace(connection)
    sendPong(connection)
    orchestrationRefresh ??= setInterval(
      () => void refreshOrchestrations(),
      options.orchestrationRefreshMs ?? ORCHESTRATION_REFRESH_MS
    )
    orchestrationRefresh.unref?.()
  }

  /**
   * The phone's outbox (see `remote-prompt-queue.ts`). A prompt sent while the session works waits
   * here and is delivered one per idle turn, exactly as the desktop's outbox does; it lives with
   * the host, not the socket, so a phone that drops and rejoins finds its messages still waiting.
   */
  const promptQueue = createRemotePromptQueue(() => randomUUID())
  const queueWatchers = new Map<string, Set<(message: RemoteChatServerMessage) => void>>()

  const broadcastQueue = (chatId: string): void => {
    const frame: RemoteChatServerMessage = { type: 'queue', items: promptQueue.list(chatId) }
    for (const deliver of queueWatchers.get(chatId) ?? []) deliver(frame)
  }

  const sessionWorking = (chatId: string): boolean => {
    return options.chats?.snapshot(chatId)?.status === 'working'
  }

  /**
   * Hands the oldest waiting message to the session once it is idle. One per turn: delivering
   * starts a turn, whose own end comes back here. A refusal puts the message back at the head with
   * the reason, which the phone shows - it is never dropped - and stops, so a session that cannot
   * take messages is not retried in a loop; the next `ready` or change to the queue tries again.
   */
  const drainQueue = (chatId: string): void => {
    const sessions = options.sessions
    if (!sessions || options.chats?.snapshot(chatId)?.status !== 'ready') return
    const entry = promptQueue.take(chatId)
    if (!entry) return
    broadcastQueue(chatId)
    let failure: string | null
    try {
      const result = sessions.prompt(chatId, entry.text)
      failure = result.ok ? null : (result.message ?? UNDELIVERED)
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : UNDELIVERED
    }
    if (failure === null) return
    promptQueue.restore(chatId, entry, failure)
    broadcastQueue(chatId)
  }

  /**
   * `ready` is published from inside the session manager, before it has let go of the turn: the
   * session still refuses a prompt as busy, wakes parked behind the turn have not had their go, and
   * a session being opened has yet to settle its create result over the snapshot. All of that is
   * done by the next event-loop turn, so that is when the queue looks - and it looks again, rather
   * than trusting the event, because a parked wake may have started a turn by then.
   *
   * Observed for the host's whole life, not the listener's: a message that was accepted is sent
   * even when the turn ends while the listener is down or being rebound.
   */
  const stopObservingChats = options.chats?.observe?.((chatId, event) => {
    if (event.type === 'status' && event.status === 'ready') setImmediate(drainQueue, chatId)
  })
  const socketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(REMOTE_CHAT_PROTOCOL) ? REMOTE_CHAT_PROTOCOL : false),
    // Inbound frames are prompts, and a prompt is bounded (see REMOTE_CHAT_PROMPT_LIMIT). The
    // headroom covers the JSON envelope and multi-byte characters; anything larger is dropped by
    // `ws` before it is buffered rather than after.
    maxPayload: REMOTE_CHAT_PROMPT_LIMIT * 4 + 1024,
    // A snapshot is a whole chat and crosses a slow relay, so frames compress - but only frames over
    // the threshold, so pings and verdicts are not delayed by a deflate that cannot shrink them.
    // `ws` applies `maxPayload` to the *inflated* size, so a small compressed bomb still hits the
    // inbound limit above. No context takeover: it keeps per-connection zlib memory bounded.
    perMessageDeflate: {
      threshold: REMOTE_SOCKET_COMPRESSION_THRESHOLD,
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
      zlibDeflateOptions: { level: 6 }
    }
  })

  /**
   * The inbound half of a chat socket. Four things *drive* a session across it - a prompt, an
   * answer to a tool permission, an answer to a structured question set, a model change - and every
   * path out of here answers the client: accepted, or refused with a reason. That is the whole no-silent-drop
   * guarantee, and it is why the refusal text is passed through verbatim from the session manager
   * ("The agent session is busy.", "That request was already answered.") rather than flattened.
   *
   * A `read` is the deliberate exception and the only one: it drives nothing, asks for nothing back
   * and cannot fail in a way the reader could act on, so it is answered by the next workspace
   * projection rather than by a frame. Everything else keeps its verdict.
   *
   * Answers are *not* a second prompt path. A pending decision closes the phone's composer, so the
   * only way to answer one is this message, keyed on the request's own id - which is also what
   * makes a race between two clients decidable by the host rather than by whoever rendered last.
   */
  const handleChatFrame = async (
    chatId: string,
    raw: string | null,
    deliver: (message: RemoteChatServerMessage) => void
  ): Promise<void> => {
    const message = raw === null ? null : parseRemoteChatClientMessage(raw)
    // Unrecognizable, so there is no request to answer. The peer is Toucan's own client, so this
    // is a version skew or a probe, not a case worth inventing a correlation id for.
    if (!message) return

    /**
     * The published projection gates what a phone may drive, exactly as it gates what it may open:
     * a chat the desktop has since unlisted is not a prompt, an answer or a read target either.
     */
    const listed = (): boolean => snapshot.chats.some((chat) => chat.id === chatId)

    if (message.type === 'read') {
      if (listed()) options.read?.(chatId)
      return
    }

    // A read-only request, like `history` below. It drives nothing, so it never reaches `sessions` and works on a
    // read-only host, but it is answered like everything else: a card waiting on its body has no
    // other way to learn there is none.
    if (message.type === 'activity') {
      const reply = (result: { ok: true; activity: AgentActivity } | { ok: false; message: string }): void =>
        deliver({ type: 'activity_result', requestId: message.requestId, ...result })
      if (!listed()) {
        reply({ ok: false, message: 'This chat is no longer open on the desktop.' })
        return
      }
      // The broker's copy, not the phone's: it is the one transcript every client's slim view was
      // cut from, and it holds the merged body rather than the last patch.
      const activity = options.chats?.snapshot(chatId)?.activities[message.activityId]
      reply(
        activity ? { ok: true, activity } : { ok: false, message: 'That tool call is no longer in the transcript.' }
      )
      return
    }

    // An older page of the transcript (#54): read-only like a body, so it never reaches `sessions`,
    // and cut from the broker's whole copy - the one every window this socket sent was cut from.
    if (message.type === 'history') {
      const reply = (result: { ok: true; page: RemoteTranscriptPage } | { ok: false; message: string }): void =>
        deliver({ type: 'history_result', requestId: message.requestId, ...result })
      if (!listed()) {
        reply({ ok: false, message: 'This chat is no longer open on the desktop.' })
        return
      }
      const transcript = options.chats?.snapshot(chatId)
      const page = transcript ? transcriptPage(transcript, message.before) : null
      reply(
        page
          ? { ok: true, page: slimTranscriptPage(page) }
          : { ok: false, message: 'That part of the conversation is no longer on the desktop.' }
      )
      return
    }

    // Changing what waits in the outbox needs no `sessions`, so a read-only host takes it too; the new list
    // reaches every watcher as a `queue` frame and this verdict only says whether the edit landed.
    if (message.type === 'queue_edit' || message.type === 'queue_withdraw') {
      const reply = (ok: boolean, text?: string): void =>
        deliver({ type: 'queue_result', requestId: message.requestId, ok, ...(text ? { message: text } : {}) })
      if (message.type === 'queue_edit') {
        const problem = promptTextProblem(message.text)
        if (problem) return reply(false, problem)
      }
      const changed =
        message.type === 'queue_edit'
          ? promptQueue.edit(chatId, message.id, message.text.trim())
          : promptQueue.withdraw(chatId, message.id)
      if (!changed) return reply(false, 'That message is no longer waiting.')
      broadcastQueue(chatId)
      reply(true)
      // Nothing waits in an idle session unless the head was refused, and that may be over now.
      drainQueue(chatId)
      return
    }

    // Every driving frame is correlated the same way but reported on its own channel, so a client
    // cannot mistake a verdict on one for a verdict on another.
    const resultType =
      message.type === 'prompt' ? 'prompt_result' : message.type === 'set_model' ? 'model_result' : 'answer_result'
    const answer = (result: AgentPromptResult): void =>
      deliver({
        type: resultType,
        requestId: message.requestId,
        ok: result.ok,
        ...(result.message ? { message: result.message } : {})
      })
    const refuse = (reason: string): void => answer({ ok: false, message: reason })

    const sessions = options.sessions
    if (!sessions) {
      refuse('This host is not accepting messages.')
      return
    }
    // The same predicates the phone greys its own controls out with, so the two cannot disagree.
    const problem =
      message.type === 'prompt'
        ? promptTextProblem(message.text)
        : message.type === 'decision' && message.content
          ? decisionContentProblem(message.content)
          : null
    if (problem) {
      refuse(problem)
      return
    }
    if (!listed()) {
      refuse('This chat is no longer open on the desktop.')
      return
    }

    // A prompt for a session that is mid-turn - or that already has messages waiting ahead of it,
    // so order holds - joins the outbox instead of being refused. Same semantics as the desktop:
    // delivered when the turn ends, never injected into the turn in flight.
    if (message.type === 'prompt' && (sessionWorking(chatId) || promptQueue.list(chatId).length > 0)) {
      promptQueue.enqueue(chatId, message.text.trim())
      broadcastQueue(chatId)
      answer({ ok: true })
      drainQueue(chatId)
      return
    }

    try {
      answer(await perform(sessions, chatId, message))
    } catch (cause) {
      refuse(cause instanceof Error ? cause.message : UNDELIVERED)
    }
  }

  const attachChatSocket = (
    connection: WebSocket,
    chats: Pick<AgentEventBroker, 'subscribe' | 'snapshot'>,
    chatId: string
  ): void => {
    const deliver = (message: RemoteChatServerMessage): void => {
      if (connection.readyState === connection.OPEN) connection.send(JSON.stringify(message))
    }
    // Subscribe-then-send is atomic on this event loop, so the snapshot and the first tail event
    // cannot race: everything published after the subscription lands strictly after the snapshot.
    // Every transcript frame is cut down on its way out, so no path can send a body by omission:
    // the snapshot, a resync and a tail event all go through the same slimming. What the broker
    // folds and what the desktop receives are untouched - this is the phone's copy only.
    // A snapshot is also only the most recent window of the transcript (#54), and says where it
    // starts; the phone asks for anything older as a `history` page.
    const snapshotFrame = (state: AgentTranscriptState): RemoteChatServerMessage => {
      const window = transcriptWindow(state)
      return { type: 'snapshot', state: slimTranscriptState(window.state), start: window.start }
    }
    const subscription = chats.subscribe(chatId, (event) => deliver({ type: 'event', event: slimAgentEvent(event) }), {
      // The session was retired (killed, or about to be recreated). A silently dead subscription
      // would present a stale transcript as live, so the socket closes and the phone rejoins.
      closed: () => connection.close(CLOSE_SESSION_RETIRED, 'session retired'),
      // A session/load replay folded into the snapshot without fanning out; resend it whole. The
      // client treats every snapshot as a full resync, which is what makes this gap-proof.
      resync: (state) => deliver(snapshotFrame(state))
    })
    deliver(snapshotFrame(subscription.snapshot))
    // The outbox joins with the snapshot, so a phone that reconnects sees what is still waiting.
    // Only when something waits: a client starts every join with an empty queue.
    const watchers = queueWatchers.get(chatId) ?? new Set()
    watchers.add(deliver)
    queueWatchers.set(chatId, watchers)
    const waiting = promptQueue.list(chatId)
    if (waiting.length > 0) deliver({ type: 'queue', items: waiting })
    sendPong(connection)
    adoptSocket(
      connection,
      (raw) => void handleChatFrame(chatId, raw, deliver),
      () => {
        watchers.delete(deliver)
        if (watchers.size === 0) queueWatchers.delete(chatId)
        subscription.unsubscribe()
      }
    )
  }

  /**
   * Refuses one upgrade on the raw socket.
   *
   * The `'error'` listener is the load-bearing line. Node removes its own before emitting
   * `'upgrade'`, so from here on this socket is unlistened - and an asynchronous write failure on
   * it (a peer that vanished between its handshake and this reply) would be an unhandled `'error'`
   * in a process with no `uncaughtException` handler, reachable by a caller that never presented a
   * token. The destroy is the other half: the reply is the end of the conversation, so the socket
   * is closed here rather than left open by a peer that ignores `connection: close`.
   */
  const refuseUpgrade = (socket: Duplex, statusLine: string): void => {
    socket.on('error', () => {
      /* Refused already: there is nobody left to report to and nothing left to clean up. */
    })
    socket.end(statusLine, () => socket.destroy())
  }

  /**
   * The token gate runs before any route is considered, so a socket route added later can never be
   * an unguarded one. Browsers cannot set an `Authorization` header on an upgrade, so the token is
   * also accepted from the `Sec-WebSocket-Protocol` list - still a header, never a URL.
   */
  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const presented =
      presentedPairingToken(request.headers) ?? tokenFromWebSocketProtocols(request.headers['sec-websocket-protocol'])
    if (!pairingTokenMatches(options.store.read().token, presented)) {
      refuseUpgrade(socket, 'HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Bearer\r\nconnection: close\r\n\r\n')
      return
    }
    const route = resolveRemoteSocketRoute(request.url)
    if (route.kind === 'workspace') {
      socketServer.handleUpgrade(request, socket, head, attachWorkspaceSocket)
      return
    }
    // The published projection is the authority on what a phone may open: a chat the desktop does
    // not list is not joinable, which also keeps unknown ids from minting ghost broker channels.
    const chats = options.chats
    if (route.kind !== 'chat' || !chats || !snapshot.chats.some((chat) => chat.id === route.chatId)) {
      refuseUpgrade(socket, 'HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n')
      return
    }
    socketServer.handleUpgrade(request, socket, head, (connection) => attachChatSocket(connection, chats, route.chatId))
  }

  const closeLiveSockets = (code: number, reason: string): void => {
    for (const connection of [...liveSockets.keys()]) connection.close(code, reason)
  }

  /** The same sweep without the handshake, for the peers that cannot complete one. */
  const dropLiveSockets = (): void => {
    for (const connection of [...liveSockets.keys()]) connection.terminate()
  }

  /**
   * One sweep of the heartbeat: anything that did not answer the last ping is gone, whatever TCP
   * still believes. `terminate` rather than `close`, because a close *handshake* is a round trip
   * with a peer that has just proved it cannot make one - `ws` would wait out its own 30s timeout
   * and everything queued behind the socket would wait with it.
   */
  const sweepLiveSockets = (): void => {
    for (const [connection, liveness] of [...liveSockets]) {
      if (!liveness.answeredLastPing) {
        connection.terminate()
        continue
      }
      liveness.answeredLastPing = false
      connection.ping()
    }
  }

  const stop = async (): Promise<void> => {
    const running = server
    server = null
    boundPort = undefined
    if (heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    if (!running) return
    // `Server.close` waits for open connections and does not know about upgraded sockets at all,
    // so the live sockets are dropped first rather than left to strand the shutdown. Dropped, not
    // closed: a phone that lost signal would never answer the close handshake, and this promise is
    // what the settings dialog and the quit path are both waiting on. The client cannot tell the
    // difference that matters anyway - every drop is classified by one authenticated probe, and a
    // host that is going down fails that probe however politely its sockets were retired.
    dropLiveSockets()
    await new Promise<void>((resolve) => running.close(() => resolve()))
  }

  const listen = async (settings: RemoteAccessSettings): Promise<void> => {
    const { port, bindHost } = settings
    const next = createServer((request, response) => {
      void handle(request, response).catch(() => {
        if (!response.headersSent) send(request, response, 500, null)
        else response.end()
      })
    })
    next.on('upgrade', handleUpgrade)

    await new Promise<void>((resolve) => {
      const failed = (cause: Error & { code?: string }): void => {
        error =
          cause.code === 'EADDRINUSE'
            ? `Port ${port} is already in use. Choose another port.`
            : `Could not start the remote server: ${cause.message}`
        next.close()
        resolve()
      }
      next.once('error', failed)
      // Every interface unless the user named one: the tailnet address is the point and the
      // pairing token - not the bind address - is what authorizes a caller. A named host narrows
      // who can *reach* the 401 on top of that; `apply` has already refused one this PC does not
      // own, so a bind failure here is a real one rather than a stale setting.
      const started = (): void => {
        next.removeListener('error', failed)
        const address = next.address()
        boundPort = typeof address === 'object' && address ? address.port : port
        server = next
        error = undefined
        // Started with the listener and cleared by `stop`, so a sweep can never outlive the sockets
        // it was pinging. Unreferenced: a heartbeat is not a reason for the process to stay up.
        heartbeat = setInterval(sweepLiveSockets, options.heartbeatMs ?? HEARTBEAT_MS)
        heartbeat.unref?.()
        // A later failure must not leave the state claiming to listen, so the long-lived handler
        // replaces the startup one rather than sharing it.
        next.on('error', (cause: Error) => {
          error = cause.message
          void stop().then(() => publishState())
        })
        resolve()
      }
      if (bindHost === undefined) next.listen(port, started)
      else next.listen(port, bindHost, started)
    })
  }

  const apply = async (settings: RemoteAccessSettings): Promise<RemoteAccessState> => {
    await stop()
    error = undefined
    // The bind host is checked against what this PC currently owns rather than against a pattern:
    // the tailnet address only exists while Tailscale is up, and binding every interface instead
    // would silently undo the one thing the setting was chosen for. Only when the listener is
    // actually wanted, though - "the listener stayed down" is not news to someone who turned it
    // off, and a tailnet that is down is not a reason to put an error in front of them.
    const problem = settings.enabled
      ? (remoteAccessPortProblem(settings.port) ?? remoteBindHostProblem(settings.bindHost, readAddresses()))
      : remoteAccessPortProblem(settings.port)
    if (problem) {
      error = problem
    } else if (settings.enabled) {
      await listen(settings)
    }
    return publishState()
  }

  return {
    state,
    start: () => apply(options.store.read().settings),
    async applySettings(settings): Promise<RemoteAccessState> {
      const problem = remoteAccessPortProblem(settings.port)
      const stored = options.store.saveSettings(settings)
      // A rejected port is reported without being persisted, so a typo cannot strand the listener
      // on a port the user never chose.
      return problem ? apply({ ...stored.settings, port: settings.port }) : apply(stored.settings)
    },
    regenerateToken(): Promise<RemoteAccessState> {
      // The old token stops being accepted the moment the store holds a new one, and every live
      // socket was authorized by that old token, so each one is closed rather than left
      // reading a session its holder is no longer allowed to see.
      options.store.regenerateToken()
      closeLiveSockets(CLOSE_UNAUTHORIZED, 'token regenerated')
      // A subscription was registered by a paired phone; with the pairing gone, so is the right to
      // be notified - a phone that re-pairs turns notifications on again.
      options.push?.clear()
      return Promise.resolve(publishState())
    },
    publishWorkspace(projection): void {
      // The host stamps the clock, so a client can tell how fresh the list is without trusting a
      // timestamp that travelled through the renderer.
      snapshot = { ...projection, updatedAt: now() }
      pushWorkspaces()
    },
    workspace: () => snapshot,
    queuedPromptCount: () => snapshot.chats.reduce((sum, chat) => sum + promptQueue.list(chat.id).length, 0),
    ...(options.orchestration ? { orchestration: options.orchestration } : {}),
    onChange(listener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async shutdown(): Promise<void> {
      listeners.clear()
      stopPushDevices?.()
      stopObservingChats?.()
      await stop()
    }
  }
}

/**
 * Runs one validated client message against the session operations. Split out so the frame handler
 * reads as the policy it is - gate, then perform, then answer - and so the mapping from message to
 * operation is one exhaustive switch rather than three nested branches. `read` is excluded by type
 * rather than by a default branch: it never reaches a session, so it must not be possible to add a
 * session operation for it here without noticing.
 */
function perform(
  sessions: RemoteChatSessionOperations,
  chatId: string,
  message: Exclude<RemoteChatClientMessage, { type: 'read' | 'activity' | 'history' | 'queue_edit' | 'queue_withdraw' }>
): AgentPromptResult | Promise<AgentPromptResult> {
  switch (message.type) {
    case 'prompt':
      // Trimmed once, on the host, so every client sends the message the desktop would have sent.
      return sessions.prompt(chatId, message.text.trim())
    case 'approval':
      return sessions.approve(chatId, message.approvalId, message.optionId)
    case 'decision':
      return sessions.answerDecision(chatId, message.decisionId, message.content)
    case 'set_model':
      return sessions.setModel(chatId, message.modelId)
  }
}

/**
 * Reads one inbound frame as text. `ws` hands over a Buffer (or a fragment array) unless told
 * otherwise, and a binary frame is not something this protocol has any meaning for, so anything
 * that is not decodable text is reported as null and refused rather than coerced.
 */
function frameText(data: unknown): string | null {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part))) {
    return Buffer.concat(data).toString('utf8')
  }
  return null
}

/**
 * Reads a request body, or null once it exceeds `limit`.
 *
 * The bound is enforced while the body arrives rather than after: this is a network surface, so a
 * caller that keeps writing must stop costing memory at the limit, not at the end. Past the limit
 * the remaining bytes are drained and discarded rather than the stream being destroyed, because
 * destroying it takes the socket with it - and the caller still has a `413` to deliver.
 */
async function readBoundedBody(request: IncomingMessage, limit: number): Promise<string | null> {
  const bytes = await readBoundedBytes(request, limit)
  return bytes === null ? null : bytes.toString('utf8')
}

async function readBoundedBytes(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const settle = (value: Buffer | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        chunks.length = 0
        settle(null)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => settle(Buffer.concat(chunks)))
    // A body that never finishes arriving is not a body; the caller refuses it as unreadable.
    request.on('error', () => settle(null))
  })
}

/**
 * The one place a response is written. Every reply on this server is uncached, never sniffed,
 * cross-origin readable, and carries a body only when the request was not a HEAD - four rules that
 * are easy to get right once and easy to forget per route.
 *
 * Cross-origin readability is the default here rather than something each API route opts into. A
 * phone holds connections to hosts that did not serve it (see `REMOTE_CORS_HEADERS`), and the reply
 * a cross-host client most needs to be able to *read* is the `401` - stripping the headers from
 * failures is exactly how a revoked token would present itself as an unreachable host. Only the
 * static bundle opts out, because a navigation has no use for them.
 *
 * Compressible text bodies over `REMOTE_COMPRESSION_MIN_BYTES` are brotli- or gzip-encoded when the
 * request allows it. A HEAD or bodiless reply is never encoded - it keeps the identity
 * `content-length` - and `vary: accept-encoding` marks every body whose encoding could differ.
 * `staticKey` names a file's identity so its compressed copy is computed once.
 */
function send(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: string | Buffer | null,
  headers: Record<string, string | number> = {},
  crossOrigin = true,
  staticKey?: string
): void {
  const compressible = body !== null && isCompressibleContentType(headers['content-type'])
  const encoding =
    compressible && request.method !== 'HEAD' && Buffer.byteLength(body) >= REMOTE_COMPRESSION_MIN_BYTES
      ? requestEncoding(request)
      : null
  let payload = body
  if (body !== null && encoding) {
    payload = staticKey ? compressStatic(staticKey, Buffer.from(body), encoding) : compressBody(body, encoding)
  }
  response.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(crossOrigin ? REMOTE_CORS_HEADERS : {}),
    ...(payload === null ? {} : { 'content-length': Buffer.byteLength(payload) }),
    ...headers,
    ...(encoding ? { 'content-encoding': encoding } : {}),
    ...(compressible ? { vary: 'accept-encoding' } : {})
  })
  response.end(payload === null || request.method === 'HEAD' ? undefined : payload)
}

/**
 * Serves the built client, falling back to its shell for unknown paths so the phone can reload
 * anywhere. A missing build is reported as such rather than as a 404: the difference between "you
 * never built the client" and "that page does not exist" is the whole diagnosis.
 */
async function sendClientAsset(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
  pathname: string
): Promise<void> {
  // Served without CORS headers, unlike every API reply: the bundle is fetched by navigation, so no
  // other origin has reason to read it with script. It carries the page's own policy headers
  // instead, and they go on every reply this function makes rather than only on the shell - the
  // unknown-path fallback below *is* the shell, and a document served without them is exactly the
  // one a future injection would want.
  const resolved = resolveClientAsset(root, pathname)
  if (resolved) {
    const found = await readFileIfPresent(resolved)
    if (found) {
      const file = found.data
      send(
        request,
        response,
        200,
        file,
        {
          ...REMOTE_SHELL_SECURITY_HEADERS,
          'content-type': clientContentType(resolved),
          // Vite fingerprints everything under /assets, so only the shell must never be cached.
          ...(pathname.startsWith('/assets/') ? { 'cache-control': 'public, max-age=31536000, immutable' } : {})
        },
        false,
        found.key
      )
      return
    }
  }

  const shell = await readFileIfPresent(join(root, 'index.html'))
  if (!shell) {
    const message = 'The Toucan mobile client has not been built. Run "npm run build:mobile" on the host.'
    send(
      request,
      response,
      503,
      message,
      { ...REMOTE_SHELL_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' },
      false
    )
    return
  }
  send(
    request,
    response,
    200,
    shell.data,
    { ...REMOTE_SHELL_SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' },
    false,
    shell.key
  )
}

async function readFileIfPresent(path: string): Promise<{ data: Buffer; key: string } | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    const data = await readFile(path)
    return { data, key: `${path}:${info.size}:${info.mtimeMs}` }
  } catch {
    return null
  }
}
