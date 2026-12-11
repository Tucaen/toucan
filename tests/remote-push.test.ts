import { strict as assert } from 'node:assert'
import { createECDH } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { createPushStore } from '../src/main/push/push-store'
import { createPushNotifications } from '../src/main/push/push-notifications'
import { sendWebPush, VAPID_SUBJECT } from '../src/main/push/web-push-sender'
import { base64UrlEncode, generateVapidKeys } from '../src/main/push/web-push-crypto'
import { createRemoteAccessStore } from '../src/main/remote/remote-access-store'
import { createRemoteAccessServer, type RemoteAccessServer } from '../src/main/remote/remote-server'
import { resolveRemoteRoute, routeRequiresPairing } from '../src/main/remote/remote-routes'
import type { TokenVault } from '../src/main/remote/token-vault'
import {
  parseRemotePushSubscribeRequest,
  pushEndpointProblem,
  type RemotePushSubscription
} from '../src/shared/remote-push'
import type { RemoteWorkspaceProjection } from '../src/shared/remote-access'

const directories: string[] = []
const servers: RemoteAccessServer[] = []
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.shutdown()
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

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
  const directory = mkdtempSync(join(tmpdir(), 'toucan-push-'))
  directories.push(directory)
  return directory
}

function phoneSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/device-1'): RemotePushSubscription {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    endpoint,
    keys: { p256dh: base64UrlEncode(ecdh.getPublicKey()), auth: base64UrlEncode(Buffer.alloc(16, 7)) }
  }
}

/** Reversible "sealing", so a test can tell a sealed record from a plain one. */
const reversingVault: TokenVault = {
  seal: (value) => `sealed:${[...value].reverse().join('')}`,
  open: (sealed) => (sealed.startsWith('sealed:') ? [...sealed.slice(7)].reverse().join('') : null)
}

describe('push endpoint allow-list', () => {
  test('accepts the four browser push services and nothing else', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QGa',
      'https://wns2-par02p.notify.windows.com/w/?token=abc'
    ])
      assert.equal(pushEndpointProblem(endpoint), null, endpoint)
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://192.168.1.10/push',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilpush.apple.com.example/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'not a url'
    ])
      assert.ok(pushEndpointProblem(endpoint), endpoint)
  })

  test('a subscribe request is parsed strictly', () => {
    const subscription = phoneSubscription()
    assert.deepEqual(parseRemotePushSubscribeRequest(JSON.stringify({ subscription, hostId: 'h-1' })), {
      subscription,
      hostId: 'h-1'
    })
    assert.ok('problem' in parseRemotePushSubscribeRequest(JSON.stringify({ subscription, hostId: '../x' })))
    assert.deepEqual(
      parseRemotePushSubscribeRequest(
        JSON.stringify({ subscription: { ...subscription, endpoint: 'https://x.example/' } })
      ),
      { problem: 'This browser uses a push service Toucan does not send to.' }
    )
    assert.deepEqual(parseRemotePushSubscribeRequest('{'), { problem: 'That was not a push subscription.' })
  })
})

describe('push store', () => {
  test('creates nothing until first use, then seals the private key', () => {
    const path = join(temporaryDirectory(), 'push.json')
    const store = createPushStore({ path, vault: reversingVault })
    // Counting phones - what the remote state does on every publish - mints and writes nothing.
    assert.deepEqual(store.subscriptions(), [])
    store.clear()
    assert.equal(store.unsubscribe('https://fcm.googleapis.com/x'), false)
    assert.throws(() => readFileSync(path))
    const keys = store.vapidKeys()
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    assert.equal(file.publicKey, keys.publicKey)
    assert.equal(file.privateKey, undefined)
    assert.equal(typeof file.privateKeySealed, 'string')
    assert.deepEqual(createPushStore({ path, vault: reversingVault }).vapidKeys(), keys)
  })

  test('subscriptions are keyed by endpoint and survive a restart', () => {
    const path = join(temporaryDirectory(), 'push.json')
    const store = createPushStore({ path, now: () => 5 })
    const subscription = phoneSubscription()
    store.subscribe(subscription, 'h-1')
    store.subscribe(subscription, 'h-2')
    assert.deepEqual(createPushStore({ path }).subscriptions(), [{ ...subscription, hostId: 'h-2', createdAt: 5 }])
    assert.equal(store.unsubscribe(subscription.endpoint), true)
    assert.equal(store.unsubscribe(subscription.endpoint), false)
  })

  test('a key that will not open here is replaced, and the subscriptions minted against it go too', () => {
    const path = join(temporaryDirectory(), 'push.json')
    const store = createPushStore({ path, vault: reversingVault })
    store.subscribe(phoneSubscription())
    const before = store.vapidKeys()
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    writeFileSync(path, JSON.stringify({ ...file, privateKeySealed: 'unopenable' }))
    const reopened = createPushStore({ path, vault: reversingVault })
    assert.notEqual(reopened.vapidKeys().publicKey, before.publicKey)
    assert.deepEqual(reopened.subscriptions(), [])
  })
})

