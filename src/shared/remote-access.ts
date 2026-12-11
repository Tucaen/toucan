/**
 * The contract between Toucan's host process, its desktop UI, and the mobile companion client.
 *
 * Remote access is two separable decisions, and this module owns both of their shapes. The first
 * is *whether* the host is reachable at all: a listener that is off by default, a port, and one
 * long random pairing token. Reachability itself is deliberately not Toucan's problem - Tailscale
 * puts the phone and the PC on the same network - so the token is the entire authorization story
 * and it is checked on every API call rather than trusted per network.
 *
 * The second is *what* a paired phone sees. `RemoteWorkspaceSnapshot` is a projection of the
 * canvas, not a second model of it: the canvas stays the authority on node identity, titles and
 * status, and `deriveRemoteWorkspaceProjection` is the one function that reduces that state to
 * what a small screen needs. It lives here, runtime-neutral, so the host, the desktop renderer and the
 * mobile client all read the same wire shape from one definition rather than three DTO layers.
 */

import { dominantUnreadKind, unreadAttentionByNode, type AttentionKind, type AttentionState } from './attention'
import type { TerminalNodeStatus } from './terminal'
import type { WorkspaceState } from './workspace'
import type { AgentProvider } from './agent-provider'
import { ORCHESTRATOR_ROLE } from './orchestration'
import { ticketWorktreeOwners, type OwnershipNode } from './ticket-worktree-owners'
import type { OrchestrationOpenQuestion } from './ticket-session-spawn'

/**
 * Well above the ephemeral range and unassigned by IANA, so it rarely collides on a dev machine.
 * @internal exported for tests
 */
export const REMOTE_ACCESS_DEFAULT_PORT = 7391

export interface RemoteAccessSettings {
  /** Off in every fresh install: a listener nobody asked for is a listener nobody audited. */
  enabled: boolean
  port: number
  /**
   * Which address to bind, or every interface when absent - which stays the default, because the
   * tailnet address is the point and the pairing token, not the bind address, is what authorizes a
   * caller. Naming one narrows *reachability* on top of that: on hotel or office Wi-Fi, binding
   * the tailnet address alone is what keeps the pairing page and its `401` off the local network.
   *
   * It is a second gate rather than the gate, so it is offered only where it can be honoured - see
   * `remoteBindHostOptions` - and a host that no longer owns the named address refuses to listen
   * rather than falling back to every interface, since falling back is precisely the exposure the
   * setting was chosen to avoid.
   */
  bindHost?: string
}

export const REMOTE_ACCESS_DEFAULT_SETTINGS: RemoteAccessSettings = {
  enabled: false,
  port: REMOTE_ACCESS_DEFAULT_PORT
}

/**
 * Privileged ports are excluded rather than supported: Toucan runs as the user, so binding one
 * would fail late with an opaque EACCES instead of being refused while the user is still typing.
 */
export function remoteAccessPortProblem(port: number): string | null {
  if (!Number.isInteger(port)) return 'Port must be a whole number.'
  if (port < 1024) return 'Port must be 1024 or higher.'
  if (port > 65535) return 'Port must be 65535 or lower.'
  return null
}

export function isRemoteAccessSettings(value: unknown): value is RemoteAccessSettings {
  if (!value || typeof value !== 'object') return false
  const settings = value as Partial<RemoteAccessSettings>
  if (typeof settings.enabled !== 'boolean' || typeof settings.port !== 'number') return false
  return settings.bindHost === undefined || typeof settings.bindHost === 'string'
}

/**
 * Which addresses this host may be *told* to bind to, and nothing else. An address the machine
 * does not currently own cannot be bound, so it is never offered - and the empty list is the
 * ordinary answer on a machine with nothing but a LAN address, which is why the dialog shows this
 * control only when there is something here to choose.
 *
 * The tailnet entries are the whole reason the control exists, so they are the only ones offered:
 * a LAN-only bind is not a narrowing anybody asked for, and offering one would invite exactly the
 * exposure the setting is meant to remove. "Every interface" leads, because it is the default and
 * because a reader has to be able to get back to it.
 */
