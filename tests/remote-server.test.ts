import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createAgentEventBroker, type AgentEventBroker } from '../src/main/agent-event-broker'
import { createRemoteAccessStore, type RemoteAccessStore } from '../src/main/remote/remote-access-store'
import type { RemoteHistory } from '../src/main/remote/remote-history'
import type { RemoteFileRead } from '../src/main/remote/remote-file-reader'
import { remoteFileRequestPath } from '../src/shared/remote-file'
import {
  createRemoteAccessServer,
  type RemoteAccessServer,
  type RemoteAppUpdate,
  type RemoteChatClose,
  type RemoteChatRead,
  type RemoteChatSessionOperations,
  type RemoteChatSpawn,
  type RemoteOrchestration,
  type RemoteProviderAuthentication
} from '../src/main/remote/remote-server'
import { PROVIDER_AUTH_BODY_LIMIT, type ProviderAuthenticationState } from '../src/shared/provider-authentication'
import type { RemoteAccessAddress, RemoteWorkspaceProjection } from '../src/shared/remote-access'
import { REMOTE_SPAWN_BODY_LIMIT, type RemoteChatSpawnRequest } from '../src/shared/remote-spawn'
import {
  encodePcm16,
  REMOTE_VOICE_BODY_LIMIT,
  REMOTE_VOICE_CONTENT_TYPE,
  type RemoteTranscriptionResult
} from '../src/shared/remote-voice'
import type { AgentEvent, ProviderUsageReport } from '../src/shared/agent'
import type { AgentModelCatalogue } from '../src/shared/agent-model-catalogue'
import type { AppUpdateSnapshot } from '../src/shared/app-update'
import type { RemoteRestartWarning } from '../src/shared/remote-app-update'
import { parseRemotePong, parseRemoteWorkspaceFrame } from '../src/shared/remote-live-socket'
import { agentTranscriptEntryKey, foldAgentEvent, type AgentTranscriptState } from '../src/shared/agent-transcript'
import { REMOTE_CHAT_PAGE_ENTRIES } from '../src/shared/remote-transcript-page'
import {
  REMOTE_CHAT_ACTIVITY_ID_LIMIT,
  REMOTE_CHAT_HISTORY_KEY_LIMIT,
  REMOTE_CHAT_ANSWER_VALUE_LIMIT,
  REMOTE_CHAT_MODEL_ID_LIMIT,
  REMOTE_CHAT_PROMPT_LIMIT,
  REMOTE_CHAT_PROTOCOL,
  parseRemoteChatServerMessage,
  remoteChatBearerProtocol,
  type RemoteChatServerMessage,
  type RemoteQueuedPrompt
} from '../src/shared/remote-chat'

/**
 * The listener itself: that it is not there until the user asks for it, that the pairing token is
 * the only way past it, that regenerating the token locks out whoever held the old one, and that
 * the mobile bundle is served without ever letting a path out of its directory.
 *
 * Every test binds a port the operating system just handed out, so a suite run never collides
 * with a real Toucan or with another test. Port 0 is deliberately not used: it is not a port a
 * user may choose, so the settings validation refuses it and the server would too.
 */

const running: RemoteAccessServer[] = []
const directories: string[] = []

afterEach(async () => {
  while (running.length > 0) await running.pop()!.shutdown()
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

/** A port the OS confirmed is free, so "enabled" really does mean a listener came up. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'toucan-remote-server-'))
  directories.push(directory)
  return directory
}

interface Harness {
  server: RemoteAccessServer
  store: RemoteAccessStore
  clientRoot: string
  port(): number
  get(path: string, token?: string | null): Promise<{ status: number; body: string; headers: Headers }>
  post(path: string, body: string, token?: string | null): Promise<{ status: number; body: string; headers: Headers }>
}

function harness(
  options: {
    clientFiles?: Record<string, string>
    chats?: AgentEventBroker
    sessions?: RemoteChatSessionOperations
    read?: RemoteChatRead
    close?: RemoteChatClose
    spawn?: RemoteChatSpawn
    orchestration?: RemoteOrchestration
    appUpdate?: RemoteAppUpdate
    authentication?: RemoteProviderAuthentication
    models?: () => AgentModelCatalogue
    usage?: () => ProviderUsageReport | Promise<ProviderUsageReport>
    transcriber?: { transcribe: (audio: Float32Array) => Promise<RemoteTranscriptionResult> }
    files?: (path: string) => Promise<RemoteFileRead>
    heartbeatMs?: number
    orchestrationRefreshMs?: number
    history?: RemoteHistory
    addresses?: RemoteAccessAddress[]
  } = {}
): Harness {
  const directory = temporaryDirectory()
  const clientRoot = join(directory, 'mobile')
  mkdirSync(clientRoot, { recursive: true })
  for (const [name, contents] of Object.entries(options.clientFiles ?? {})) {
    const target = join(clientRoot, name)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, contents, 'utf8')
  }

  const store = createRemoteAccessStore({ path: join(directory, 'remote-access.json') })
  const server = createRemoteAccessServer({
    store,
    clientRoot,
    history: options.history,
    addresses: () => options.addresses ?? [{ kind: 'tailscale', host: '100.1.2.3' }],
    ...(options.chats ? { chats: options.chats } : {}),
    ...(options.sessions ? { sessions: options.sessions } : {}),
    ...(options.read ? { read: options.read } : {}),
    ...(options.close ? { close: options.close } : {}),
    ...(options.spawn ? { spawn: options.spawn } : {}),
    ...(options.orchestration ? { orchestration: options.orchestration } : {}),
    ...(options.appUpdate ? { appUpdate: options.appUpdate } : {}),
    ...(options.authentication ? { authentication: options.authentication } : {}),
    ...(options.models ? { models: options.models } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.transcriber ? { transcriber: options.transcriber } : {}),
    ...(options.files ? { files: options.files } : {}),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    ...(options.orchestrationRefreshMs === undefined ? {} : { orchestrationRefreshMs: options.orchestrationRefreshMs })
  })
  running.push(server)

  const port = (): number => {
    const bound = server.state().boundPort
    assert.ok(bound !== undefined, 'server is not listening')
    return bound
  }

  return {
    server,
    store,
    clientRoot,
    history: options.history,
    port,
    async get(path, token): Promise<{ status: number; body: string; headers: Headers }> {
      const response = await fetch(`http://127.0.0.1:${port()}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {}
      })
      return { status: response.status, body: await response.text(), headers: response.headers }
    },
    async post(path, body, token): Promise<{ status: number; body: string; headers: Headers }> {
      const response = await fetch(`http://127.0.0.1:${port()}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body
      })
      return { status: response.status, body: await response.text(), headers: response.headers }
    }
  }
}

/** Raw handshake rather than a WebSocket client: what matters is the status line the host writes. */
async function upgrade(port: number, token?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        [
          'GET /api/chats/chat-1 HTTP/1.1',
          `host: 127.0.0.1:${port}`,
          'upgrade: websocket',
          'connection: Upgrade',
          'sec-websocket-version: 13',
          'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
          ...(token ? [`authorization: Bearer ${token}`] : []),
          '',
          ''
        ].join('\r\n')
      )
    })
    let received = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => (received += chunk))
    socket.on('error', reject)
    socket.on('close', () => resolve(received))
  })
}

describe('remote access server', () => {
  test('is not listening until the user enables it, and stops when they turn it off', async () => {
    const { server } = harness()

    const port = await freePort()

    await server.start()
    assert.equal(server.state().listening, false)
    assert.equal(server.state().boundPort, undefined)

    await server.applySettings({ enabled: true, port })
    assert.equal(server.state().listening, true)
    assert.equal(server.state().boundPort, port)

    await server.applySettings({ enabled: false, port })
    assert.equal(server.state().listening, false)
  })

  test('a stored enabled setting is what makes the listener come up at boot', async () => {
    const { server, store } = harness()
    store.saveSettings({ enabled: true, port: await freePort() })
    await server.start()
    assert.equal(server.state().listening, true)
  })

  test('the workspace endpoint needs the token and reports the published projection', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace({
      projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
      chats: [
        { id: 'chat-1', kind: 'claude', title: 'Fix the parser', projectId: 'toucan', status: 'working', unread: 1 }
      ]
    })

    const missing = await get('/api/workspace')
    assert.equal(missing.status, 401)
    assert.equal(missing.headers.get('www-authenticate'), 'Bearer')
    // No detail: an unauthorized caller learns nothing about why.
    assert.equal(missing.body, JSON.stringify({ error: 'unauthorized' }))

    assert.equal((await get('/api/workspace', 'not-the-token')).status, 401)

    const authorized = await get('/api/workspace', store.read().token)
    assert.equal(authorized.status, 200)
    const snapshot = JSON.parse(authorized.body) as { updatedAt: number; chats: { id: string }[] }
    assert.deepEqual(
      snapshot.chats.map((chat) => chat.id),
      ['chat-1']
    )
    assert.ok(snapshot.updatedAt > 0, 'the host stamps the projection it received')
  })

  test('a token in the query string is not a token', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    assert.equal((await get(`/api/workspace?token=${store.read().token}`)).status, 401)
  })

  test('regenerating the token unauthorizes the client holding the old one', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const paired = store.read().token
    assert.equal((await get('/api/pairing', paired)).status, 204)

    await server.regenerateToken()
    assert.equal((await get('/api/pairing', paired)).status, 401)
    assert.equal((await get('/api/pairing', store.read().token)).status, 204)
  })

  test('an unauthorized upgrade is refused before any route is considered', async () => {
    const { server, store } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })

    assert.match(await upgrade(server.state().boundPort!), /^HTTP\/1\.1 401 Unauthorized/)
    // Authorized, but the desktop never listed chat-1 (and no chat source is wired here at all).
    assert.match(await upgrade(server.state().boundPort!, store.read().token), /^HTTP\/1\.1 404 Not Found/)
  })

  test('serves the client bundle unauthenticated and falls back to its shell', async () => {
    const { server, get } = harness({
      clientFiles: { 'index.html': '<!doctype html><title>Toucan</title>', 'assets/app.js': 'console.log(1)' }
    })
    await server.applySettings({ enabled: true, port: await freePort() })

    const shell = await get('/')
    assert.equal(shell.status, 200)
    assert.match(shell.body, /Toucan/)
    assert.match(shell.headers.get('content-type') ?? '', /text\/html/)

    const asset = await get('/assets/app.js')
    assert.equal(asset.status, 200)
    assert.match(asset.headers.get('content-type') ?? '', /javascript/)
    assert.match(asset.headers.get('cache-control') ?? '', /immutable/)

    // A deep link the client routes itself must land on the shell, not on a 404.
    const deep = await get('/chats/chat-1')
    assert.equal(deep.status, 200)
    assert.match(deep.body, /Toucan/)
  })

  test('serves the install surface: the manifest typed as one, and a worker the browser cannot cache', async () => {
    const { server, get } = harness({
      clientFiles: {
        'index.html': '<!doctype html><title>Toucan</title>',
        'manifest.webmanifest': '{"name":"Toucan Companion"}',
        'sw.js': 'self.addEventListener("fetch", () => {})',
        'icon-192.png': 'PNG'
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })

    // Unauthenticated like the rest of the bundle: a phone cannot set a header on the navigation
    // that loads the pairing screen, and none of these files carry workspace data.
    const manifest = await get('/manifest.webmanifest')
    assert.equal(manifest.status, 200)
    // Chrome refuses a manifest served as anything else, and refuses it silently.
    assert.match(manifest.headers.get('content-type') ?? '', /application\/manifest\+json/)

    const worker = await get('/sw.js')
    assert.equal(worker.status, 200)
    assert.match(worker.headers.get('content-type') ?? '', /javascript/)
    // Unhashed, so it must never be served from the HTTP cache: a cached worker would outlive the
    // bundle it shipped with. Only /assets/ is content-addressed enough to be immutable.
    assert.match(worker.headers.get('cache-control') ?? '', /no-store/)

    const icon = await get('/icon-192.png')
    assert.equal(icon.status, 200)
    assert.match(icon.headers.get('content-type') ?? '', /image\/png/)
  })

  test('the page it serves carries a policy, and every reply that can become one carries it too', async () => {
    const { server, get } = harness({
      clientFiles: { 'index.html': '<!doctype html><title>Toucan</title>', 'assets/app.js': 'console.log(1)' }
    })
    await server.applySettings({ enabled: true, port: await freePort() })

    for (const path of ['/', '/chats/chat-1', '/assets/app.js']) {
      const response = await get(path)
      const policy = response.headers.get('content-security-policy') ?? ''
      // Inline script is what an injection needs, and the Vite build emits none - so there is
      // nothing to relax and `'unsafe-inline'` must never appear on this directive.
      assert.match(policy, /script-src 'self'/, `${path} restricts script to its own origin`)
      assert.ok(!/script-src[^;]*unsafe-inline/.test(policy), `${path} allows no inline script`)
      // One phone drives several hosts, so a narrowed connect-src would break the host switcher.
      assert.match(policy, /connect-src \* ws: wss:/)
      assert.match(policy, /frame-ancestors 'none'/)
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    }

    // The API is read by script that already has the page's policy; a second one there is noise.
    assert.equal((await get('/api/workspace')).headers.get('content-security-policy'), null)
  })

  test('a path that escapes the bundle directory cannot read a file', async () => {
    const directory = temporaryDirectory()
    const clientRoot = join(directory, 'mobile')
    mkdirSync(clientRoot, { recursive: true })
    writeFileSync(join(clientRoot, 'index.html'), 'shell', 'utf8')
    writeFileSync(join(directory, 'secret.txt'), 'PAIRING SECRET', 'utf8')

    const server = createRemoteAccessServer({
      store: createRemoteAccessStore({ path: join(directory, 'remote-access.json') }),
      clientRoot
    })
    running.push(server)
    await server.applySettings({ enabled: true, port: await freePort() })

    const response = await fetch(`http://127.0.0.1:${server.state().boundPort}/%2e%2e/secret.txt`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'shell')
  })

  test('a missing client build says so rather than pretending the page is gone', async () => {
    const { server, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await get('/')
    assert.equal(response.status, 503)
    assert.match(response.body, /has not been built/)
  })

  test('an unbindable port is reported without leaving a listener behind', async () => {
    const { server } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const taken = server.state().boundPort!

    const second = harness()
    await second.server.applySettings({ enabled: true, port: taken })
    assert.equal(second.server.state().listening, false)
    assert.match(second.server.state().error ?? '', /already in use/)
  })

  test('a rejected port is refused without being stored', async () => {
    const { server, store } = harness()
    await server.applySettings({ enabled: true, port: 80 })
    assert.equal(server.state().listening, false)
    assert.match(server.state().error ?? '', /1024 or higher/)
    assert.equal(store.read().settings.port, 7391)
  })
})

/** One socket under test: messages queue up, and waiting for the next one is a promise. */
interface ChatSocket {
  next(): Promise<RemoteChatServerMessage>
  closed: Promise<{ code: number }>
  rejected: Promise<number>
  /** Writes one raw frame; raw on purpose, so malformed input can be driven at the host too. */
  send(raw: string): Promise<void>
  close(): void
}

