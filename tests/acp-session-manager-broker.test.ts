import { strict as assert } from 'node:assert'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'vitest'
import type { WebContents } from 'electron'
import { createAcpSessionManager, startingProgressFrom } from '../src/main/acp-session-manager'
import { createAgentEventBroker } from '../src/main/agent-event-broker'
import { spawnAgentProcess } from '../src/main/agent-process'
import type { SessionOutcomeContext } from '../src/main/session-outcome-indexer'
import type { AgentEvent, AgentEventEnvelope } from '../src/shared/agent'
import { foldAgentEvent, initialAgentTranscriptState } from '../src/shared/agent-transcript'
import { installAdapterStub, installScriptedAdapter } from './helpers/scripted-adapter'

/**
 * An adapter whose prompt turn parks on an approval (so it is provably still working), optionally
 * echoing the prompt back as a live `user_message_chunk` the way a provider might, and optionally
 * advertising the steering extension so a follow-up can be injected into the open turn.
 */
function promptingAdapter(appPath: string, behaviour: { echoPrompt?: boolean; steering?: boolean }): void {
  const directory = join(appPath, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'index.js'),
    `
const readline = require('node:readline')
const lines = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let pendingPrompt
lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: {
      protocolVersion: 1,
      agentCapabilities: {},
      authMethods: [],
      ${behaviour.steering ? '_meta: { steering: { supported: true } },' : ''}
    } })
  } else if (request.method === 'session/new') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session' } })
  } else if (request.method === 'session/prompt') {
    pendingPrompt = request.id
    ${
      behaviour.echoPrompt
        ? `send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: request.params.sessionId,
      update: { sessionUpdate: 'user_message_chunk', content: request.params.prompt[0] }
    } })`
        : ''
    }
    send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {
      sessionId: request.params.sessionId,
      toolCall: { toolCallId: 'call-1', title: 'Run npm test', kind: 'execute' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    } })
  } else if (request.method === '_session/steering') {
    send({ jsonrpc: '2.0', id: request.id, result: { outcome: 'injected' } })
  } else if (request.method === undefined && request.id === 900) {
    send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8'
  )
}

/**
 * An adapter whose prompt turn parks on a form elicitation instead of a permission request, so a
 * structured question set can be answered against a real session rather than a stub.
 */
function elicitingAdapter(appPath: string, url?: string): void {
  const directory = join(appPath, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'index.js'),
    `
const readline = require('node:readline')
const lines = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let pendingPrompt
lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (request.method === 'session/new') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session' } })
  } else if (request.method === 'session/prompt') {
    pendingPrompt = request.id
    if ('${url ?? ''}') {
      send({ jsonrpc: '2.0', id: 901, method: 'elicitation/create', params: {
        mode: 'url', url: '${url ?? ''}', message: 'Open this link',
        sessionId: request.params.sessionId, elicitationId: 'link-1'
      } })
      return
    }
    send({ jsonrpc: '2.0', id: 901, method: 'elicitation/create', params: {
      mode: 'form',
      sessionId: request.params.sessionId,
      message: 'Please answer the following questions.',
      requestedSchema: {
        type: 'object',
        required: ['scope'],
        properties: {
          scope: {
            type: 'string',
            title: 'Scope',
            description: 'Read-only first?',
            oneOf: [{ const: 'Read-only', title: 'Read-only' }, { const: 'Complete CRUD', title: 'Complete CRUD' }]
          }
        }
      }
    } })
  } else if (request.method === undefined && request.id === 901) {
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'live-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(request.error ?? request.result) } }
    } })
    send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8'
  )
}

async function until<T>(get: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = get()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition not reached')
}

test('a non-web URL elicitation is answered as not shown, never as the user declining it', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-unsafe-url-'))
  elicitingAdapter(appPath, 'file:///C:/outside.txt')
  const events: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => events.push(envelope.event)
  } as unknown as WebContents
  const manager = createAcpSessionManager({ appPath })
  try {
    assert.equal((await manager.create({ id: 'node', provider: 'claude', cwd: appPath }, owner)).ok, true)
    assert.equal((await manager.prompt('node', 'open link')).ok, true)
    assert.equal(
      events.some((event) => event.type === 'auth_link'),
      false
    )
    // `decline` is the user's own refusal to the adapter; an error is a request they never saw.
    const answer = events.find((event) => event.type === 'message' && event.text.startsWith('{'))
    assert.ok(answer && answer.type === 'message')
    assert.ok(!answer.text.includes('decline'))
    assert.match(answer.text, /could not show this request to the user/i)
    await manager.openAuthLink('custom-app:launch')
  } finally {
    manager.killAll()
  }
})