describe('web push sender', () => {
  const keys = generateVapidKeys()

  test('posts an aes128gcm body signed with VAPID, and reads 201 as sent', async () => {
    const requests: { url: string; init: RequestInit }[] = []
    const outcome = await sendWebPush({
      subscription: phoneSubscription(),
      payload: '{"v":1}',
      keys,
      fetch: async (url, init) => {
        requests.push({ url: url instanceof Request ? url.url : url.toString(), init: init! })
        return new Response(null, { status: 201 })
      }
    })
    assert.deepEqual(outcome, { kind: 'sent' })
    const headers = requests[0].init.headers as Record<string, string>
    assert.match(headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/)
    assert.equal(headers['content-encoding'], 'aes128gcm')
    assert.equal(requests[0].init.redirect, 'error')
    assert.ok(VAPID_SUBJECT.startsWith('https://'))
  })

  test('404 and 410 mean the subscription is gone; anything else, or a throw, is a failure', async () => {
    const answer = (status: number) => async (): Promise<Response> => new Response(null, { status })
    assert.deepEqual(
      await sendWebPush({ subscription: phoneSubscription(), payload: '{}', keys, fetch: answer(410) }),
      {
        kind: 'gone'
      }
    )
    assert.deepEqual(
      await sendWebPush({ subscription: phoneSubscription(), payload: '{}', keys, fetch: answer(404) }),
      {
        kind: 'gone'
      }
    )
    assert.equal(
      (await sendWebPush({ subscription: phoneSubscription(), payload: '{}', keys, fetch: answer(500) })).kind,
      'failed'
    )
    const thrown = await sendWebPush({
      subscription: phoneSubscription(),
      payload: '{}',
      keys,
      fetch: () => Promise.reject(new Error('offline'))
    })
    assert.deepEqual(thrown, { kind: 'failed', reason: 'offline' })
  })

  test('never contacts an endpoint outside the allow-list', async () => {
    let called = false
    const outcome = await sendWebPush({
      subscription: phoneSubscription('https://intranet.example/push'),
      payload: '{}',
      keys,
      fetch: async () => {
        called = true
        return new Response(null, { status: 201 })
      }
    })
    assert.equal(outcome.kind, 'failed')
    assert.equal(called, false)
  })
})

