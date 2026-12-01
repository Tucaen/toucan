import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { createMachineWideTicketSessionCounter } from '../src/main/orchestrated-ticket-sessions'
import { createOrchestrationPacingCoordinator } from '../src/main/orchestration-pacing-coordinator'
import { createOrchestrationStore } from '../src/main/orchestration-store'
import { createOrchestratorEndpoint, type OrchestratorGrant } from '../src/main/orchestrator-endpoint'
import { createProviderUsage } from '../src/main/provider-usage'
import type { TicketSpawner, TicketSpawnRequest } from '../src/main/ticket-spawner'
import {
  applyPlan,
  ORCHESTRATOR_TOKEN_ENV,
  ORCHESTRATOR_URL_ENV,
  pacingDeferral,
  pauseOrchestration,
  type OrchestrationRecord
} from '../src/shared/orchestration'
import { decideMachineSessionLimit, defaultMaxActiveTicketSessions } from '../src/shared/orchestration-pacing'
import type { AgentProvider } from '../src/shared/agent-provider'
import { startedSpawn } from './helpers/fake-ticket-spawner'

// The machine-wide cap on live ticket sessions: a hardware guard counted across providers and
// projects, applied whether or not usage pacing is enforced, and never bypassed by `--force`.

const NOW = 100_000

test('the default limit leaves one core free, never drops below two, and tolerates a bad core count', () => {
  assert.equal(defaultMaxActiveTicketSessions(4), 3)
  assert.equal(defaultMaxActiveTicketSessions(8), 7)
  assert.equal(defaultMaxActiveTicketSessions(64), 63)
  assert.equal(defaultMaxActiveTicketSessions(2), 2)
  assert.equal(defaultMaxActiveTicketSessions(1), 2)
  assert.equal(defaultMaxActiveTicketSessions(0), 2)
  assert.equal(defaultMaxActiveTicketSessions(Number.NaN), 2)
  assert.equal(defaultMaxActiveTicketSessions(4.9), 3)
})

test('the limit drains at the cap with a machine reason and allows anything below it', () => {
  assert.equal(decideMachineSessionLimit({ active: 2, limit: 3, freshness: 'fresh' }), undefined)
  assert.deepEqual(decideMachineSessionLimit({ active: 3, limit: 3, freshness: 'fresh' }), {
    action: 'spawn',
    state: 'drain',
    reason: 'machine_session_limit_reached',
    constrainingWindow: 'machine_sessions',
    freshness: 'fresh',
    activeTicketSessions: 3
  })
  assert.equal(decideMachineSessionLimit({ active: 9, limit: 3, freshness: 'fresh' })?.activeTicketSessions, 9)
})

test('the machine counter spans providers and projects and skips exited and dormant sessions', async () => {
  const statuses: Record<string, string> = {
    'claude-a': 'working',
    'codex-b': 'starting',
    'idle-c': 'ready',
    exited: 'exited',
    ordinary: 'working'
  }
  const counter = createMachineWideTicketSessionCounter({
    workspace: {
      load: async () =>
        ({
          state: {
            nodes: [
              { id: 'claude-a', projectId: 'a', kind: 'claude', orchestratedBy: { nodeId: 'captain-a' } },
              { id: 'codex-b', projectId: 'b', kind: 'codex', orchestratedBy: { nodeId: 'captain-b' } },
              { id: 'idle-c', projectId: 'c', kind: 'claude', orchestratedBy: { nodeId: 'captain-c' } },
              { id: 'exited', projectId: 'a', kind: 'claude', orchestratedBy: { nodeId: 'captain-a' } },
              { id: 'dormant', projectId: 'a', kind: 'codex', orchestratedBy: { nodeId: 'captain-a' } },
              { id: 'ordinary', projectId: 'a', kind: 'claude' }
            ]
          }
        }) as never
    },
    broker: {
      snapshot: (id) => {
        const status = statuses[id]
        return status ? ({ status } as never) : null
      }
    }
  })

  assert.equal(await counter(), 3)
})