test('agent events fan out to broker subscribers, the owning renderer among them', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-fanout-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const ownerEvents: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => ownerEvents.push(envelope.event)
  } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    const result = await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)

    assert.equal(result.status, 'ready')
    assert.ok(remote.some((event) => event.type === 'session' && event.sessionId === 'live-session'))
    // The renderer is one subscriber among N: it sees exactly the fanned-out stream.
    assert.deepEqual(ownerEvents, remote)
    assert.equal(broker.snapshot('node-1')?.status, 'ready')
  } finally {
    manager.killAll()
  }
})

test('an approval answered via one client is reflected in every subscriber stream and the snapshot', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-approval-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const ownerEvents: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => ownerEvents.push(envelope.event)
  } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', 'run the tests')
    const approval = await until(() =>
      remote.find((event): event is Extract<AgentEvent, { type: 'approval' }> => event.type === 'approval')
    )
    assert.equal(broker.snapshot('node-1')?.approval?.id, approval.approvalId)

    for (const optionId of ['allow_always', '', 'x'.repeat(1025)]) {
      assert.equal(manager.resolveApproval('node-1', approval.approvalId, optionId).ok, false)
      assert.equal(broker.snapshot('node-1')?.approval?.id, approval.approvalId)
    }

    // Answered here on behalf of "another client": the same operation IPC delegates to.
    manager.resolveApproval('node-1', approval.approvalId, 'allow')
    const result = await turn

    assert.equal(result.ok, true)
    const resolved = { type: 'approval_resolved', approvalId: approval.approvalId }
    assert.deepEqual(
      remote.filter((event) => event.type === 'approval_resolved'),
      [resolved]
    )
    assert.deepEqual(
      ownerEvents.filter((event) => event.type === 'approval_resolved'),
      [resolved]
    )
    assert.equal(broker.snapshot('node-1')?.approval, null)
  } finally {
    manager.killAll()
  }
})

test('killing a session closes its broker channel so a later incarnation starts clean', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-close-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const stale: AgentEvent[] = []
  broker.subscribe('node-1', (event) => stale.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    manager.kill('node-1')
    assert.equal(broker.snapshot('node-1'), null)

    const before = stale.length
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    // The old subscription was retired with the session; only a fresh subscribe would see the new one.
    assert.equal(stale.length, before)
    assert.equal(broker.snapshot('node-1')?.status, 'ready')
  } finally {
    manager.killAll()
  }
})

/**
 * An in-process adapter that completes the handshake (so a session is fully established without a
 * child process) and whose stderr the test drives. Optionally logs a diagnostic line while still
 * answering `initialize`, the way a real adapter reports progress during its handshake.
 */
function stderrControlledAdapter(behaviour: { handshakeDiagnostic?: string }): {
  spawnAgent: () => ChildProcessWithoutNullStreams
  stderr: () => PassThrough | undefined
} {
  let stderr: PassThrough | undefined
  return {
    stderr: () => stderr,
    spawnAgent: () => {
      const child = new PassThrough() as unknown as ChildProcessWithoutNullStreams & { kill(): boolean }
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      stderr = new PassThrough()
      stdin.setEncoding('utf8')
      stdin.on('data', (data: string) => {
        for (const line of data.split('\n').filter(Boolean)) {
          const request = JSON.parse(line) as { id?: number; method?: string }
          if (request.method === 'initialize' && behaviour.handshakeDiagnostic) {
            stderr?.write(`${behaviour.handshakeDiagnostic}\n`)
          }
          const result =
            request.method === 'initialize'
              ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
              : request.method === 'session/new'
                ? { sessionId: 'live-session' }
                : undefined
          if (result !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
        }
      })
      Object.assign(child, { stdin, stdout, stderr, kill: () => true })
      return child
    }
  }
}

test("a killed adapter's straggling stderr cannot resurrect the closed broker channel", async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-straggler-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  // The session is fully established before the kill: the leak this locks down needs no pending
  // create to sweep up after it.
  const adapter = stderrControlledAdapter({})
  const manager = createAcpSessionManager({ appPath, broker, spawnAgent: adapter.spawnAgent })

  const result = await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
  assert.equal(result.status, 'ready')
  manager.kill('node-1')

  // Await actual delivery: the manager's own 'data' listener runs first (it was attached first).
  const delivered = new Promise((resolve) => adapter.stderr()?.once('data', resolve))
  adapter.stderr()?.write('late diagnostic after kill\n')
  await delivered

  assert.equal(broker.snapshot('node-1'), null)
})

