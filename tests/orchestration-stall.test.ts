import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { createAgentEventBroker } from '../src/main/agent-event-broker'
import { createOrchestrationStore } from '../src/main/orchestration-store'
import { createOrchestrationWaker } from '../src/main/orchestration-wake'
import type { TicketBinding } from '../src/main/ticket-binding'
import type { AgentEvent } from '../src/shared/agent'
import type { AgentProvider } from '../src/shared/agent-provider'
import {
  addOrchestrationQuestion,
  applyPlan,
  pauseOrchestration,
  recordTicketSession,
  resumeOrchestration,
  stopOrchestration,
  TICKET_STALL_MS,
  updateTicketSession,
  type OrchestrationRecord,
  type TicketMergeStatus
} from '../src/shared/orchestration'

// The stall wake: no wake follows a normal start or a turn that left background work running, so a
// ticket session that goes silent while its result is still owed is reported, once per silence.

const MINUTE = 60_000
const STAMP = '2026-12-22T12:00:00.000Z'
const ORCHESTRATOR = 'orchestrator'

const working: AgentEvent = { type: 'status', status: 'working' }
const ready: AgentEvent = { type: 'status', status: 'ready' }
const complete: AgentEvent = { type: 'turn_complete', stopReason: 'end_turn' }
const completePending: AgentEvent = { type: 'turn_complete', stopReason: 'end_turn', backgroundTasks: 1 }
const output: AgentEvent = { type: 'message', role: 'assistant', messageId: 'm', text: 'Still going' }

const nodeOf = (ticketId: string): string => `node-${ticketId}`
const sessionOf = (ticketId: string) => ({
  nodeId: nodeOf(ticketId),
  conversationId: `conversation-${ticketId}`,
  worktreePath: `D:\\project-${ticketId}`,
  branch: `ticket/${ticketId}`
})

/** One Toucan data directory; `launch` is Toucan running over it, and a second launch a restart. */
function installation(provider: AgentProvider = 'claude') {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-stall-')) })
  const key = { provider, conversationId: 'orchestration' }
  let now = 1_000_000

  const update = (change: (record: OrchestrationRecord) => OrchestrationRecord): Promise<void> =>
    records.update(key, (current) => ({ value: change(current!), result: undefined }))

  const plan = async (...ids: string[]): Promise<void> => {
    await records.update(key, () => {
      const applied = applyPlan(
        undefined,
        {
          task: 'Ship it',
          targetBranch: 'main',
          tickets: ids.map((id) => ({ id, title: `Ticket ${id}`, blockedBy: [] }))
        },
        { ...key, projectPath: 'D:\\project' },
        STAMP
      )
      return { value: applied.record, result: undefined }
    })
  }

  const launch = (options: { orchestratorOpen?: boolean } = {}) => {
    let open = options.orchestratorOpen ?? true
    const timers = new Set<{ dueAt: number; run: () => void }>()
    const wakes: Array<{ nodeId: string; text: string }> = []
    const broker = createAgentEventBroker({ now: () => now })
    const waker = createOrchestrationWaker({
      deliver: async (nodeId, text) => {
        if (!open) return { ok: false, undelivered: true }
        wakes.push({ nodeId, text })
        return { ok: true }
      },
      // Like main's lookup: the canvas link, then the record.
      resolve: async (nodeId) => {
        const record = await records.read(key)
        const ticket = record?.tickets.find((candidate) => candidate.session?.nodeId === nodeId)
        return ticket ? bindingOf(ticket.id) : null
      },
      outcome: async () => undefined,
      mayWake: async () => (await records.read(key))?.lifecycle === undefined,
      stall: {
        records,
        session: (nodeId) => {
          const snapshot = broker.snapshot(nodeId)
          return snapshot
            ? {
                status: snapshot.status,
                backgroundTasks: snapshot.backgroundTasks,
                waiting: snapshot.approval !== null || snapshot.decisionRequests.length > 0
              }
            : undefined
        },
        now: () => now
      },
      schedule: (callback, ms) => {
        const timer = { dueAt: now + ms, run: callback }
        timers.add(timer)
        return () => timers.delete(timer)
      }
    })
    const bindingOf = (ticketId: string, orchestratorNodeId = ORCHESTRATOR): TicketBinding => ({
      provider,
      orchestratorNodeId,
      ticketId,
      orchestration: key,
      conversationId: `conversation-${ticketId}`
    })
    broker.observe((nodeId, event) => waker.observe(nodeId, event))
    broker.onClosed((nodeId) => waker.sessionClosed(nodeId))

    /** Lets time pass, firing every timer as it falls due. */
    const advance = async (ms: number): Promise<void> => {
      const until = now + ms
      for (;;) {
        await waker.idle()
        const next = [...timers].sort((a, b) => a.dueAt - b.dueAt)[0]
        if (!next || next.dueAt > until) break
        now = Math.max(now, next.dueAt)
        timers.delete(next)
        next.run()
      }
      now = until
      await waker.idle()
    }
    const raise = async (ticketId: string, ...events: AgentEvent[]): Promise<void> => {
      for (const event of events) broker.publish(nodeOf(ticketId), event)
      await waker.idle()
    }
    /** A spawn as the endpoint reports it: recorded and bound as starting, then up and working. */
    const spawnNode = async (ticketId: string): Promise<void> => {
      await update((record) => recordTicketSession(record, ticketId, sessionOf(ticketId), STAMP, undefined, 'starting'))
      waker.bind(nodeOf(ticketId), bindingOf(ticketId), { starting: true })
      await raise(ticketId, { type: 'status', status: 'starting' })
    }
    const spawn = async (ticketId: string): Promise<void> => {
      await spawnNode(ticketId)
      await raise(ticketId, { type: 'session', sessionId: `conversation-${ticketId}` }, ready, working)
      await update((record) => updateTicketSession(record, ticketId, sessionOf(ticketId), STAMP, 'started'))
      waker.bind(nodeOf(ticketId), bindingOf(ticketId))
      await waker.idle()
    }
    return {
      waker,
      broker,
      timers,
      advance,
      raise,
      spawn,
      spawnNode,
      bindingOf,
      /** The wakes since the last call, as their lines. */
      wakes: () => wakes.splice(0).map((wake) => wake.text),
      wokenNodes: () => wakes.map((wake) => wake.nodeId),
      /** The orchestrator's session becomes ready to take what it is owed. */
      openOrchestrator: async () => {
        open = true
        waker.observe(ORCHESTRATOR, ready)
        await advance(MINUTE)
      },
      /** The machine sleeps: time passes and no timer runs until it wakes. */
      sleep: (ms: number) => {
        now += ms
      }
    }
  }
  return {
    records,
    key,
    plan,
    update,
    launch,
    owed: async (ticketId: string) =>
      (await records.read(key))!.tickets.find((ticket) => ticket.id === ticketId)!.runs?.at(-1)?.resultOwed === true,
    settle: (ticketId: string, mergeStatus: TicketMergeStatus) =>
      update((record) => ({
        ...record,
        tickets: record.tickets.map((ticket) => (ticket.id === ticketId ? { ...ticket, mergeStatus } : ticket))
      }))
  }
}

