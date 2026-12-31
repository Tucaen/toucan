import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import type { AgentEvent } from '../src/shared/agent'
import { createAgentEventBroker } from '../src/main/agent-event-broker'
import {
  createSessionOutcomeIndexer,
  type SessionOutcomeContext,
  type SessionOutcomeIndexerOptions
} from '../src/main/session-outcome-indexer'
import { createSessionOutcomeStore } from '../src/main/session-outcome-store'
import {
  SESSION_OUTCOME_FILES_LIMIT,
  parseSessionOutcome,
  renderSessionOutcome,
  sessionOutcomeFileName,
  sessionOutcomeShortIdSuffix,
  type SessionOutcomeRecord
} from '../src/shared/session-outcome'

const NOW = 1_700_000_000_000

/**
 * A file written, which is all it takes to keep a conversation off the trivial-session rule. The
 * finalize tests below are about status, not about hygiene, so they each report one write rather
 * than being read as one-ask Q&A the index is entitled to drop.
 */
const WORKED_ON = 'D:\\Development\\ADE\\src\\a.ts'

function user(messageId: string, text: string): AgentEvent {
  return { type: 'message', role: 'user', messageId, text }
}

function assistant(messageId: string, text: string): AgentEvent {
  return { type: 'message', role: 'assistant', messageId, text, presentation: 'final' }
}

interface Fixture {
  publish(...events: AgentEvent[]): void
  /** Reports written files the way the session manager's tool-call seam does: absolute paths. */
  write(...paths: string[]): void
  /** A second session on the same conversation - what resuming a dormant node looks like. */
  rewatch(): { publish(...events: AgentEvent[]): void; write(...paths: string[]): void }
  /** A second, unrelated conversation running beside the first, which is what fills the index. */
  watch(
    sessionId: string,
    conversationId: string
  ): { publish(...events: AgentEvent[]): void; write(...paths: string[]): void }
  /** Records some earlier session left behind, written straight to disk with the timestamps a prune sorts on. */
  plant(...records: { key: string; updatedAt: string }[]): void
  /** Retires the session's channel the way `AcpSessionManager.stop` does. */
  close(): void
  /** Reports the session over without retiring its channel, the way an adapter's own exit does. */
  finalize(): void
  /** A turn boundary is observed synchronously and written asynchronously; this awaits the write. */
  settle(): Promise<void>
  record(key: string): SessionOutcomeRecord | null
  damage(key: string): void
  files(): string[]
  /**
   * Asserts the directory holds exactly one record per given conversation id, found by the shortid
   * suffix its filename carries whatever its title slug currently is - which is also what proves
   * every record was written under the #18 naming scheme.
   */
  expectFiles(...conversationIds: string[]): void
  dispose(): void
}

/** Everything a test varies about a watched session; all of it optional, since most tests vary none of it. */
interface FixtureOptions {
  context?: Partial<SessionOutcomeContext>
  worktreeId?: string
  title?: string | (() => string)
  recordCap?: number
  codeState?: SessionOutcomeIndexerOptions['codeStateFor']
  checkoutPath?: SessionOutcomeIndexerOptions['checkoutPathFor']
  transcriptPath?: SessionOutcomeIndexerOptions['transcriptPathFor']
  routeForNode?: SessionOutcomeIndexerOptions['routeForNode']
  temporaryDirectory?: string
}