export function remoteBindHostOptions(addresses: readonly RemoteAccessAddress[]): RemoteBindHostOption[] {
  const tailnet = addresses.filter((address) => address.kind === 'tailscale')
  if (tailnet.length === 0) return []
  return [
    { label: 'Every interface' },
    ...tailnet.map((address) => ({ host: address.host, label: `${address.host} (tailnet only)` }))
  ]
}

export interface RemoteBindHostOption {
  /** Absent for "every interface", which is what an absent `bindHost` means in the settings. */
  host?: string
  label: string
}

/**
 * Why a stored bind host cannot be honoured right now. Reported rather than silently dropped: the
 * setting exists to keep the listener off the local network, so a tailnet that is down has to stop
 * the listener, not quietly widen it.
 */
export function remoteBindHostProblem(
  bindHost: string | undefined,
  addresses: readonly RemoteAccessAddress[]
): string | null {
  if (bindHost === undefined) return null
  if (addresses.some((address) => address.host === bindHost)) return null
  return `This PC no longer has the address ${bindHost}, so the listener stayed down. Choose another address.`
}

/** Everything the desktop needs to explain remote access to the user, including the token itself. */
export interface RemoteAccessState {
  settings: RemoteAccessSettings
  listening: boolean
  /** The port actually bound, which can differ from the requested one until a restart succeeds. */
  boundPort?: number
  /** Why the listener is not up, phrased for the settings dialog. */
  error?: string
  /**
   * The pairing token in full. It never leaves the host except to the desktop UI that displays it
   * and the phone the user types it into, and it is never accepted in a URL.
   */
  token: string
  tokenUpdatedAt: number
  /** Best-effort addresses this host can be reached at, for the pairing instructions. */
  addresses: RemoteAccessAddress[]
  /**
   * How many paired phones turned on notifications (#2). Absent on a host that cannot push at all,
   * which the dialog reads as "nothing to show" rather than as zero phones.
   */
  pushDevices?: number
}

export interface RemoteAccessAddress {
  /** `tailscale` when the address is in the tailnet CGNAT range, which is the one that matters. */
  kind: 'tailscale' | 'local'
  host: string
}

/** A phone only ever sees agent chats, so a chat's kind is exactly its provider. */
export type RemoteChatKind = AgentProvider

/**
 * One agent chat as a phone shows it. Terminal nodes are excluded by design: a PTY stream is not
 * a conversation, and its output can never be safely interpreted as needing attention.
 */
export interface RemoteChatSummary {
  id: string
  kind: RemoteChatKind
  title: string
  projectId: string
  status: TerminalNodeStatus
  /** Unread attention records for this node, counted from the same durable set the canvas counts. */
  unread: number
  /** The most blocking unread condition, so a phone with one badge shows the right one. */
  attention?: AttentionKind
  /** An orchestrator's chat, so the phone marks it the way the desktop sidebar does. */
  orchestrator?: true
  /**
   * Set on an orchestrator whose spawn budget is used up (the desktop's `spawnCheckpoint`): the
   * phone offers Continue (+20) for it. Never in the canvas projection - it is orchestration
   * state main owns, folded in by the host when it serves the workspace.
   */
  spawnCheckpoint?: { used: number; budget: number }
  /**
   * Set on an orchestrator with questions pinned for the human (#2), oldest first, each markdown
   * verbatim: the phone pins them and resolves one through
   * `POST /api/chats/:id/questions/:questionId/resolve`. Folded in by the host like
   * `spawnCheckpoint`, never part of the canvas projection.
   */
  openQuestions?: OrchestrationOpenQuestion[]
  /**
   * The orchestrator that owns the worktree this chat runs in (see `ticketWorktreeOwners`), written
   * only on a ticket session the desktop lists beneath that orchestrator. The phone nests it there.
   */
  orchestratorId?: string
  /** The branch of the worktree a nested chat runs in; the desktop lists the chat under that branch. */
  worktree?: string
}

/** The most a resolve request's body may carry: a JSON object with an optional note. */
export const REMOTE_QUESTION_RESOLVE_BODY_LIMIT = 8 * 1024

/** The longest note a phone may send with a resolved question. */
export const REMOTE_QUESTION_NOTE_LIMIT = 4000

/**
 * A resolve request's body: empty, or `{ "note"?: string }`. A blank note reads as none; anything
 * else, a note past `REMOTE_QUESTION_NOTE_LIMIT` included, is null.
 */