async function started(...ids: string[]) {
  const home = installation()
  await home.plan(...ids)
  const toucan = home.launch()
  for (const id of ids) await toucan.spawn(id)
  return { home, toucan }
}

for (const provider of ['claude', 'codex'] as const) {
  test(`a ${provider} turn that falls silent wakes the orchestrator once, naming ticket, silence and state`, async () => {
    const home = installation(provider)
    await home.plan('3')
    const toucan = home.launch()
    await toucan.spawn('3')
    await toucan.advance(TICKET_STALL_MS - 1)
    assert.deepEqual(toucan.wakes(), [])
    await toucan.advance(5 * MINUTE)
    const wakes = toucan.wakes()
    assert.equal(wakes.length, 1)
    assert.match(
      wakes[0],
      /#3 has shown no activity for 10 minutes \(session working, no background work pending\) - read status and outcome --ticket 3/
    )
    assert.match(wakes[0], /never kill or respawn/)
    // One wake per silence, however long it lasts.
    await toucan.advance(10 * TICKET_STALL_MS)
    assert.deepEqual(toucan.wakes(), [])
    assert.equal(toucan.timers.size, 0)
  })
}

test('a long turn that keeps showing activity is never reported', async () => {
  const { toucan } = await started('3')
  // Each silence is just short of the threshold, and the turn runs on for several thresholds in all.
  for (let step = 0; step < 20; step += 1) {
    await toucan.advance(TICKET_STALL_MS - MINUTE)
    await toucan.raise('3', output)
  }
  assert.deepEqual(toucan.wakes(), [])
  await toucan.raise('3', complete, ready)
  await toucan.advance(5 * TICKET_STALL_MS)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 completed/)
})

