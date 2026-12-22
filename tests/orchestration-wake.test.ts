import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { createOrchestrationWaker } from '../src/main/orchestration-wake'
import type { TicketBinding } from '../src/main/ticket-binding'
import type { AgentEvent, AgentPromptResult } from '../src/shared/agent'
import type { SessionOutcomeIdentity } from '../src/shared/session-outcome'

// Waking the orchestrator (#35): ticket session events become follow-up prompts to the orchestrator,
// folded when they arrive close together, and kept until a prompt actually got through.

const bindings: Record<string, TicketBinding> = {
  'ticket-a': {
    provider: 'claude',
    orchestratorNodeId: 'orchestrator',
    ticketId: '12',
    conversationId: 'conversation-a'
  },
  'ticket-b': {
    provider: 'claude',
    orchestratorNodeId: 'orchestrator',
    ticketId: '13',
    conversationId: 'conversation-b'
  }
}

function harness(
  options: {
    answers?: AgentPromptResult[]
    resolve?: (nodeId: string) => TicketBinding | null
    mayWake?: (orchestratorNodeId: string) => boolean
  } = {}
) {
  const delivered: Array<{ nodeId: string; text: string }> = []
  const answers = [...(options.answers ?? [])]
  const timers: Array<() => void> = []
  const waker = createOrchestrationWaker({
    deliver: async (nodeId, text) => {
      delivered.push({ nodeId, text })
      return answers.shift() ?? { ok: true }
    },
    resolve: async (nodeId) => (options.resolve ? options.resolve(nodeId) : (bindings[nodeId] ?? null)),
    outcome: async ({ conversationId }) =>
      conversationId === 'conversation-a' ? { path: 'C:\\outcomes\\toucan--a--1234.md', files: 4 } : undefined,
    mayWake: async (orchestratorNodeId) => options.mayWake?.(orchestratorNodeId) ?? true,
    schedule: (callback) => {
      timers.push(callback)
      return () => timers.splice(timers.indexOf(callback), 1)
    }
  })
  const fold = async (): Promise<void> => {
    await waker.idle()
    for (const timer of timers.splice(0)) timer()
    await waker.idle()
  }
  return { waker, delivered, fold, timers }
}

const complete: AgentEvent = { type: 'turn_complete', stopReason: 'end_turn' }

test('a finished ticket turn wakes its orchestrator with the event and where to read more', async () => {
  const { waker, delivered, fold } = harness()
  waker.observe('ticket-a', complete)
  await fold()
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].nodeId, 'orchestrator')
  assert.match(delivered[0].text, /#12 completed - 4 files - outcome record C:\\outcomes\\toucan--a--1234\.md/)
  assert.match(delivered[0].text, /outcome --ticket/)
  assert.doesNotMatch(delivered[0].text, /background work pending/)
})

test('a restored Codex ticket reads its Codex outcome when waking the orchestrator', async () => {
  const reads: SessionOutcomeIdentity[] = []
  const prompts: string[] = []
  const timers: Array<() => void> = []
  const waker = createOrchestrationWaker({
    resolve: async () => ({
      provider: 'codex',
      orchestratorNodeId: 'captain',
      ticketId: '44',
      conversationId: 'shared-id'
    }),
    outcome: async (identity) => {
      reads.push(identity)
      return { path: 'codex-outcome.md', files: 2 }
    },
    deliver: async (_node, text) => {
      prompts.push(text)
      return { ok: true }
    },
    schedule: (callback) => {
      timers.push(callback)
      return () => undefined
    }
  })
  waker.observe('ticket', complete)
  await waker.idle()
  timers.forEach((callback) => callback())
  await waker.idle()
  assert.deepEqual(reads, [{ provider: 'codex', conversationId: 'shared-id' }])
  assert.match(prompts[0], /2 files - outcome record codex-outcome.md/)
})