function connectChat(port: number, chatId: string, auth: { header?: string; protocolToken?: string }): ChatSocket {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/api/chats/${chatId}`,
    auth.protocolToken ? [REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol(auth.protocolToken)] : [],
    { headers: auth.header ? { authorization: `Bearer ${auth.header}` } : {} }
  )
  const queue: RemoteChatServerMessage[] = []
  const waiting: ((message: RemoteChatServerMessage) => void)[] = []
  socket.on('message', (data: Buffer) => {
    // Liveness traffic belongs to every socket and to no chat; its own tests are further down.
    if (parseRemotePong(data.toString('utf8'))) return
    const message = parseRemoteChatServerMessage(data.toString('utf8'))
    assert.ok(message, 'the host sent an unparsable frame')
    const waiter = waiting.shift()
    if (waiter) waiter(message)
    else queue.push(message)
  })
  socket.on('error', () => {
    /* handshake rejections surface through `rejected`; a bare error must not crash the test */
  })
  return {
    next: () =>
      new Promise((resolve) => {
        const queued = queue.shift()
        if (queued) resolve(queued)
        else waiting.push(resolve)
      }),
    closed: new Promise((resolve) => socket.on('close', (code: number) => resolve({ code }))),
    rejected: new Promise((resolve) =>
      socket.on('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0)
        response.destroy()
      })
    ),
    send: (raw) => new Promise((resolve, reject) => socket.send(raw, (error) => (error ? reject(error) : resolve()))),
    close: () => socket.close()
  }
}

const CHAT_PROJECTION = {
  projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
  chats: [
    {
      id: 'chat-1',
      kind: 'claude' as const,
      title: 'Fix the parser',
      projectId: 'toucan',
      status: 'working' as const,
      unread: 0
    }
  ]
}

function assistantChunk(messageId: string, text: string): AgentEvent {
  return { type: 'message', role: 'assistant', messageId, text }
}

/**
 * What keeps a socket from outliving its reader, and what keeps a refused one from taking the
 * process with it. Both are failures an unauthenticated peer can provoke, so neither is a matter
 * of taste: Node removes its own `'error'` listener before handing an upgrade over, and a phone
 * that walks out of signal never closes anything at all.
 */
describe('chat sockets that nobody is behind', () => {
  test('a refused upgrade is answered, then closed by the host', async () => {
    const { server } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })

    const received = await upgrade(server.state().boundPort!)
    assert.match(received, /^HTTP\/1\.1 401 Unauthorized/)
    // `upgrade` resolves on 'close', so arriving here at all is the host having ended the socket
    // rather than leaving it to a peer that ignores `connection: close`.
  })

  test('a peer that vanishes while its refusal is being written does not crash the host', async () => {
    const { server, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const port = server.state().boundPort!

    // A write to a reset socket fails asynchronously, and the refusal path is where Node has
    // already dropped its own 'error' listener. Several attempts, because whether the write lands
    // before or after the reset is a race - one of them reaching it is enough to catch a regression.
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        await new Promise<void>((resolve) => {
          const socket = connect(port, '127.0.0.1', () => {
            socket.write(
              [
                'GET /api/chats/chat-1 HTTP/1.1',
                `host: 127.0.0.1:${port}`,
                'upgrade: websocket',
                'connection: Upgrade',
                'sec-websocket-version: 13',
                'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==',
                '',
                ''
              ].join('\r\n')
            )
            // RST rather than FIN, so the host's reply has nowhere to go.
            socket.resetAndDestroy()
            resolve()
          })
          socket.on('error', () => resolve())
        })
      })
    )

    // The listener is the assertion: an unhandled 'error' in this process would have taken it out.
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal((await get('/api/workspace')).status, 401)
    assert.equal(server.state().listening, true)
  })

  test('a socket that stops answering pings is torn down rather than held until TCP gives up', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats, heartbeatMs: 25 })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = new WebSocket(`ws://127.0.0.1:${server.state().boundPort}/api/chats/chat-1`, [
      REMOTE_CHAT_PROTOCOL,
      remoteChatBearerProtocol(store.read().token)
    ])
    socket.on('error', () => {
      /* the host terminates this one; a bare error must not crash the test */
    })
    await new Promise((resolve) => socket.on('open', resolve))
    // A phone out of signal: the connection is up as far as either side can see, and nothing
    // answers. `ws` pongs automatically, so silencing that is the whole simulation.
    socket.pong = () => {}

    await new Promise((resolve) => socket.on('close', resolve))
    assert.equal(server.state().listening, true, 'reaping one socket does not disturb the listener')
  })

  test('stopping does not wait out a zombie socket', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { protocolToken: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    // `ws` would wait out its own 30s close timeout for a peer that never answers the handshake;
    // this is the assertion that the host drops the socket instead of asking it to agree.
    // The budget is loose on purpose: what it guards against is the 30s `ws` close timeout, and a
    // tight bound here would only measure how busy the machine running the suite is.
    const began = Date.now()
    await server.applySettings({ enabled: false, port: server.state().settings.port })
    assert.ok(Date.now() - began < 5_000, `stopping took ${Date.now() - began}ms`)
    assert.equal(server.state().listening, false)
  })
})

describe('which address the listener binds', () => {
  test('a named address is bound rather than every interface', async () => {
    const { server, get } = harness({ addresses: [{ kind: 'local', host: '127.0.0.1' }] })
    const port = await freePort()
    await server.applySettings({ enabled: true, port, bindHost: '127.0.0.1' })

    assert.equal(server.state().listening, true)
    assert.equal(server.state().error, undefined)
    // Reachable on the address that was asked for; that it is *not* on the others is the OS's
    // doing and not something a loopback-only test can observe.
    assert.equal((await get('/api/workspace')).status, 401)
  })

  test('an address this PC does not have stops the listener instead of widening it', async () => {
    const { server } = harness()
    await server.applySettings({ enabled: true, port: await freePort(), bindHost: '100.9.9.9' })

    assert.equal(server.state().listening, false)
    assert.match(server.state().error ?? '', /no longer has the address 100\.9\.9\.9/)
  })
})

describe('remote chat socket', () => {
  test('joining a listed chat delivers the snapshot, then the live tail folds to the same transcript', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    chats.publish('chat-1', { type: 'status', status: 'working' })
    chats.publish('chat-1', assistantChunk('a1', 'first '))

    // The pairing token rides in the subprotocol list: a browser cannot set a header on an upgrade.
    const socket = connectChat(server.state().boundPort!, 'chat-1', { protocolToken: store.read().token })
    const first = await socket.next()
    assert.equal(first.type, 'snapshot')
    let transcript = (first as { state: AgentTranscriptState }).state
    assert.equal(transcript.messages[0]?.text, 'first ')

    chats.publish('chat-1', assistantChunk('a1', 'half'))
    chats.publish('chat-1', { type: 'turn_complete', stopReason: 'end_turn' })

    for (let i = 0; i < 2; i += 1) {
      const message = await socket.next()
      assert.equal(message.type, 'event')
      transcript = foldAgentEvent(transcript, (message as { event: AgentEvent }).event, Date.now())
    }
    // Snapshot + tail converges with the host's own snapshot: no duplicates, no gaps.
    assert.equal(transcript.messages[0]?.text, 'first half')
    assert.equal(transcript.messages[0]?.complete, true)
    assert.equal(chats.snapshot('chat-1')?.messages[0]?.text, 'first half')
    socket.close()
  })

  test('a chat the desktop has not listed is refused even with a valid token', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'not-a-chat', { header: store.read().token })
    assert.equal(await socket.rejected, 404)
  })

  test('a wrong token in the subprotocol is a 401, not a 404', async () => {
    const chats = createAgentEventBroker()
    const { server } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { protocolToken: 'not-the-token' })
    assert.equal(await socket.rejected, 401)
  })

  test('regenerating the token closes live chat sockets', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    await server.regenerateToken()
    const { code } = await socket.closed
    assert.equal(code, 1008)
  })

  test('retiring the session closes the socket so the phone rejoins for a fresh snapshot', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    // The desktop's kill-then-recreate cycle: a silently stale socket here is exactly the bug.
    chats.close('chat-1')
    const { code } = await socket.closed
    assert.equal(code, 4001)
  })

  test('a replay folded behind a live subscriber is resynced as a fresh snapshot', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    // A session resumed on the desktop replays its history through `fold`, which never fans out;
    // the create result is when every remote subscriber is handed the settled transcript again.
    chats.fold('chat-1', { type: 'message', role: 'user', messageId: 'u1', text: 'question' })
    chats.fold('chat-1', assistantChunk('a1', 'replayed answer'))
    chats.applyCreateResult('chat-1', { ok: true, status: 'ready', sessionId: 's-1' })

    const resynced = await socket.next()
    assert.equal(resynced.type, 'snapshot')
    const state = (resynced as { state: AgentTranscriptState }).state
    assert.equal(state.messages.length, 2)
    assert.equal(state.messages[1]?.text, 'replayed answer')
    assert.equal(state.messages[1]?.complete, true)
    socket.close()
  })

  test('disabling the listener closes live chat sockets instead of stranding them', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    const port = await freePort()
    await server.applySettings({ enabled: true, port })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    await server.applySettings({ enabled: false, port })
    await socket.closed
    assert.equal(server.state().listening, false)
  })
})

/**
 * Sending from the phone. Every path out of an inbound frame answers the client - accepted, or
 * refused with a reason - because a prompt that vanishes without a verdict is the one outcome the
 * composer cannot recover from. The refused-while-busy case is the policy: the host does not
 * queue and does not steer, it says no out loud.
 */

/** The next frame, asserted to be a verdict, so the union is narrowed once per call site. */
async function verdict(socket: ChatSocket): Promise<{ requestId: string; ok: boolean; message?: string }> {
  const message = await socket.next()
  assert.equal(message.type, 'prompt_result')
  return message as { requestId: string; ok: boolean; message?: string }
}

interface RecordedPrompt {
  chatId: string
  text: string
}

function recordingSessions(outcome: (prompt: RecordedPrompt) => { ok: boolean; message?: string }): {
  operations: RemoteChatSessionOperations
  prompts: RecordedPrompt[]
} {
  const prompts: RecordedPrompt[] = []
  return {
    prompts,
    operations: {
      prompt: (chatId, text) => {
        const recorded = { chatId, text }
        prompts.push(recorded)
        return outcome(recorded)
      },
      ...refusingAnswers
    }
  }
}

/** Answering is exercised by its own recorder; a prompt test must not accidentally drive it. */
const refusingAnswers = {
  approve: () => ({ ok: false, message: 'not under test' }),
  answerDecision: () => ({ ok: false, message: 'not under test' }),
  setModel: () => ({ ok: false, message: 'not under test' })
}

async function joinedChat(options: {
  sessions?: RemoteChatSessionOperations
  read?: RemoteChatRead
}): Promise<{ server: RemoteAccessServer; chats: AgentEventBroker; socket: ChatSocket; token: string }> {
  const chats = createAgentEventBroker()
  const { server, store } = harness({
    chats,
    ...(options.sessions ? { sessions: options.sessions } : {}),
    ...(options.read ? { read: options.read } : {})
  })
  await server.applySettings({ enabled: true, port: await freePort() })
  server.publishWorkspace(CHAT_PROJECTION)
  const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
  assert.equal((await socket.next()).type, 'snapshot')
  return { server, chats, socket, token: store.read().token }
}

describe('sending a message over a chat socket', () => {
  test('a prompt reaches the session and its acceptance is reported back', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: '  ship it  ' }))
    assert.deepEqual(await verdict(socket), { type: 'prompt_result', requestId: 'r1', ok: true })
    // Trimmed once, on the host, so every client sends the same message the desktop would.
    assert.deepEqual(sessions.prompts, [{ chatId: 'chat-1', text: 'ship it' }])
    socket.close()
  })

  test('the sent message echoes to every subscriber as an event, not as a host-invented bubble', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'ship it' }))
    assert.equal((await verdict(socket)).ok, true)

    // What the provider echoes is the one source of the user bubble, shared by phone and desktop.
    chats.publish('chat-1', { type: 'message', role: 'user', messageId: 'u1', text: 'ship it' })
    const echoed = await socket.next()
    assert.deepEqual(echoed, {
      type: 'event',
      event: { type: 'message', role: 'user', messageId: 'u1', text: 'ship it' }
    })
    assert.equal(chats.snapshot('chat-1')?.messages.length, 1)
    socket.close()
  })

  test('a refusal from an idle-looking session is passed through with its own reason', async () => {
    const sessions = recordingSessions(() => ({ ok: false, message: 'The agent session is busy.' }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'and also this' }))
    assert.deepEqual(await verdict(socket), {
      type: 'prompt_result',
      requestId: 'r1',
      ok: false,
      message: 'The agent session is busy.'
    })
    socket.close()
  })

  test('a host with no session operations answers read-only instead of swallowing the prompt', async () => {
    const { socket } = await joinedChat({})
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'ship it' }))
    assert.equal((await verdict(socket)).ok, false)
    socket.close()
  })

  test('an empty or oversized prompt is refused without reaching the session', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: '   ' }))
    // The wording is the shared predicate's, so the host refuses in exactly the words the phone
    // greys its own button out with.
    assert.equal((await verdict(socket)).message, 'Type a message first.')

    await socket.send(
      JSON.stringify({ type: 'prompt', requestId: 'r2', text: 'x'.repeat(REMOTE_CHAT_PROMPT_LIMIT + 1) })
    )
    assert.match((await verdict(socket)).message ?? '', /at most/)

    assert.deepEqual(sessions.prompts, [])
    socket.close()
  })

  test('a chat the desktop has since unlisted is not a prompt target either', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats, sessions: sessions.operations })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    // The node was closed on the canvas; the socket may still be draining when a send arrives.
    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'ship it' }))
    assert.match((await verdict(socket)).message ?? '', /no longer open/)
    assert.deepEqual(sessions.prompts, [])
    socket.close()
  })

  test('a session that throws is reported as a failed send, not as a dead socket', async () => {
    const { socket } = await joinedChat({
      sessions: {
        prompt: () => {
          throw new Error('the adapter went away')
        },
        ...refusingAnswers
      }
    })

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'ship it' }))
    assert.deepEqual(await verdict(socket), {
      type: 'prompt_result',
      requestId: 'r1',
      ok: false,
      message: 'the adapter went away'
    })
    socket.close()
  })

  test('a frame that is not a recognizable prompt is ignored, and the socket keeps working', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    for (const raw of ['not json', JSON.stringify({ type: 'prompt' }), JSON.stringify({ type: 'mystery' })]) {
      await socket.send(raw)
    }
    // Nothing was acted on, and the live tail still flows: a junk frame is not a fatal one.
    chats.publish('chat-1', assistantChunk('a1', 'still here'))
    assert.equal((await socket.next()).type, 'event')
    assert.deepEqual(sessions.prompts, [])
    socket.close()
  })
})

/**
 * Queueing from the phone: a prompt sent while the session works waits on the host, in order,
 * editable and withdrawable, and is delivered one per idle turn - the desktop outbox's semantics.
 */
