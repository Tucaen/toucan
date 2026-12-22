import { describe, expect, it } from 'vitest'
import {
  abandonTicketSession,
  applyPlan,
  isOrchestrationRecord,
  recordResultOwed,
  recordTicketSession,
  updateTicketSession,
  type OrchestrationRecord
} from '../src/shared/orchestration'

// Issue #1: a spawn records its session as soon as the canvas holds it, and takes it back if the
// start fails.
describe('a ticket session recorded while it starts', () => {
  const base = (): OrchestrationRecord =>
    applyPlan(
      undefined,
      { task: 'x', targetBranch: 'main', tickets: [{ id: '1', title: 'one', blockedBy: [] }] },
      { provider: 'claude', conversationId: 'orch', projectPath: 'D:\\project' },
      'then'
    ).record!
  const early = { nodeId: 'node-1', worktreePath: 'D:\\wt', branch: 'ticket/1' }

  it('is a starting run, then settles with its conversation id', () => {
    const recorded = recordTicketSession(base(), '1', early, 'now', undefined, 'starting')
    expect(recorded.tickets[0].session).toEqual(early)
    expect(recorded.tickets[0].runs).toEqual([{ state: 'starting', resultOwed: true, provider: 'claude', ...early }])

    const settled = updateTicketSession(recorded, '1', { ...early, conversationId: 'c-1' }, 'later', 'started')
    expect(settled.tickets[0].session).toEqual({ ...early, conversationId: 'c-1' })
    expect(settled.tickets[0].runs).toEqual([{ conversationId: 'c-1', resultOwed: true, provider: 'claude', ...early }])
  })

  it('keeps what the session came up with, readable back from disk', () => {
    const recorded = recordTicketSession(base(), '1', early, 'now', undefined, 'starting')
    const start = { model: 'claude-opus-5-5', effort: 'high', warnings: ['no setup command'] }
    const settled = updateTicketSession(recorded, '1', early, 'later', 'started', start)
    expect(settled.tickets[0].runs?.at(-1)?.start).toEqual(start)
    expect(isOrchestrationRecord(JSON.parse(JSON.stringify(settled)))).toBe(true)
  })

  it('owes its result until told otherwise, and an unchanged answer writes nothing', () => {
    const recorded = recordTicketSession(base(), '1', early, 'now', undefined, 'starting')
    expect(recordResultOwed(recorded, '1', early, true, 'later')).toBe(recorded)
    const settled = recordResultOwed(recorded, '1', early, false, 'later')
    expect(settled.tickets[0].runs?.at(-1)).not.toHaveProperty('resultOwed')
    expect(recordResultOwed(settled, '1', { ...early, nodeId: 'node-0' }, true, 'later')).toBe(settled)
    expect(recordResultOwed(settled, '1', early, true, 'later').tickets[0].runs?.at(-1)?.resultOwed).toBe(true)
  })

  it('leaves a ticket that moved on to another node alone', () => {
    const recorded = recordTicketSession(base(), '1', early, 'now', undefined, 'starting')
    const updated = updateTicketSession(recorded, '1', { ...early, nodeId: 'node-2' }, 'later', 'started')
    expect(updated.tickets).toEqual(recorded.tickets)
  })

  it('is taken back to what the ticket had before when the start fails', () => {
    const first = recordTicketSession(base(), '1', { ...early, nodeId: 'node-0', conversationId: 'c-0' }, 'a')
    const before = { session: first.tickets[0].session, runs: first.tickets[0].runs }
    const retry = recordTicketSession(first, '1', early, 'b', undefined, 'starting')
    expect(retry.tickets[0].runs).toHaveLength(2)

    const abandoned = abandonTicketSession(retry, '1', early, before, 'c')
    expect(abandoned.tickets[0].session).toEqual(before.session)
    expect(abandoned.tickets[0].runs).toEqual(before.runs)

    const fresh = abandonTicketSession(
      recordTicketSession(base(), '1', early, 'b', undefined, 'starting'),
      '1',
      early,
      {},
      'c'
    )
    expect(fresh.tickets[0]).not.toHaveProperty('session')
    expect(fresh.tickets[0]).not.toHaveProperty('runs')
  })

  // Tucaen/toucan#3: the attempt is recorded once its worktree exists, before the canvas holds a node.
  const attempt = { worktreePath: 'D:\\wt', branch: 'ticket/1' }

  it('is recorded by its branch before it has a node, and the node fills in later', () => {
    const recorded = recordTicketSession(base(), '1', attempt, 'now', undefined, 'starting')
    expect(recorded.tickets[0].runs).toEqual([{ state: 'starting', resultOwed: true, provider: 'claude', ...attempt }])

    const linked = updateTicketSession(recorded, '1', early, 'later', 'starting')
    expect(linked.tickets[0].session).toEqual(early)
    expect(linked.tickets[0].runs).toEqual([{ state: 'starting', resultOwed: true, provider: 'claude', ...early }])

    // Another attempt's branch is not this one, node or not.
    const other = updateTicketSession(recorded, '1', { ...early, branch: 'ticket/1-2' }, 'later', 'started')
    expect(other.tickets).toEqual(recorded.tickets)
  })

  it('is taken back by its branch when it fails before it has a node', () => {
    const recorded = recordTicketSession(base(), '1', attempt, 'now', undefined, 'starting')
    const abandoned = abandonTicketSession(recorded, '1', attempt, {}, 'later')
    expect(abandoned.tickets[0]).not.toHaveProperty('session')
    expect(abandoned.tickets[0]).not.toHaveProperty('runs')

    const elsewhere = abandonTicketSession(recorded, '1', { branch: 'ticket/1-2' }, {}, 'later')
    expect(elsewhere.tickets).toEqual(recorded.tickets)
  })
})