export function parseRemoteQuestionResolveBody(body: string): { note?: string } | null {
  if (body.trim() === '') return {}
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { note, ...rest } = value as { note?: unknown }
  if (Object.keys(rest).length > 0) return null
  if (note === undefined) return {}
  if (typeof note !== 'string' || note.length > REMOTE_QUESTION_NOTE_LIMIT) return null
  return note.trim() === '' ? {} : { note: note.trim() }
}

export interface RemoteProjectSummary {
  id: string
  name: string
  color: string
}

/**
 * What the desktop projects. Deliberately without a timestamp: the desktop republishes this
 * whenever the canvas changes, and stamping a clock here would make every projection compare
 * unequal to the last one, so nothing could tell a real change from a re-render.
 */
export interface RemoteWorkspaceProjection {
  projects: RemoteProjectSummary[]
  chats: RemoteChatSummary[]
}

export interface RemoteWorkspaceSnapshot extends RemoteWorkspaceProjection {
  /** Host clock when the projection was received; the client shows staleness rather than guessing. */
  updatedAt: number
}

export const EMPTY_REMOTE_WORKSPACE_SNAPSHOT: RemoteWorkspaceSnapshot = {
  updatedAt: 0,
  projects: [],
  chats: []
}

/** The canvas state this projection needs. Narrow on purpose, so tests can build one by hand. */
export type RemoteWorkspaceSource = Pick<WorkspaceState, 'projects' | 'nodes'> & {
  /** Needed to nest ticket sessions under their orchestrator; absent reads as no worktrees. */
  worktrees?: Pick<WorkspaceState['worktrees'][number], 'id' | 'projectId' | 'branch'>[]
  attention?: AttentionState
}

/**
 * Reduces the canvas to the phone home screen. Status is passed in rather than inferred: the
 * live verdict on a session belongs to whoever is running it, and a snapshot that guessed would
 * disagree with the desktop.
 */
export function deriveRemoteWorkspaceProjection(
  source: RemoteWorkspaceSource,
  statuses: Readonly<Record<string, TerminalNodeStatus>>
): RemoteWorkspaceProjection {
  const attention: AttentionState = source.attention ?? []
  const unreadByNode = unreadAttentionByNode(attention)
  const knownProjects = new Set(source.projects.map((project) => project.id))
  const worktrees = source.worktrees ?? []
  const ownership: OwnershipNode[] = [
    ...source.nodes
      .filter((node) => node.kind !== 'terminal')
      .map((node): OwnershipNode => ({
        kind: 'chat',
        id: node.id,
        projectId: node.projectId,
        worktreeId: node.worktreeId,
        role: node.role,
        orchestratedBy: node.orchestratedBy
      })),
    ...worktrees.map((worktree): OwnershipNode => ({
      kind: 'worktree',
      worktreeId: worktree.id,
      projectId: worktree.projectId
    }))
  ]
  const owners = ticketWorktreeOwners(ownership)
  const branches = new Map(worktrees.map((worktree) => [worktree.id, worktree.branch]))

  return {
    projects: source.projects.map(({ id, name, color }) => ({ id, name, color })),
    chats: source.nodes
      .filter((node) => node.kind !== 'terminal' && knownProjects.has(node.projectId))
      .map((node) => {
        const kind = node.kind as RemoteChatKind
        const dominant = dominantUnreadKind(attention, node.id)
        const owner = node.worktreeId === undefined ? undefined : owners.get(node.worktreeId)
        return {
          id: node.id,
          kind,
          title: node.label,
          projectId: node.projectId,
          // A node the desktop has not reported on yet is dormant, never "starting": claiming a
          // session is coming up when nothing has launched it is the one lie that costs trust.
          status: statuses[node.id] ?? 'dormant',
          unread: unreadByNode[node.id] ?? 0,
          ...(dominant ? { attention: dominant } : {}),
          ...(node.role === ORCHESTRATOR_ROLE ? { orchestrator: true as const } : {}),
          ...(owner !== undefined && node.worktreeId !== undefined
            ? { orchestratorId: owner, worktree: branches.get(node.worktreeId) ?? node.worktreeId }
            : {})
        }
      })
  }
}