test('new activity rearms the wake, measured from that activity', async () => {
  const { toucan } = await started('3')
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  assert.equal(toucan.wakes().length, 1)
  await toucan.raise('3', output)
  await toucan.advance(TICKET_STALL_MS - MINUTE)
  assert.deepEqual(toucan.wakes(), [])
  await toucan.advance(2 * MINUTE)
  assert.match(toucan.wakes()[0], /#3 has shown no activity for 10 minutes/)
})

test('a session announcing its settings is not activity', async () => {
  const { toucan } = await started('3')
  await toucan.advance(TICKET_STALL_MS - MINUTE)
  await toucan.raise('3', { type: 'commands', commands: [] }, { type: 'efforts', efforts: null })
  await toucan.advance(2 * MINUTE)
  assert.equal(toucan.wakes().length, 1)
})

test('background work wakes nobody until its later turn completes, exactly once', async () => {
  const { toucan } = await started('3')
  await toucan.raise('3', { type: 'status', status: 'working', backgroundTasks: 1 }, completePending, ready)
  await toucan.advance(TICKET_STALL_MS - MINUTE)
  assert.deepEqual(toucan.wakes(), [])
  await toucan.raise('3', { type: 'status', status: 'ready', backgroundTasks: 0 }, working, output, complete, ready)
  await toucan.advance(5 * TICKET_STALL_MS)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 completed - run outcome/)
  assert.equal(toucan.timers.size, 0)
})

test('background work that never reports back is reported with its task count', async () => {
  const { toucan } = await started('3')
  await toucan.raise('3', { type: 'status', status: 'working', backgroundTasks: 1 }, completePending, ready)
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 has shown .* \(session ready, background work pending: 1 task\)/)
})

test('background work that ends without waking the agent is reported too', async () => {
  const { toucan } = await started('3')
  await toucan.raise('3', { type: 'status', status: 'working', backgroundTasks: 1 }, completePending, ready)
  // The adapter's quiet cycle: back to ready with no output and no turn boundary.
  await toucan.raise('3', { type: 'status', status: 'ready', backgroundTasks: 0 }, working, ready)
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  assert.match(toucan.wakes()[0], /\(session ready, no background work pending\)/)
})