describe('queueing a message while the session works', () => {
  async function queueFrame(socket: ChatSocket): Promise<RemoteQueuedPrompt[]> {
    const message = await socket.next()
    assert.equal(message.type, 'queue')
    return (message as { items: RemoteQueuedPrompt[] }).items
  }

  test('a prompt during a turn is accepted and queued, not refused and not sent', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()

    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: '  and also this  ' }))
    const items = await queueFrame(socket)
    assert.deepEqual(
      items.map((item) => item.text),
      ['and also this']
    )
    assert.deepEqual(await verdict(socket), { type: 'prompt_result', requestId: 'r1', ok: true })
    assert.deepEqual(sessions.prompts, [])
    socket.close()
  })

  test('queued messages are delivered one per idle turn, oldest first', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()
    for (const [index, text] of ['first', 'second'].entries()) {
      await socket.send(JSON.stringify({ type: 'prompt', requestId: `r${index}`, text }))
      await queueFrame(socket)
      await verdict(socket)
    }

    chats.publish('chat-1', { type: 'status', status: 'ready' })
    assert.equal((await socket.next()).type, 'event')
    assert.deepEqual(
      (await queueFrame(socket)).map((item) => item.text),
      ['second']
    )
    await vi.waitFor(() =>
      assert.deepEqual(
        sessions.prompts.map((p) => p.text),
        ['first']
      )
    )

    // The delivered one starts a turn; its end hands over the next, never two at once.
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()
    chats.publish('chat-1', { type: 'status', status: 'ready' })
    await socket.next()
    assert.deepEqual(await queueFrame(socket), [])
    await vi.waitFor(() =>
      assert.deepEqual(
        sessions.prompts.map((p) => p.text),
        ['first', 'second']
      )
    )
    socket.close()
  })

  test('a queued message can be edited or withdrawn until it is delivered', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'one' }))
    const [first] = await queueFrame(socket)
    await verdict(socket)
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r2', text: 'two' }))
    await queueFrame(socket)
    await verdict(socket)

    await socket.send(JSON.stringify({ type: 'queue_edit', requestId: 'e1', id: first!.id, text: ' one, revised ' }))
    assert.deepEqual(
      (await queueFrame(socket)).map((item) => item.text),
      ['one, revised', 'two']
    )
    assert.deepEqual(await socket.next(), { type: 'queue_result', requestId: 'e1', ok: true })

    await socket.send(JSON.stringify({ type: 'queue_withdraw', requestId: 'w1', id: first!.id }))
    assert.deepEqual(
      (await queueFrame(socket)).map((item) => item.text),
      ['two']
    )
    assert.equal((await socket.next()).type, 'queue_result')

    // A second withdraw (or an edit of an entry that is gone) is refused with a reason.
    await socket.send(JSON.stringify({ type: 'queue_withdraw', requestId: 'w2', id: first!.id }))
    assert.deepEqual(await socket.next(), {
      type: 'queue_result',
      requestId: 'w2',
      ok: false,
      message: 'That message is no longer waiting.'
    })
    await socket.send(JSON.stringify({ type: 'queue_edit', requestId: 'e2', id: first!.id, text: 'x' }))
    assert.equal(((await socket.next()) as { ok: boolean }).ok, false)
    await socket.send(JSON.stringify({ type: 'queue_edit', requestId: 'e3', id: 'whatever', text: '   ' }))
    assert.equal(((await socket.next()) as { message?: string }).message, 'Type a message first.')
    assert.deepEqual(sessions.prompts, [])
    socket.close()
  })

  test('a refused delivery keeps the message queued and says why, until an edit or a turn end retries it', async () => {
    let refusal: string | null = 'The agent session is not ready.'
    const sessions = recordingSessions(() => (refusal === null ? { ok: true } : { ok: false, message: refusal }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'keep me' }))
    await queueFrame(socket)
    await verdict(socket)

    chats.publish('chat-1', { type: 'status', status: 'ready' })
    await socket.next()
    await queueFrame(socket) // claimed
    const [restored] = await queueFrame(socket)
    assert.equal(restored!.text, 'keep me')
    assert.equal(restored!.failure, 'The agent session is not ready.')

    refusal = null
    await socket.send(JSON.stringify({ type: 'queue_edit', requestId: 'e1', id: restored!.id, text: 'keep me!' }))
    assert.deepEqual(await queueFrame(socket), [{ id: restored!.id, text: 'keep me!' }], 'the old reason is gone')
    assert.equal((await socket.next()).type, 'queue_result')
    assert.deepEqual(await queueFrame(socket), [])
    assert.deepEqual(
      sessions.prompts.map((p) => p.text),
      ['keep me', 'keep me!']
    )
    socket.close()
  })

  test('a phone that rejoins finds its queue still waiting', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { chats, server, socket, token } = await joinedChat({ sessions: sessions.operations })
    chats.publish('chat-1', { type: 'status', status: 'working' })
    await socket.next()
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'r1', text: 'still here' }))
    await queueFrame(socket)
    await verdict(socket)
    socket.close()
    await socket.closed

    const again = connectChat(server.state().boundPort!, 'chat-1', { header: token })
    assert.equal((await again.next()).type, 'snapshot')
    assert.deepEqual(
      (await queueFrame(again)).map((item) => item.text),
      ['still here']
    )
    again.close()
  })
})

/**
 * Answering from the phone. The host is the referee: it keys acceptance on the pending request's
 * own id, so two clients answering the same card produce one answer to the agent and one refusal
 * with a reason. Everything else here is the same no-silent-drop rule the prompt path has - an
 * answer that is malformed, oversized, or aimed at an unlisted chat comes back refused rather than
 * disappearing, because a card that never resolves is a chat the reader cannot unblock.
 */

interface RecordedApproval {
  chatId: string
  approvalId: string
  optionId?: string
}

interface RecordedDecision {
  chatId: string
  decisionId: string
  content?: Record<string, unknown>
}

/**
 * Session operations backed by a set of pending request ids, which is exactly how the real manager
 * decides a race: the first answer removes the id, later ones find nothing to answer.
 */
function answeringSessions(pending: readonly string[]): {
  operations: RemoteChatSessionOperations
  approvals: RecordedApproval[]
  decisions: RecordedDecision[]
} {
  const open = new Set(pending)
  const approvals: RecordedApproval[] = []
  const decisions: RecordedDecision[] = []
  const take = (id: string): { ok: boolean; message?: string } =>
    open.delete(id) ? { ok: true } : { ok: false, message: 'That request was already answered.' }
  return {
    approvals,
    decisions,
    operations: {
      prompt: () => ({ ok: false, message: 'not under test' }),
      setModel: () => ({ ok: false, message: 'not under test' }),
      approve: (chatId, approvalId, optionId) => {
        approvals.push({ chatId, approvalId, ...(optionId === undefined ? {} : { optionId }) })
        return take(approvalId)
      },
      answerDecision: (chatId, decisionId, content) => {
        decisions.push({ chatId, decisionId, ...(content === undefined ? {} : { content }) })
        return take(decisionId)
      }
    }
  }
}

/** The next frame, asserted to be an *answer* verdict, so a prompt verdict cannot pass for one. */
async function answerVerdict(socket: ChatSocket): Promise<{ requestId: string; ok: boolean; message?: string }> {
  const message = await socket.next()
  assert.equal(message.type, 'answer_result')
  return message as { requestId: string; ok: boolean; message?: string }
}

describe('answering a pending request over a chat socket', () => {
  test('a tool permission answer reaches the session with the option the phone tapped', async () => {
    const sessions = answeringSessions(['approval-1'])
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(
      JSON.stringify({ type: 'approval', requestId: 'r1', approvalId: 'approval-1', optionId: 'allow' })
    )
    assert.deepEqual(await answerVerdict(socket), { type: 'answer_result', requestId: 'r1', ok: true })
    assert.deepEqual(sessions.approvals, [{ chatId: 'chat-1', approvalId: 'approval-1', optionId: 'allow' }])
    socket.close()
  })

  test('an answer with no option is a cancellation, not a malformed frame', async () => {
    const sessions = answeringSessions(['approval-1'])
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'approval', requestId: 'r1', approvalId: 'approval-1' }))
    assert.equal((await answerVerdict(socket)).ok, true)
    assert.deepEqual(sessions.approvals, [{ chatId: 'chat-1', approvalId: 'approval-1' }])
    socket.close()
  })

  test('losing the race to the desktop is reported, and the resolution still arrives as an event', async () => {
    const sessions = answeringSessions(['approval-1'])
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    // The desktop answered first: the request id is no longer pending by the time this lands.
    sessions.operations.approve('chat-1', 'approval-1', 'allow')
    await socket.send(
      JSON.stringify({ type: 'approval', requestId: 'r1', approvalId: 'approval-1', optionId: 'reject' })
    )
    const refused = await answerVerdict(socket)
    assert.equal(refused.ok, false)
    assert.match(refused.message ?? '', /already answered/)

    // The card retires from the session's own event, the same one the winner sees.
    chats.publish('chat-1', { type: 'approval_resolved', approvalId: 'approval-1' })
    assert.deepEqual(await socket.next(), {
      type: 'event',
      event: { type: 'approval_resolved', approvalId: 'approval-1' }
    })
    socket.close()
  })

  test('a structured answer travels verbatim, and an omitted content is a skip', async () => {
    const sessions = answeringSessions(['decision-1', 'decision-2', 'decision-3'])
    const { socket } = await joinedChat({ sessions: sessions.operations })

    const content = { scope: 'Read-only', tags: ['a', 'b'], retries: 3, verbose: true }
    await socket.send(JSON.stringify({ type: 'decision', requestId: 'r1', decisionId: 'decision-1', content }))
    assert.equal((await answerVerdict(socket)).ok, true)

    await socket.send(JSON.stringify({ type: 'decision', requestId: 'r2', decisionId: 'decision-2' }))
    assert.equal((await answerVerdict(socket)).ok, true)

    // An accept with no fields is a valid answer to a set with nothing required, and it says
    // something different from the skip above: accepted, rather than cancelled.
    await socket.send(JSON.stringify({ type: 'decision', requestId: 'r3', decisionId: 'decision-3', content: {} }))
    assert.equal((await answerVerdict(socket)).ok, true)

    assert.deepEqual(sessions.decisions, [
      { chatId: 'chat-1', decisionId: 'decision-1', content },
      { chatId: 'chat-1', decisionId: 'decision-2' },
      { chatId: 'chat-1', decisionId: 'decision-3', content: {} }
    ])
    socket.close()
  })

  test('an answer value the elicitation contract has no shape for never reaches the session', async () => {
    const sessions = answeringSessions(['decision-1'])
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    for (const content of [{ scope: { nested: true } }, { scope: [1, 2] }, { scope: null }]) {
      await socket.send(JSON.stringify({ type: 'decision', requestId: 'r1', decisionId: 'decision-1', content }))
    }
    // Unparsable frames get no verdict (there is no request the host can trust it read), so the
    // proof they were dropped is that the socket still works and nothing was answered.
    chats.publish('chat-1', assistantChunk('a1', 'still here'))
    assert.equal((await socket.next()).type, 'event')
    assert.deepEqual(sessions.decisions, [])
    socket.close()
  })

  test('an oversized structured answer is refused in the words the phone would use', async () => {
    const sessions = answeringSessions(['decision-1'])
    const { socket } = await joinedChat({ sessions: sessions.operations })

    const oversized = { note: 'x'.repeat(REMOTE_CHAT_ANSWER_VALUE_LIMIT + 1) }
    await socket.send(
      JSON.stringify({ type: 'decision', requestId: 'r2', decisionId: 'decision-1', content: oversized })
    )
    assert.match((await answerVerdict(socket)).message ?? '', /at most/)

    assert.deepEqual(sessions.decisions, [])
    socket.close()
  })

  test('a read-only host answers the card instead of leaving it pending forever', async () => {
    const { socket } = await joinedChat({})
    await socket.send(
      JSON.stringify({ type: 'approval', requestId: 'r1', approvalId: 'approval-1', optionId: 'allow' })
    )
    const refused = await answerVerdict(socket)
    assert.equal(refused.ok, false)
    assert.match(refused.message ?? '', /not accepting/)
    socket.close()
  })

  test('a chat the desktop has since unlisted is not an answer target either', async () => {
    const sessions = answeringSessions(['approval-1'])
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats, sessions: sessions.operations })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(
      JSON.stringify({ type: 'approval', requestId: 'r1', approvalId: 'approval-1', optionId: 'allow' })
    )
    assert.match((await answerVerdict(socket)).message ?? '', /no longer open/)
    assert.deepEqual(sessions.approvals, [])
    socket.close()
  })
})

/**
 * Reporting a read. The only client frame with no verdict, so what the tests have to pin down is
 * that the silence is *deliberate*: the read reaches the canvas seam, the socket stays usable for
 * the frames that do get answered, and neither an unlisted chat nor a host with no canvas attached
 * turns it into an error the phone would have to make sense of.
 */
describe('reporting a chat as read over a chat socket', () => {
  /** A prompt sent after the read, whose verdict proves the socket carried no frame in between. */
  const proveNothingCameBack = async (socket: ChatSocket): Promise<{ ok: boolean; message?: string }> => {
    await socket.send(JSON.stringify({ type: 'prompt', requestId: 'after-read', text: 'still here' }))
    const answer = await verdict(socket)
    assert.equal(answer.requestId, 'after-read')
    return answer
  }

  test('the read reaches the canvas and the socket answers nothing', async () => {
    const reads: string[] = []
    const sessions = recordingSessions(() => ({ ok: true }))
    const { socket } = await joinedChat({ sessions: sessions.operations, read: (chatId) => reads.push(chatId) })

    await socket.send(JSON.stringify({ type: 'read' }))
    assert.equal((await proveNothingCameBack(socket)).ok, true)
    assert.deepEqual(reads, ['chat-1'])
    socket.close()
  })

  test('a chat the desktop has unlisted is not a read target either', async () => {
    const reads: string[] = []
    const sessions = recordingSessions(() => ({ ok: true }))
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats, sessions: sessions.operations, read: (chatId) => reads.push(chatId) })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(JSON.stringify({ type: 'read' }))
    assert.match((await proveNothingCameBack(socket)).message ?? '', /no longer open/)
    assert.deepEqual(reads, [])
    socket.close()
  })

  // A host with no canvas attached has no attention records to clear, and the phone has nothing to
  // do about that: the frame is accepted and dropped rather than refused.
  test('a host with no canvas seam drops it without breaking the socket', async () => {
    const sessions = recordingSessions(() => ({ ok: true }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'read' }))
    assert.equal((await proveNothingCameBack(socket)).ok, true)
    socket.close()
  })
})

/**
 * `POST /api/chats`: the one request that changes the desktop rather than a session.
 *
 * The gates are what matter here. A body is validated before anything is asked of the renderer,
 * the project is checked against the published projection exactly as a chat id is, and the `201`
 * is only ever written for a spawn the desktop said actually came up - because a phone reads that
 * status as permission to navigate.
 */