describe('push notifications service', () => {
  const projection: RemoteWorkspaceProjection = {
    projects: [{ id: 'p1', name: 'toucan', color: '#123456' }],
    chats: [
      { id: 'n1', kind: 'claude', title: 'Fix login', projectId: 'p1', status: 'running', unread: 0 },
      {
        id: 'o1',
        kind: 'claude',
        title: 'Orchestrator',
        projectId: 'p1',
        status: 'running',
        unread: 0,
        orchestrator: true
      }
    ]
  }

  function service(options: { listening?: boolean; status?: number } = {}) {
    const store = createPushStore({ path: join(temporaryDirectory(), 'push.json') })
    const bodies: string[] = []
    const timers: (() => void)[] = []
    let checkpoint: { used: number; budget: number } | undefined
    let questions: { id: string; markdown: string; createdAt: string; kind?: 'answer' }[] = []
    const push = createPushNotifications({
      store,
      workspace: () => projection,
      listening: () => options.listening ?? true,
      attended: () => false,
      orchestration: () => ({ checkpoint: async () => checkpoint, openQuestions: async () => questions }),
      scanDelayMs: 0,
      fetch: async (_url, init) => {
        bodies.push(String((init?.body as Uint8Array).length))
        return new Response(null, { status: options.status ?? 201 })
      },
      notifier: {
        setTimer: (callback) => {
          timers.push(callback)
          return callback
        },
        clearTimer: () => undefined
      }
    })
    const flush = (): void => {
      while (timers.length > 0) timers.shift()!()
    }
    return {
      store,
      push,
      bodies,
      flush,
      setCheckpoint: (value: typeof checkpoint) => (checkpoint = value),
      setQuestions: (value: typeof questions) => (questions = value)
    }
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

  test('nothing is sent without a subscribed phone', async () => {
    const { push, bodies, flush } = service()
    push.observe('n1', { type: 'approval', approvalId: 'a1', title: 't', options: [] })
    flush()
    await settle()
    assert.deepEqual(bodies, [])
  })

  test('nothing is sent while the remote listener is down', async () => {
    const { push, bodies, flush } = service({ listening: false })
    push.subscribe({ subscription: phoneSubscription() })
    push.observe('n1', { type: 'approval', approvalId: 'a1', title: 't', options: [] })
    flush()
    await settle()
    assert.deepEqual(bodies, [])
  })

  test('a subscribed phone is pushed a session condition once', async () => {
    const { push, bodies, flush } = service()
    push.subscribe({ subscription: phoneSubscription(), hostId: 'h1' })
    push.observe('n1', { type: 'approval', approvalId: 'a1', title: 't', options: [] })
    push.observe('n1', { type: 'approval', approvalId: 'a1', title: 't', options: [] })
    flush()
    await settle()
    flush()
    await settle()
    assert.equal(bodies.length, 1)
  })

  test("an orchestrator's questions and checkpoint are read when the orchestration changes", async () => {
    const { push, bodies, flush, setCheckpoint, setQuestions } = service()
    push.subscribe({ subscription: phoneSubscription() })
    setQuestions([{ id: 'A1', kind: 'answer', markdown: 'done', createdAt: '' }])
    push.orchestrationChanged()
    await settle()
    flush()
    await settle()
    assert.equal(bodies.length, 0, 'a pinned answer does not notify')
    setQuestions([{ id: 'Q1', markdown: 'which?', createdAt: '' }])
    setCheckpoint({ used: 20, budget: 20 })
    push.orchestrationChanged()
    await settle()
    flush()
    await settle()
    assert.equal(bodies.length, 1)
    push.orchestrationChanged()
    await settle()
    flush()
    await settle()
    assert.equal(bodies.length, 1, 'unchanged state does not notify again')
  })

  test('a push service that says the subscription is gone drops it', async () => {
    const { push, store } = service({ status: 410 })
    push.subscribe({ subscription: phoneSubscription() })
    let changes = 0
    push.onDevicesChanged(() => (changes += 1))
    assert.deepEqual(await push.sendTest(), { sent: 0, failed: 1 })
    assert.equal(store.subscriptions().length, 0)
    assert.equal(changes, 1)
  })
})

describe('push routes on the remote server', () => {
  test('are token-gated like every other API route', () => {
    for (const [method, path] of [
      ['GET', '/api/push'],
      ['POST', '/api/push/subscribe'],
      ['POST', '/api/push/unsubscribe']
    ] as const) {
      const route = resolveRemoteRoute(method, path)
      assert.ok(route.kind.startsWith('push-'), path)
      assert.ok(routeRequiresPairing(route), path)
    }
    assert.equal(resolveRemoteRoute('POST', '/api/push').kind, 'method-not-allowed')
  })

  test('subscribe, status and unsubscribe; regenerating the token forgets every subscription', async () => {
    const directory = temporaryDirectory()
    const store = createRemoteAccessStore({ path: join(directory, 'remote-access.json') })
    const push = createPushNotifications({
      store: createPushStore({ path: join(directory, 'push.json') }),
      workspace: () => ({ projects: [], chats: [] }),
      listening: () => true,
      attended: () => false
    })
    const server = createRemoteAccessServer({
      store,
      clientRoot: directory,
      addresses: () => [],
      push
    })
    servers.push(server)
    await server.applySettings({ enabled: true, port: await freePort() })
    const port = server.state().boundPort!
    const call = async (method: string, path: string, body?: unknown, token = store.read().token) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
      return { status: response.status, body: response.status === 204 ? null : ((await response.json()) as unknown) }
    }
    const subscription = phoneSubscription()

    assert.equal((await call('GET', '/api/push', undefined, 'wrong-token-wrong-token')).status, 401)
    const status = (await call('GET', '/api/push')).body as { publicKey: string; subscribed: boolean }
    assert.equal(status.subscribed, false)
    assert.equal(status.publicKey.length, 87)

    const refused = await call('POST', '/api/push/subscribe', {
      subscription: { ...subscription, endpoint: 'https://10.0.0.1/x' }
    })
    assert.equal(refused.status, 400)
    assert.deepEqual(refused.body, { error: 'This browser uses a push service Toucan does not send to.' })

    const subscribed = await call('POST', '/api/push/subscribe', { subscription, hostId: 'h1' })
    assert.deepEqual(subscribed, { status: 200, body: { publicKey: status.publicKey, subscribed: true } })
    assert.equal(server.state().pushDevices, 1)
    const query = `/api/push?endpoint=${encodeURIComponent(subscription.endpoint)}`
    assert.equal(((await call('GET', query)).body as { subscribed: boolean }).subscribed, true)

    assert.equal((await call('POST', '/api/push/unsubscribe', { endpoint: subscription.endpoint })).status, 204)
    assert.equal(server.state().pushDevices, 0)

    await call('POST', '/api/push/subscribe', { subscription })
    await server.regenerateToken()
    assert.equal(server.state().pushDevices, 0)
  })
})