test('startPrompt reports delivery immediately and refuses a second prompt while the turn runs', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-start-prompt-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)

    // This adapter parks the turn on an approval, so the turn is provably still open below.
    assert.deepEqual(manager.startPrompt('node-1', 'run the tests'), { ok: true })
    const approval = await until(() =>
      remote.find((event): event is Extract<AgentEvent, { type: 'approval' }> => event.type === 'approval')
    )

    // The busy policy the phone's composer reflects: refused with a reason, never queued here and
    // never steered into the turn in flight.
    assert.deepEqual(manager.startPrompt('node-1', 'and also this'), {
      ok: false,
      message: 'The agent session is busy.',
      undelivered: true
    })

    manager.resolveApproval('node-1', approval.approvalId, 'allow')
    // The turn's own outcome arrives as events, which is the only channel a remote client has.
    await until(() => remote.find((event) => event.type === 'turn_complete'))
    await until(() => remote.some((event) => event.type === 'status' && event.status === 'ready') || undefined)

    // Idle again, so the same session accepts the next prompt.
    assert.deepEqual(manager.startPrompt('node-1', 'now this'), { ok: true })
  } finally {
    manager.killAll()
  }
})

test('startPrompt refuses a session that does not exist instead of dropping the message', () => {
  const manager = createAcpSessionManager({ appPath: mkdtempSync(join(tmpdir(), 'toucan-broker-no-session-')) })
  assert.deepEqual(manager.startPrompt('nobody', 'hello'), {
    ok: false,
    message: 'The agent session is not ready.',
    undelivered: true
  })
})

const userMessages = (events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'message' }>> =>
  events.filter(
    (event): event is Extract<AgentEvent, { type: 'message' }> => event.type === 'message' && event.role === 'user'
  )

test('an accepted prompt publishes exactly one host-authored user message to every subscriber and the snapshot', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-user-message-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const ownerEvents: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => ownerEvents.push(envelope.event)
  } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    assert.deepEqual(manager.startPrompt('node-1', 'run the tests'), { ok: true })
    const approval = await until(() => remote.find((event) => event.type === 'approval'))
    assert.ok(approval)

    // A refused prompt is not a message anyone sent, so it publishes nothing.
    assert.equal(manager.startPrompt('node-1', 'and also this').ok, false)

    const published = userMessages(remote)
    assert.equal(published.length, 1)
    assert.equal(published[0].text, 'run the tests')
    assert.ok(published[0].messageId.length > 0)
    assert.deepEqual(userMessages(ownerEvents), published)
    // The message is accepted before the turn is reported as working, so a transcript folded from
    // the stream places it ahead of everything the turn produces.
    assert.ok(
      remote.indexOf(published[0]) < remote.findIndex((event) => event.type === 'status' && event.status === 'working')
    )
    // A late joiner reads it from the snapshot, in transcript position.
    const snapshot = broker.snapshot('node-1')
    assert.deepEqual(
      snapshot?.messages.filter((message) => message.role === 'user').map((message) => message.text),
      ['run the tests']
    )
    assert.deepEqual(snapshot?.transcript[0], { type: 'message', id: published[0].messageId, role: 'user' })
  } finally {
    manager.killAll()
  }
})

test('an adapter that echoes the prompt back live does not make a second user message', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-echo-'))
  promptingAdapter(appPath, { echoPrompt: true })
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', 'run the tests')
    const approval = await until(() =>
      remote.find((event): event is Extract<AgentEvent, { type: 'approval' }> => event.type === 'approval')
    )
    manager.resolveApproval('node-1', approval.approvalId, 'allow')
    await turn

    assert.deepEqual(
      userMessages(remote).map((message) => message.text),
      ['run the tests']
    )
    assert.equal(broker.snapshot('node-1')?.messages.filter((message) => message.role === 'user').length, 1)
  } finally {
    manager.killAll()
  }
})