describe('spawning a chat over HTTP', () => {
  async function spawnHarness(spawn?: RemoteChatSpawn): Promise<Harness> {
    const created = harness(spawn ? { spawn } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    created.server.publishWorkspace(CHAT_PROJECTION)
    return created
  }

  const body = (overrides: Partial<RemoteChatSpawnRequest> = {}): string =>
    JSON.stringify({ projectId: 'toucan', kind: 'claude', ...overrides })

  test('an unpaired caller cannot start a chat', async () => {
    const asked: RemoteChatSpawnRequest[] = []
    const { post } = await spawnHarness(async (request) => {
      asked.push(request)
      return { ok: true, chatId: 'node-1' }
    })

    const response = await post('/api/chats', body(), 'wrong-token')
    assert.equal(response.status, 401)
    // The gate runs before the body is read, so an unauthorized caller cannot reach the desktop.
    assert.deepEqual(asked, [])
  })

  test('a spawn the desktop performed answers with the id it minted', async () => {
    const asked: RemoteChatSpawnRequest[] = []
    const created = await spawnHarness(async (request) => {
      asked.push(request)
      return { ok: true, chatId: 'node-1' }
    })

    const response = await created.post(
      '/api/chats',
      body({ kind: 'codex', input: 'fix it' }),
      created.store.read().token
    )
    assert.equal(response.status, 201)
    assert.deepEqual(JSON.parse(response.body), { chatId: 'node-1' })
    assert.deepEqual(asked, [{ projectId: 'toucan', kind: 'codex', input: 'fix it' }])
  })

  test('an orchestrator spawn reaches the desktop with its role', async () => {
    const asked: RemoteChatSpawnRequest[] = []
    const created = await spawnHarness(async (request) => {
      asked.push(request)
      return { ok: true, chatId: 'node-1' }
    })

    const response = await created.post('/api/chats', body({ role: 'orchestrator' }), created.store.read().token)
    assert.equal(response.status, 201)
    assert.deepEqual(asked, [{ projectId: 'toucan', kind: 'claude', role: 'orchestrator' }])
  })

  test('a desktop that could not do it refuses in its own words', async () => {
    const created = await spawnHarness(async () => ({
      ok: false,
      message: 'Toucan is not open on the desktop, so there is nothing to start the chat in.'
    }))

    const response = await created.post('/api/chats', body(), created.store.read().token)
    assert.equal(response.status, 503)
    // The reason is passed through verbatim: "no window" and "the session died" are different
    // problems, and flattening them would leave the phone with nothing to act on.
    assert.deepEqual(JSON.parse(response.body), {
      error: 'Toucan is not open on the desktop, so there is nothing to start the chat in.'
    })
  })

  test('a host with no spawn seam says so instead of failing obscurely', async () => {
    const created = await spawnHarness()
    const response = await created.post('/api/chats', body(), created.store.read().token)
    assert.equal(response.status, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'This host is not accepting new chats.' })
  })

  test('a project the desktop does not list is not a spawn target', async () => {
    const asked: RemoteChatSpawnRequest[] = []
    const created = await spawnHarness(async (request) => {
      asked.push(request)
      return { ok: true, chatId: 'node-1' }
    })

    const response = await created.post('/api/chats', body({ projectId: 'not-listed' }), created.store.read().token)
    assert.equal(response.status, 400)
    assert.deepEqual(JSON.parse(response.body), { error: 'That project is not open on the desktop.' })
    assert.deepEqual(asked, [])
  })

  test('a malformed body and an unsendable prompt are both refused before the desktop is asked', async () => {
    const asked: RemoteChatSpawnRequest[] = []
    const created = await spawnHarness(async (request) => {
      asked.push(request)
      return { ok: true, chatId: 'node-1' }
    })
    const token = created.store.read().token

    const malformed = await created.post('/api/chats', '{"kind":"claude"}', token)
    assert.equal(malformed.status, 400)
    assert.match((JSON.parse(malformed.body) as { error: string }).error, /not a chat this host knows how to start/)

    const blank = await created.post('/api/chats', body({ input: '   ' }), token)
    assert.equal(blank.status, 400)
    assert.equal(JSON.parse(blank.body).error, 'Type a message first.')

    assert.deepEqual(asked, [])
  })

  test('an oversized body is answered rather than buffered', async () => {
    const created = await spawnHarness(async () => ({ ok: true, chatId: 'node-1' }))
    const response = await created.post(
      '/api/chats',
      body({ input: 'x'.repeat(REMOTE_SPAWN_BODY_LIMIT + 1) }),
      created.store.read().token
    )
    assert.equal(response.status, 413)
    assert.deepEqual(JSON.parse(response.body), { error: 'That request was too large to read.' })
  })

  test('the collection is not readable over HTTP; the projection is where chats are listed', async () => {
    const created = await spawnHarness(async () => ({ ok: true, chatId: 'node-1' }))
    const response = await created.get('/api/chats', created.store.read().token)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
  })
})

/**
 * The cross-origin half of multiple hosts. The phone is served by one host and holds connections to
 * another, so every reply has to be readable from a page the host did not serve - and the reply that
 * matters most is the `401`, because without CORS headers a browser turns it into an opaque network
 * error and the client cannot tell a revoked token from an unreachable PC.
 */
describe('cross-origin requests from a client another host served', () => {
  async function listening(): Promise<Harness> {
    const created = harness()
    await created.server.applySettings({ enabled: true, port: await freePort() })
    return created
  }

  async function options(port: number, path: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://other-host:1789',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type'
      }
    })
  }

  test('a preflight is answered without the token it is asking permission to send', async () => {
    const created = await listening()
    // The gate cannot apply here: a browser sends the preflight *without* the Authorization header,
    // so requiring the token would refuse every cross-host request before it was ever attempted.
    for (const path of ['/api/workspace', '/api/pairing', '/api/chats']) {
      const response = await options(created.port(), path)
      assert.equal(response.status, 204, path)
      assert.equal(response.headers.get('access-control-allow-origin'), '*')
      assert.match(response.headers.get('access-control-allow-headers') ?? '', /authorization/)
      assert.match(response.headers.get('access-control-allow-methods') ?? '', /POST/)
    }
  })

  test('an authorized reply is readable cross-origin, and grants no ambient authority', async () => {
    const created = await listening()
    created.server.publishWorkspace({ projects: [], chats: [] })
    const response = await created.get('/api/workspace', created.store.read().token)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
    // `*` is only safe because there is nothing ambient to send: no cookies, no session, so a
    // hostile page reaching a tailnet host has no way to be authorized. Allowing credentials
    // alongside `*` would be exactly the mistake this asserts against.
    assert.equal(response.headers.get('access-control-allow-credentials'), null)
  })

  test('a refusal is readable too, so a revoked token does not present itself as an outage', async () => {
    const created = await listening()
    const response = await created.get('/api/workspace', 'not-the-token')
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
  })

  test('the client bundle is served without them: a navigation has no use for CORS', async () => {
    const created = harness({ clientFiles: { 'index.html': '<!doctype html>' } })
    await created.server.applySettings({ enabled: true, port: await freePort() })
    const response = await created.get('/')
    assert.equal(response.status, 200)
    // Scoped to the API and its preflights, which is the spec's "authorized bearer requests" read
    // literally: nothing else on this host is meant to be read cross-origin by script.
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  })

  test('a preflight is not a way past the method rules of the request that follows', async () => {
    const created = await listening()
    // Answering the preflight says what the host permits, not that a `PUT` will be served.
    const response = await fetch(`http://127.0.0.1:${created.port()}/api/workspace`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${created.store.read().token}` }
    })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, HEAD')
  })
})

/**
 * Dictation from a phone that cannot recognize speech itself: raw PCM in, text out. The gates are
 * ordered so the model is only ever handed audio the contract vouched for - the pairing token first,
 * then the declared media type, then the byte bound as the body arrives, then its shape - and what
 * the desktop could not do comes back in its own words rather than as a generic failure.
 */
describe('transcribing a recording over HTTP', () => {
  type Transcriber = (audio: Float32Array) => Promise<RemoteTranscriptionResult>

  async function voiceHarness(transcribe?: Transcriber): Promise<Harness & { postBytes: PostBytes }> {
    const created = harness(transcribe ? { transcriber: { transcribe } } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    return { ...created, postBytes: postBytesTo(created) }
  }

  type PostBytes = (
    body: Uint8Array<ArrayBuffer>,
    token: string | null,
    contentType?: string
  ) => Promise<{ status: number; body: string }>

  function postBytesTo(created: Harness): PostBytes {
    return async (body, token, contentType = REMOTE_VOICE_CONTENT_TYPE) => {
      const response = await fetch(`http://127.0.0.1:${created.port()}/api/transcribe`, {
        method: 'POST',
        headers: { 'content-type': contentType, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body
      })
      return { status: response.status, body: await response.text() }
    }
  }

  const speech = encodePcm16(new Float32Array(16_000).fill(0.2))

  test('an unpaired caller gets nothing transcribed', async () => {
    let asked = 0
    const { postBytes } = await voiceHarness(async () => {
      asked += 1
      return { ok: true, text: 'hi' }
    })
    const response = await postBytes(speech, 'wrong-token')
    assert.equal(response.status, 401)
    assert.equal(asked, 0)
  })

  test('a recording is decoded to samples and answered with the text', async () => {
    const heard: Float32Array[] = []
    const created = await voiceHarness(async (audio) => {
      heard.push(audio)
      return { ok: true, text: 'fix the parser' }
    })
    const response = await created.postBytes(speech, created.store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { text: 'fix the parser' })
    assert.equal(heard.length, 1)
    assert.equal(heard[0].length, 16_000)
    assert.ok(Math.abs(heard[0][100] - 0.2) < 0.001)
  })

  test('a host without a transcriber says so', async () => {
    const created = await voiceHarness()
    const response = await created.postBytes(speech, created.store.read().token)
    assert.equal(response.status, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'This host does not transcribe dictation.' })
  })

  test('anything but 16 kHz PCM is refused before it is read', async () => {
    let asked = 0
    const created = await voiceHarness(async () => {
      asked += 1
      return { ok: true, text: 'hi' }
    })
    const response = await created.postBytes(speech, created.store.read().token, 'audio/webm')
    assert.equal(response.status, 415)
    assert.match((JSON.parse(response.body) as { error: string }).error, /audio\/L16/)
    assert.equal(asked, 0)
  })

  test('an empty recording and a half-sample one are malformed, not silence', async () => {
    const created = await voiceHarness(async () => ({ ok: true, text: '' }))
    const token = created.store.read().token
    assert.equal((await created.postBytes(new Uint8Array(0), token)).status, 400)
    assert.equal((await created.postBytes(new Uint8Array(3), token)).status, 400)
  })

  test('a recording past the bound is cut off at 413 while it is still arriving', async () => {
    let asked = 0
    const created = await voiceHarness(async () => {
      asked += 1
      return { ok: true, text: 'hi' }
    })
    const response = await created.postBytes(new Uint8Array(REMOTE_VOICE_BODY_LIMIT + 2), created.store.read().token)
    assert.equal(response.status, 413)
    assert.equal(asked, 0)
  })

  test('what the desktop could not transcribe is refused in its own words', async () => {
    const created = await voiceHarness(async () => ({
      ok: false,
      message: 'The desktop has no prepared speech model.'
    }))
    const response = await created.postBytes(speech, created.store.read().token)
    assert.equal(response.status, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'The desktop has no prepared speech model.' })
  })
})

/**
 * Choosing a model from the phone. This is the one driving frame whose *effect* is not reported on
 * its own channel: the verdict says whether the change was accepted, and the change itself reaches
 * every client as the session's own `models` event - which is what keeps the phone's picker and
 * the desktop's reading one selection rather than two copies.
 */

interface RecordedModelChange {
  chatId: string
  modelId: string
}

function modelSessions(outcome: (change: RecordedModelChange) => { ok: boolean; message?: string }): {
  operations: RemoteChatSessionOperations
  changes: RecordedModelChange[]
} {
  const changes: RecordedModelChange[] = []
  return {
    changes,
    operations: {
      prompt: () => ({ ok: false, message: 'not under test' }),
      approve: () => ({ ok: false, message: 'not under test' }),
      answerDecision: () => ({ ok: false, message: 'not under test' }),
      setModel: (chatId, modelId) => {
        const recorded = { chatId, modelId }
        changes.push(recorded)
        return outcome(recorded)
      }
    }
  }
}

/** The next frame, asserted to be a *model* verdict, so a prompt verdict cannot pass for one. */
async function modelVerdict(socket: ChatSocket): Promise<{ requestId: string; ok: boolean; message?: string }> {
  const message = await socket.next()
  assert.equal(message.type, 'model_result')
  return message as { requestId: string; ok: boolean; message?: string }
}

describe('choosing a model over a chat socket', () => {
  test('a model change reaches the session and is answered on its own channel', async () => {
    const sessions = modelSessions(() => ({ ok: true }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId: 'opus' }))
    assert.deepEqual(await modelVerdict(socket), { type: 'model_result', requestId: 'r1', ok: true })
    assert.deepEqual(sessions.changes, [{ chatId: 'chat-1', modelId: 'opus' }])
    socket.close()
  })

  test('the new selection arrives as the session\u2019s own models event, not in the verdict', async () => {
    const sessions = modelSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId: 'opus' }))
    assert.equal((await modelVerdict(socket)).ok, true)

    const models = { currentModelId: 'opus', availableModels: [{ id: 'opus', name: 'Opus' }] }
    chats.publish('chat-1', { type: 'models', models })
    assert.deepEqual(await socket.next(), { type: 'event', event: { type: 'models', models } })
    socket.close()
  })

  test('the session manager\u2019s own refusal is passed through verbatim', async () => {
    const sessions = modelSessions(() => ({ ok: false, message: 'This agent does not expose model selection.' }))
    const { socket } = await joinedChat({ sessions: sessions.operations })

    await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId: 'opus' }))
    assert.deepEqual(await modelVerdict(socket), {
      type: 'model_result',
      requestId: 'r1',
      ok: false,
      message: 'This agent does not expose model selection.'
    })
    socket.close()
  })

  test('a read-only host answers the pick instead of leaving the picker waiting', async () => {
    const { socket } = await joinedChat({})
    await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId: 'opus' }))
    const refused = await modelVerdict(socket)
    assert.equal(refused.ok, false)
    assert.match(refused.message ?? '', /not accepting/)
    socket.close()
  })

  test('a chat the desktop has since unlisted is not a model target either', async () => {
    const sessions = modelSessions(() => ({ ok: true }))
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats, sessions: sessions.operations })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId: 'opus' }))
    assert.match((await modelVerdict(socket)).message ?? '', /no longer open/)
    assert.deepEqual(sessions.changes, [])
    socket.close()
  })

  test('a model id the frame contract refuses never reaches the session', async () => {
    const sessions = modelSessions(() => ({ ok: true }))
    const { chats, socket } = await joinedChat({ sessions: sessions.operations })

    for (const modelId of [42, '', 'x'.repeat(REMOTE_CHAT_MODEL_ID_LIMIT + 1)]) {
      await socket.send(JSON.stringify({ type: 'set_model', requestId: 'r1', modelId }))
    }
    // Unparsable frames get no verdict at all, so the proof they were dropped is that the socket
    // still works and nothing was changed.
    chats.publish('chat-1', assistantChunk('a1', 'still here'))
    assert.equal((await socket.next()).type, 'event')
    assert.deepEqual(sessions.changes, [])
    socket.close()
  })
})

