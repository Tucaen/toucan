import { strict as assert } from 'node:assert'
import { describe, test } from 'vitest'
import type { AgentEvent } from '../src/shared/agent'
import {
  needsHumanChanges,
  needsHumanFromOrchestration,
  needsHumanPath,
  needsHumanPayload,
  needsHumanTestPayload,
  parseNeedsHumanPushPayload,
  type NeedsHumanCondition
} from '../src/shared/needs-human'
import { createNeedsHumanNotifier } from '../src/main/push/needs-human-notifier'
import { routeFromPathname } from '../mobile/src/routes'

const approval = (approvalId: string): AgentEvent => ({
  type: 'approval',
  approvalId,
  title: 'Run rm -rf C:\\secret\\project',
  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
})
const decision = (id: string): AgentEvent => ({
  type: 'decision_request',
  request: { id, message: 'Which database password should I use?', questions: [] }
})

describe('needs-human event mapping', () => {
  test('raises the four session kinds and resolves each by its own key', () => {
    assert.deepEqual(needsHumanChanges('n1', approval('a1')), [
      { type: 'raise', condition: { key: 'approval:n1:a1', kind: 'approval', chatId: 'n1' } }
    ])
    assert.deepEqual(needsHumanChanges('n1', { type: 'approval_resolved', approvalId: 'a1' }), [
      { type: 'resolve', key: 'approval:n1:a1' }
    ])
    assert.deepEqual(needsHumanChanges('n1', decision('d1')), [
      { type: 'raise', condition: { key: 'decision:n1:d1', kind: 'decision', chatId: 'n1' } }
    ])
    assert.deepEqual(needsHumanChanges('n1', { type: 'decision_resolved', requestId: 'd1' }), [
      { type: 'resolve', key: 'decision:n1:d1' }
    ])
    assert.deepEqual(needsHumanChanges('n1', { type: 'status', status: 'auth_required' }), [
      { type: 'raise', condition: { key: 'sign-in:n1', kind: 'sign-in', chatId: 'n1' } }
    ])
    assert.deepEqual(needsHumanChanges('n1', { type: 'status', status: 'ready' }), [
      { type: 'resolve', key: 'sign-in:n1' }
    ])
  })

  test('an exiting session takes everything it held with it', () => {
    assert.deepEqual(needsHumanChanges('n1', { type: 'status', status: 'exited' }), [
      { type: 'resolve-chat', chatId: 'n1', kinds: ['approval', 'decision', 'sign-in'] }
    ])
  })

  test('a finished or failed turn is not a needs-human event', () => {
    assert.deepEqual(needsHumanChanges('n1', { type: 'turn_complete', stopReason: 'end_turn' }), [])
    assert.deepEqual(needsHumanChanges('n1', { type: 'turn_failed', turnId: 't', message: 'boom' }), [])
    assert.deepEqual(needsHumanChanges('n1', { type: 'message', role: 'assistant', messageId: 'm', text: 'hi' }), [])
  })

  test('an orchestrator notifies for open questions and the checkpoint, never for pinned answers', () => {
    assert.deepEqual(
      needsHumanFromOrchestration('o1', {
        spawnCheckpoint: { used: 20, budget: 20 },
        openQuestions: [{ id: 'Q1' }, { id: 'A1', kind: 'answer' }, { id: 'Q2' }]
      }),
      [
        { key: 'question:o1:Q1', kind: 'question', chatId: 'o1' },
        { key: 'question:o1:Q2', kind: 'question', chatId: 'o1' },
        { key: 'checkpoint:o1:20', kind: 'checkpoint', chatId: 'o1' }
      ]
    )
    assert.deepEqual(needsHumanFromOrchestration('o1', {}), [])
  })
})

describe('needs-human deep links', () => {
  test('land on the chat, or on an orchestrator questions view, as the phone routes them', () => {
    assert.deepEqual(routeFromPathname(needsHumanPath({ kind: 'approval', chatId: 'node/1' })), {
      screen: 'chat',
      chatId: 'node/1'
    })
    assert.deepEqual(routeFromPathname(needsHumanPath({ kind: 'question', chatId: 'o1' })), {
      screen: 'chat',
      chatId: 'o1',
      view: 'questions'
    })
  })
})