test('a turn that ends with background work still running wakes nobody; the turn that work wakes does', async () => {
  const { waker, delivered, fold } = harness()
  waker.observe('ticket-a', { type: 'turn_complete', stopReason: 'end_turn', backgroundTasks: 2 })
  await fold()
  waker.observe('ticket-a', { type: 'turn_complete', stopReason: 'end_turn', backgroundTasks: 1 })
  await fold()
  assert.equal(delivered.length, 0)
  waker.observe('ticket-a', complete)
  await fold()
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /#12 completed - 4 files/)
})

test('a turn that fails or is cancelled wakes at once, background work or not', async () => {
  const { waker, delivered, fold } = harness()
  waker.observe('ticket-a', { type: 'status', status: 'working', backgroundTasks: 1 })
  waker.observe('ticket-a', { type: 'turn_failed', turnId: 't', message: 'boom' })
  waker.observe('ticket-b', { type: 'turn_cancelled', turnId: 't', message: 'Stopped by you.' })
  await fold()
  assert.match(delivered[0].text, /#12 failed: boom/)
  assert.match(delivered[0].text, /#13 cancelled/)
})

test('events arriving close together are folded into one prompt', async () => {
  const { waker, delivered, fold } = harness()
  waker.observe('ticket-a', complete)
  waker.observe('ticket-b', { type: 'turn_failed', turnId: 't', message: 'Internal error' })
  waker.observe('ticket-b', {
    type: 'approval',
    approvalId: 'p1',
    title: 'Run npm install',
    options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }]
  })
  waker.observe('ticket-a', {
    type: 'decision_request',
    request: { id: 'q1', message: 'Which?', questions: [] }
  })
  await fold()
  assert.equal(delivered.length, 1)
  const text = delivered[0].text
  assert.match(text, /#12 completed/)
  assert.match(text, /#13 failed: Internal error/)
  assert.match(text, /#13 waits on a tool-permission prompt/)
  assert.match(text, /#12 asks a question/)
})

test('the prompt never carries the ticket session transcript', async () => {
  const { waker, delivered, fold } = harness()
  waker.observe('ticket-a', { type: 'message', role: 'assistant', messageId: 'm', text: 'SECRET TRANSCRIPT' })
  waker.observe('ticket-a', complete)
  await fold()
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(delivered[0].text, /SECRET TRANSCRIPT/)
})

test('sessions that are not ticket sessions, and events that are not boundaries, wake nobody', async () => {
  const { waker, delivered, fold, timers } = harness()
  waker.observe('ordinary-chat', complete)
  waker.observe('ticket-a', { type: 'status', status: 'working' })
  await fold()
  assert.equal(delivered.length, 0)
  assert.equal(timers.length, 0)
})

test('a paused or stopped orchestration receives no ticket wakes, including the usage-limit failure itself', async () => {
  const { waker, delivered, fold } = harness({ mayWake: () => false })
  waker.observe('ticket-a', complete)
  waker.observe('ticket-b', {
    type: 'turn_failed',
    turnId: 'limited',
    message: 'rate limited',
    errorKind: 'rate_limit'
  })
  await fold()
  assert.deepEqual(delivered, [])
})

test('a stopped ticket turn wakes its orchestrator naming the human, not "you"', async () => {
  const { waker, delivered, fold } = harness()
  // The event's message is the canvas's wording, addressed to the human who pressed Stop.
  waker.observe('ticket-b', { type: 'turn_cancelled', turnId: 't', message: 'Stopped by you.' })
  await fold()
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /#13 cancelled: stopped by the human/)
  assert.doesNotMatch(delivered[0].text, /by you/i)
})

test('a wake the orchestrator could not take yet is kept and delivered at its next ready boundary', async () => {
  const { waker, delivered, fold } = harness({
    answers: [{ ok: false, message: 'The agent session is not ready.', undelivered: true }]
  })
  waker.observe('ticket-a', complete)
  await fold()
  assert.equal(delivered.length, 1)
  // A second event arriving while the first is still owed joins it rather than overtaking it.
  waker.observe('ticket-b', { type: 'turn_cancelled', turnId: 't', message: 'Stopped by you.' })
  await fold()
  assert.equal(delivered.length, 1)
  waker.observe('orchestrator', { type: 'status', status: 'ready' })
  await fold()
  assert.equal(delivered.length, 2)
  assert.match(delivered[1].text, /#12 completed/)
  assert.match(delivered[1].text, /#13 cancelled/)
  waker.observe('orchestrator', { type: 'status', status: 'ready' })
  await fold()
  assert.equal(delivered.length, 2, 'a delivered wake is not sent again')
})

test('a wake the orchestrator accepted is not re-sent when its turn then fails', async () => {
  const { waker, delivered, fold } = harness({ answers: [{ ok: false, message: 'usage limit reached' }] })
  waker.observe('ticket-a', complete)
  await fold()
  waker.observe('orchestrator', { type: 'status', status: 'ready' })
  await fold()
  assert.equal(delivered.length, 1)
})

test('events a ticket session raised before its spawn returned are delivered once it is bound', async () => {
  const { waker, delivered, fold } = harness({ resolve: () => undefined as unknown as null })
  waker.observe('fresh-ticket', {
    type: 'approval',
    approvalId: 'p1',
    title: 'Edit file',
    options: []
  })
  await fold()
  assert.equal(delivered.length, 0)
  waker.bind('fresh-ticket', { provider: 'claude', orchestratorNodeId: 'orchestrator', ticketId: '14' })
  await fold()
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /#14 waits on a tool-permission prompt/)
})

test('a wake for a working orchestrator is handed over at once and events meanwhile are not held behind it', async () => {
  // promptWhenIdle on a working orchestrator queues the text for the turn end, and
  // its promise can stay open for that whole turn; the waker must neither wait on it nor drop what
  // arrives meanwhile.
  const delivered: string[] = []
  const settle: Array<(result: AgentPromptResult) => void> = []
  const timers: Array<() => void> = []
  const waker = createOrchestrationWaker({
    deliver: (_nodeId, text) => {
      delivered.push(text)
      return new Promise((resolve) => settle.push(resolve))
    },
    resolve: async (nodeId) => bindings[nodeId] ?? null,
    outcome: async () => undefined,
    schedule: (callback) => {
      timers.push(callback)
      return () => undefined
    }
  })
  const fold = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const timer of timers.splice(0)) timer()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  waker.observe('orchestrator', { type: 'status', status: 'working' })
  waker.observe('ticket-a', complete)
  await fold()
  waker.observe('ticket-b', complete)
  await fold()
  assert.equal(delivered.length, 2)
  assert.match(delivered[0], /#12 completed/)
  assert.match(delivered[1], /#13 completed/)
  settle.forEach((resolve) => resolve({ ok: true }))
})

test('wakes that two deliveries both left undelivered are retried in the order they arrived', async () => {
  const undelivered = { ok: false, message: 'The wake gate was disposed.', undelivered: true } as const
  const delivered: string[] = []
  const settle: Array<(result: AgentPromptResult) => void> = []
  const timers: Array<() => void> = []
  const waker = createOrchestrationWaker({
    deliver: (_nodeId, text) => {
      delivered.push(text)
      return settle.length < 2 ? new Promise((resolve) => settle.push(resolve)) : Promise.resolve({ ok: true })
    },
    resolve: async (nodeId) => bindings[nodeId] ?? null,
    outcome: async () => undefined,
    schedule: (callback) => {
      timers.push(callback)
      return () => undefined
    }
  })
  const fold = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const timer of timers.splice(0)) timer()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  waker.observe('ticket-a', complete)
  await fold()
  waker.observe('ticket-b', complete)
  await fold()
  settle[0](undelivered)
  settle[1](undelivered)
  await waker.idle()
  waker.observe('orchestrator', { type: 'status', status: 'ready' })
  await fold()
  await waker.idle()
  assert.equal(delivered.length, 3)
  assert.ok(delivered[2].indexOf('#12') < delivered[2].indexOf('#13'), delivered[2])
})

// Issue #1 and Tucaen/toucan#3: a spawn's start settles after `spawn` answered. A failed one is the
// orchestrator's news, a normal one is not, and a session Toucan stopped and unlinked stops being it.

test('a failed start wakes the orchestrator; a normal one does not, routine warnings included', async () => {
  const { waker, delivered, fold, timers } = harness()
  waker.report(bindings['ticket-a'], { kind: 'started', model: 'claude-opus-5-5', effort: 'high' })
  waker.report(bindings['ticket-a'], { kind: 'started', warnings: ['the project has no setup command'] })
  assert.equal(timers.length, 0)
  waker.report(bindings['ticket-b'], { kind: 'start-failed', reason: 'The ticket session could not be started.' })
  await fold()
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(delivered[0].text, /#12/)
  assert.match(delivered[0].text, /#13 could not be started: The ticket session could not be started\./)
  assert.match(delivered[0].text, /spawn the ticket again/)
})

test('a start on another model or effort wakes with both and its warnings; a failed one says what was cleaned up', async () => {
  const { waker, delivered, fold } = harness()
  waker.report(bindings['ticket-a'], {
    kind: 'started',
    mismatch: true,
    model: 'claude-opus-5-5',
    effort: 'medium',
    warnings: ['the project has no setup command', 'the session runs at effort "medium", not "high"']
  })
  const longReason = `"npm ci" failed ${'x'.repeat(400)}`
  waker.report(bindings['ticket-b'], {
    kind: 'start-failed',
    reason: longReason,
    cleanup: 'the worktree and its branch were removed again'
  })
  await fold()
  const text = delivered[0].text
  assert.match(text, /#12 finished starting on claude-opus-5-5 at effort medium/)
  assert.match(text, /warnings: the project has no setup command; the session runs at effort "medium", not "high"/)
  // The cause is cut short, never what was left behind.
  assert.match(
    text,
    /#13 could not be started: "npm ci" failed x+\.\.\. - the worktree and its branch were removed again/
  )
  assert.ok(!text.includes('x'.repeat(200)))
})

test('an unlinked session raises nothing for its orchestrator', async () => {
  const { waker, delivered, fold } = harness()
  waker.bind('ticket-a', bindings['ticket-a'])
  waker.unbind('ticket-a')
  waker.observe('ticket-a', complete)
  await fold()
  assert.deepEqual(delivered, [])
})

// Tucaen/toucan#1: an orchestrator reopened from History runs in a new node. The wakes its ticket
// sessions raise - already folded, held undelivered, or still to come - follow it there.
test('wakes follow an orchestration into the node it was reopened in', async () => {
  const orchestration = { provider: 'claude' as const, conversationId: 'orchestrator-conversation' }
  const bound: TicketBinding = { ...bindings['ticket-a'], orchestratorNodeId: 'closed', orchestration }
  const other: TicketBinding = {
    ...bindings['ticket-b'],
    orchestratorNodeId: 'elsewhere',
    orchestration: { provider: 'claude', conversationId: 'another' }
  }
  const { waker, delivered, fold } = harness({
    resolve: (nodeId) => (nodeId === 'ticket-a' ? bound : nodeId === 'ticket-b' ? other : null),
    answers: [{ ok: false, undelivered: true }]
  })

  // Raised while the orchestrator's node was gone: the delivery comes back undelivered and is owed.
  waker.observe('ticket-a', complete)
  await fold()
  assert.deepEqual(
    delivered.map((entry) => entry.nodeId),
    ['closed']
  )

  waker.relocate(orchestration, 'reopened')
  await fold()
  assert.deepEqual(
    delivered.map((entry) => entry.nodeId),
    ['closed', 'reopened']
  )
  assert.match(delivered[1].text, /#12 completed/)

  // Later events of that orchestration go to the new node; another orchestration's stay put.
  waker.observe('ticket-a', { type: 'turn_failed', message: 'boom' })
  waker.observe('ticket-b', complete)
  await fold()
  assert.deepEqual(
    delivered
      .slice(2)
      .map((entry) => entry.nodeId)
      .sort(),
    ['elsewhere', 'reopened']
  )
})