/**
 * Choosing a model for a chat that does not exist yet.
 *
 * The catalogue is the host's answer to a question with no live one - a model list is advertised by
 * a running session, so before a spawn there is only what the desktop last saw. Two rules keep that
 * honest: an empty catalogue is an ordinary answer (a desktop that has never run that agent knows
 * nothing), and a named model is checked against the same catalogue the client picked it from,
 * exactly as a project is checked against the projection it was listed in.
 */

const CATALOGUE = {
  claude: [
    { id: 'sonnet', name: 'Sonnet' },
    { id: 'opus', name: 'Opus' }
  ],
  codex: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }]
}

describe('the model catalogue route', () => {
  test('needs the token and reports what the providers were last seen to offer', async () => {
    const { server, store, get } = harness({ models: () => CATALOGUE })
    await server.applySettings({ enabled: true, port: await freePort() })

    assert.equal((await get('/api/models')).status, 401)
    const authorized = await get('/api/models', store.read().token)
    assert.equal(authorized.status, 200)
    assert.deepEqual(JSON.parse(authorized.body), CATALOGUE)
  })

  test('a host that has seen nothing answers an empty catalogue, not an error', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await get('/api/models', store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), {})
  })

  test('it is a read, so anything but GET is refused with what it does accept', async () => {
    const { server, store, post } = harness({ models: () => CATALOGUE })
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await post('/api/models', '{}', store.read().token)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, HEAD')
  })
})

const USAGE: ProviderUsageReport = {
  claude: {
    status: { fiveHour: { usedPercent: 42, resetsAt: 1_700_000_000_000 }, weekly: { usedPercent: 91 } },
    readAt: 1_699_999_000_000,
    stale: false
  }
}

/**
 * `GET /api/usage`. Waiting out a plan limit happens away from the desk, so the phone needs the
 * same answer the desktop header shows - and it must not be able to buy that answer with a process
 * spawn on the desktop, which is what makes this read-only and cache-served.
 */
describe('the account usage route', () => {
  test('needs the token and reports each provider reading verbatim', async () => {
    const { server, store, get } = harness({ usage: () => USAGE })
    await server.applySettings({ enabled: true, port: await freePort() })

    assert.equal((await get('/api/usage')).status, 401)
    const authorized = await get('/api/usage', store.read().token)
    assert.equal(authorized.status, 200)
    assert.deepEqual(JSON.parse(authorized.body), USAGE)
  })

  test('a host with no usage reader answers an empty report rather than an error', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await get('/api/usage', store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), {})
  })

  test('a reader that throws costs the reading, not the listener', async () => {
    const { server, store, get } = harness({
      usage: () => {
        throw new Error('the CLI is not installed')
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await get('/api/usage', store.read().token)
    assert.equal(response.status, 200)
    // Empty rather than a 500: "this desktop cannot read its plan usage" is a state every client
    // already renders, and it is not worth presenting to a phone as the host being broken.
    assert.deepEqual(JSON.parse(response.body), {})
    assert.equal((await get('/api/pairing', store.read().token)).status, 204)
  })

  test('it is a read, so anything but GET is refused with what it does accept', async () => {
    const { server, store, post } = harness({ usage: () => USAGE })
    await server.applySettings({ enabled: true, port: await freePort() })
    const response = await post('/api/usage', '{}', store.read().token)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, HEAD')
  })

  test('the reading is taken per request, so a phone sees what the desktop has since learnt', async () => {
    let report: ProviderUsageReport = {}
    const { server, store, get } = harness({ usage: () => report })
    await server.applySettings({ enabled: true, port: await freePort() })

    assert.deepEqual(JSON.parse((await get('/api/usage', store.read().token)).body), {})
    report = USAGE
    assert.deepEqual(JSON.parse((await get('/api/usage', store.read().token)).body), USAGE)
  })
})

describe('spawning a chat on a chosen model', () => {
  test('a model the catalogue lists reaches the canvas with the spawn', async () => {
    const spawned: RemoteChatSpawnRequest[] = []
    const { server, store, post } = harness({
      models: () => CATALOGUE,
      spawn: async (request) => {
        spawned.push(request)
        return { ok: true, chatId: 'chat-9' }
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const response = await post(
      '/api/chats',
      JSON.stringify({ projectId: 'toucan', kind: 'claude', modelId: 'opus' }),
      store.read().token
    )
    assert.equal(response.status, 201)
    assert.deepEqual(spawned, [{ projectId: 'toucan', kind: 'claude', modelId: 'opus' }])
  })

  test('naming no model is the normal case and still spawns', async () => {
    const spawned: RemoteChatSpawnRequest[] = []
    const { server, store, post } = harness({
      models: () => CATALOGUE,
      spawn: async (request) => {
        spawned.push(request)
        return { ok: true, chatId: 'chat-9' }
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const response = await post(
      '/api/chats',
      JSON.stringify({ projectId: 'toucan', kind: 'claude' }),
      store.read().token
    )
    assert.equal(response.status, 201)
    assert.equal(spawned[0]?.modelId, undefined)
  })

  test('a model this desktop has never seen that agent offer never reaches the canvas', async () => {
    const spawned: RemoteChatSpawnRequest[] = []
    const { server, store, post } = harness({
      models: () => CATALOGUE,
      spawn: async (request) => {
        spawned.push(request)
        return { ok: true, chatId: 'chat-9' }
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    // Invented outright, and - the case that actually happens - the *other* provider's model,
    // since the two share no ids.
    for (const modelId of ['gpt-4', 'gpt-5-codex']) {
      const response = await post(
        '/api/chats',
        JSON.stringify({ projectId: 'toucan', kind: 'claude', modelId }),
        store.read().token
      )
      assert.equal(response.status, 400)
      assert.match((JSON.parse(response.body) as { error: string }).error, /has seen that agent offer/)
    }
    assert.deepEqual(spawned, [])
  })

  test('an empty model id is a malformed body rather than "no preference"', async () => {
    const { server, store, post } = harness({
      models: () => CATALOGUE,
      spawn: async () => ({ ok: true, chatId: 'chat-9' })
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const response = await post(
      '/api/chats',
      JSON.stringify({ projectId: 'toucan', kind: 'claude', modelId: '' }),
      store.read().token
    )
    assert.equal(response.status, 400)
  })
})

describe('wire compression', () => {
  const BIG_SHELL = `<!doctype html><title>t</title>${'<p>hello toucan</p>'.repeat(200)}`

  function raw(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${path}`, { method, headers })
  }

  /** Asks for brotli or gzip, as a phone does; `fetch` inflates the reply, so `content-length` is the wire size. */
  async function wire(port: number, path: string, headers: Record<string, string>): Promise<Response> {
    return raw(port, path, { 'accept-encoding': 'br, gzip', ...headers })
  }

  test('a static file is brotli-encoded for a client that accepts it, with a true content-length', async () => {
    const { server, port } = harness({ clientFiles: { 'index.html': BIG_SHELL } })
    await server.applySettings({ enabled: true, port: await freePort() })

    const response = await wire(port(), '/index.html', {})
    assert.equal(response.headers.get('content-encoding'), 'br')
    assert.equal(response.headers.get('vary'), 'accept-encoding')
    assert.ok(Number(response.headers.get('content-length')) < Buffer.byteLength(BIG_SHELL) / 4)
    assert.equal(await response.text(), BIG_SHELL, 'the client still receives the original bytes')
    assert.ok(response.headers.get('content-security-policy'), 'security headers are untouched')
  })

  test('gzip is used when brotli is not offered, and identity when nothing is', async () => {
    const { server, port } = harness({ clientFiles: { 'index.html': BIG_SHELL } })
    await server.applySettings({ enabled: true, port: await freePort() })

    const gzip = await raw(port(), '/index.html', { 'accept-encoding': 'gzip' })
    assert.equal(gzip.headers.get('content-encoding'), 'gzip')
    assert.equal(await gzip.text(), BIG_SHELL)

    const refused = await raw(port(), '/index.html', { 'accept-encoding': 'br;q=0, gzip;q=0' })
    assert.equal(refused.headers.get('content-encoding'), null)
    assert.equal(refused.headers.get('vary'), 'accept-encoding')
    assert.equal(Number(refused.headers.get('content-length')), Buffer.byteLength(BIG_SHELL))
  })

  test('a small file is sent as it is', async () => {
    const { server, port } = harness({ clientFiles: { 'index.html': 'shell' } })
    await server.applySettings({ enabled: true, port: await freePort() })

    const response = await wire(port(), '/index.html', {})
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal(await response.text(), 'shell')
  })

  test('a HEAD reply is never encoded and keeps the identity length', async () => {
    const { server, port } = harness({ clientFiles: { 'index.html': BIG_SHELL } })
    await server.applySettings({ enabled: true, port: await freePort() })

    const response = await raw(port(), '/index.html', { 'accept-encoding': 'br, gzip' }, 'HEAD')
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(BIG_SHELL))
  })

  test('a large API reply is compressed, keeps its CORS headers, and 204s are left alone', async () => {
    const { server, store, port } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace({
      ...CHAT_PROJECTION,
      projects: Array.from({ length: 80 }, (_, index) => ({
        ...CHAT_PROJECTION.projects[0]!,
        id: `project-${index}`,
        name: `Project number ${index}`
      }))
    })
    const auth = { authorization: `Bearer ${store.read().token}` }

    const plain = await raw(port(), '/api/workspace', auth)
    const identity = await plain.text()
    const compressed = await wire(port(), '/api/workspace', auth)
    assert.equal(compressed.headers.get('content-encoding'), 'br')
    assert.equal(compressed.headers.get('vary'), 'accept-encoding')
    assert.ok(compressed.headers.get('access-control-allow-origin'), 'CORS is unchanged')
    assert.equal(compressed.headers.get('cache-control'), 'no-store')
    assert.ok(Number(compressed.headers.get('content-length')) < identity.length / 3)
    assert.equal(await compressed.text(), identity)

    const preflight = await raw(port(), '/api/workspace', { 'accept-encoding': 'br', origin: 'http://x' }, 'OPTIONS')
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('content-encoding'), null)
  })

  test('the chat socket negotiates permessage-deflate and still enforces the inbound limit', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = new WebSocket(
      `ws://127.0.0.1:${server.state().boundPort}/api/chats/chat-1`,
      [REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol(store.read().token)],
      { perMessageDeflate: true }
    )
    socket.on('error', () => {
      /* the oversized frame below closes the socket */
    })
    await new Promise((resolve) => socket.on('open', resolve))
    assert.ok(socket.extensions.includes('permessage-deflate'))

    const closed = new Promise<number>((resolve) => socket.on('close', (code: number) => resolve(code)))
    // Compresses to almost nothing, so only a limit applied to the inflated size can refuse it.
    socket.send(JSON.stringify({ type: 'prompt', requestId: 'r', text: 'a'.repeat(5_000_000) }))
    assert.equal(await closed, 1009)
  })
})

/**
 * What the phone is sent of a tool call, and how it gets the rest. A transcript's weight is its tool
 * bodies, so every frame that carries an activity - the snapshot, a resync, a tail event - is slim,
 * and the body travels only in the verdict on an `activity` request. The broker, which the desktop
 * reads, is never touched.
 */

const EDIT_ACTIVITY = {
  id: 'call-1',
  title: 'Edit src/app.ts',
  kind: 'edit',
  status: 'completed' as const,
  diffs: [{ path: 'src/app.ts', oldText: 'a'.repeat(4_000), newText: 'b'.repeat(4_000) }],
  rawInput: { new_string: 'b'.repeat(4_000) }
}

async function activityVerdict(
  socket: ChatSocket
): Promise<Extract<RemoteChatServerMessage, { type: 'activity_result' }>> {
  const message = await socket.next()
  assert.equal(message.type, 'activity_result')
  return message as Extract<RemoteChatServerMessage, { type: 'activity_result' }>
}

describe('slim tool activity on a chat socket', () => {
  test('the snapshot carries each call’s metadata and preview, not its body', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    chats.publish('chat-1', { type: 'activity', activity: EDIT_ACTIVITY })

    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    const first = await socket.next()
    assert.equal(first.type, 'snapshot')
    const activity = (first as { state: AgentTranscriptState }).state.activities['call-1']!
    assert.equal(activity.title, 'Edit src/app.ts')
    assert.equal(activity.status, 'completed')
    assert.equal(activity.preview, `${'b'.repeat(159)}…`)
    assert.equal('diffs' in activity, false)
    assert.equal('rawInput' in activity, false)
    // What the desktop reads is the broker's own copy, still whole.
    assert.equal(chats.snapshot('chat-1')?.activities['call-1']?.diffs?.[0]?.newText.length, 4_000)
    socket.close()
  })

  test('tail events and a resync are slim too, so no path sends a body by omission', async () => {
    const { chats, socket } = await joinedChat({})

    chats.publish('chat-1', { type: 'activity', activity: EDIT_ACTIVITY })
    const tail = await socket.next()
    assert.equal(tail.type, 'event')
    const event = (tail as { event: AgentEvent }).event
    assert.equal(event.type === 'activity' && 'diffs' in event.activity, false)
    assert.equal(event.type === 'activity' && event.activity.title, 'Edit src/app.ts')

    chats.applyCreateResult('chat-1', { ok: true, status: 'ready', sessionId: 's-1' })
    const resynced = await socket.next()
    assert.equal(resynced.type, 'snapshot')
    assert.equal('diffs' in (resynced as { state: AgentTranscriptState }).state.activities['call-1']!, false)
    socket.close()
  })

  test('a pending approval reaches the phone without the body of the call it asks about', async () => {
    const { chats, socket } = await joinedChat({})
    chats.publish('chat-1', {
      type: 'approval',
      approvalId: 'ap-1',
      title: 'Allow edit?',
      options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
      activity: EDIT_ACTIVITY
    })
    const message = await socket.next()
    const event = (message as { event: AgentEvent }).event
    assert.equal(event.type, 'approval')
    if (event.type === 'approval') {
      assert.equal(event.options[0]?.id, 'allow')
      assert.equal(event.activity?.title, 'Edit src/app.ts')
      assert.equal(event.activity && 'diffs' in event.activity, false)
    }
    socket.close()
  })

  test('an activity request is answered with the whole call as the host holds it', async () => {
    const { chats, socket } = await joinedChat({})
    chats.publish('chat-1', { type: 'activity', activity: { id: 'sh-1', kind: 'execute', terminalChunk: 'first\n' } })
    chats.publish('chat-1', { type: 'activity', activity: { id: 'sh-1', terminalChunk: 'second\n' } })
    await socket.next()
    await socket.next()

    await socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId: 'sh-1' }))
    const verdict = await activityVerdict(socket)
    assert.equal(verdict.requestId, 'r1')
    assert.equal(verdict.ok, true)
    // The merged output, not the last patch: the broker's copy is the one every client's slim view
    // was cut from.
    assert.equal(verdict.activity?.terminalOutput, 'first\nsecond\n')
    socket.close()
  })

  test('a call the transcript does not hold is refused in words, not left unanswered', async () => {
    const { socket } = await joinedChat({})
    await socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId: 'never-ran' }))
    const verdict = await activityVerdict(socket)
    assert.equal(verdict.ok, false)
    assert.equal(verdict.requestId, 'r1')
    assert.match(verdict.message ?? '', /no longer in the transcript/)
    assert.equal('activity' in verdict, false)
    socket.close()
  })

  test('a chat the desktop has since unlisted gives no body either', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    chats.publish('chat-1', { type: 'activity', activity: EDIT_ACTIVITY })
    const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
    assert.equal((await socket.next()).type, 'snapshot')

    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId: 'call-1' }))
    const verdict = await activityVerdict(socket)
    assert.equal(verdict.ok, false)
    assert.match(verdict.message ?? '', /no longer open/)
    assert.equal('activity' in verdict, false)
    socket.close()
  })

  test('reading a body drives nothing, so a read-only host still answers it', async () => {
    // No `sessions` seam at all: every driving frame is refused here, and this one is not driving.
    const { chats, socket } = await joinedChat({})
    chats.publish('chat-1', { type: 'activity', activity: EDIT_ACTIVITY })
    await socket.next()

    await socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId: 'call-1' }))
    assert.equal((await activityVerdict(socket)).ok, true)
    socket.close()
  })

  test('an activity id the frame contract refuses never gets a body', async () => {
    const { chats, socket } = await joinedChat({})
    chats.publish('chat-1', { type: 'activity', activity: EDIT_ACTIVITY })
    await socket.next()

    for (const activityId of [42, '', 'x'.repeat(REMOTE_CHAT_ACTIVITY_ID_LIMIT + 1)]) {
      await socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId }))
    }
    // Unparsable frames get no verdict, so the proof they were dropped is that the next frame the
    // socket delivers is the event published after them rather than a body.
    chats.publish('chat-1', assistantChunk('a1', 'still here'))
    assert.equal((await socket.next()).type, 'event')
    socket.close()
  })

  test('slimming and permessage-deflate compose: a compressed socket still gets the slim snapshot and a body on request', async () => {
    const chats = createAgentEventBroker()
    const { server, store } = harness({ chats })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    for (let index = 0; index < 20; index += 1) {
      chats.publish('chat-1', { type: 'activity', activity: { ...EDIT_ACTIVITY, id: `call-${index}` } })
    }

    const socket = new WebSocket(
      `ws://127.0.0.1:${server.state().boundPort}/api/chats/chat-1`,
      [REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol(store.read().token)],
      { perMessageDeflate: true }
    )
    const frames: RemoteChatServerMessage[] = []
    const waiting: ((message: RemoteChatServerMessage) => void)[] = []
    socket.on('message', (data: Buffer) => {
      if (parseRemotePong(data.toString('utf8'))) return
      const message = parseRemoteChatServerMessage(data.toString('utf8'))
      assert.ok(message)
      const waiter = waiting.shift()
      if (waiter) waiter(message)
      else frames.push(message)
    })
    const next = (): Promise<RemoteChatServerMessage> =>
      new Promise((resolve) => {
        const queued = frames.shift()
        if (queued) resolve(queued)
        else waiting.push(resolve)
      })
    await new Promise((resolve) => socket.on('open', resolve))
    assert.ok(socket.extensions.includes('permessage-deflate'))

    const snapshot = await next()
    assert.equal(snapshot.type, 'snapshot')
    const activities = (snapshot as { state: AgentTranscriptState }).state.activities
    assert.equal(Object.keys(activities).length, 20)
    assert.equal('diffs' in activities['call-0']!, false)

    socket.send(JSON.stringify({ type: 'activity', requestId: 'r1', activityId: 'call-7' }))
    const verdict = (await next()) as Extract<RemoteChatServerMessage, { type: 'activity_result' }>
    assert.equal(verdict.type, 'activity_result')
    assert.equal(verdict.ok, true)
    assert.equal(verdict.activity?.diffs?.[0]?.newText.length, 4_000)
    socket.close()
  })
})