test('a start that never comes up is reported', async () => {
  const home = installation()
  await home.plan('3')
  const toucan = home.launch()
  await toucan.spawnNode('3')
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  assert.match(toucan.wakes()[0], /#3 has shown no activity for 10 minutes \(session starting,/)
})

test('a session awaiting review is never reported, a quiet cycle of its own included', async () => {
  for (const boundary of [
    complete,
    { type: 'turn_failed', turnId: 't', message: 'boom' },
    { type: 'turn_cancelled', turnId: 't', message: 'Stopped by you.' }
  ] satisfies AgentEvent[]) {
    const { home, toucan } = await started('3')
    await toucan.raise('3', boundary, ready)
    assert.equal(toucan.timers.size, 1, 'only the fold timer of the wake itself')
    await toucan.advance(MINUTE)
    assert.equal(toucan.wakes().length, 1)
    assert.equal(await home.owed('3'), false)
    await toucan.raise('3', working, ready)
    await toucan.advance(5 * TICKET_STALL_MS)
    assert.deepEqual(toucan.wakes(), [])
    assert.equal(toucan.timers.size, 0)
  }
})

test('a question, a permission prompt and a sign-in are waits on the human, not stalls', async () => {
  const waits: Array<{ raised: AgentEvent; answered: AgentEvent; immediate: RegExp | null }> = [
    {
      raised: { type: 'decision_request', request: { id: 'q', message: 'Which?', questions: [] } },
      answered: { type: 'decision_resolved', requestId: 'q' },
      immediate: /#3 asks a question/
    },
    {
      raised: { type: 'approval', approvalId: 'p', title: 'Run it', options: [] },
      answered: { type: 'approval_resolved', approvalId: 'p' },
      immediate: /#3 waits on a tool-permission prompt/
    },
    { raised: { type: 'status', status: 'auth_required' }, answered: working, immediate: null }
  ]
  for (const { raised, answered, immediate } of waits) {
    const { toucan } = await started('3')
    await toucan.raise('3', raised)
    await toucan.advance(4 * TICKET_STALL_MS + 7 * MINUTE)
    const wakes = toucan.wakes()
    if (immediate) assert.match(wakes[0], immediate)
    assert.equal(wakes.length, immediate ? 1 : 0)
    // Answered, the silence that follows counts from the answer.
    await toucan.raise('3', answered)
    await toucan.advance(TICKET_STALL_MS - MINUTE)
    assert.deepEqual(toucan.wakes(), [])
    await toucan.advance(2 * MINUTE)
    assert.match(toucan.wakes()[0], /#3 has shown no activity for 10 minutes/)
  }
})

test('a ticket whose question is pinned for the human is not reported while it is open, unless it works on', async () => {
  const { home, toucan } = await started('3')
  await toucan.raise('3', { type: 'status', status: 'working', backgroundTasks: 1 }, completePending, ready)
  await home.update(
    (record) => addOrchestrationQuestion(record, { ticketId: '3', markdown: 'Which one?' }, STAMP).record!
  )
  await toucan.advance(3 * TICKET_STALL_MS)
  assert.deepEqual(toucan.wakes(), [])
  await toucan.raise('3', working)
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  assert.equal(toucan.wakes().length, 1)
})

test('a merged, answered or superseded ticket is dropped, and its timer with it', async () => {
  for (const mergeStatus of ['merged', 'answered'] as const) {
    const { home, toucan } = await started('3')
    await home.settle('3', mergeStatus)
    await toucan.advance(3 * TICKET_STALL_MS)
    assert.deepEqual(toucan.wakes(), [])
    assert.equal(toucan.timers.size, 0)
  }
  const { home, toucan } = await started('3')
  await home.update((record) => recordTicketSession(record, '3', { nodeId: 'other', branch: 'ticket/3-2' }, STAMP))
  await toucan.advance(3 * TICKET_STALL_MS)
  assert.deepEqual(toucan.wakes(), [])
  assert.equal(toucan.timers.size, 0)
})

test('an unlinked or closed session, and a stopped orchestration, leave no timer behind', async () => {
  const { home, toucan } = await started('3', '4', '5', '6')
  assert.equal(toucan.timers.size, 4)
  // Stopped with its node still on the canvas: a discarded or replaced attempt.
  toucan.broker.end(nodeOf('6'), 'stopped')
  assert.equal(toucan.timers.size, 3)
  toucan.waker.unbind(nodeOf('3'))
  assert.equal(toucan.timers.size, 2)
  toucan.broker.close(nodeOf('4'))
  assert.equal(toucan.timers.size, 1)
  toucan.waker.orchestrationStopped(home.key)
  assert.equal(toucan.timers.size, 0)
})

test('a stopped orchestration is never woken; a paused one only for silence after it resumed', async () => {
  const stopped = await started('3')
  await stopped.home.update((record) => stopOrchestration(record, STAMP))
  await stopped.toucan.advance(3 * TICKET_STALL_MS)
  assert.deepEqual(stopped.toucan.wakes(), [])
  assert.equal(stopped.toucan.timers.size, 0)

  const { home, toucan } = await started('3')
  await home.update((record) => pauseOrchestration(record, nodeOf('3'), undefined, STAMP))
  await toucan.raise('3', { type: 'turn_failed', turnId: 't', message: 'limit', errorKind: 'usage_limit' }, ready)
  await toucan.advance(6 * TICKET_STALL_MS)
  assert.deepEqual(toucan.wakes(), [])
  // The usage limit reset, but the ticket never took its Continue prompt.
  await home.update((record) => resumeOrchestration(record, STAMP))
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  assert.equal(toucan.wakes().length, 1)
})

test('several silent tickets are reported independently, folded when they fall due together', async () => {
  const { toucan } = await started('3', '4', '5')
  // #5 speaks a third of a threshold in, so #3 and #4 fall due a third before it does.
  await toucan.advance(TICKET_STALL_MS / 3)
  await toucan.raise('5', output)
  await toucan.advance(TICKET_STALL_MS * (2 / 3) + MINUTE)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 has shown/)
  assert.match(wakes[0], /#4 has shown/)
  assert.doesNotMatch(wakes[0], /#5/)
  await toucan.advance(TICKET_STALL_MS)
  assert.match(toucan.wakes()[0], /#5 has shown/)
})

test('time the machine slept is not silence', async () => {
  const { toucan } = await started('3')
  await toucan.advance(TICKET_STALL_MS / 3)
  toucan.sleep(8 * 60 * MINUTE)
  await toucan.advance(TICKET_STALL_MS - MINUTE)
  assert.deepEqual(toucan.wakes(), [])
  await toucan.advance(2 * MINUTE)
  assert.match(toucan.wakes()[0], /no activity for 10 minutes/)
})

test('a short sleep between two activities is not silence either', async () => {
  const { toucan } = await started('3')
  await toucan.advance(MINUTE)
  toucan.sleep(28 * MINUTE)
  await toucan.advance(5 * MINUTE)
  assert.deepEqual(toucan.wakes(), [])
})

test('a stall wake the orchestrator could not take is dropped once the ticket has moved on', async () => {
  const home = installation()
  await home.plan('3', '4')
  const toucan = home.launch({ orchestratorOpen: false })
  await toucan.spawn('3')
  await toucan.spawn('4')
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  await toucan.raise('3', output, complete, ready)
  await toucan.openOrchestrator()
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 completed/)
  assert.doesNotMatch(wakes[0], /#3 has shown/)
  assert.match(wakes[0], /#4 has shown/)
})

test('a stall wake a restart lost before the orchestrator took it is raised again', async () => {
  const home = installation()
  await home.plan('3')
  const before = home.launch({ orchestratorOpen: false })
  await before.spawn('3')
  await before.advance(TICKET_STALL_MS + MINUTE)
  assert.equal(await home.owed('3'), true)
  const after = home.launch()
  after.waker.relocate(home.key, ORCHESTRATOR)
  await after.advance(TICKET_STALL_MS + MINUTE)
  assert.equal(after.wakes().length, 1)
  assert.equal(await home.owed('3'), false)
})

test('after a restart a cut-off ticket is reported once and one awaiting review never', async () => {
  const { home, toucan: before } = await started('3', '4', '5')
  await before.raise('3', output)
  await before.raise('4', complete, ready)
  await before.raise('5', { type: 'status', status: 'working', backgroundTasks: 1 }, completePending, ready)
  // The quit closes every session on its way out, which must not read as settled.
  for (const id of ['3', '4', '5']) before.broker.close(nodeOf(id))
  await before.waker.idle()
  assert.equal(await home.owed('3'), true)
  assert.equal(await home.owed('4'), false)
  assert.equal(await home.owed('5'), true)

  const after = home.launch()
  for (const id of ['3', '4', '5']) {
    await after.raise(id, { type: 'status', status: 'starting' }, { type: 'session', sessionId: id }, ready)
  }
  after.waker.relocate(home.key, 'orchestrator-reopened')
  await after.advance(TICKET_STALL_MS + MINUTE)
  assert.deepEqual(after.wokenNodes(), ['orchestrator-reopened'])
  const [wake] = after.wakes()
  assert.match(wake, /#3 has shown/)
  assert.match(wake, /#5 has shown/)
  assert.doesNotMatch(wake, /#4/)

  // Told once: the next restart does not repeat it.
  const again = home.launch()
  again.waker.relocate(home.key, ORCHESTRATOR)
  await again.advance(3 * TICKET_STALL_MS)
  assert.deepEqual(again.wakes(), [])
  assert.equal(again.timers.size, 0)
})

test('a start a restart interrupted before it had a node is reported once', async () => {
  const home = installation()
  await home.plan('3')
  const attempt = { worktreePath: 'D:\\project-3', branch: 'ticket/3' }
  await home.update((record) => recordTicketSession(record, '3', attempt, STAMP, undefined, 'starting'))
  const toucan = home.launch()
  toucan.waker.relocate(home.key, ORCHESTRATOR)
  await toucan.advance(3 * TICKET_STALL_MS)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#3 has shown .* \(session not running, no background work pending\)/)
})

test('an adopted session that is idle owes nothing; one mid-turn does', async () => {
  const home = installation()
  await home.plan('3', '4')
  const toucan = home.launch()
  await toucan.raise('3', ready)
  await toucan.raise('4', working)
  for (const id of ['3', '4']) {
    await home.update((record) => recordTicketSession(record, id, sessionOf(id), STAMP))
    toucan.waker.bind(nodeOf(id), toucan.bindingOf(id), { starting: false })
  }
  await toucan.advance(TICKET_STALL_MS + MINUTE)
  const wakes = toucan.wakes()
  assert.equal(wakes.length, 1)
  assert.match(wakes[0], /#4 has shown/)
  assert.doesNotMatch(wakes[0], /#3/)
})

test('an adopted idle session with background work running is watched for Claude, not for Codex', async () => {
  for (const [provider, expected] of [
    ['claude', 1],
    ['codex', 0]
  ] as const) {
    const home = installation(provider)
    await home.plan('3')
    const toucan = home.launch()
    await toucan.raise('3', { type: 'status', status: 'ready', backgroundTasks: 1 })
    await home.update((record) => recordTicketSession(record, '3', sessionOf('3'), STAMP))
    toucan.waker.bind(nodeOf('3'), toucan.bindingOf('3'))
    await toucan.advance(TICKET_STALL_MS + MINUTE)
    assert.equal(toucan.wakes().length, expected)
  }
})

test('an ordinary chat is never watched', async () => {
  const home = installation()
  await home.plan('3')
  const toucan = home.launch()
  await toucan.raise('elsewhere', working, output)
  assert.equal(toucan.timers.size, 0)
})