describe('needs-human payload', () => {
  const labels = (chatId: string): { chat: string; project: string } | undefined =>
    chatId === 'n1' ? { chat: 'Fix   login\nbug', project: 'toucan' } : undefined

  test('carries the kind and the chat name, and nothing an agent wrote', () => {
    const conditions: NeedsHumanCondition[] = [{ key: 'approval:n1:a1', kind: 'approval', chatId: 'n1' }]
    const payload = needsHumanPayload(conditions, labels, 'host-1')
    assert.deepEqual(payload, {
      v: 1,
      title: 'Toucan needs you',
      body: 'Tool permission · toucan / Fix login bug',
      url: '/chats/n1?host=host-1',
      tag: 'toucan:host-1:n1'
    })
    const serialized = JSON.stringify(payload)
    for (const secret of ['rm -rf', 'secret', 'password', 'C:\\']) assert.ok(!serialized.includes(secret), secret)
    // Exactly these keys: a field added later has to be added here on purpose.
    assert.deepEqual(Object.keys(payload!).sort(), ['body', 'tag', 'title', 'url', 'v'])
  })

  test('clips a long chat title and drops a host id that is not a plain token', () => {
    const payload = needsHumanPayload(
      [{ key: 'sign-in:n2', kind: 'sign-in', chatId: 'n2' }],
      () => ({ chat: 'x'.repeat(200) }),
      '../evil?x=1'
    )
    assert.equal(payload?.url, '/chats/n2')
    assert.ok(payload!.body.length < 90)
  })

  test('folds several waits into one notification', () => {
    const one = needsHumanPayload(
      [
        { key: 'approval:n1:a1', kind: 'approval', chatId: 'n1' },
        { key: 'decision:n1:d1', kind: 'decision', chatId: 'n1' }
      ],
      labels
    )
    assert.equal(one?.title, 'Toucan needs you (2)')
    assert.equal(one?.url, '/chats/n1')
    const spread = needsHumanPayload(
      [
        { key: 'approval:n1:a1', kind: 'approval', chatId: 'n1' },
        { key: 'question:o1:Q1', kind: 'question', chatId: 'o1' },
        { key: 'checkpoint:o1:20', kind: 'checkpoint', chatId: 'o1' },
        { key: 'sign-in:n3', kind: 'sign-in', chatId: 'n3' },
        { key: 'sign-in:n4', kind: 'sign-in', chatId: 'n4' }
      ],
      labels,
      'h'
    )
    assert.equal(spread?.title, 'Toucan needs you (5)')
    assert.equal(spread?.url, '/?host=h')
    assert.equal(spread?.tag, 'toucan:h')
    assert.match(spread!.body, /and 2 more$/)
    assert.equal(needsHumanPayload([], labels), null)
    const questions = needsHumanPayload(
      [
        { key: 'question:o1:Q1', kind: 'question', chatId: 'o1' },
        { key: 'question:o1:Q2', kind: 'question', chatId: 'o1' }
      ],
      labels
    )
    assert.equal(questions?.url, '/chats/o1/questions')
  })

  test('the service worker only ever opens a path on its own origin', () => {
    const good = needsHumanTestPayload('h')
    assert.deepEqual(parseNeedsHumanPushPayload(JSON.stringify(good)), good)
    for (const url of ['https://evil.example/', '//evil.example/x', 'javascript:alert(1)', '/\\evil.example'])
      assert.equal(parseNeedsHumanPushPayload(JSON.stringify({ ...good, url })), null, url)
    assert.equal(parseNeedsHumanPushPayload('not json'), null)
    assert.equal(parseNeedsHumanPushPayload(JSON.stringify({ ...good, v: 2 })), null)
  })
})