/**
 * A long chat on a phone (#54): the join snapshot and every resync are the most recent window of the
 * transcript, and older entries travel only as pages the phone asks for, each with its own verdict.
 */

function publishCalls(chats: AgentEventBroker, count: number): void {
  for (let index = 0; index < count; index += 1) {
    chats.publish('chat-1', { type: 'activity', activity: { ...EDIT_ACTIVITY, id: `call-${index}` } })
  }
}

type Snapshot = Extract<RemoteChatServerMessage, { type: 'snapshot' }>
type HistoryVerdict = Extract<RemoteChatServerMessage, { type: 'history_result' }>

async function joinLongChat(
  count: number
): Promise<{ server: RemoteAccessServer; chats: AgentEventBroker; socket: ChatSocket; first: Snapshot }> {
  const chats = createAgentEventBroker()
  const { server, store } = harness({ chats })
  await server.applySettings({ enabled: true, port: await freePort() })
  server.publishWorkspace(CHAT_PROJECTION)
  publishCalls(chats, count)
  const socket = connectChat(server.state().boundPort!, 'chat-1', { header: store.read().token })
  const first = await socket.next()
  assert.equal(first.type, 'snapshot')
  return { server, chats, socket, first: first as Snapshot }
}

async function historyVerdict(socket: ChatSocket): Promise<HistoryVerdict> {
  const message = await socket.next()
  assert.equal(message.type, 'history_result')
  return message as HistoryVerdict
}

describe('paged transcripts on a chat socket', () => {
  test('the join snapshot is the most recent window and says where it starts', async () => {
    const { chats, socket, first } = await joinLongChat(REMOTE_CHAT_PAGE_ENTRIES * 3 + 5)
    assert.equal(first.start, REMOTE_CHAT_PAGE_ENTRIES * 2)
    assert.equal(first.state.transcript.length, REMOTE_CHAT_PAGE_ENTRIES + 5)
    assert.equal(first.state.activities['call-0'], undefined)
    assert.equal('diffs' in first.state.activities[`call-${REMOTE_CHAT_PAGE_ENTRIES * 3}`]!, false)
    // The desktop's copy is whole.
    assert.equal(chats.snapshot('chat-1')?.transcript.length, REMOTE_CHAT_PAGE_ENTRIES * 3 + 5)
    socket.close()
  })

  test('a resync is the window too', async () => {
    const { chats, socket } = await joinLongChat(REMOTE_CHAT_PAGE_ENTRIES * 2)
    chats.applyCreateResult('chat-1', { ok: true, status: 'ready', sessionId: 's-1' })
    const resynced = (await socket.next()) as Snapshot
    assert.equal(resynced.type, 'snapshot')
    assert.equal(resynced.start, REMOTE_CHAT_PAGE_ENTRIES)
    assert.equal(resynced.state.transcript.length, REMOTE_CHAT_PAGE_ENTRIES)
    socket.close()
  })

  test('a history request is answered with the slim page right before the entry it names', async () => {
    const { socket, first } = await joinLongChat(REMOTE_CHAT_PAGE_ENTRIES * 3)
    const before = agentTranscriptEntryKey(first.state.transcript[0]!)
    await socket.send(JSON.stringify({ type: 'history', requestId: 'h1', before }))
    const verdict = await historyVerdict(socket)
    assert.equal(verdict.requestId, 'h1')
    assert.equal(verdict.ok, true)
    assert.equal(verdict.page?.start, REMOTE_CHAT_PAGE_ENTRIES)
    assert.equal(verdict.page?.entries.length, REMOTE_CHAT_PAGE_ENTRIES)
    assert.deepEqual(verdict.page?.entries.at(-1), { type: 'activity', id: `call-${REMOTE_CHAT_PAGE_ENTRIES * 2 - 1}` })
    const activity = verdict.page?.activities[`call-${REMOTE_CHAT_PAGE_ENTRIES}`]
    assert.equal(activity?.title, 'Edit src/app.ts')
    assert.equal(activity && 'diffs' in activity, false)
    socket.close()
  })

  test('an entry the transcript does not hold is refused in words', async () => {
    const { socket } = await joinedChat({})
    await socket.send(JSON.stringify({ type: 'history', requestId: 'h1', before: 'activity:never-ran' }))
    const verdict = await historyVerdict(socket)
    assert.equal(verdict.ok, false)
    assert.match(verdict.message ?? '', /no longer/)
    assert.equal('page' in verdict, false)
    socket.close()
  })

  test('a chat the desktop has since unlisted gives no page either, and a read-only host still answers', async () => {
    const { server, socket, first } = await joinLongChat(REMOTE_CHAT_PAGE_ENTRIES * 2)
    const before = agentTranscriptEntryKey(first.state.transcript[0]!)
    // No `sessions` seam: reading history drives nothing.
    await socket.send(JSON.stringify({ type: 'history', requestId: 'h1', before }))
    assert.equal((await historyVerdict(socket)).ok, true)

    server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
    await socket.send(JSON.stringify({ type: 'history', requestId: 'h2', before }))
    const verdict = await historyVerdict(socket)
    assert.equal(verdict.ok, false)
    assert.match(verdict.message ?? '', /no longer open/)
    socket.close()
  })

  test('an anchor the frame contract refuses gets no page', async () => {
    const { chats, socket } = await joinedChat({})
    for (const before of [42, '', 'x'.repeat(REMOTE_CHAT_HISTORY_KEY_LIMIT + 1)]) {
      await socket.send(JSON.stringify({ type: 'history', requestId: 'h1', before }))
    }
    chats.publish('chat-1', assistantChunk('a1', 'still here'))
    assert.equal((await socket.next()).type, 'event')
    socket.close()
  })
})

/**
 * A tapped image link: the token gates it like every API route, the reader's verdict is written as
 * it stands, and the bytes go out uncompressed, uncached and unsniffable.
 */
describe('serving a linked image over HTTP', () => {
  async function listening(files?: (path: string) => Promise<RemoteFileRead>): Promise<Harness & { asked: string[] }> {
    const asked: string[] = []
    const created = harness(
      files
        ? {
            files: async (path) => {
              asked.push(path)
              return files(path)
            }
          }
        : {}
    )
    await created.server.applySettings({ enabled: true, port: await freePort() })
    return Object.assign(created, { asked })
  }

  test('an unpaired caller is refused before the reader is asked', async () => {
    const created = await listening(async () => ({ ok: true, data: Buffer.from('x'), contentType: 'image/png' }))
    const response = await created.get(remoteFileRequestPath('D:/p/a.png'), 'not-the-token')
    assert.equal(response.status, 401)
    assert.deepEqual(created.asked, [])
  })

  test('a served image carries its type, no-store and nosniff', async () => {
    const created = await listening(async () => ({
      ok: true,
      data: Buffer.alloc(4096, 1),
      contentType: 'image/png'
    }))
    const response = await fetch(`http://127.0.0.1:${created.port()}${remoteFileRequestPath('D:/p/a b.png')}`, {
      headers: { authorization: `Bearer ${created.store.read().token}`, 'accept-encoding': 'br, gzip' }
    })
    assert.equal(response.status, 200)
    assert.deepEqual(created.asked, ['D:/p/a b.png'])
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal((await response.arrayBuffer()).byteLength, 4096)
  })

  test("the reader's refusal is passed on in its own words", async () => {
    const created = await listening(async () => ({ ok: false, status: 403, message: 'outside' }))
    const response = await created.get(remoteFileRequestPath('D:/x.png'), created.store.read().token)
    assert.equal(response.status, 403)
    assert.deepEqual(JSON.parse(response.body), { error: 'outside' })
  })

  test('a host without a reader serves no files', async () => {
    const created = await listening()
    const response = await created.get(remoteFileRequestPath('D:/x.png'), created.store.read().token)
    assert.equal(response.status, 503)
  })
})

/**
 * The orchestrator's Continue (+20) from a phone: the checkpoint is folded into the workspace the
 * phone reads, and the press goes to the same controller operation the desktop button runs.
 */
