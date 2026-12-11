import { strict as assert } from 'node:assert'
import { describe, test } from 'vitest'
import {
  applicationServerKey,
  notificationLinkSelection,
  notificationScope,
  notificationTarget,
  NOTIFICATION_HOST_PARAM,
  OPEN_NOTIFICATION_MESSAGE as PAGE_OPEN_MESSAGE,
  pushSupport,
  pushUnavailableHint,
  sameServerKey,
  type PushPageFacts
} from '../mobile/src/push-support'
import {
  notificationForPush,
  openNotificationTarget,
  OPEN_NOTIFICATION_MESSAGE as WORKER_OPEN_MESSAGE,
  type WindowClientLike
} from '../mobile/src/service-worker-push'
import { routeFromPathname } from '../mobile/src/routes'
import { NEEDS_HUMAN_HOST_PARAM, needsHumanPayload } from '../src/shared/needs-human'
import type { HostDirectory } from '../mobile/src/hosts'

const capable: PushPageFacts = {
  secureContext: true,
  serviceWorker: true,
  pushManager: true,
  notification: true,
  ios: false,
  standalone: false
}

describe('push support on the phone', () => {
  test('names why a phone cannot have notifications, insecure context first', () => {
    assert.deepEqual(pushSupport(capable), { kind: 'supported' })
    assert.deepEqual(pushSupport({ ...capable, secureContext: false, pushManager: false }), {
      kind: 'unavailable',
      reason: 'insecure-context'
    })
    assert.deepEqual(pushSupport({ ...capable, pushManager: false, ios: true }), {
      kind: 'unavailable',
      reason: 'ios-needs-install'
    })
    assert.deepEqual(pushSupport({ ...capable, pushManager: false, ios: true, standalone: true }), {
      kind: 'unavailable',
      reason: 'unsupported'
    })
    assert.match(pushUnavailableHint('insecure-context'), /tailscale serve/)
    assert.match(pushUnavailableHint('ios-needs-install'), /Home Screen/)
  })

  test('one registration scope per host, holding its own subscription', () => {
    assert.equal(notificationScope('host-1'), '/notifications/host-1/')
    assert.notEqual(notificationScope('a'), notificationScope('b'))
  })

  test('decodes the host key for PushManager and recognizes a subscription minted against it', () => {
    const key = Buffer.alloc(65, 4)
    key[64] = 0xff
    const encoded = key.toString('base64url')
    assert.deepEqual(Buffer.from(applicationServerKey(encoded)), key)
    assert.equal(sameServerKey(key.buffer.slice(key.byteOffset, key.byteOffset + 65), encoded), true)
    assert.equal(sameServerKey(new Uint8Array(65).buffer, encoded), false)
    assert.equal(sameServerKey(null, encoded), false)
  })
})

describe('notification links', () => {
  const directory: HostDirectory = {
    hosts: [
      { id: 'h1', name: 'Work', origin: 'https://work.ts.net', token: 't1' },
      { id: 'h2', name: 'Home', origin: 'https://home.ts.net', token: 't2' }
    ],
    selectedId: 'h1'
  } as HostDirectory

  test('a tapped link selects its host and lands on the chat or the pinned questions', () => {
    assert.equal(NOTIFICATION_HOST_PARAM, NEEDS_HUMAN_HOST_PARAM)
    const payload = needsHumanPayload(
      [{ key: 'question:o1:Q1', kind: 'question', chatId: 'o1' }],
      () => undefined,
      'h2'
    )
    const url = new URL(payload!.url, 'https://work.ts.net')
    const applied = notificationLinkSelection(url.search, directory)
    assert.equal(applied?.directory.selectedId, 'h2')
    assert.equal(applied?.search, '')
    assert.deepEqual(routeFromPathname(url.pathname), { screen: 'chat', chatId: 'o1', view: 'questions' })
  })

  test('a host no longer paired leaves the selection alone; no parameter means nothing to do', () => {
    assert.equal(notificationLinkSelection('?host=gone&x=1', directory)?.directory.selectedId, 'h1')
    assert.equal(notificationLinkSelection('?host=gone&x=1', directory)?.search, '?x=1')
    assert.equal(notificationLinkSelection('', directory), null)
  })

  test('the page follows only same-origin paths the worker names', () => {
    assert.equal(PAGE_OPEN_MESSAGE, WORKER_OPEN_MESSAGE)
    assert.equal(notificationTarget({ type: WORKER_OPEN_MESSAGE, url: '/chats/n1?host=h1' }), '/chats/n1?host=h1')
    assert.equal(notificationTarget({ type: WORKER_OPEN_MESSAGE, url: 'https://evil.example/' }), null)
    assert.equal(notificationTarget({ type: WORKER_OPEN_MESSAGE, url: '//evil.example/' }), null)
    assert.equal(notificationTarget({ type: 'other', url: '/' }), null)
  })
})

describe('notification service worker', () => {
  test('shows the payload, and still shows something for a push it cannot read', () => {
    const payload = needsHumanPayload(
      [{ key: 'approval:n1:a1', kind: 'approval', chatId: 'n1' }],
      () => undefined,
      'h1'
    )
    const shown = notificationForPush(JSON.stringify(payload))
    assert.equal(shown.title, 'Toucan needs you')
    assert.equal(shown.options.body, 'Tool permission')
    assert.deepEqual(shown.options.data, { url: '/chats/n1?host=h1' })
    const fallback = notificationForPush('garbage')
    assert.equal(fallback.title, 'Toucan needs you')
    assert.deepEqual(fallback.options.data, { url: '/' })
  })

  function runtime(windows: WindowClientLike[]) {
    const opened: string[] = []
    return {
      opened,
      runtime: {
        location: { origin: 'https://work.ts.net' },
        clients: {
          matchAll: async () => windows,
          openWindow: async (url: string) => {
            opened.push(url)
            return null
          }
        }
      }
    }
  }

  test('a tap focuses the open companion and tells it where to go', async () => {
    const messages: unknown[] = []
    let focused = false
    const window: WindowClientLike = {
      url: 'https://work.ts.net/',
      focus: async () => {
        focused = true
      },
      postMessage: (message) => messages.push(message)
    }
    const { runtime: run, opened } = runtime([window])
    await openNotificationTarget(run, { url: '/chats/n1?host=h1' })
    assert.equal(focused, true)
    assert.deepEqual(messages, [{ type: WORKER_OPEN_MESSAGE, url: '/chats/n1?host=h1' }])
    assert.deepEqual(opened, [])
  })

  test('with no window open, a tap opens one on the target; a foreign URL opens the app root', async () => {
    const { runtime: run, opened } = runtime([])
    await openNotificationTarget(run, { url: '/chats/n1/questions?host=h1' })
    await openNotificationTarget(run, { url: 'https://evil.example/' })
    assert.deepEqual(opened, ['https://work.ts.net/chats/n1/questions?host=h1', 'https://work.ts.net/'])
  })
})