function fixture({
  context = {},
  worktreeId,
  title,
  recordCap,
  codeState,
  checkoutPath,
  transcriptPath,
  routeForNode,
  temporaryDirectory
}: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'toucan-outcomes-'))
  const directory = join(root, 'session-outcomes')
  const broker = createAgentEventBroker({ now: () => NOW })
  let clock = Date.parse('2026-09-13T10:00:00.000Z')
  const failures: string[] = []
  const indexer = createSessionOutcomeIndexer({
    broker,
    store: createSessionOutcomeStore({ directory }),
    ...(worktreeId ? { worktreeIdForNode: async (): Promise<string> => worktreeId } : {}),
    ...(title ? { titleFor: async (): Promise<string> => (typeof title === 'string' ? title : title()) } : {}),
    ...(recordCap === undefined ? {} : { recordCap }),
    ...(codeState ? { codeStateFor: codeState } : {}),
    ...(checkoutPath ? { checkoutPathFor: checkoutPath } : {}),
    ...(transcriptPath ? { transcriptPathFor: transcriptPath } : {}),
    ...(routeForNode ? { routeForNode } : {}),
    ...(temporaryDirectory ? { temporaryDirectory } : {}),
    now: () => new Date((clock += 60_000)),
    log: (message) => failures.push(message)
  })
  const watches = [
    indexer.watch('node-1', () => ({
      provider: 'codex',
      conversationId: 'conv-1',
      projectPath: 'D:\\Development\\ADE',
      ...context
    }))
  ]
  const listNames = (): string[] => {
    // The directory is created by the first write, so "nothing recorded" is an absent directory.
    try {
      return readdirSync(directory)
    } catch {
      return []
    }
  }
  // A record is found the way the store finds it: by content, not by name, since #18 names files
  // after the project and title rather than the key.
  const fileForKey = (key: string): string | null => {
    for (const name of listNames()) {
      const parsed = parseSessionOutcome(readFileSync(join(directory, name), 'utf8'))
      if (parsed?.key === key) return name
    }
    return null
  }
  return {
    publish: (...events) => {
      for (const event of events) broker.publish('node-1', event)
    },
    write: (...paths) => watches[0].recordWrites(paths),
    // A resumed conversation is a *new* session - its own id, its own broker channel - that
    // happens to report the same conversation id. Nothing of the first session's state survives
    // into it, which is the whole point of the test it exists for.
    rewatch: () => {
      broker.close('node-1')
      const resumed = indexer.watch('node-2', () => ({
        provider: 'codex',
        conversationId: 'conv-1',
        projectPath: 'D:\\Development\\ADE',
        ...context
      }))
      watches.push(resumed)
      return {
        publish: (...events: AgentEvent[]) => {
          for (const event of events) broker.publish('node-2', event)
        },
        write: (...paths: string[]) => resumed.recordWrites(paths)
      }
    },
    watch: (sessionId, conversationId) => {
      const other = indexer.watch(sessionId, () => ({
        provider: 'codex',
        conversationId,
        projectPath: 'D:\\Development\\ADE',
        ...context
      }))
      watches.push(other)
      return {
        publish: (...events: AgentEvent[]) => {
          for (const event of events) broker.publish(sessionId, event)
        },
        write: (...paths: string[]) => other.recordWrites(paths)
      }
    },
    plant: (...records) => {
      mkdirSync(directory, { recursive: true })
      for (const { key, updatedAt } of records) {
        const record: SessionOutcomeRecord = {
          key,
          provider: 'codex',
          conversationId: key,
          projectPath: 'D:\\Development\\ADE',
          title: key,
          task: 'Something an earlier session was asked for.',
          asks: ['Something an earlier session was asked for.'],
          asksOmitted: 0,
          lastResult: 'Something it reported back.',
          turns: 3,
          filesTouched: ['src/old.ts'],
          filesOmitted: 0,
          failures: [],
          toolFailures: [],
          toolFailuresOmitted: 0,
          status: 'completed',
          startedAt: updatedAt,
          updatedAt
        }
        writeFileSync(join(directory, `${sessionOutcomeFileName(record)}.md`), renderSessionOutcome(record), 'utf8')
      }
    },
    close: () => broker.close('node-1'),
    finalize: () => watches[0].finalize(),
    settle: async () => {
      for (const watch of watches) await watch.idle()
      assert.deepEqual(failures, [])
    },
    record: (key) => {
      const name = fileForKey(key)
      return name ? parseSessionOutcome(readFileSync(join(directory, name), 'utf8')) : null
    },
    damage: (key) => {
      const name = fileForKey(key)
      assert.ok(name, `no record on disk for ${key} to damage`)
      writeFileSync(join(directory, name), 'not a record at all', 'utf8')
    },
    files: listNames,
    expectFiles: (...conversationIds) => {
      const names = listNames()
      assert.equal(
        names.length,
        conversationIds.length,
        `expected ${conversationIds.length} records, found: ${names.join(', ') || '(none)'}`
      )
      for (const conversationId of conversationIds) {
        const suffix = `${sessionOutcomeShortIdSuffix(conversationId)}.md`
        const hits = names.filter((name) => name.endsWith(suffix))
        assert.equal(
          hits.length,
          1,
          `expected one record named *${suffix} for ${conversationId}, found: ${names.join(', ') || '(none)'}`
        )
      }
    },
    dispose: () => rmSync(root, { recursive: true, force: true })
  }
}