function planRecord(provider: AgentProvider, conversationId: string): OrchestrationRecord {
  const applied = applyPlan(
    undefined,
    {
      task: 'Limit',
      targetBranch: 'main',
      tickets: [{ id: '3', title: 'Limit', body: 'Cap sessions', blockedBy: [] }]
    },
    { provider, conversationId, projectPath: `D:\\project-${provider}` },
    new Date(NOW).toISOString()
  )
  if (!applied.record) throw new Error(applied.error)
  return applied.record
}

async function put(records: ReturnType<typeof createOrchestrationStore>, value: OrchestrationRecord): Promise<void> {
  await records.update(value, () => ({ value, result: undefined }))
}

const providerUsage = () =>
  createProviderUsage({
    readers: {
      claude: { read: () => ({ fiveHour: { usedPercent: 10, resetsAt: NOW + 3_600_000 } }) },
      codex: { read: () => ({ fiveHour: { usedPercent: 10, resetsAt: NOW + 3_600_000 } }) }
    },
    ttlMs: 0,
    now: () => NOW
  })

test('two providers racing for the last machine slot cannot both take it', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-atomic-')) })
  const claude = planRecord('claude', 'claude-a')
  const codex = planRecord('codex', 'codex-a')
  await Promise.all([put(records, claude), put(records, codex)])
  const coordinator = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: true,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: () => 0,
    maxActiveTicketSessions: 1,
    wake: async () => ({ ok: true }),
    now: () => NOW
  })

  const [one, two] = await Promise.all([
    coordinator.admit({ key: claude, orchestratorNodeId: 'captain-claude' }),
    coordinator.admit({ key: codex, orchestratorNodeId: 'captain-codex' })
  ])

  assert.deepEqual([one.admitted, two.admitted].sort(), [false, true])
  const refused = [one, two].find((admission) => !admission.admitted)!
  assert.equal(refused.admitted, false)
  if (!refused.admitted) {
    assert.equal(refused.reason, 'machine_session_limit_reached')
    assert.deepEqual(refused.machine, { active: 1, limit: 1 })
  }
  coordinator.close()
})

test('the limit still applies with usage enforcement off, and a freed slot reopens the deferral once', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-disabled-')) })
  const claude = planRecord('claude', 'claude-a')
  await put(records, claude)
  let live = 2
  let reads = 0
  const usage = createProviderUsage({
    readers: {
      claude: {
        read: () => {
          reads += 1
          return { fiveHour: { usedPercent: 10 } }
        }
      }
    },
    ttlMs: 0,
    now: () => NOW
  })
  const wakes: string[] = []
  const coordinator = createOrchestrationPacingCoordinator({
    records,
    usage,
    enabled: false,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: () => live,
    maxActiveTicketSessions: 2,
    wake: async (_nodeId, prompt) => {
      wakes.push(prompt)
      return { ok: true }
    },
    now: () => NOW
  })

  const refused = await coordinator.admit({ key: claude, orchestratorNodeId: 'captain' })
  assert.equal(refused.admitted, false)
  assert.equal(pacingDeferral(await records.read(claude))?.reason, 'machine_session_limit_reached')
  assert.equal((await records.read(claude))?.spawnCount, undefined)

  live = 1
  coordinator.machineActivityChanged()
  coordinator.machineActivityChanged()
  await coordinator.idle()

  assert.equal(wakes.length, 1)
  assert.match(wakes[0]!, /provider pacing reopened for claude/)
  assert.equal((await records.read(claude))?.pacing, undefined)
  assert.equal(reads, 0, 'with enforcement off a machine recheck reads no usage')

  const admitted = await coordinator.admit({ key: claude, orchestratorNodeId: 'captain' })
  assert.equal(admitted.admitted, true)
  coordinator.close()
})

test('a slot freed while a recheck is already running is not missed', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-rerun-')) })
  const claude = planRecord('claude', 'claude-a')
  await put(records, claude)
  let live = 1
  const gate: { release?: () => void } = {}
  let blockNextCount = false
  const wakes: string[] = []
  const coordinator = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: false,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: async () => {
      const seen = live
      if (blockNextCount) {
        blockNextCount = false
        await new Promise<void>((resolve) => (gate.release = resolve))
      }
      return seen
    },
    maxActiveTicketSessions: 1,
    wake: async (_nodeId, prompt) => {
      wakes.push(prompt)
      return { ok: true }
    },
    now: () => NOW
  })
  assert.equal((await coordinator.admit({ key: claude, orchestratorNodeId: 'captain' })).admitted, false)

  blockNextCount = true
  coordinator.machineActivityChanged()
  await new Promise<void>((resolve) => setImmediate(resolve))
  live = 0
  coordinator.machineActivityChanged()
  gate.release?.()
  await coordinator.idle()

  assert.equal(wakes.length, 1)
  coordinator.close()
})