describe('needs-human notifier', () => {
  function harness(overrides: { active?: boolean; attended?: boolean } = {}) {
    let clock = 0
    const timers: { at: number; callback: () => void }[] = []
    const sent: string[][] = []
    const state = { active: overrides.active ?? true, attended: overrides.attended ?? false }
    const notifier = createNeedsHumanNotifier({
      deliver: (conditions) => sent.push(conditions.map((condition) => condition.key)),
      active: () => state.active,
      attended: () => state.attended,
      graceMs: 5_000,
      foldMs: 30_000,
      now: () => clock,
      setTimer: (callback, ms) => {
        const timer = { at: clock + ms, callback }
        timers.push(timer)
        return timer
      },
      clearTimer: (handle) => timers.splice(timers.indexOf(handle as (typeof timers)[number]), 1)
    })
    const advance = (ms: number): void => {
      clock += ms
      for (;;) {
        const due = timers.filter((timer) => timer.at <= clock).sort((a, b) => a.at - b.at)[0]
        if (!due) return
        timers.splice(timers.indexOf(due), 1)
        due.callback()
      }
    }
    return { notifier, sent, state, advance }
  }

  test('one push per condition, however often it is restated', () => {
    const { notifier, sent, advance } = harness()
    notifier.observe('n1', approval('a1'))
    notifier.observe('n1', approval('a1'))
    advance(5_000)
    notifier.observe('n1', approval('a1'))
    advance(60_000)
    assert.deepEqual(sent, [['approval:n1:a1']])
  })

  test('a condition resolved within the grace period never leaves the desk, and resolving never notifies', () => {
    const { notifier, sent, advance } = harness()
    notifier.observe('n1', approval('a1'))
    advance(2_000)
    notifier.observe('n1', { type: 'approval_resolved', approvalId: 'a1' })
    advance(60_000)
    notifier.observe('n1', decision('d1'))
    advance(5_000)
    notifier.observe('n1', { type: 'decision_resolved', requestId: 'd1' })
    advance(60_000)
    assert.deepEqual(sent, [['decision:n1:d1']])
  })

  test('a burst folds into one push, and the next waits out the fold window', () => {
    const { notifier, sent, advance } = harness()
    notifier.observe('n1', approval('a1'))
    notifier.observe('n2', { type: 'status', status: 'auth_required' })
    advance(5_000)
    assert.deepEqual(sent, [['approval:n1:a1', 'sign-in:n2']])
    notifier.observe('n3', decision('d1'))
    notifier.reconcileOrchestration('o1', [{ key: 'question:o1:Q1', kind: 'question', chatId: 'o1' }])
    advance(10_000)
    assert.equal(sent.length, 1)
    advance(19_999)
    assert.equal(sent.length, 1)
    advance(1)
    assert.deepEqual(sent[1], ['decision:n3:d1', 'question:o1:Q1'])
  })

  test('each of the five kinds produces a push', () => {
    const { notifier, sent, advance } = harness()
    notifier.observe('n1', approval('a1'))
    advance(30_000)
    notifier.observe('n1', decision('d1'))
    advance(30_000)
    notifier.observe('n2', { type: 'status', status: 'auth_required' })
    advance(30_000)
    notifier.reconcileOrchestration('o1', needsHumanFromOrchestration('o1', { openQuestions: [{ id: 'Q1' }] }))
    advance(30_000)
    notifier.reconcileOrchestration(
      'o1',
      needsHumanFromOrchestration('o1', { openQuestions: [{ id: 'Q1' }], spawnCheckpoint: { used: 20, budget: 20 } })
    )
    advance(30_000)
    assert.deepEqual(sent, [
      ['approval:n1:a1'],
      ['decision:n1:d1'],
      ['sign-in:n2'],
      ['question:o1:Q1'],
      ['checkpoint:o1:20']
    ])
  })

  test('an orchestration re-published unchanged does not re-notify; a resolved question drops out', () => {
    const { notifier, sent, advance } = harness()
    const q1 = { key: 'question:o1:Q1', kind: 'question', chatId: 'o1' } as const
    notifier.reconcileOrchestration('o1', [q1])
    advance(5_000)
    notifier.reconcileOrchestration('o1', [q1])
    advance(60_000)
    notifier.reconcileOrchestration('o1', [])
    advance(60_000)
    // Pinned again under the same id would be a different question, but ids are never reused.
    notifier.reconcileOrchestration('o1', [{ key: 'question:o1:Q2', kind: 'question', chatId: 'o1' }])
    advance(60_000)
    assert.deepEqual(sent, [['question:o1:Q1'], ['question:o1:Q2']])
  })

  test('nothing is sent while push is inactive, and enabling later releases no backlog', () => {
    const { notifier, sent, state, advance } = harness({ active: false })
    notifier.observe('n1', approval('a1'))
    advance(60_000)
    state.active = true
    notifier.observe('n1', approval('a1'))
    advance(60_000)
    assert.deepEqual(sent, [])
    notifier.observe('n1', approval('a2'))
    advance(60_000)
    assert.deepEqual(sent, [['approval:n1:a2']])
  })

  test('an attended desktop is not paged, but a wait still pending when the user leaves is', () => {
    const { notifier, sent, state, advance } = harness({ attended: true })
    notifier.observe('n1', approval('a1'))
    notifier.observe('n2', approval('a2'))
    advance(60_000)
    assert.deepEqual(sent, [])
    // Answered at the desk: gone before the user leaves, so never pushed.
    notifier.observe('n2', { type: 'approval_resolved', approvalId: 'a2' })
    state.attended = false
    advance(30_000)
    assert.deepEqual(sent, [['approval:n1:a1']])
  })

  test('an exiting session retires its pending conditions before they are sent', () => {
    const { notifier, sent, advance } = harness()
    notifier.observe('n1', approval('a1'))
    notifier.observe('n1', { type: 'status', status: 'exited' })
    advance(60_000)
    assert.deepEqual(sent, [])
  })
})