test('a completed turn writes one record for the conversation', async () => {
  const session = fixture()
  try {
    session.publish(
      user('u1', 'Write the session outcome index tracer bullet.'),
      assistant('a1', 'Added the shared record, the store and the indexer.'),
      { type: 'turn_complete', stopReason: 'end_turn' }
    )
    await session.settle()

    session.expectFiles('conv-1')
    const record = session.record('codex-conv-1')
    assert.equal(record?.task, 'Write the session outcome index tracer bullet.')
    assert.equal(record?.lastResult, 'Added the shared record, the store and the indexer.')
    assert.equal(record?.turns, 1)
    assert.equal(record?.projectPath, 'D:\\Development\\ADE')
  } finally {
    session.dispose()
  }
})

test('completed, cancelled and failed turns all upsert the same record', async () => {
  const session = fixture()
  try {
    session.publish(
      user('u1', 'Write the session outcome index tracer bullet.'),
      assistant('a1', 'Added the shared record.'),
      { type: 'turn_complete', stopReason: 'end_turn' }
    )
    await session.settle()
    const first = session.record('codex-conv-1')

    session.publish(user('u2', 'Now cancel halfway and see what lands.'), assistant('a2', 'Stopped after the store.'), {
      type: 'turn_cancelled',
      turnId: 't2',
      message: 'Stopped by you.'
    })
    session.publish(user('u3', 'And make the third one fail.'), assistant('a3', 'It threw.'), {
      type: 'turn_failed',
      turnId: 't3',
      message: 'Adapter exited.'
    })
    await session.settle()

    session.expectFiles('conv-1')
    const latest = session.record('codex-conv-1')
    assert.equal(latest?.turns, 3)
    assert.equal(latest?.lastResult, 'It threw.')
    assert.equal(latest?.startedAt, first?.startedAt)
    assert.notEqual(latest?.updatedAt, first?.updatedAt)
  } finally {
    session.dispose()
  }
})