test('a follow-up steered into a working turn is published as a user message when the adapter accepts it', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-steered-'))
  promptingAdapter(appPath, { steering: true })
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', 'run the tests')
    const approval = await until(() =>
      remote.find((event): event is Extract<AgentEvent, { type: 'approval' }> => event.type === 'approval')
    )
    assert.deepEqual(await manager.steerWhenBusy('node-1', 'and also lint'), { ok: true })
    manager.resolveApproval('node-1', approval.approvalId, 'allow')
    await turn

    assert.deepEqual(
      userMessages(remote).map((message) => message.text),
      ['run the tests', 'and also lint']
    )
    const [first, second] = userMessages(remote)
    assert.notEqual(first.messageId, second.messageId)
  } finally {
    manager.killAll()
  }
})

/**
 * Answering the same request from two clients at once - the desktop and a phone - is the race the
 * remote surface makes possible, so the pending-request map is where it has to be decided. Both
 * cases below assert the same three things: exactly one answer reaches the provider, the loser is
 * told why, and every subscriber sees one resolution.
 */
test('two clients answering one approval: the first wins, the second is refused, the provider hears one answer', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-approval-race-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', 'run the tests')
    const approval = await until(() =>
      remote.find((event): event is Extract<AgentEvent, { type: 'approval' }> => event.type === 'approval')
    )

    assert.deepEqual(manager.resolveApproval('node-1', approval.approvalId, 'allow'), { ok: true })
    // The second device answering the card it was still showing. Refused, not sent twice.
    const loser = manager.resolveApproval('node-1', approval.approvalId, 'reject')
    assert.equal(loser.ok, false)
    assert.match(loser.message ?? '', /already answered/)

    assert.equal((await turn).ok, true)
    // One resolution reaches every subscriber, so the loser's card retires from the same source.
    assert.equal(remote.filter((event) => event.type === 'approval_resolved').length, 1)
    assert.equal(broker.snapshot('node-1')?.approval, null)
  } finally {
    manager.killAll()
  }
})

test('two clients answering one structured question set: one answer reaches the agent', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-decision-race-'))
  elicitingAdapter(appPath)
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const remote: AgentEvent[] = []
  broker.subscribe('node-1', (event) => remote.push(event))
  const manager = createAcpSessionManager({ appPath, broker })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', 'ask me')
    const request = await until(() =>
      remote.find(
        (event): event is Extract<AgentEvent, { type: 'decision_request' }> => event.type === 'decision_request'
      )
    )
    assert.deepEqual(
      broker.snapshot('node-1')?.decisionRequests.map((pending) => pending.id),
      [request.request.id]
    )

    assert.deepEqual(manager.resolveElicitation('node-1', request.request.id, { scope: 'Read-only' }), { ok: true })
    const loser = manager.resolveElicitation('node-1', request.request.id, { scope: 'Complete CRUD' })
    assert.equal(loser.ok, false)
    assert.match(loser.message ?? '', /already answered/)

    assert.equal((await turn).ok, true)
    assert.equal(remote.filter((event) => event.type === 'decision_resolved').length, 1)
    assert.deepEqual(broker.snapshot('node-1')?.decisionRequests, [])
  } finally {
    manager.killAll()
  }
})

test('answering a request on a session that is not running is refused rather than ignored', () => {
  const manager = createAcpSessionManager({ appPath: mkdtempSync(join(tmpdir(), 'toucan-broker-absent-')) })
  assert.match(manager.resolveApproval('nope', 'approval-1', 'allow').message ?? '', /not running/)
  assert.match(manager.resolveElicitation('nope', 'request-1').message ?? '', /not running/)
})

test('adapter stderr arriving after the session is ready cannot regress its status to starting (#158)', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-late-stderr-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const delivered: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => delivered.push(envelope.event)
  } as unknown as WebContents
  const adapter = stderrControlledAdapter({})
  const manager = createAcpSessionManager({ appPath, broker, spawnAgent: adapter.spawnAgent })

  try {
    const result = await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    assert.equal(result.status, 'ready')
    const before = delivered.length

    // stderr and stdout are separate pipes: the adapter's `[session/load]` timing log routinely
    // lands after the `session/load` response that made the session ready.
    const received = new Promise((resolve) => adapter.stderr()?.once('data', resolve))
    adapter.stderr()?.write('[session/load] sessionId=abc phase=replay durationMs=1596 totalMs=1596\n')
    await received

    assert.equal(broker.snapshot('node-1')?.status, 'ready')
    assert.deepEqual(
      delivered.slice(before).filter((event) => event.type === 'status'),
      [],
      'a late diagnostic must not be published as a status change'
    )
  } finally {
    manager.killAll()
  }
})

