import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  DEFAULT_ORCHESTRATION_PACING_CONFIG,
  loadOrchestrationPacingConfig,
  parseOrchestrationPacingConfig
} from '../src/main/orchestration-pacing-config'

const fresh = (): string => mkdtempSync(join(tmpdir(), 'toucan-orchestration-pacing-config-'))

test('a missing pacing config uses and writes the documented defaults', async () => {
  const loaded = await loadOrchestrationPacingConfig({ userDataPath: fresh() })
  assert.equal(loaded.config?.enabled, true)
  assert.deepEqual(loaded.config, DEFAULT_ORCHESTRATION_PACING_CONFIG)
  assert.equal(loaded.error, undefined)
  // `null` names the machine limit without pinning this machine's core count into the file.
  assert.deepEqual(JSON.parse(readFileSync(loaded.path, 'utf8')), {
    ...DEFAULT_ORCHESTRATION_PACING_CONFIG,
    maxActiveTicketSessions: null
  })
  assert.equal(loaded.config?.maxActiveTicketSessions, undefined)
})

test('the machine-wide session limit is optional, accepts null, and must be a positive integer', async () => {
  assert.equal(parseOrchestrationPacingConfig({ maxActiveTicketSessions: 5 }).config?.maxActiveTicketSessions, 5)
  assert.equal(
    parseOrchestrationPacingConfig({ maxActiveTicketSessions: null }).config?.maxActiveTicketSessions,
    undefined
  )
  assert.equal(parseOrchestrationPacingConfig({}).config?.maxActiveTicketSessions, undefined)
  // The limit is a hardware guard: it is configurable even where usage pacing is off.
  assert.deepEqual(parseOrchestrationPacingConfig({ enabled: false, maxActiveTicketSessions: 2 }).config, {
    ...DEFAULT_ORCHESTRATION_PACING_CONFIG,
    enabled: false,
    maxActiveTicketSessions: 2
  })
  for (const bad of [0, -1, 1.5, '3', true]) {
    assert.match(parseOrchestrationPacingConfig({ maxActiveTicketSessions: bad }).error!, /positive integer/)
  }

  const userDataPath = fresh()
  const first = await loadOrchestrationPacingConfig({ userDataPath })
  writeFileSync(first.path, JSON.stringify({ maxActiveTicketSessions: 4 }))
  assert.equal((await loadOrchestrationPacingConfig({ userDataPath })).config?.maxActiveTicketSessions, 4)
})

test('pacing can be disabled and each threshold can be adjusted', () => {
  assert.deepEqual(
    parseOrchestrationPacingConfig({
      enabled: false,
      fiveHour: { drainAtPercent: 60, pauseAtPercent: 90 },
      unavailableUsage: { maxActiveTicketSessions: 2 }
    }),
    {
      config: {
        enabled: false,
        fiveHour: { drainAtPercent: 60, pauseAtPercent: 90 },
        unavailableUsage: { maxActiveTicketSessions: 2 }
      }
    }
  )
})

test('partial pacing config inherits defaults and invalid config is refused', () => {
  assert.deepEqual(parseOrchestrationPacingConfig({ enabled: false }), {
    config: { ...DEFAULT_ORCHESTRATION_PACING_CONFIG, enabled: false }
  })
  assert.match(parseOrchestrationPacingConfig({ enabled: 'yes' }).error!, /enabled must be a boolean/)
  assert.match(
    parseOrchestrationPacingConfig({ fiveHour: { drainAtPercent: 90, pauseAtPercent: 80 } }).error!,
    /drainAtPercent must not exceed .*pauseAtPercent/
  )
  assert.match(parseOrchestrationPacingConfig({ surprise: true }).error!, /unknown field "surprise"/)
  assert.match(
    parseOrchestrationPacingConfig({ unavailableUsage: { maxActiveTicketSessions: -1 } }).error!,
    /non-negative integer/
  )
})

test('a damaged config is not replaced and enforcement has no usable config', async () => {
  const userDataPath = fresh()
  const first = await loadOrchestrationPacingConfig({ userDataPath })
  writeFileSync(first.path, '{ nope')
  const broken = await loadOrchestrationPacingConfig({ userDataPath })
  assert.equal(broken.config, undefined)
  assert.match(broken.error!, /not valid JSON/)
  assert.equal(readFileSync(first.path, 'utf8'), '{ nope')
})