test('a title change moves the record to its new name and leaves no duplicate behind (#18)', async () => {
  let title = 'Untitled exploration'
  const session = fixture({ title: () => title })
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Look into the wake gate.'), assistant('a1', 'Looking.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    assert.deepEqual(session.files(), ['ade--untitled-exploration--conv-1.md'])

    // The durable title settles (or the user renames) between two boundaries: the next capture
    // finds the record under its old name and moves it, one file before and one file after.
    title = 'Wake gate flush fix'
    session.publish(user('u2', 'Now fix it.'), assistant('a2', 'Fixed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    assert.deepEqual(session.files(), ['ade--wake-gate-flush-fix--conv-1.md'])
    const record = session.record('codex-conv-1')
    assert.equal(record?.turns, 2)
    // The rename carried the record, not a fresh extraction: accumulated history survives it.
    assert.deepEqual(record?.filesTouched, ['src/a.ts'])
  } finally {
    session.dispose()
  }
})

test("a worktree session's record files under the main checkout's name (#18)", async () => {
  const asked: string[] = []
  const session = fixture({
    context: { projectPath: 'D:\\worktrees\\ade-fix' },
    title: 'Fix the flush',
    checkoutPath: async (projectPath) => {
      asked.push(projectPath)
      return 'D:\\Development\\ADE'
    }
  })
  try {
    session.write('D:\\worktrees\\ade-fix\\src\\a.ts')
    session.publish(user('u1', 'Fix it on the branch.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // Named after the project a reader will glob for, while the record's own project: line keeps
    // the directory the session actually ran in.
    assert.deepEqual(asked, ['D:\\worktrees\\ade-fix'])
    assert.deepEqual(session.files(), ['ade--fix-the-flush--conv-1.md'])
    assert.equal(session.record('codex-conv-1')?.projectPath, 'D:\\worktrees\\ade-fix')
  } finally {
    session.dispose()
  }
})

test('a checkout lookup that fails costs the project name, never the record (#18)', async () => {
  const session = fixture({
    title: 'Fix the flush',
    checkoutPath: async () => Promise.reject(new Error('workspace unreadable'))
  })
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Fix it.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // The session directory's own basename stands in, and the record itself is untouched.
    assert.deepEqual(session.files(), ['ade--fix-the-flush--conv-1.md'])
    assert.equal(session.record('codex-conv-1')?.task, 'Fix it.')
  } finally {
    session.dispose()
  }
})

test('nothing is recorded before the provider has reported a conversation id', async () => {
  const session = fixture({ context: { conversationId: null } })
  try {
    session.publish(user('u1', 'Start something the provider has not named yet.'), assistant('a1', 'Working on it.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    assert.deepEqual(session.files(), [])
  } finally {
    session.dispose()
  }
})

test('the worktree a node is attached to reaches the record', async () => {
  const session = fixture({ worktreeId: 'wt-5' })
  try {
    session.publish(
      user('u1', 'Implement this in the worktree and report back.'),
      assistant('a1', 'Done on the branch.'),
      { type: 'turn_complete', stopReason: 'end_turn' }
    )
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.worktreeId, 'wt-5')
  } finally {
    session.dispose()
  }
})

test("an orchestrated ticket session's route reaches its record (#36)", async () => {
  const asked: string[] = []
  const session = fixture({
    routeForNode: async (nodeId) => {
      asked.push(nodeId)
      return { tier: 'medium', model: 'sonnet', effort: 'high', confidence: 0.8, routedBy: 'jev', escalated: false }
    }
  })
  try {
    session.publish(user('u1', '/implement #12 Rename a flag'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    assert.deepEqual(asked, ['node-1'])
    assert.deepEqual(session.record('codex-conv-1')?.route, {
      tier: 'medium',
      model: 'sonnet',
      effort: 'high',
      confidence: 0.8,
      routedBy: 'jev',
      escalated: false
    })
  } finally {
    session.dispose()
  }
})

test('a known provider transcript reaches the record and a failed lookup costs only the pointer', async () => {
  const path = 'C:\\Users\\Ada\\.claude\\projects\\D--Development-ADE\\conv-1.jsonl'
  const known = fixture({ transcriptPath: async () => path })
  try {
    known.publish(user('u1', 'Point readers to the full transcript.'), assistant('a1', 'Pointed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await known.settle()
    assert.equal(known.record('codex-conv-1')?.transcriptPath, path)
  } finally {
    known.dispose()
  }

  const unknown = fixture({ transcriptPath: async () => Promise.reject(new Error('provider path unavailable')) })
  try {
    unknown.publish(user('u1', 'Keep recording without a provider path.'), assistant('a1', 'Recorded.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await unknown.settle()
    assert.equal(unknown.record('codex-conv-1')?.transcriptPath, undefined)
  } finally {
    unknown.dispose()
  }
})

test('the HEAD of the directory the session runs in reaches the record at every boundary (Tucaen/toucan#17)', async () => {
  const worktree = 'D:\\Development\\ADE-worktrees\\feature'
  const heads = [
    'base000000000000000000000000000000000000',
    '9999999999999999999999999999999999999999',
    'a622222222222222222222222222222222222222'
  ]
  const asked: string[] = []
  const session = fixture({
    context: { projectPath: worktree },
    codeState: async (projectPath) => {
      asked.push(projectPath)
      return { commit: heads.shift() ?? 'none', branch: 'feature' }
    }
  })
  try {
    session.publish(user('u1', 'Fix it in the worktree.'), {
      type: 'turn_failed',
      turnId: 't1',
      message: 'Tests failed.'
    })
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.commit, '9999999999999999999999999999999999999999')

    session.publish(user('u2', 'Try again after the rebase.'), assistant('a2', 'Green now.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // The worktree's own HEAD, not the main checkout's, and the latest boundary's rather than the first.
    assert.deepEqual(asked, [worktree, worktree, worktree])
    assert.equal(session.record('codex-conv-1')?.commit, 'a622222222222222222222222222222222222222')
    assert.equal(session.record('codex-conv-1')?.branch, 'feature')
  } finally {
    session.dispose()
  }
})

test('the first ask captures the conversation start and base before the turn changes HEAD', async () => {
  const heads = [
    '1111111111111111111111111111111111111111',
    '2222222222222222222222222222222222222222',
    '3333333333333333333333333333333333333333',
    '4444444444444444444444444444444444444444',
    '5555555555555555555555555555555555555555'
  ]
  const session = fixture({
    codeState: async () => ({ commit: heads.shift() ?? 'none', branch: 'main' })
  })
  try {
    session.publish(user('u1', 'Commit the implementation.'), assistant('a1', 'Committed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    const record = session.record('codex-conv-1')
    assert.equal(record?.base, '1111111111111111111111111111111111111111')
    assert.equal(record?.commit, '2222222222222222222222222222222222222222')
    assert.equal(record?.startedAt, '2026-09-13T10:01:00.000Z')
    assert.equal(record?.updatedAt, '2026-09-13T10:02:00.000Z')

    session.publish(user('u2', 'Make one more commit.'), assistant('a2', 'Committed again.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.base, '1111111111111111111111111111111111111111')
    assert.equal(session.record('codex-conv-1')?.commit, '3333333333333333333333333333333333333333')
    assert.equal(session.record('codex-conv-1')?.startedAt, '2026-09-13T10:01:00.000Z')

    const resumed = session.rewatch()
    resumed.publish(user('u3', 'Finish after the restart.'), assistant('a3', 'Finished.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.base, '1111111111111111111111111111111111111111')
    assert.equal(session.record('codex-conv-1')?.commit, '5555555555555555555555555555555555555555')
    assert.equal(session.record('codex-conv-1')?.startedAt, '2026-09-13T10:01:00.000Z')
  } finally {
    session.dispose()
  }
})

test('a code state that cannot be read costs the commit, never the record (Tucaen/toucan#17)', async () => {
  for (const codeState of [
    async (): Promise<null> => null,
    async (): Promise<never> => Promise.reject(new Error('git exploded'))
  ]) {
    const session = fixture({ codeState })
    try {
      session.publish(user('u1', 'Work outside any checkout.'), assistant('a1', 'Done.'), {
        type: 'turn_complete',
        stopReason: 'end_turn'
      })
      await session.settle()

      const record = session.record('codex-conv-1')
      assert.equal(record?.task, 'Work outside any checkout.')
      assert.equal(record?.commit, undefined)
      assert.equal(record?.branch, undefined)
    } finally {
      session.dispose()
    }
  }
})

test('a base that was unknown at the first ask stays unknown when later HEAD lookups succeed', async () => {
  let first = true
  const session = fixture({
    codeState: async () => {
      if (first) {
        first = false
        return null
      }
      return { commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', branch: 'main' }
    }
  })
  try {
    session.publish(user('u1', 'Work in a checkout whose HEAD is briefly unreadable.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.base, undefined)
    assert.equal(session.record('codex-conv-1')?.commit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  } finally {
    session.dispose()
  }
})

test('events that are not turn boundaries never touch the store', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Stream something without finishing the turn.'), assistant('a1', 'Halfway there.'), {
      type: 'status',
      status: 'working'
    })
    await session.settle()

    assert.deepEqual(session.files(), [])
  } finally {
    session.dispose()
  }
})

test('a record left unreadable on disk is rewritten from the transcript', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Write the record once so the file exists.'), assistant('a1', 'Written.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    session.damage('codex-conv-1')

    session.publish(user('u2', 'Write it again over the damaged file.'), assistant('a2', 'Rewritten.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    const record = session.record('codex-conv-1')
    assert.equal(record?.turns, 2)
    assert.equal(record?.lastResult, 'Rewritten.')
  } finally {
    session.dispose()
  }
})

test('the final turn still lands when the session is stopped before the write completes', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Finish this and then close the node immediately.'), assistant('a1', 'All done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    // The write is still queued behind disk I/O here; stopping drops the broker's snapshot, so a
    // capture that read it lazily would find nothing and lose the last turn of the conversation.
    session.close()
    await session.settle()

    session.expectFiles('conv-1')
    assert.equal(session.record('codex-conv-1')?.lastResult, 'All done.')
  } finally {
    session.dispose()
  }
})

test('the durable title reaches the record ahead of the derived one', async () => {
  const session = fixture({ title: 'Session outcome index' })
  try {
    session.publish(
      user('u1', 'Write the session outcome index tracer bullet.'),
      assistant('a1', 'Added the shared record, the store and the indexer.'),
      { type: 'turn_complete', stopReason: 'end_turn' }
    )
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.title, 'Session outcome index')
  } finally {
    session.dispose()
  }
})

test('the write set outlives the bounded recent-writes ring', async () => {
  const session = fixture()
  try {
    // Far past the session manager's 100-entry ring: the index accumulates its own set, so the
    // record still names the most recent writes rather than whatever the ring had room for.
    session.write(...Array.from({ length: 400 }, (_, index) => `D:\\Development\\ADE\\src\\file-${index}.ts`))
    session.publish(user('u1', 'Rename the symbol across the whole tree.'), assistant('a1', 'Renamed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    const files = session.record('codex-conv-1')?.filesTouched ?? []
    assert.equal(files.length, SESSION_OUTCOME_FILES_LIMIT)
    assert.equal(files.at(-1), 'src/file-399.ts')
    assert.equal(files.at(0), `src/file-${400 - SESSION_OUTCOME_FILES_LIMIT}.ts`)
    // And the record says how much of the session it is not showing: the watch accumulates the
    // whole distinct set so the cap is applied once, where the count that survives it is written.
    assert.equal(session.record('codex-conv-1')?.filesOmitted, 400 - SESSION_OUTCOME_FILES_LIMIT)
  } finally {
    session.dispose()
  }
})

test('written paths are recorded relative to the project, in the shape a reader greps for', async () => {
  const session = fixture()
  try {
    session.write('D:\\Development\\ADE\\src\\main\\index.ts', 'D:\\Development\\other\\notes.md')
    session.publish(user('u1', 'Touch one file inside the project and one outside it.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // Anything outside the project stays absolute: a sibling checkout is only identifiable in full.
    assert.deepEqual(session.record('codex-conv-1')?.filesTouched, [
      'src/main/index.ts',
      'D:\\Development\\other\\notes.md'
    ])
  } finally {
    session.dispose()
  }
})

test('temp paths are dropped case-insensitively while project and sibling-repo paths stay', async () => {
  const session = fixture({ temporaryDirectory: 'C:\\Users\\Ada\\AppData\\Local\\Temp' })
  try {
    session.write(
      'C:\\USERS\\ADA\\APPDATA\\LOCAL\\TEMP\\toucan-script.mjs',
      'D:\\Development\\ADE\\src\\keep.ts',
      'D:\\Development\\Sibling\\src\\also-keep.ts'
    )
    session.publish(user('u1', 'Keep meaningful writes only.'), assistant('a1', 'Filtered.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    assert.deepEqual(session.record('codex-conv-1')?.filesTouched, [
      'src/keep.ts',
      'D:\\Development\\Sibling\\src\\also-keep.ts'
    ])
  } finally {
    session.dispose()
  }
})

test('the write set survives the process that produced it', async () => {
  const session = fixture()
  try {
    session.write('D:\\Development\\ADE\\src\\a.ts')
    session.publish(user('u1', 'Start the work now and finish it after a restart.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // A resumed dormant node is a new session that knows nothing of the earlier one's writes, so
    // only the record on disk can carry them forward.
    const resumed = session.rewatch()
    resumed.write('D:\\Development\\ADE\\src\\b.ts')
    resumed.publish(user('u1', 'Start the work now and finish it after a restart.'), user('u2', 'Finish it.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    assert.deepEqual(session.record('codex-conv-1')?.filesTouched, ['src/a.ts', 'src/b.ts'])
  } finally {
    session.dispose()
  }
})

test('a failed turn is recorded with its reason while the session stays active', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Package the installer.'), assistant('a1', 'It threw.'), {
      type: 'turn_failed',
      turnId: 't1',
      message: 'electron-builder exited with code 1.'
    })
    await session.settle()

    const record = session.record('codex-conv-1')
    assert.deepEqual(record?.failures, [
      { id: 't1', status: 'failed', message: 'electron-builder exited with code 1.' }
    ])
    assert.equal(record?.status, 'active')
  } finally {
    session.dispose()
  }
})

test('retiring the session finalizes a clean answered conversation as completed', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Finish this and I will close the node.'), assistant('a1', 'All done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.status, 'active')

    session.close()
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.status, 'completed')
  } finally {
    session.dispose()
  }
})

test('retiring the session after a failed turn finalizes it as abandoned', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Package the installer.'), assistant('a1', 'It threw.'), {
      type: 'turn_failed',
      turnId: 't1',
      message: 'electron-builder exited with code 1.'
    })
    session.close()
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.status, 'abandoned')
  } finally {
    session.dispose()
  }
})

test('a session retired before any turn boundary leaves no record behind', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Open the node and close it again without asking for anything.'))
    session.close()
    await session.settle()

    assert.deepEqual(session.files(), [])
  } finally {
    session.dispose()
  }
})

test('an adapter that exits on its own finalizes the record without retiring the channel', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Do the work and then fall over.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // `child.on('exit')` closes no broker channel, so without this call the record would sit at
    // `active` until someone happened to kill an already-dead node.
    session.finalize()
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.status, 'completed')

    // The node is closed days later: that is not when the session ended.
    const endedAt = session.record('codex-conv-1')?.updatedAt
    session.close()
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.updatedAt, endedAt)
  } finally {
    session.dispose()
  }
})

test('the finalized status reaches disk without waiting for a promise to settle', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Finish this; the app is about to quit.'), assistant('a1', 'Finished.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // `before-quit` kills every session and the process is gone before anything queued runs, so
    // the status has to be on disk the instant the session is retired - not one tick later.
    session.close()

    assert.equal(session.record('codex-conv-1')?.status, 'completed')
    await session.settle()
    assert.equal(session.record('codex-conv-1')?.status, 'completed')
  } finally {
    session.dispose()
  }
})