test('adapter stderr during the handshake still surfaces as starting progress', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-handshake-stderr-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const delivered: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => delivered.push(envelope.event)
  } as unknown as WebContents
  const adapter = stderrControlledAdapter({ handshakeDiagnostic: 'Loading provider credentials...' })
  const manager = createAcpSessionManager({ appPath, broker, spawnAgent: adapter.spawnAgent })

  try {
    const result = await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    assert.equal(result.status, 'ready')
    assert.ok(
      delivered.some(
        (event) =>
          event.type === 'status' && event.status === 'starting' && event.message === 'Loading provider credentials...'
      ),
      'handshake diagnostics are the only progress a user sees while the session opens'
    )
    assert.equal(broker.snapshot('node-1')?.status, 'ready')
  } finally {
    manager.killAll()
  }
})

test("the adapter's advisory claude auth status diagnostics never reach the node as progress", async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-auth-probe-stderr-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const delivered: AgentEvent[] = []
  const owner = {
    isDestroyed: () => false,
    send: (_channel: string, envelope: AgentEventEnvelope) => delivered.push(envelope.event)
  } as unknown as WebContents
  const adapter = stderrControlledAdapter({ handshakeDiagnostic: 'claude auth status returned unparseable output' })
  const manager = createAcpSessionManager({ appPath, broker, spawnAgent: adapter.spawnAgent })

  try {
    const result = await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    assert.equal(result.status, 'ready')
    assert.ok(
      !delivered.some((event) => event.type === 'status' && (event.message ?? '').includes('claude auth status')),
      'a failed auth probe changes nothing on screen, so it must not be published as a hint'
    )
  } finally {
    manager.killAll()
  }
})

test('a stderr chunk keeps the lines around an ignored diagnostic', () => {
  assert.equal(
    startingProgressFrom('claude auth status returned unparseable output\nLoading provider credentials...'),
    'Loading provider credentials...'
  )
  assert.equal(startingProgressFrom('claude auth status failed: ENOENT\n'), undefined)
  assert.equal(startingProgressFrom('   \n'), undefined)
})

test('the session outcome index is handed each session with the live conversation id', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-outcomes-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const watched: { sessionId: string; context: () => SessionOutcomeContext | null }[] = []
  const manager = createAcpSessionManager({
    appPath,
    broker,
    sessionOutcomes: {
      watch: (sessionId, context) => {
        watched.push({ sessionId, context })
        return { idle: () => Promise.resolve(), recordWrites: () => {}, finalize: () => {} }
      }
    }
  })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)

    assert.equal(watched.length, 1)
    assert.equal(watched[0].sessionId, 'node-1')
    // Read at the boundary rather than captured at create: the provider names the conversation
    // only once the session has opened.
    assert.deepEqual(watched[0].context(), {
      provider: 'claude',
      conversationId: 'live-session',
      projectPath: appPath
    })
  } finally {
    manager.killAll()
  }

  // Closing the session retires the index's subscription with every other one.
  assert.equal(broker.snapshot('node-1'), null)
  assert.equal(watched[0].context(), null)
})

