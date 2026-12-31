import { normalize, sep } from 'node:path'
import { REMOTE_FILE_ROUTE } from '../../shared/remote-file'
import { REMOTE_WORKSPACE_SOCKET_PATH } from '../../shared/remote-live-socket'
import { REMOTE_PUSH_ROUTE, REMOTE_PUSH_SUBSCRIBE_ROUTE, REMOTE_PUSH_UNSUBSCRIBE_ROUTE } from '../../shared/remote-push'

/**
 * What a remote request is, decided before anything touches the filesystem or the workspace.
 *
 * Two rules are load-bearing here. Every `/api` route is authorized - the pairing token gates all
 * of them - while the client bundle is not: a phone cannot set an `Authorization` header on the
 * navigation that loads a page, so the pairing screen has to be servable before the user has
 * pasted anything. The bundle is Toucan's own static build and carries no workspace data, so
 * serving it unauthenticated exposes nothing; the API behind it stays shut.
 */
export type RemoteRoute =
  | { kind: 'history'; projectId: string; offset: string }
  | { kind: 'open-history' }
  | { kind: 'workspace' }
  /** Lets a phone check a token the moment it is entered instead of at the first real request. */
  | { kind: 'pairing' }
  /** Starts a chat that does not exist yet. */
  | { kind: 'create-chat' }
  /** Closes the chat named in the path, through the desktop canvas's own remove path. */
  | { kind: 'close-chat'; chatId: string }
  | { kind: 'authentication'; chatId: string; write: boolean }
  /** The orchestrator's Continue (+20) at its spawn budget, for the chat named in the path. */
  | { kind: 'continue-spawns'; chatId: string }
  /** The human resolving a pinned question (#2) of the orchestrator named in the path. */
  | { kind: 'resolve-question'; chatId: string; questionId: string }
  /** The desktop's update state, exactly as its header chip reads it. See `remote-app-update.ts`. */
  | { kind: 'app-update' }
  /** Looks for an update now; a found one downloads on its own, as on the desktop. */
  | { kind: 'app-update-check' }
  /** Restarts into the downloaded update, after the phone has confirmed any busy sessions. */
  | { kind: 'app-update-restart' }
  /**
   * What each provider was last seen to offer, so a client choosing a model *before* a session
   * exists has something to choose from. Deliberately its own route rather than a field on the
   * workspace projection: the projection is the canvas's answer, published by the renderer, and
   * the model catalogue is main's own knowledge of what adapters have advertised.
   */
  | { kind: 'models' }
  /**
   * What the account behind each provider has left, for a reader waiting out a limit away from the
   * desk. Read-only and answered from the host's usage cache, with no way to ask for a *forced*
   * read: a forced read boots a provider CLI process, and that is not something a network surface
   * gets to trigger on demand. See `src/shared/remote-usage.ts`.
   */
  | { kind: 'usage' }
  /** A phone's recording, to be transcribed by the desktop's speech model and handed back as text. */
  | { kind: 'transcribe' }
  /**
   * One local image a chat linked to, named by its absolute path in the `path` query parameter.
   * Empty when the parameter is missing; the handler refuses that like any other unusable path.
   */
  | { kind: 'file'; path: string }
  /**
   * Phone notifications (#2): the host's VAPID key and whether the device's endpoint (in the
   * `endpoint` query parameter, empty when absent) is subscribed here. See `remote-push.ts`.
   */
  | { kind: 'push-status'; endpoint: string }
  | { kind: 'push-subscribe' }
  | { kind: 'push-unsubscribe' }
  | { kind: 'client'; pathname: string }
  /**
   * A CORS preflight. Never authorized, and it cannot be: a browser sends the preflight *without*
   * the `Authorization` header it is asking permission to send, so gating this on the pairing token
   * would refuse every cross-host request before the real one was ever attempted.
   */
  | { kind: 'preflight' }
  | { kind: 'not-found' }
  /** Carries the methods this path *does* accept, so `Allow` is never a guess at the call site. */
  | { kind: 'method-not-allowed'; allow: string }