test('a capture still on disk cannot write active back over a finalized status', async () => {
  const session = fixture()
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Finish and close in the same breath.'), assistant('a1', 'Finished.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    // Retired while the boundary's own write is still queued: the queued finalize is what orders
    // the status after it.
    session.close()
    await session.settle()

    assert.equal(session.record('codex-conv-1')?.status, 'completed')
  } finally {
    session.dispose()
  }
})

test('a one-turn Q&A that wrote nothing leaves no record behind once it ends', async () => {
  const session = fixture()
  try {
    session.publish(
      user('u1', 'What does the wake gate do again?'),
      assistant('a1', 'It flushes once the turn settles.'),
      {
        type: 'turn_complete',
        stopReason: 'end_turn'
      }
    )
    await session.settle()
    // The record exists while the conversation is running: it is what carries `startedAt` and the
    // write set forward, and nothing yet says this conversation will stay a single ask.
    session.expectFiles('conv-1')

    session.close()
    await session.settle()

    assert.deepEqual(session.files(), [])
  } finally {
    session.dispose()
  }
})

test('a conversation that starts trivial and then writes keeps its whole record', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Have a look at the wake gate first.'), assistant('a1', 'Read it.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    const early = session.record('codex-conv-1')

    session.write('D:\\Development\\ADE\\src\\main\\wake-gate.ts')
    session.publish(user('u2', 'Now fix the flush.'), assistant('a2', 'Fixed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    session.close()
    await session.settle()

    const record = session.record('codex-conv-1')
    assert.equal(record?.status, 'completed')
    assert.equal(record?.turns, 2)
    assert.deepEqual(record?.filesTouched, ['src/main/wake-gate.ts'])
    // The first turn is still the task, and the conversation still started when it started.
    assert.equal(record?.task, 'Have a look at the wake gate first.')
    assert.equal(record?.startedAt, early?.startedAt)
  } finally {
    session.dispose()
  }
})

