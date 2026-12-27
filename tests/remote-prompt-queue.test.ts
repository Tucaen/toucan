import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { createRemotePromptQueue } from '../src/main/remote/remote-prompt-queue'
import { parseRemoteChatClientMessage, parseRemoteChatServerMessage } from '../src/shared/remote-chat'

function queue() {
  let next = 0
  return createRemotePromptQueue(() => `q${++next}`)
}

test('entries wait per chat, in order, and are claimed oldest first', () => {
  const q = queue()
  q.enqueue('a', 'one')
  q.enqueue('a', 'two')
  q.enqueue('b', 'other')
  assert.deepEqual(
    q.list('a').map((e) => e.text),
    ['one', 'two']
  )
  assert.equal(q.take('a')?.text, 'one')
  assert.deepEqual(
    q.list('a').map((e) => e.text),
    ['two']
  )
  assert.deepEqual(
    q.list('b').map((e) => e.text),
    ['other']
  )
  assert.equal(q.take('missing'), undefined)
})

test('edit and withdraw only touch a waiting entry', () => {
  const q = queue()
  const entry = q.enqueue('a', 'one')
  assert.equal(q.edit('a', entry.id, 'one!'), true)
  assert.equal(q.list('a')[0]?.text, 'one!')
  assert.equal(q.withdraw('a', entry.id), true)
  assert.equal(q.withdraw('a', entry.id), false)
  assert.equal(q.edit('a', entry.id, 'late'), false)
  assert.deepEqual(q.list('a'), [])
})

test('a refused delivery is restored at the head with its reason, which an edit clears', () => {
  const q = queue()
  q.enqueue('a', 'one')
  q.enqueue('a', 'two')
  const claimed = q.take('a')!
  q.restore('a', claimed, 'not ready')
  assert.deepEqual(q.list('a'), [
    { id: 'q1', text: 'one', failure: 'not ready' },
    { id: 'q2', text: 'two' }
  ])
  q.edit('a', 'q1', 'one!')
  assert.deepEqual(q.list('a')[0], { id: 'q1', text: 'one!' })
})

test('queue frames round-trip through the shared parsers and junk is rejected', () => {
  assert.deepEqual(
    parseRemoteChatServerMessage(
      JSON.stringify({ type: 'queue', items: [{ id: 'q1', text: 'x', failure: 'no' }, { id: 'q2', text: 'y' }, 3] })
    ),
    {
      type: 'queue',
      items: [
        { id: 'q1', text: 'x', failure: 'no' },
        { id: 'q2', text: 'y' }
      ]
    }
  )
  assert.deepEqual(
    parseRemoteChatClientMessage(JSON.stringify({ type: 'queue_edit', requestId: 'r', id: 'q1', text: 'y' })),
    {
      type: 'queue_edit',
      requestId: 'r',
      id: 'q1',
      text: 'y'
    }
  )
  assert.deepEqual(parseRemoteChatClientMessage(JSON.stringify({ type: 'queue_withdraw', requestId: 'r', id: 'q1' })), {
    type: 'queue_withdraw',
    requestId: 'r',
    id: 'q1'
  })
  assert.equal(parseRemoteChatClientMessage(JSON.stringify({ type: 'queue_edit', requestId: 'r', id: 'q1' })), null)
  assert.equal(parseRemoteChatClientMessage(JSON.stringify({ type: 'queue_withdraw', requestId: 'r', id: '' })), null)
})