describe('the spawn checkpoint over HTTP', () => {
  const chat = (id: string, orchestrator: boolean): RemoteWorkspaceProjection['chats'][number] => ({
    id,
    kind: 'claude',
    title: id,
    projectId: 'toucan',
    status: 'idle',
    unread: 0,
    ...(orchestrator ? { orchestrator: true as const } : {})
  })
  const PROJECTION = {
    projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
    chats: [chat('orch-1', true), chat('orch-2', true), chat('chat-1', false)]
  }

  async function checkpointHarness(orchestration?: RemoteOrchestration): Promise<Harness> {
    const created = harness(orchestration ? { orchestration } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    created.server.publishWorkspace(PROJECTION)
    return created
  }

  test('only an orchestrator at its budget carries the checkpoint', async () => {
    const created = await checkpointHarness({
      checkpoint: async (chatId) => (chatId === 'orch-1' ? { used: 20, budget: 20 } : undefined),
      continueSpawns: async () => ({ ok: true })
    })
    const response = await created.get('/api/workspace', created.store.read().token)
    const chats = JSON.parse(response.body).chats as { id: string; spawnCheckpoint?: unknown }[]
    assert.deepEqual(chats.find((c) => c.id === 'orch-1')?.spawnCheckpoint, { used: 20, budget: 20 })
    assert.equal(chats.find((c) => c.id === 'orch-2')?.spawnCheckpoint, undefined)
    assert.equal(chats.find((c) => c.id === 'chat-1')?.spawnCheckpoint, undefined)
  })

  test('a checkpoint read that fails costs that chat its button, not the workspace', async () => {
    const created = await checkpointHarness({
      checkpoint: async () => {
        throw new Error('record unreadable')
      },
      continueSpawns: async () => ({ ok: true })
    })
    const response = await created.get('/api/workspace', created.store.read().token)
    assert.equal(response.status, 200)
    assert.equal(JSON.parse(response.body).chats.length, 3)
  })

  test('pressing Continue reaches the desktop controller for that orchestrator', async () => {
    const continued: string[] = []
    const created = await checkpointHarness({
      checkpoint: async () => undefined,
      continueSpawns: async (chatId) => {
        continued.push(chatId)
        return { ok: true }
      }
    })
    const response = await created.post('/api/chats/orch-1/continue-spawns', '', created.store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(continued, ['orch-1'])
  })

  test('an unpaired caller, an unlisted chat and a non-orchestrator never reach the controller', async () => {
    const continued: string[] = []
    const created = await checkpointHarness({
      checkpoint: async () => undefined,
      continueSpawns: async (chatId) => {
        continued.push(chatId)
        return { ok: true }
      }
    })
    const token = created.store.read().token
    assert.equal((await created.post('/api/chats/orch-1/continue-spawns', '', 'wrong-token')).status, 401)
    assert.equal((await created.post('/api/chats/chat-1/continue-spawns', '', token)).status, 404)
    assert.equal((await created.post('/api/chats/ghost/continue-spawns', '', token)).status, 404)
    assert.deepEqual(continued, [])
  })

  test('a refusal from the controller is passed through, and a host without the seam says so', async () => {
    const refused = await checkpointHarness({
      checkpoint: async () => undefined,
      continueSpawns: async () => ({ ok: false, message: 'That chat is not an orchestrator.' })
    })
    const response = await refused.post('/api/chats/orch-1/continue-spawns', '', refused.store.read().token)
    assert.equal(response.status, 409)
    assert.deepEqual(JSON.parse(response.body), { error: 'That chat is not an orchestrator.' })

    const bare = await checkpointHarness()
    assert.equal((await bare.post('/api/chats/orch-1/continue-spawns', '', bare.store.read().token)).status, 503)
  })
})

/**
 * Pinned open questions on the phone (#2): the open ones are folded into the orchestrator's summary
 * the way the checkpoint is, and resolving one reaches the same controller operation the desktop runs.
 */
describe('pinned open questions over HTTP', () => {
  const chat = (id: string, orchestrator: boolean): RemoteWorkspaceProjection['chats'][number] => ({
    id,
    kind: 'claude',
    title: id,
    projectId: 'toucan',
    status: 'idle',
    unread: 0,
    ...(orchestrator ? { orchestrator: true as const } : {})
  })
  const PROJECTION = {
    projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
    chats: [chat('orch-1', true), chat('orch-2', true), chat('chat-1', false)]
  }
  const QUESTION = { id: 'Q3', ticketId: '3', markdown: '![a](file:///D:/a.png)', createdAt: 't' }

  async function questionsHarness(orchestration?: RemoteOrchestration): Promise<Harness> {
    const created = harness(orchestration ? { orchestration } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    created.server.publishWorkspace(PROJECTION)
    return created
  }

  const resolved: Array<{ chatId: string; questionId: string; note?: string }> = []
  const seam = (overrides: Partial<RemoteOrchestration> = {}): RemoteOrchestration => ({
    checkpoint: async () => undefined,
    continueSpawns: async () => ({ ok: true }),
    openQuestions: async (chatId) => (chatId === 'orch-1' ? [QUESTION] : []),
    resolveQuestion: async (chatId, questionId, note) => {
      resolved.push({ chatId, questionId, ...(note !== undefined ? { note } : {}) })
      return { ok: true }
    },
    ...overrides
  })

  afterEach(() => {
    resolved.length = 0
  })

  test('only an orchestrator with open questions carries them, verbatim', async () => {
    const created = await questionsHarness(seam())
    const response = await created.get('/api/workspace', created.store.read().token)
    const chats = JSON.parse(response.body).chats as { id: string; openQuestions?: unknown }[]
    assert.deepEqual(chats.find((c) => c.id === 'orch-1')?.openQuestions, [QUESTION])
    assert.equal(chats.find((c) => c.id === 'orch-2')?.openQuestions, undefined)
    assert.equal(chats.find((c) => c.id === 'chat-1')?.openQuestions, undefined)
  })

  test('a question read that fails costs that chat its strip, not the workspace', async () => {
    const created = await questionsHarness(
      seam({
        openQuestions: async () => {
          throw new Error('record unreadable')
        }
      })
    )
    const response = await created.get('/api/workspace', created.store.read().token)
    assert.equal(response.status, 200)
    assert.equal(JSON.parse(response.body).chats.length, 3)
  })

  test('resolving reaches the desktop controller with the note, or without one for an empty body', async () => {
    const created = await questionsHarness(seam())
    const token = created.store.read().token
    const withNote = await created.post(
      '/api/chats/orch-1/questions/Q3/resolve',
      JSON.stringify({ note: ' left ' }),
      token
    )
    assert.equal(withNote.status, 200)
    assert.equal((await created.post('/api/chats/orch-1/questions/Q3/resolve', '', token)).status, 200)
    // A pinned answer's A<n> id is accepted like a question's Q<n>.
    assert.equal((await created.post('/api/chats/orch-1/questions/A1/resolve', '', token)).status, 200)
    assert.deepEqual(resolved, [
      { chatId: 'orch-1', questionId: 'Q3', note: 'left' },
      { chatId: 'orch-1', questionId: 'Q3' },
      { chatId: 'orch-1', questionId: 'A1' }
    ])
  })

  test('an unpaired caller, a non-orchestrator, a bad id or body never reach the controller', async () => {
    const created = await questionsHarness(seam())
    const token = created.store.read().token
    assert.equal((await created.post('/api/chats/orch-1/questions/Q3/resolve', '', 'wrong-token')).status, 401)
    assert.equal((await created.post('/api/chats/chat-1/questions/Q3/resolve', '', token)).status, 404)
    assert.equal((await created.post('/api/chats/ghost/questions/Q3/resolve', '', token)).status, 404)
    assert.equal((await created.post('/api/chats/orch-1/questions/nope/resolve', '', token)).status, 400)
    assert.equal((await created.post('/api/chats/orch-1/questions/Q3/resolve', '{"note": 5}', token)).status, 400)
    assert.equal((await created.post('/api/chats/orch-1/questions/Q3/resolve', 'not json', token)).status, 400)
    assert.equal((await created.get('/api/chats/orch-1/questions/Q3/resolve', token)).status, 405)
    assert.deepEqual(resolved, [])
  })

  test('a refusal from the controller is passed through, and a host without the seam says so', async () => {
    const refused = await questionsHarness(
      seam({ resolveQuestion: async () => ({ ok: false, message: 'That question is not in this orchestration.' }) })
    )
    const response = await refused.post('/api/chats/orch-1/questions/Q9/resolve', '', refused.store.read().token)
    assert.equal(response.status, 409)
    assert.deepEqual(JSON.parse(response.body), { error: 'That question is not in this orchestration.' })

    const bare = await questionsHarness({
      checkpoint: async () => undefined,
      continueSpawns: async () => ({ ok: true })
    })
    assert.equal((await bare.post('/api/chats/orch-1/questions/Q3/resolve', '', bare.store.read().token)).status, 503)
  })
})

/**
 * Updating the desktop from a phone (#5): the host's own snapshot and check, and a restart the
 * phone confirms itself rather than leaving it to a desktop modal nobody may be looking at.
 */
describe('the app update over HTTP', () => {
  const WARNING: RemoteRestartWarning = {
    title: 'Restart to update?',
    message: '1 session in the middle of a turn.',
    detail: 'Restarting to install the update stops them.\n\nWorking:\n• Refactor',
    proceedLabel: 'Restart anyway'
  }
  const IDLE: AppUpdateSnapshot = { currentVersion: '0.25.8', status: { phase: 'idle' } }
  const DOWNLOADED: AppUpdateSnapshot = { currentVersion: '0.25.8', status: { phase: 'downloaded', version: '0.25.9' } }

  /** The desktop's updater and quit guard, recording what the host asked of them. */
  function fakeUpdate(
    snapshot: AppUpdateSnapshot,
    warning: RemoteRestartWarning | null = null
  ): RemoteAppUpdate & { checks: number; warnings: number; restarts: number } {
    const fake = {
      checks: 0,
      warnings: 0,
      restarts: 0,
      snapshot: () => snapshot,
      check: async (): Promise<AppUpdateSnapshot> => {
        fake.checks += 1
        return { ...snapshot, status: { phase: 'up-to-date' } }
      },
      restartWarning: async (): Promise<RemoteRestartWarning | null> => {
        fake.warnings += 1
        return warning
      },
      restart: (): void => {
        fake.restarts += 1
      }
    }
    return fake
  }

  async function updateHarness(appUpdate?: RemoteAppUpdate): Promise<Harness> {
    const created = harness(appUpdate ? { appUpdate } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    return created
  }

  /** The restart runs once the reply is out, a tick after the client has read it. */
  async function eventually(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 50 && !condition(); attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(condition())
  }

  test('the phone reads the very snapshot the desktop updater holds', async () => {
    const created = await updateHarness(fakeUpdate(DOWNLOADED))
    const response = await created.get('/api/app-update', created.store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), DOWNLOADED)
  })

  test('a check runs the desktop updater and answers with the snapshot it settled on', async () => {
    const update = fakeUpdate(IDLE)
    const created = await updateHarness(update)
    const response = await created.post('/api/app-update/check', '', created.store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { currentVersion: '0.25.8', status: { phase: 'up-to-date' } })
    assert.equal(update.checks, 1)
  })

  test('an unpaired caller can neither read, check nor restart', async () => {
    const update = fakeUpdate(DOWNLOADED)
    const created = await updateHarness(update)
    assert.equal((await created.get('/api/app-update')).status, 401)
    assert.equal((await created.get('/api/app-update', 'wrong-token')).status, 401)
    assert.equal((await created.post('/api/app-update/check', '', 'wrong-token')).status, 401)
    assert.equal((await created.post('/api/app-update/restart', '{"confirmed":true}', 'wrong-token')).status, 401)
    assert.deepEqual([update.checks, update.warnings, update.restarts], [0, 0, 0])
  })

  test('with no busy session the restart goes ahead at once, after the reply is out', async () => {
    const update = fakeUpdate(DOWNLOADED)
    const created = await updateHarness(update)
    const response = await created.post('/api/app-update/restart', '', created.store.read().token)
    assert.equal(response.status, 202)
    assert.deepEqual(JSON.parse(response.body), { restarting: true })
    await eventually(() => update.restarts === 1)
  })

  test('busy sessions come back as the desktop warning, and only a confirmed request restarts', async () => {
    const update = fakeUpdate(DOWNLOADED, WARNING)
    const created = await updateHarness(update)
    const token = created.store.read().token

    const asked = await created.post('/api/app-update/restart', '', token)
    assert.equal(asked.status, 409)
    assert.deepEqual(JSON.parse(asked.body), { restarting: false, confirm: WARNING })
    assert.equal(update.restarts, 0)

    const confirmed = await created.post('/api/app-update/restart', JSON.stringify({ confirmed: true }), token)
    assert.equal(confirmed.status, 202)
    await eventually(() => update.restarts === 1)
  })

  test('a failed busy-session lookup restarts rather than trapping the reader, as on the desktop', async () => {
    const update = fakeUpdate(DOWNLOADED)
    update.restartWarning = () => Promise.reject(new Error('workspace unreadable'))
    const created = await updateHarness(update)
    const response = await created.post('/api/app-update/restart', '', created.store.read().token)
    assert.equal(response.status, 202)
    await eventually(() => update.restarts === 1)
  })

  test('nothing downloaded refuses the restart without asking or restarting', async () => {
    const update = fakeUpdate(IDLE, WARNING)
    const created = await updateHarness(update)
    const response = await created.post('/api/app-update/restart', '{"confirmed":true}', created.store.read().token)
    assert.equal(response.status, 409)
    assert.deepEqual(JSON.parse(response.body), { restarting: false, error: 'No update has been downloaded yet.' })
    assert.deepEqual([update.warnings, update.restarts], [0, 0])
  })

  test('a body that is not the confirmation flag is refused', async () => {
    const update = fakeUpdate(DOWNLOADED)
    const created = await updateHarness(update)
    const response = await created.post('/api/app-update/restart', '{"confirmed":"yes"}', created.store.read().token)
    assert.equal(response.status, 400)
    assert.equal(update.restarts, 0)
  })

  test('a host without the seam says so on every route', async () => {
    const created = await updateHarness()
    const token = created.store.read().token
    assert.equal((await created.get('/api/app-update', token)).status, 503)
    assert.equal((await created.post('/api/app-update/check', '', token)).status, 503)
    assert.equal((await created.post('/api/app-update/restart', '', token)).status, 503)
  })
})

describe('closing a chat over HTTP', () => {
  const PROJECTION = {
    projects: [{ id: 'toucan', name: 'Toucan', color: '#71a9ff' }],
    chats: [
      {
        id: 'chat-1',
        kind: 'claude' as const,
        title: 'Chat',
        projectId: 'toucan',
        status: 'idle' as const,
        unread: 0
      }
    ]
  }

  async function closeHarness(close?: RemoteChatClose): Promise<Harness> {
    const created = harness(close ? { close } : {})
    await created.server.applySettings({ enabled: true, port: await freePort() })
    created.server.publishWorkspace(PROJECTION)
    return created
  }

  test('reaches the desktop canvas for a listed chat and answers once it is closed', async () => {
    const closed: string[] = []
    const created = await closeHarness(async (chatId) => {
      closed.push(chatId)
      return { ok: true }
    })
    const response = await created.post('/api/chats/chat-1/close', '', created.store.read().token)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { ok: true })
    assert.deepEqual(closed, ['chat-1'])
  })

  test('an unpaired caller and an unlisted chat never reach the canvas', async () => {
    const closed: string[] = []
    const created = await closeHarness(async (chatId) => {
      closed.push(chatId)
      return { ok: true }
    })
    const token = created.store.read().token
    assert.equal((await created.post('/api/chats/chat-1/close', '', 'wrong-token')).status, 401)
    assert.equal((await created.post('/api/chats/ghost/close', '', token)).status, 404)
    assert.deepEqual(closed, [])
  })

  test('a desktop refusal is passed through, and a host without the seam says so', async () => {
    const refused = await closeHarness(async () => ({ ok: false, message: 'Toucan is not open on the desktop.' }))
    const response = await refused.post('/api/chats/chat-1/close', '', refused.store.read().token)
    assert.equal(response.status, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'Toucan is not open on the desktop.' })

    const bare = await closeHarness()
    assert.equal((await bare.post('/api/chats/chat-1/close', '', bare.store.read().token)).status, 503)
  })
})

describe('provider sign-in through the paired API', () => {
  async function authHarness() {
    const state: ProviderAuthenticationState = {
      required: true,
      methods: [{ id: 'claude-ai-login', name: 'Claude Subscription', mode: 'code' }]
    }
    const calls: string[] = []
    const created = harness({
      authentication: {
        state: () => state,
        start: (_id, methodId) => {
          calls.push(`start:${methodId}`)
          state.attempt = {
            id: 'attempt-1',
            methodId,
            status: 'waiting',
            url: 'https://claude.ai/oauth/authorize?state=private-test-state'
          }
          return { ok: true }
        },
        cancel: (_id, attemptId) => {
          calls.push(`cancel:${attemptId}`)
          state.attempt = { id: attemptId, methodId: 'claude-ai-login', status: 'cancelled' }
          return { ok: true }
        },
        submit: async (_id, attemptId, code) => {
          assert.equal(code, 'private-test-code')
          calls.push(`submit:${attemptId}`)
          state.required = false
          state.attempt = { id: attemptId, methodId: 'claude-ai-login', status: 'succeeded' }
          return { ok: true }
        }
      }
    })
    await created.server.applySettings({ enabled: true, port: await freePort() })
    created.server.publishWorkspace(CHAT_PROJECTION)
    return { ...created, calls }
  }

  test('gates reads and commands before revealing state, and keeps transient secrets out of workspace summaries', async () => {
    const h = await authHarness()
    const token = h.store.read().token
    const path = '/api/chats/chat-1/authentication'
    const start = JSON.stringify({ action: 'start', methodId: 'claude-ai-login' })
    assert.equal((await h.get(path)).status, 401)
    assert.equal((await h.post(path, start, 'wrong')).status, 401)
    assert.deepEqual(h.calls, [])
    assert.equal((await h.post('/api/chats/unlisted/authentication', start, token)).status, 404)
    assert.deepEqual(h.calls, [])
    const begun = await h.post(path, start, token)
    assert.equal(begun.status, 202)
    assert.equal(begun.headers.get('cache-control'), 'no-store')
    assert.equal(begun.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(begun.headers.get('access-control-allow-origin'), '*')
    assert.match((await h.get(path, token)).body, /private-test-state/)
    assert.doesNotMatch((await h.get('/api/workspace', token)).body, /private-test-state|oauth\/authorize/)
    const submitted = await h.post(
      path,
      JSON.stringify({ action: 'code', attemptId: 'attempt-1', code: 'private-test-code' }),
      token
    )
    assert.equal(submitted.status, 200)
    assert.doesNotMatch(submitted.body, /private-test-code|private-test-state/)
    assert.equal(JSON.parse(submitted.body).attempt.status, 'succeeded')
    assert.deepEqual(h.calls, ['start:claude-ai-login', 'submit:attempt-1'])
    await h.server.regenerateToken()
    assert.equal((await h.get(path, token)).status, 401)
    assert.equal((await h.post(path, start, token)).status, 401)
  })

  test('rejects oversized or invalid actions without reflecting secrets or invoking a session', async () => {
    const h = await authHarness()
    const token = h.store.read().token
    const path = '/api/chats/chat-1/authentication'
    for (const body of [
      'private-test-secret',
      '{"action":"callback","url":"http://localhost:1455"}',
      '{"action":"start","methodId":"claude-ai-login","args":["evil"]}',
      '{"action":"code","attemptId":"a","code":"code\\ncommand"}'
    ]) {
      const response = await h.post(path, body, token)
      assert.equal(response.status, 400)
      assert.doesNotMatch(response.body, /private-test-secret|localhost|evil|command/)
    }
    assert.equal((await h.post(path, 'x'.repeat(PROVIDER_AUTH_BODY_LIMIT + 1), token)).status, 413)
    assert.deepEqual(h.calls, [])
    assert.equal((await h.get('/api/chats/missing/authentication', token)).status, 404)
  })

  test('cancellation is scoped to the attempt and provider exceptions are never returned', async () => {
    const h = await authHarness()
    const token = h.store.read().token
    const path = '/api/chats/chat-1/authentication'
    await h.post(path, '{"action":"start","methodId":"claude-ai-login"}', token)
    const cancelled = await h.post(path, '{"action":"cancel","attemptId":"attempt-1"}', token)
    assert.equal(cancelled.status, 200)
    assert.equal(JSON.parse(cancelled.body).attempt.status, 'cancelled')
    const failing = harness({
      authentication: {
        state: () => {
          throw new Error('private-test-provider-secret')
        },
        start: () => ({ ok: false, message: 'Unsupported method.' }),
        cancel: () => ({ ok: false }),
        submit: async () => ({ ok: false })
      }
    })
    await failing.server.applySettings({ enabled: true, port: await freePort() })
    failing.server.publishWorkspace(CHAT_PROJECTION)
    const failed = await failing.get(path, failing.store.read().token)
    assert.equal(failed.status, 503)
    assert.doesNotMatch(failed.body, /private-test-provider-secret/)
    assert.equal(
      (await failing.post(path, '{"action":"start","methodId":"api-key"}', failing.store.read().token)).status,
      409
    )
  })
})

describe('mobile provider history', () => {
  const projection: RemoteWorkspaceProjection = {
    projects: [{ id: 'p1', name: 'Project', color: '#71a9ff' }],
    chats: []
  }
  test('gates history and restore on pairing, project visibility and strict bounded identifiers', async () => {
    let lists = 0
    let opens = 0
    const history: RemoteHistory = {
      list: async () => {
        lists++
        return { entries: [], total: 0, hasMore: false, nextOffset: 25 }
      },
      open: async () => {
        opens++
        return { ok: true, chatId: 'restored' }
      }
    }
    const { server, store, get, post } = harness({ history })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(projection)
    const token = store.read().token
    assert.equal((await get('/api/history?projectId=p1')).status, 401)
    assert.equal((await post('/api/history/open', '{"projectId":"p1","key":"k"}')).status, 401)
    assert.equal((await get('/api/history?projectId=hidden', token)).status, 404)
    assert.equal((await get('/api/history?projectId=p1&offset=-1', token)).status, 400)
    assert.equal((await get('/api/history?projectId=p1&offset=Infinity', token)).status, 400)
    assert.equal((await post('/api/history/open', '{"projectId":"p1","key":"k","cwd":"D:/secret"}', token)).status, 400)
    assert.equal((await post('/api/history/open', 'x'.repeat(1025), token)).status, 413)
    assert.equal(lists, 0)
    assert.equal(opens, 0)
    assert.equal((await get('/api/history?projectId=p1', token)).status, 200)
    const opened = await post('/api/history/open', '{"projectId":"p1","key":"k"}', token)
    assert.equal(opened.status, 200)
    assert.deepEqual(JSON.parse(opened.body), { chatId: 'restored' })
    assert.equal(opens, 1)
    await server.regenerateToken()
    assert.equal((await get('/api/history?projectId=p1', token)).status, 401)
  })

  test('missing history support and discovery failures are honest errors, not empty history', async () => {
    const { server, store, get } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(projection)
    assert.equal((await get('/api/history?projectId=p1')).status, 401)
    assert.equal((await get('/api/history?projectId=p1', store.read().token)).status, 503)
    const failed = harness({
      history: {
        list: async () => {
          throw new Error('SECRET PATH')
        },
        open: async () => ({ ok: false, message: 'The original worktree is unavailable.' })
      }
    })
    await failed.server.applySettings({ enabled: true, port: await freePort() })
    failed.server.publishWorkspace(projection)
    const response = await failed.get('/api/history?projectId=p1', failed.store.read().token)
    assert.equal(response.status, 503)
    assert.ok(!response.body.includes('SECRET PATH'))
    const refused = await failed.post('/api/history/open', '{"projectId":"p1","key":"k"}', failed.store.read().token)
    assert.equal(refused.status, 409)
    assert.match(refused.body, /worktree is unavailable/)
  })

  test('revoked pairing and a project removed during a read receive no historical metadata', async () => {
    let finish!: () => void
    let started!: () => void
    let began = new Promise<void>((resolve) => {
      started = resolve
    })
    const h = harness({
      history: {
        list: async () => {
          started()
          await new Promise<void>((resolve) => {
            finish = resolve
          })
          return { entries: [], total: 123, hasMore: false, nextOffset: 25 }
        },
        open: async () => ({ ok: true, chatId: 'restored' })
      }
    })
    await h.server.applySettings({ enabled: true, port: await freePort() })
    h.server.publishWorkspace(projection)
    const read = h.get('/api/history?projectId=p1', h.store.read().token)
    await began
    await h.server.regenerateToken()
    finish()
    assert.equal((await read).status, 401)
    began = new Promise<void>((resolve) => {
      started = resolve
    })
    const second = h.get('/api/history?projectId=p1', h.store.read().token)
    await began
    h.server.publishWorkspace({ projects: [], chats: [] })
    finish()
    assert.equal((await second).status, 404)
  })
})

test('a reopened history conversation joins the normal paged transcript and can continue over the paired socket', async () => {
  const chats = createAgentEventBroker()
  const sessions = recordingSessions(() => ({ ok: true }))
  const h = harness({
    chats,
    sessions: sessions.operations,
    history: {
      list: async () => ({ entries: [], total: 0, hasMore: false, nextOffset: 25 }),
      open: async () => {
        chats.publish('chat-1', { type: 'session', sessionId: 'original-provider-conversation' })
        chats.publish('chat-1', { type: 'message', role: 'user', messageId: 'old-user', text: 'Historical question' })
        chats.publish('chat-1', assistantChunk('old-answer', 'Historical answer'))
        chats.publish('chat-1', { type: 'status', status: 'ready' })
        h.server.publishWorkspace(CHAT_PROJECTION)
        return { ok: true, chatId: 'chat-1' }
      }
    }
  })
  await h.server.applySettings({ enabled: true, port: await freePort() })
  h.server.publishWorkspace({ projects: CHAT_PROJECTION.projects, chats: [] })
  const result = await h.post('/api/history/open', '{"projectId":"toucan","key":"issued-key"}', h.store.read().token)
  assert.equal(result.status, 200)
  const socket = connectChat(h.port(), JSON.parse(result.body).chatId as string, {
    protocolToken: h.store.read().token
  })
  const replay = await socket.next()
  assert.equal(replay.type, 'snapshot')
  assert.match(JSON.stringify(replay), /Historical question/)
  assert.match(JSON.stringify(replay), /Historical answer/)
  assert.match(JSON.stringify(replay), /original-provider-conversation/)
  await socket.send(JSON.stringify({ type: 'prompt', requestId: 'continue', text: 'Continue this conversation' }))
  assert.equal((await verdict(socket)).ok, true)
  assert.deepEqual(sessions.prompts, [{ chatId: 'chat-1', text: 'Continue this conversation' }])
  socket.close()
})

/**
 * The live chat list and the liveness question every socket answers (#2): what lets a phone that slept
 * see current statuses at once, instead of after its browser has given up on a dead connection.
 */
interface RawSocket {
  /** The next frame that `accept` recognizes; anything before it is dropped. */
  next<T>(accept: (raw: string) => T | null): Promise<T>
  send(frame: object): void
  close(): void
  pause(): void
  resume(): void
  closed: Promise<number>
}

async function openSocket(port: number, path: string, token: string): Promise<RawSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, [REMOTE_CHAT_PROTOCOL, remoteChatBearerProtocol(token)])
  const frames: string[] = []
  let wake = (): void => {}
  socket.on('message', (data: Buffer) => {
    frames.push(data.toString('utf8'))
    wake()
  })
  const closed = new Promise<number>((resolve) => socket.on('close', resolve))
  await new Promise((resolve, reject) => {
    socket.on('open', resolve)
    socket.on('error', reject)
  })
  return {
    async next(accept) {
      for (;;) {
        while (frames.length > 0) {
          const accepted = accept(frames.shift()!)
          if (accepted !== null) return accepted
        }
        await new Promise<void>((resolve) => (wake = resolve))
      }
    },
    send: (frame) => socket.send(JSON.stringify(frame)),
    close: () => socket.close(),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    closed
  }
}