/**
 * Every path that is a plain authorized read, in one table. A list of these grown as an `if` chain
 * ends up naming each path twice - once to admit it, once to say which route it became - and the
 * second list is the one a new endpoint forgets to join.
 */
const READ_ROUTES = new Map<string, RemoteRoute>([
  ['/api/workspace', { kind: 'workspace' }],
  ['/api/pairing', { kind: 'pairing' }],
  ['/api/models', { kind: 'models' }],
  ['/api/usage', { kind: 'usage' }],
  ['/api/app-update', { kind: 'app-update' }]
])

export function resolveRemoteRoute(method: string | undefined, target: string | undefined): RemoteRoute {
  const pathname = requestPathname(target)
  if (pathname === null) return { kind: 'not-found' }
  // Before every other method rule, and before the pairing gate: a preflight is a question about a
  // request, not the request, so it is answered for any path this host serves at all.
  if (method === 'OPTIONS') return { kind: 'preflight' }
  if (pathname === '/api/history')
    return method === 'GET' || method === 'HEAD'
      ? {
          kind: 'history',
          projectId: requestSearchParam(target, 'projectId'),
          offset: requestSearchParam(target, 'offset') || '0'
        }
      : { kind: 'method-not-allowed', allow: 'GET, HEAD' }
  if (pathname === '/api/history/open')
    return method === 'POST' ? { kind: 'open-history' } : { kind: 'method-not-allowed', allow: 'POST' }

  // A `Map` rather than an object literal: a plain lookup would answer `/api/constructor` with
  // something truthy off `Object.prototype` and hand it back as a route.
  const read = READ_ROUTES.get(pathname)
  if (read) {
    if (method !== 'GET' && method !== 'HEAD') return { kind: 'method-not-allowed', allow: 'GET, HEAD' }
    return read
  }
  if (pathname === '/api/chats') {
    // `POST` and nothing else: a collection this host does not enumerate over HTTP, because what
    // chats exist is already the workspace projection's answer.
    return method === 'POST' ? { kind: 'create-chat' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  const closeChat = /^\/api\/chats\/([^/]+)\/close$/.exec(pathname)
  const authentication = /^\/api\/chats\/([^/]+)\/authentication$/.exec(pathname)
  if (authentication) {
    return method === 'GET' || method === 'POST'
      ? { kind: 'authentication', chatId: authentication[1], write: method === 'POST' }
      : { kind: 'method-not-allowed', allow: 'GET, POST' }
  }
  if (closeChat) {
    return method === 'POST'
      ? { kind: 'close-chat', chatId: closeChat[1] }
      : { kind: 'method-not-allowed', allow: 'POST' }
  }
  const continueSpawns = /^\/api\/chats\/([^/]+)\/continue-spawns$/.exec(pathname)
  if (continueSpawns) {
    return method === 'POST'
      ? { kind: 'continue-spawns', chatId: continueSpawns[1] }
      : { kind: 'method-not-allowed', allow: 'POST' }
  }
  const resolveQuestion = /^\/api\/chats\/([^/]+)\/questions\/([^/]+)\/resolve$/.exec(pathname)
  if (resolveQuestion) {
    return method === 'POST'
      ? { kind: 'resolve-question', chatId: resolveQuestion[1], questionId: resolveQuestion[2] }
      : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname === '/api/app-update/check') {
    return method === 'POST' ? { kind: 'app-update-check' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname === '/api/app-update/restart') {
    return method === 'POST' ? { kind: 'app-update-restart' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname === '/api/transcribe') {
    return method === 'POST' ? { kind: 'transcribe' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname === REMOTE_FILE_ROUTE) {
    if (method !== 'GET' && method !== 'HEAD') return { kind: 'method-not-allowed', allow: 'GET, HEAD' }
    return { kind: 'file', path: requestSearchParam(target, 'path') }
  }
  if (pathname === REMOTE_PUSH_ROUTE) {
    if (method !== 'GET' && method !== 'HEAD') return { kind: 'method-not-allowed', allow: 'GET, HEAD' }
    return { kind: 'push-status', endpoint: requestSearchParam(target, 'endpoint') }
  }
  if (pathname === REMOTE_PUSH_SUBSCRIBE_ROUTE) {
    return method === 'POST' ? { kind: 'push-subscribe' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname === REMOTE_PUSH_UNSUBSCRIBE_ROUTE) {
    return method === 'POST' ? { kind: 'push-unsubscribe' } : { kind: 'method-not-allowed', allow: 'POST' }
  }
  if (pathname.startsWith('/api/')) return { kind: 'not-found' }
  if (method !== 'GET' && method !== 'HEAD') return { kind: 'method-not-allowed', allow: 'GET, HEAD' }
  return { kind: 'client', pathname }
}

/** Route authorization is a property of the route, not of the handler that happens to run it. */
export function routeRequiresPairing(route: RemoteRoute): boolean {
  return (
    route.kind === 'history' ||
    route.kind === 'open-history' ||
    route.kind === 'workspace' ||
    route.kind === 'pairing' ||
    route.kind === 'create-chat' ||
    route.kind === 'close-chat' ||
    route.kind === 'authentication' ||
    route.kind === 'continue-spawns' ||
    route.kind === 'resolve-question' ||
    route.kind === 'app-update' ||
    route.kind === 'app-update-check' ||
    route.kind === 'app-update-restart' ||
    route.kind === 'models' ||
    route.kind === 'usage' ||
    route.kind === 'transcribe' ||
    route.kind === 'file' ||
    route.kind === 'push-status' ||
    route.kind === 'push-subscribe' ||
    route.kind === 'push-unsubscribe'
  )
}

/**
 * Why this surface is cross-origin at all, and why `*` is the honest answer.
 *
 * The mobile client is *served by* a host but may hold connections *to* another: one phone, several
 * Toucan hosts (work PC, private PC), and only the serving host is same-origin. The alternative -
 * bookmarking each host separately - is not a host switcher at all, because the saved host list
 * lives in `localStorage` and `localStorage` is per origin: each bookmark would keep its own list
 * and its own tokens, and switching would mean leaving the app.
 *
 * `*` is safe here precisely because this surface has no ambient authority to hand out.
 * Authorization is the pairing token and nothing else - it travels as an `Authorization` header the
 * requesting page must already know, there is no cookie and no session state, and
 * `Access-Control-Allow-Credentials` is deliberately absent, which also forbids `*` from ever being
 * paired with credentials by a later edit. A hostile page that reaches a tailnet host therefore
 * learns exactly what any unauthorized caller learns: `401`.
 *
 * What the headers buy is the honest failure. A `401` without them reaches the client as an opaque
 * network error, so the phone would read a revoked token as an unreachable host and retry forever
 * instead of dropping that one host into re-pairing.
 *
 * They are scoped to the API and its preflights: the client bundle is fetched by navigation, not by
 * script from another origin, so `sendClientAsset` serves it without them.
 */
export const REMOTE_CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '600'
}

/**
 * What the served page is allowed to do, sent with the bundle and with nothing else - the API
 * replies are JSON read by script that already has its own document's policy, so a second one
 * there would be noise rather than defence.
 *
 * It is defence in depth, not a fix for a known hole: the page renders agent-authored markdown
 * through react-markdown, whose defaults already neutralise raw HTML and `javascript:` URLs. What
 * the policy buys is that a *future* injection is inert, and the thing worth protecting is
 * concrete - the page keeps one pairing token per paired host in `localStorage`, so script running
 * on this origin is script holding every token the reader owns.
 *
 * Three directives carry the weight and each is the loosest it can be without being a hole:
 *
 * - `script-src 'self'`: the Vite build emits an external module script and no inline one, so there
 *   is nothing to relax for - no `'unsafe-inline'`, no nonce plumbing. That is a premise rather
 *   than a wish, and `tests/mobile-pwa-assets.test.ts` asserts it against the shell itself, because
 *   an inline script appearing there would not fail loudly: the browser would refuse it and the app
 *   would simply never start.
 * - `connect-src` is deliberately open, `ws:`/`wss:` named explicitly rather than left to the
 *   wildcard: one phone drives several hosts and a chat socket is not an HTTP fetch, so narrowing
 *   this would break the host switcher the moment a second host is paired. It costs little, since
 *   exfiltration needs script to run first and `script-src` is what forbids that.
 * - `style-src` keeps `'unsafe-inline'`: the client sets a handful of `style` attributes (a project
 *   dot's colour, a usage bar's width) and a style attribute cannot execute anything.
 *
 * `base-uri`, `object-src`, `frame-ancestors` and `form-action` are all shut: none of them is used,
 * and each is a way a successful injection would otherwise still reach out.
 */
export const REMOTE_SHELL_SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    // `blob:` is the tapped image a chat linked to: fetched with the token, so it cannot be a plain
    // `src`, and shown from an object URL only this page could have minted.
    "img-src 'self' data: blob:",
    'connect-src * ws: wss:',
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'"
  ].join('; '),
  // Nothing on this page is worth telling another origin about, and the origin itself is a private
  // address a reader may not want leaked into someone else's logs.
  'referrer-policy': 'no-referrer'
}

/**
 * What a WebSocket upgrade may become. Resolved separately from the HTTP routes because an upgrade
 * is not a method - the host speaks two sockets, the live view of one chat and the live chat list,
 * and everything else is refused after the pairing gate has already run.
 */
export type RemoteSocketRoute = { kind: 'chat'; chatId: string } | { kind: 'workspace' } | { kind: 'not-found' }

export function resolveRemoteSocketRoute(target: string | undefined): RemoteSocketRoute {
  const pathname = requestPathname(target)
  if (pathname === null) return { kind: 'not-found' }
  if (pathname === REMOTE_WORKSPACE_SOCKET_PATH) return { kind: 'workspace' }
  const match = /^\/api\/chats\/([^/]+)$/.exec(pathname)
  return match ? { kind: 'chat', chatId: match[1] } : { kind: 'not-found' }
}

function requestSearchParam(target: string | undefined, name: string): string {
  try {
    return new URL(target ?? '', 'http://remote.invalid').searchParams.get(name) ?? ''
  } catch {
    return ''
  }
}

function requestPathname(target: string | undefined): string | null {
  if (!target) return null
  try {
    // The base is a placeholder: only the path is ever used, and a request line is always a path
    // or an absolute URL, both of which resolve against it.
    return decodeURIComponent(new URL(target, 'http://remote.invalid').pathname)
  } catch {
    return null
  }
}

/**
 * Resolves a client-bundle request to a file inside the build directory, or null. A single-page
 * client also needs unknown paths to land on its shell, so that fallback is the caller's, not a
 * silent rewrite here.
 */
export function resolveClientAsset(root: string, pathname: string): string | null {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  if (!relative || relative.includes('\0')) return null
  const resolved = normalize(`${root}${sep}${relative}`)
  // Containment is checked on the normalized path, so `..` segments and encoded separators are
  // both caught after they have been collapsed rather than by pattern-matching the request.
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return resolved.startsWith(prefix) ? resolved : null
}

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2'
}

export function clientContentType(path: string): string {
  const dot = path.lastIndexOf('.')
  const extension = dot === -1 ? '' : path.slice(dot).toLowerCase()
  return CONTENT_TYPES[extension] ?? 'application/octet-stream'
}