test('a trivial record is dropped even when the app quits before anything can await', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Quick question before I quit.'), assistant('a1', 'Quick answer.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // `before-quit` kills every session and the process is gone before a promise settles, so the
    // removal has to be on disk the instant the session is retired.
    session.close()

    assert.deepEqual(session.files(), [])
  } finally {
    session.dispose()
  }
})

test('a record is pruned once the index passes its cap, oldest by updated first', async () => {
  const session = fixture({ recordCap: 2 })
  try {
    session.plant(
      { key: 'codex-old', updatedAt: '2026-01-01T10:00:00.000Z' },
      { key: 'codex-newer', updatedAt: '2026-05-01T10:00:00.000Z' }
    )

    session.write(WORKED_ON)
    session.publish(user('u1', 'Start a third conversation in a two-record index.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // Three records for a cap of two: the least recently updated one goes, and only that one.
    session.expectFiles('conv-1', 'codex-newer')
  } finally {
    session.dispose()
  }
})

test('pruning leaves the record of a session that is still running alone', async () => {
  const session = fixture({ recordCap: 1 })
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Keep this conversation open while another one starts.'), assistant('a1', 'Open.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // A second live conversation takes the index over a cap of one. The first is older, and it is
    // exactly the record a cap-driven sweep would reach for - but it is being written to.
    const other = session.watch('node-3', 'conv-2')
    other.write('D:\\Development\\ADE\\src\\b.ts')
    other.publish(user('u1', 'Start a second conversation past the cap.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    session.expectFiles('conv-1', 'conv-2')
  } finally {
    session.dispose()
  }
})

test('a record left behind by a session that has ended is pruned on the next new conversation', async () => {
  const session = fixture({ recordCap: 1 })
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Finish this one and close it.'), assistant('a1', 'Done.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()
    session.close()
    await session.settle()

    const other = session.watch('node-3', 'conv-2')
    other.write('D:\\Development\\ADE\\src\\b.ts')
    other.publish(user('u1', 'Start a second conversation past the cap.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // The retired conversation released its protection when its finalize settled, so the cap takes it.
    session.expectFiles('conv-2')
  } finally {
    session.dispose()
  }
})

test('a record is not dropped as trivial on the strength of a turn the disk has not caught up with', async () => {
  const session = fixture()
  try {
    session.publish(user('u1', 'Have a look at the wake gate first.'), assistant('a1', 'Read it.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // The second turn's capture is still queued when the session is retired, so the record on disk
    // is the one-ask, wrote-nothing version. On `before-quit` that capture never lands at all, and
    // the synchronous pass judging triviality from the file would erase the conversation.
    session.write(WORKED_ON)
    session.publish(user('u2', 'Now fix the flush.'), assistant('a2', 'Fixed.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    session.close()

    session.expectFiles('conv-1')
    await session.settle()
    const record = session.record('codex-conv-1')
    assert.equal(record?.turns, 2)
    assert.deepEqual(record?.filesTouched, ['src/a.ts'])
    assert.equal(record?.status, 'completed')
  } finally {
    session.dispose()
  }
})

test('a conversation resumed while its previous session is still finalizing keeps its protection', async () => {
  const session = fixture({ recordCap: 1 })
  try {
    session.write(WORKED_ON)
    session.publish(user('u1', 'Start the work and let the node be recycled.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    // Retiring the node and resuming it are one gesture apart, so both sessions hold this
    // conversation for a moment. The retired one's finalize must not hand its protection back
    // while the resumed one is still writing.
    const resumed = session.rewatch()
    resumed.publish(user('u1', 'Start the work and let the node be recycled.'), user('u2', 'Carry on.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    const other = session.watch('node-3', 'conv-2')
    other.write('D:\\Development\\ADE\\src\\b.ts')
    other.publish(user('u1', 'Start a second conversation past the cap.'), assistant('a1', 'Started.'), {
      type: 'turn_complete',
      stopReason: 'end_turn'
    })
    await session.settle()

    session.expectFiles('conv-1', 'conv-2')
  } finally {
    session.dispose()
  }
})