/** An adapter whose turn reports one file edit and one file read, then finishes. */
function toolCallingAdapter(appPath: string): void {
  const directory = join(appPath, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'index.js'),
    `
const readline = require('node:readline')
const lines = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (request.method === 'session/new') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session' } })
  } else if (request.method === 'session/prompt') {
    const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: request.params.sessionId, update: u } })
    update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Edit', kind: 'edit', locations: [{ path: 'src/a.ts' }] })
    update({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'Read', kind: 'read', locations: [{ path: 'src/b.ts' }] })
    update({ sessionUpdate: 'tool_call', toolCallId: 'c3', title: 'Search', kind: 'search', locations: [{ path: 'src/c.ts' }] })
    send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8'
  )
}

test('only file-writing tool calls reach the outcome index', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-writes-'))
  toolCallingAdapter(appPath)
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const written: string[] = []
  let finalized = 0
  const manager = createAcpSessionManager({
    appPath,
    sessionOutcomes: {
      watch: () => ({
        idle: () => Promise.resolve(),
        recordWrites: (paths) => {
          written.push(...paths)
        },
        finalize: () => {
          finalized += 1
        }
      })
    }
  })

  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    await manager.prompt('node-1', 'Edit one file and read two others.')

    // `src/b.ts` was read and `src/c.ts` searched: having looked at a file is not having written it.
    assert.deepEqual(written, [join(appPath, 'src', 'a.ts')])
  } finally {
    manager.killAll()
  }

  // The adapter process exiting retires no broker channel, so its own exit is the only thing that
  // can tell the index this session is over.
  await until(() => finalized > 0)
})

/**
 * An adapter with a permission request and a question open at once, and the two ways a prompt ends
 * that nobody answered: Stop, where both real adapters withdraw what they asked with
 * `$/cancel_request` before the turn settles, and the process dying under it.
 */
function abandoningAdapter(appPath: string): void {
  installScriptedAdapter(appPath, 'claude-agent-acp', {
    prelude: 'let pendingPrompt',
    handleRequest: `
  if (request.method === 'session/new' || request.method === 'session/load') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session' } })
  } else if (request.method === 'session/prompt') {
    pendingPrompt = request.id
    const asked = [{ jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {
      sessionId: 'live-session',
      toolCall: { toolCallId: 'call-1', title: 'Run npm test', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
    } }, { jsonrpc: '2.0', id: 901, method: 'elicitation/create', params: {
      mode: 'form', sessionId: 'live-session', message: 'Please answer the following questions.',
      requestedSchema: { type: 'object', properties: { scope: {
        type: 'string', title: 'Scope', oneOf: [{ const: 'Read-only', title: 'Read-only' }]
      } } }
    } }]
    if (request.params.prompt[0].text === 'ask and withdraw at once') {
      const withdrawn = asked.map(({ id }) => ({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }))
      const end = { jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'end_turn' } }
      process.stdout.write([...asked, ...withdrawn, end].map((message) => JSON.stringify(message) + '\\n').join(''))
      return
    }
    asked.forEach(send)
    if (request.params.prompt[0].text === 'ask, then die') setTimeout(() => process.exit(1), 100)
  } else if (request.method === 'session/cancel') {
    for (const requestId of [900, 901]) send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId } })
    send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'cancelled' } })
  }`
  })
}

async function withOpenPrompts(
  prompt: string,
  run: (session: {
    manager: ReturnType<typeof createAcpSessionManager>
    broker: ReturnType<typeof createAgentEventBroker>
    events: AgentEvent[]
    turn: Promise<unknown>
    approvalId: string
    requestId: string
  }) => Promise<void>
): Promise<void> {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-abandoned-'))
  abandoningAdapter(appPath)
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const events: AgentEvent[] = []
  broker.subscribe('node-1', (event) => events.push(event))
  const manager = createAcpSessionManager({ appPath, broker })
  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    const turn = manager.prompt('node-1', prompt).catch(() => undefined)
    const pending = await until(() => {
      const snapshot = broker.snapshot('node-1')
      const request = snapshot?.decisionRequests[0]
      return snapshot?.approval && request ? { approvalId: snapshot.approval.id, requestId: request.id } : undefined
    })
    await run({ manager, broker, events, turn, ...pending })
  } finally {
    manager.killAll()
  }
}

test('prompts the agent withdraws when its turn is stopped are retired for every client', async () => {
  await withOpenPrompts('ask me', async ({ manager, broker, events, turn, approvalId, requestId }) => {
    manager.cancel('node-1')
    await turn

    assert.equal(broker.snapshot('node-1')?.approval, null)
    assert.deepEqual(broker.snapshot('node-1')?.decisionRequests, [])
    assert.deepEqual(
      events.filter((event) => event.type === 'approval_resolved' || event.type === 'decision_resolved'),
      [
        { type: 'approval_resolved', approvalId },
        { type: 'decision_resolved', requestId }
      ]
    )
    // Nobody is waiting on them any more, so a phone still showing the card is told so.
    assert.match(manager.resolveApproval('node-1', approvalId, 'allow').message ?? '', /already answered/)
    assert.match(manager.resolveElicitation('node-1', requestId).message ?? '', /already answered/)
  })
})

test('an adapter that dies with prompts open retires them with the session', async () => {
  await withOpenPrompts('ask, then die', async ({ broker, events, approvalId, requestId }) => {
    await until(() => (broker.snapshot('node-1')?.status === 'exited' ? true : undefined))

    assert.equal(broker.snapshot('node-1')?.approval, null)
    assert.deepEqual(broker.snapshot('node-1')?.decisionRequests, [])
    assert.equal(events.filter((event) => event.type === 'approval_resolved').length, 1)
    assert.ok(events.some((event) => event.type === 'approval_resolved' && event.approvalId === approvalId))
    assert.ok(events.some((event) => event.type === 'decision_resolved' && event.requestId === requestId))
  })
})

test('a prompt withdrawn in the same breath it was asked in is retired too', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-withdrawn-'))
  abandoningAdapter(appPath)
  const broker = createAgentEventBroker()
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents
  const events: AgentEvent[] = []
  broker.subscribe('node-1', (event) => events.push(event))
  const manager = createAcpSessionManager({ appPath, broker })
  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, owner)
    await manager.prompt('node-1', 'ask and withdraw at once')

    assert.equal(events.filter((event) => event.type === 'approval').length, 1)
    assert.equal(events.filter((event) => event.type === 'decision_request').length, 1)
    assert.equal(broker.snapshot('node-1')?.approval, null)
    assert.deepEqual(broker.snapshot('node-1')?.decisionRequests, [])
  } finally {
    manager.killAll()
  }
})

test('a session main stops tells its clients that its open prompts are gone', async () => {
  // Stopping an orchestration kills its ticket sessions from main: their nodes stay on the canvas,
  // and this is the last thing they ever hear about the prompts they were showing.
  await withOpenPrompts('ask me', async ({ manager, events, approvalId, requestId }) => {
    manager.kill('node-1')

    assert.ok(events.some((event) => event.type === 'approval_resolved' && event.approvalId === approvalId))
    assert.ok(events.some((event) => event.type === 'decision_resolved' && event.requestId === requestId))
  })
})

test('a window that reloads over a waiting session is told what it still waits on', async () => {
  await withOpenPrompts('ask me', async ({ manager, events, approvalId, requestId }) => {
    const heard: AgentEvent[] = []
    const reloaded = {
      isDestroyed: () => false,
      send: (_channel: string, envelope: AgentEventEnvelope) => heard.push(envelope.event)
    } as unknown as WebContents
    const before = events.length
    await manager.create({ id: 'node-1', provider: 'claude', cwd: tmpdir() }, reloaded)

    assert.ok(heard.some((event) => event.type === 'approval' && event.approvalId === approvalId))
    assert.ok(heard.some((event) => event.type === 'decision_request' && event.request.id === requestId))
    // Only that window: asking everyone again would wake the orchestrator for the same question.
    assert.equal(
      events.slice(before).some((event) => event.type === 'approval' || event.type === 'decision_request'),
      false
    )
  })
})

/** A window that records what it hears, folded the way its node folds it. */
function recordingWindow(): { owner: WebContents; heard: AgentEvent[]; status(): string } {
  const heard: AgentEvent[] = []
  return {
    owner: {
      isDestroyed: () => false,
      send: (_channel: string, envelope: AgentEventEnvelope) => heard.push(envelope.event)
    } as unknown as WebContents,
    heard,
    status: () => heard.reduce((state, event) => foldAgentEvent(state, event, 0), initialAgentTranscriptState()).status
  }
}

test('a session main stops exits for its clients and keeps its transcript, once', async () => {
  await withOpenPrompts('ask me', async ({ manager, broker, events }) => {
    const closed: string[] = []
    broker.onClosed((id) => closed.push(id))
    manager.stop('node-1')
    manager.stop('node-1')

    const last = events.at(-1)
    assert.equal(last?.type === 'status' && last.status, 'exited')
    assert.equal(events.filter((event) => event.type === 'status' && event.status === 'exited').length, 1)
    assert.equal(
      events.some((event) => event.type === 'error' || event.type.startsWith('turn_')),
      false
    )
    assert.deepEqual(closed, ['node-1'])
    // A phone that opens the chat now joins the ended session, not a fresh one that reads as starting.
    assert.equal(broker.snapshot('node-1')?.status, 'exited')
    assert.equal(broker.snapshot('node-1')?.approval, null)
    assert.deepEqual(manager.liveSessions(), [])

    manager.kill('node-1')
    assert.equal(broker.snapshot('node-1'), null)
  })
})

test('a stopped session relaunched by a reloaded window is heard once', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-reload-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  const manager = createAcpSessionManager({ appPath, broker })
  const window = recordingWindow()
  try {
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, window.owner)
    manager.stop('node-1')
    assert.equal(window.status(), 'exited')

    window.heard.length = 0
    await manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, window.owner)
    assert.equal(window.heard.filter((event) => event.type === 'status' && event.status === 'ready').length, 1)
  } finally {
    manager.killAll()
  }
})

test('a session stopped while its launch waits for its grants exits too', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-stop-launch-'))
  promptingAdapter(appPath, {})
  const broker = createAgentEventBroker()
  let release = (): void => undefined
  const manager = createAcpSessionManager({
    appPath,
    broker,
    projectPathFor: () => new Promise((resolve) => (release = () => resolve(undefined)))
  })
  try {
    const created = manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, recordingWindow().owner)
    manager.stop('node-1')
    release()

    assert.equal((await created).ok, false)
    assert.equal(broker.snapshot('node-1')?.status, 'exited')
  } finally {
    manager.killAll()
  }
})

test('a session whose adapter cannot start, or breaks later, stays readable as exited', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-broken-'))
  promptingAdapter(appPath, {})
  installAdapterStub(appPath, 'codex-acp')
  const broker = createAgentEventBroker()
  const children: ChildProcessWithoutNullStreams[] = []
  const manager = createAcpSessionManager({
    appPath,
    broker,
    spawnAgent: (launch) => {
      children.push(spawnAgentProcess(launch))
      return children.at(-1)!
    }
  })
  const window = recordingWindow()
  try {
    // The stub ends at once, so the handshake fails.
    const result = await manager.create({ id: 'node-1', provider: 'codex', cwd: appPath }, recordingWindow().owner)
    assert.equal(result.status, 'error')
    assert.equal(broker.snapshot('node-1')?.status, 'exited')

    await manager.create({ id: 'node-2', provider: 'claude', cwd: appPath }, window.owner)
    manager.startPrompt('node-2', 'work')
    assert.equal(window.status(), 'working')
    children[1].emit('error', new Error('the pipe broke'))
    assert.deepEqual([window.status(), broker.snapshot('node-2')?.status], ['exited', 'exited'])
  } finally {
    manager.killAll()
  }
})

test('a launch that fails after its node relaunched leaves the relaunch alone', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-relaunch-'))
  installScriptedAdapter(appPath, 'claude-agent-acp', {
    handleRequest: `
  if (request.method === 'session/new' && !request.params.cwd.endsWith('parked')) send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session' } })`
  })
  mkdirSync(join(appPath, 'parked'))
  const broker = createAgentEventBroker()
  const manager = createAcpSessionManager({ appPath, broker })
  const window = recordingWindow()
  try {
    const parked = manager.create({ id: 'node-1', provider: 'claude', cwd: join(appPath, 'parked') }, window.owner)
    await until(() => (manager.liveSessions().length > 0 ? true : undefined))
    manager.kill('node-1')
    const relaunch = manager.create({ id: 'node-1', provider: 'claude', cwd: appPath }, window.owner)

    assert.equal((await parked).ok, false)
    assert.equal((await relaunch).status, 'ready')
    assert.equal(broker.snapshot('node-1')?.status, 'ready')
    assert.equal(manager.liveSessions().length, 1)
  } finally {
    manager.killAll()
  }
})

test('a session stopped while its launch applies the saved model did not open', async () => {
  const appPath = mkdtempSync(join(tmpdir(), 'toucan-broker-stop-model-'))
  installScriptedAdapter(appPath, 'claude-agent-acp', {
    handleRequest: `
  if (request.method === 'session/new') send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'live-session', configOptions: [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'opus', name: 'Opus' }]
  }] } })
  else if (request.method === 'session/set_config_option') process.stderr.write('applying the model\\n')`
  })
  const broker = createAgentEventBroker()
  let applying = false
  const manager = createAcpSessionManager({
    appPath,
    broker,
    spawnAgent: (launch) => {
      const child = spawnAgentProcess(launch)
      child.stderr.on('data', (chunk) => (applying ||= String(chunk).includes('applying the model')))
      return child
    }
  })
  try {
    const created = manager.create(
      { id: 'node-1', provider: 'claude', cwd: appPath, modelId: 'opus' },
      recordingWindow().owner
    )
    await until(() => applying || undefined)
    manager.stop('node-1')

    // The window folds this result over the exit it has just heard.
    assert.equal((await created).status, 'error')
    assert.equal(broker.snapshot('node-1')?.status, 'exited')
  } finally {
    manager.killAll()
  }
})