test('a persisted machine deferral is restored after a restart even with usage enforcement off', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-restore-')) })
  const claude = planRecord('claude', 'claude-a')
  await put(records, claude)
  const first = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: false,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: () => 1,
    maxActiveTicketSessions: 1,
    wake: async () => ({ ok: true }),
    now: () => NOW
  })
  await first.admit({ key: claude, orchestratorNodeId: 'captain' })
  first.close()

  const wakes: string[] = []
  const second = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: false,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: () => 0,
    maxActiveTicketSessions: 1,
    wake: async (_nodeId, prompt) => {
      wakes.push(prompt)
      return { ok: true }
    },
    now: () => NOW
  })
  await second.restore(claude, 'captain')
  await second.idle()

  assert.equal(wakes.length, 1)
  assert.equal((await records.read(claude))?.pacing, undefined)
  second.close()
})

test('replacing an attempt at the cap nets zero: the replaced session is not counted', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-replace-')) })
  const claude = planRecord('claude', 'claude-a')
  await put(records, claude)
  const coordinator = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: false,
    activeTicketSessions: () => 0,
    activeMachineTicketSessions: (excludeNodeId) => (excludeNodeId === 'stuck-node' ? 1 : 2),
    maxActiveTicketSessions: 2,
    wake: async () => ({ ok: true }),
    now: () => NOW
  })

  assert.equal((await coordinator.admit({ key: claude, orchestratorNodeId: 'captain' })).admitted, false)
  const replacing = await coordinator.admit({
    key: claude,
    orchestratorNodeId: 'captain',
    replacingNodeId: 'stuck-node'
  })
  assert.equal(replacing.admitted, true)
  coordinator.close()
})

test('a slot freed between the count and the waiter registration still reopens the deferral', async () => {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-lost-signal-')) })
  const claude = planRecord('claude', 'claude-a')
  await put(records, claude)
  let counts = 0
  const wakes: string[] = []
  const coordinator = createOrchestrationPacingCoordinator({
    records,
    usage: providerUsage(),
    enabled: false,
    activeTicketSessions: () => 0,
    // Full for the admission's own count; the session ends before anyone listens for it.
    activeMachineTicketSessions: () => (counts++ === 0 ? 1 : 0),
    maxActiveTicketSessions: 1,
    wake: async (_nodeId, prompt) => {
      wakes.push(prompt)
      return { ok: true }
    },
    now: () => NOW
  })

  assert.equal((await coordinator.admit({ key: claude, orchestratorNodeId: 'captain' })).admitted, false)
  await coordinator.idle()

  assert.equal(wakes.length, 1)
  assert.equal((await records.read(claude))?.pacing, undefined)
  coordinator.close()
})

function fakeSpawner(): TicketSpawner & { calls: TicketSpawnRequest[] } {
  const calls: TicketSpawnRequest[] = []
  return {
    calls,
    async spawn(request) {
      calls.push(request)
      return startedSpawn(request, {
        nodeId: `node-${calls.length}`,
        conversationId: `ticket-conversation-${calls.length}`,
        worktreePath: `D:\\project-ticket-${request.ticket.id}`,
        branch: `ticket/${request.ticket.id}`
      })
    }
  }
}