const ORCHESTRATED_PROJECTION: RemoteWorkspaceProjection = {
  ...CHAT_PROJECTION,
  chats: CHAT_PROJECTION.chats.map((chat) => ({ ...chat, orchestrator: true as const }))
}

describe('the live chat list', () => {
  test('is sent on join and again on every change, without being asked', async () => {
    const { server, store } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)

    const socket = await openSocket(server.state().boundPort!, '/api/workspace', store.read().token)
    assert.equal((await socket.next(parseRemoteWorkspaceFrame)).chats[0]!.id, 'chat-1')

    server.publishWorkspace({ ...CHAT_PROJECTION, chats: [{ ...CHAT_PROJECTION.chats[0]!, status: 'working' }] })
    assert.equal((await socket.next(parseRemoteWorkspaceFrame)).chats[0]!.status, 'working')
  })

  test('does not wait for orchestration state: statuses arrive while that read hangs', async () => {
    const { server, store } = harness({
      orchestration: {
        checkpoint: () => new Promise(() => {}),
        continueSpawns: async () => ({ ok: true })
      }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(ORCHESTRATED_PROJECTION)

    const socket = await openSocket(server.state().boundPort!, '/api/workspace', store.read().token)
    assert.equal((await socket.next(parseRemoteWorkspaceFrame)).chats.length, ORCHESTRATED_PROJECTION.chats.length)
    server.publishWorkspace({
      ...ORCHESTRATED_PROJECTION,
      chats: [{ ...ORCHESTRATED_PROJECTION.chats[0]!, status: 'working' }]
    })
    assert.equal((await socket.next(parseRemoteWorkspaceFrame)).chats[0]!.status, 'working')
  })

  test('follows with orchestration state, and again when that changes with the canvas standing still', async () => {
    let checkpoint: { used: number; budget: number } | undefined = { used: 20, budget: 20 }
    const { server, store } = harness({
      orchestrationRefreshMs: 20,
      orchestration: { checkpoint: async () => checkpoint, continueSpawns: async () => ({ ok: true }) }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(ORCHESTRATED_PROJECTION)

    const socket = await openSocket(server.state().boundPort!, '/api/workspace', store.read().token)
    const reported = (raw: string): { used: number; budget: number } | null =>
      parseRemoteWorkspaceFrame(raw)?.chats[0]?.spawnCheckpoint ?? null
    assert.deepEqual(await socket.next(reported), { used: 20, budget: 20 })

    checkpoint = undefined
    await socket.next((raw) => {
      const workspace = parseRemoteWorkspaceFrame(raw)
      return workspace && workspace.chats[0]!.spawnCheckpoint === undefined ? workspace : null
    })
  })

  test('does not send what an orchestrator reported before the last list closed as the present', async () => {
    let checkpoint: { used: number; budget: number } | undefined = { used: 20, budget: 20 }
    const { server, store } = harness({
      orchestration: { checkpoint: async () => checkpoint, continueSpawns: async () => ({ ok: true }) }
    })
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(ORCHESTRATED_PROJECTION)
    const port = server.state().boundPort!

    const before = await openSocket(port, '/api/workspace', store.read().token)
    assert.deepEqual((await before.next(parseRemoteWorkspaceFrame)).chats[0]!.spawnCheckpoint, checkpoint)
    before.close()
    await before.closed

    checkpoint = undefined
    const after = await openSocket(port, '/api/workspace', store.read().token)
    assert.equal((await after.next(parseRemoteWorkspaceFrame)).chats[0]!.spawnCheckpoint, undefined)
  })

  test('owes a phone that stopped reading the present, not a backlog of the past', async () => {
    const { server, store } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const socket = await openSocket(server.state().boundPort!, '/api/workspace', store.read().token)
    await socket.next(parseRemoteWorkspaceFrame)

    // Incompressible, so a few frames fill every buffer between the host and a reader that paused.
    const bulk = randomBytes(1_500_000).toString('base64')
    socket.pause()
    for (let round = 1; round <= 20; round += 1) {
      server.publishWorkspace({
        ...CHAT_PROJECTION,
        chats: [{ ...CHAT_PROJECTION.chats[0]!, title: `${round}:${bulk}` }]
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    socket.resume()

    let received = 0
    await socket.next((raw) => {
      received += 1
      return parseRemoteWorkspaceFrame(raw)?.chats[0]!.title.startsWith('20:') ? true : null
    })
    assert.ok(received < 20, `${received} of 20 changes were sent one by one`)
  })

  test('is behind the pairing token, and closes when that token is regenerated', async () => {
    const { server, store } = harness()
    await server.applySettings({ enabled: true, port: await freePort() })
    server.publishWorkspace(CHAT_PROJECTION)
    const port = server.state().boundPort!

    await assert.rejects(openSocket(port, '/api/workspace', 'not-the-token'), /401/)

    const socket = await openSocket(port, '/api/workspace', store.read().token)
    await socket.next(parseRemoteWorkspaceFrame)
    await server.regenerateToken()
    assert.equal(await socket.closed, 1008)
  })
})

describe('asking a socket whether it is still there', () => {
  test.each(['/api/workspace', '/api/chats/chat-1'])(
    '%s greets with a pong and answers each ping by its id',
    async (path) => {
      const { server, store } = harness({ chats: createAgentEventBroker() })
      await server.applySettings({ enabled: true, port: await freePort() })
      server.publishWorkspace(CHAT_PROJECTION)

      const socket = await openSocket(server.state().boundPort!, path, store.read().token)
      assert.deepEqual(await socket.next(parseRemotePong), { type: 'pong' })
      socket.send({ type: 'ping', id: 'p1' })
      assert.deepEqual(await socket.next(parseRemotePong), { type: 'pong', id: 'p1' })
    }
  )
})
