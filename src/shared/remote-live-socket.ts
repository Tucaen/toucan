import type { RemoteWorkspaceSnapshot } from './remote-access'

/**
 * What every remote socket speaks beside its own frames: a liveness question the *page* can ask.
 *
 * A browser hides protocol pings from script and reports a dead connection only when the operating
 * system gives up on it, which for a phone that slept or changed network can take minutes - or never
 * happens at all while nothing is sent. So the client asks with an ordinary frame, `ping`, and the
 * host answers with a `pong` carrying the same id. The host also sends one `pong` without an id on
 * every join: that is how a client learns this host answers pings, since an older one drops the frame
 * unanswered and silence from it must not read as a dead connection.
 */
export interface RemotePing {
  type: 'ping'
  id: string
}

export interface RemotePong {
  type: 'pong'
  /** The ping this answers; absent on the greeting a host sends when a socket joins. */
  id?: string
}

/** Both frames are tiny, so anything longer is some other frame and is never parsed twice. */
const LIVENESS_FRAME_LIMIT = 200

export function parseRemotePing(raw: unknown): RemotePing | null {
  const frame = livenessFrame(raw)
  return frame?.type === 'ping' && typeof frame.id === 'string' && frame.id.length > 0
    ? { type: 'ping', id: frame.id }
    : null
}

export function parseRemotePong(raw: unknown): RemotePong | null {
  const frame = livenessFrame(raw)
  if (frame?.type !== 'pong') return null
  return { type: 'pong', ...(typeof frame.id === 'string' ? { id: frame.id } : {}) }
}

function livenessFrame(raw: unknown): { type?: unknown; id?: unknown } | null {
  if (typeof raw !== 'string' || raw.length > LIVENESS_FRAME_LIMIT) return null
  return jsonObject(raw)
}

/**
 * The live chat list: `WS /api/workspace` sends the whole workspace on join and again whenever it
 * changes, each frame replacing the last. Same pairing gate and subprotocol as a chat socket.
 * `GET /api/workspace` serves the same object and stays, for hosts and clients of different versions.
 */
export const REMOTE_WORKSPACE_SOCKET_PATH = '/api/workspace'

export interface RemoteWorkspaceFrame {
  type: 'workspace'
  workspace: RemoteWorkspaceSnapshot
}

export function parseRemoteWorkspaceFrame(raw: unknown): RemoteWorkspaceSnapshot | null {
  if (typeof raw !== 'string') return null
  const frame = jsonObject(raw) as { type?: unknown; workspace?: unknown } | null
  return frame?.type === 'workspace' ? parseRemoteWorkspaceSnapshot(frame.workspace) : null
}

/** Shape only: the payload comes from the paired host, so its lists are checked and then trusted. */
export function parseRemoteWorkspaceSnapshot(raw: unknown): RemoteWorkspaceSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const { projects, chats, updatedAt } = raw as Partial<Record<keyof RemoteWorkspaceSnapshot, unknown>>
  if (!Array.isArray(projects) || !Array.isArray(chats) || typeof updatedAt !== 'number') return null
  return raw as RemoteWorkspaceSnapshot
}

function jsonObject(raw: string): object | null {
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}