async function call(grant: OrchestratorGrant, command: string, args?: unknown) {
  const response = await fetch(grant.environment[ORCHESTRATOR_URL_ENV], {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${grant.environment[ORCHESTRATOR_TOKEN_ENV]}`
    },
    body: JSON.stringify({ command, args })
  })
  return {
    status: response.status,
    body: (await response.json()) as { ok: boolean; error?: string; [key: string]: unknown }
  }
}

async function endpointHarness(options: { enforce: boolean }) {
  const records = createOrchestrationStore({ directory: mkdtempSync(join(tmpdir(), 'toucan-machine-endpoint-')) })
  const machine = { live: 3 }
  const spawner = fakeSpawner()
  const wakes: string[] = []
  const resumed: string[] = []
  const endpoint = createOrchestratorEndpoint({
    records,
    spawner,
    providerUsage: providerUsage(),
    resumePaused: async (key, nodeId) => {
      resumed.push(nodeId)
      await records.update(key, (current) => {
        if (!current) return { value: current, result: undefined }
        const { lifecycle: _lifecycle, ...running } = current
        return { value: running, result: undefined }
      })
    },
    pacing: {
      enforce: options.enforce,
      activeTicketSessions: () => 0,
      activeMachineTicketSessions: () => machine.live,
      maxActiveTicketSessions: 3,
      wake: async (nodeId) => {
        wakes.push(nodeId)
        return { ok: true }
      }
    },
    now: () => new Date(NOW).toISOString()
  })
  const grant = (await endpoint.grant('orchestrator-1', { provider: 'claude', projectPath: 'D:\\project' }))!
  grant.setConversation('conversation-1')
  assert.equal(
    (await call(grant, 'plan set', { task: 'Cap', targetBranch: 'main', tickets: [{ id: '3', title: 'Cap' }] })).status,
    200
  )
  const key = { provider: 'claude' as const, conversationId: 'conversation-1' }
  return { records, endpoint, grant, spawner, machine, wakes, resumed, key }
}

const spawn3 = { ticket: '3', model: 'claude-opus-5-5', effort: 'high' }

for (const enforce of [true, false]) {
  test(`spawn at the machine limit is deferred with its reason and reopens when a session ends (usage enforcement ${enforce ? 'on' : 'off'})`, async () => {
    const { records, endpoint, grant, spawner, machine, wakes, key } = await endpointHarness({ enforce })
    try {
      const refused = await call(grant, 'spawn', spawn3)
      assert.equal(refused.status, 429)
      assert.equal(refused.body.deferred, true)
      assert.equal(refused.body.reason, 'machine_session_limit_reached')
      assert.deepEqual(refused.body.machine, { active: 3, limit: 3 })
      assert.match(refused.body.error!, /machine session limit/)
      assert.match(refused.body.error!, /does not bypass/)
      assert.equal(spawner.calls.length, 0)
      const deferred = await records.read(key)
      assert.equal(deferred?.spawnCount, undefined)
      assert.equal(pacingDeferral(deferred)?.reason, 'machine_session_limit_reached')

      machine.live = 2
      endpoint.machineSessionsChanged()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(wakes, ['orchestrator-1'])
      assert.equal((await records.read(key))?.pacing, undefined)

      const started = await call(grant, 'spawn', spawn3)
      assert.equal(started.status, 200)
      assert.equal(spawner.calls.length, 1)
    } finally {
      endpoint.close()
    }
  })
}

test('--force does not bypass the machine limit and leaves a reactive pause in place', async () => {
  const { records, endpoint, grant, spawner, resumed, wakes, machine, key } = await endpointHarness({ enforce: true })
  try {
    await records.update(key, (current) => ({
      value: pauseOrchestration(current!, undefined, undefined, new Date(NOW).toISOString()),
      result: undefined
    }))
    const refused = await call(grant, 'spawn', { ...spawn3, force: true, reason: 'user asked to start now' })
    assert.equal(refused.status, 429)
    assert.equal(refused.body.reason, 'machine_session_limit_reached')
    assert.match(refused.body.error ?? '', /paused, so the refusal is not held and no wake follows/)
    assert.equal(spawner.calls.length, 0)
    assert.deepEqual(resumed, [], 'a refused forced spawn must not resume the usage pause')
    assert.equal((await records.read(key))?.spawnCount, undefined)
    assert.equal(wakes.length, 0)

    machine.live = 0
    const started = await call(grant, 'spawn', { ...spawn3, force: true, reason: 'user asked to start now' })
    assert.equal(started.status, 200)
    assert.deepEqual(resumed, ['orchestrator-1'])
    assert.equal(spawner.calls.length, 1)
  } finally {
    endpoint.close()
  }
})
