import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { runGitWithExecFile, type GitRunner } from '../src/main/git-worktree'
import { runScratchCleanup, type ScratchCleanupReport } from '../src/main/scratch-cleanup'
import type { ScratchSelectionOptions, ScratchSession } from '../src/main/scratch-selection'
import type { OrchestrationQuestion, OrchestrationRecord, OrchestrationTicket } from '../src/shared/orchestration'
import { SCRATCH_RETENTION_DAYS } from '../src/shared/scratch-directory'

// The startup cleanup deletes what is in no git history, so every rule that keeps a file is pinned
// here - on temporary folders only. A creation time cannot be set back, so the cleanup is told that
// today is 30 days later: what a test writes is old, and `touch` makes something recent.

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now() + 30 * DAY
const TICKET = 'ticket-abc123-7'
const CONVERSATION = '11111111-2222-3333-4444-555555555555'
const ORCHESTRATION = '99999999-2222-3333-4444-555555555555'
const NODE = 'aaaaaaaa-2222-3333-4444-555555555555'
const ORCHESTRATOR = `orchestrator-${NODE}`
// Real `git` spawns, which the full suite runs on a saturated machine; see ticket-push-guard.test.ts.
const GIT_FIXTURE_TIMEOUT = 120_000

let root: string
let project: string
let scratch: string
let transcripts: string
let records: string
let outcomes: string
let log: string[]

const put = (path: string, contents = 'x'): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  return path
}
const touch = (path: string, daysAgo: number): void => {
  const at = new Date(NOW - daysAgo * DAY)
  utimesSync(path, at, at)
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe'
  })

function repository(path: string): string {
  git(root, 'init', '--initial-branch=main', path)
  put(join(path, 'README.md'), 'hello\n')
  git(path, 'add', '.')
  git(path, 'commit', '-m', 'initial')
  return path
}

const ticket = (change: Partial<OrchestrationTicket> = {}): OrchestrationTicket => ({
  id: '7',
  title: 'A ticket',
  blockedBy: [],
  attempts: 1,
  mergeStatus: 'merged',
  session: {
    nodeId: 'ticket-node',
    conversationId: CONVERSATION,
    branch: 'ticket/abc123/7',
    worktreePath: join(root, 'worktree-7')
  },
  ...change
})
const question = (change: Partial<OrchestrationQuestion> = {}): OrchestrationQuestion => ({
  id: 'Q1',
  markdown: 'Which one?',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...change
})
function record(change: Partial<OrchestrationRecord> = {}): void {
  const value: OrchestrationRecord = {
    version: 1,
    provider: 'claude',
    conversationId: ORCHESTRATION,
    projectPath: project,
    task: 'A task',
    targetBranch: 'main',
    tickets: [ticket()],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...change
  }
  put(join(records, `claude-${value.conversationId}.json`), JSON.stringify(value))
}
const transcript = (conversation: string, text: string): string =>
  put(join(transcripts, 'p', `${conversation}.jsonl`), text)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'toucan-cleanup-'))
  project = repository(join(root, 'My Project'))
  scratch = join(project, '.toucan-scratch')
  writeFileSync(join(project, '.git', 'info', 'exclude'), '/.toucan-scratch/\n')
  transcripts = join(root, 'claude', 'projects')
  records = join(root, 'orchestrations')
  outcomes = join(root, 'session-outcomes')
  mkdirSync(outcomes)
  transcript(CONVERSATION, 'nothing about files')
  record()
  log = []
}, GIT_FIXTURE_TIMEOUT)
afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    /* left for the OS temp cleanup */
  }
})

const runWith = (options: Partial<ScratchSelectionOptions> = {}): Promise<ScratchCleanupReport[]> =>
  runScratchCleanup({
    projects: [project],
    sources: {
      transcripts: [{ provider: 'claude', directories: [transcripts] }],
      recordsDirectory: records,
      outcomesDirectory: outcomes,
      files: []
    },
    sessions: () => Promise.resolve([]),
    runGit: runGitWithExecFile,
    now: () => NOW,
    log: (line) => log.push(line),
    ...options
  })
const run = async (options: Partial<ScratchSelectionOptions> = {}): Promise<ScratchCleanupReport> => {
  const [report, ...more] = await runWith(options)
  assert.equal(more.length, 0)
  assert.ok(report)
  return report
}
/** `sessions` as the cleanup asks for it: `then` runs from the first recheck on, after the selection. */
const atRecheck = (then: () => ScratchSession[]): Pick<ScratchSelectionOptions, 'sessions'> => {
  let asked = 0
  return { sessions: async () => ((asked += 1) > 2 ? then() : []) }
}
const inTicket = (file: string): string => join(scratch, TICKET, file)

function assertSkipped(report: ScratchCleanupReport, reason: RegExp, name = TICKET): void {
  assert.equal(report.failure, undefined)
  assert.equal(report.deletedFiles, 0)
  assert.match(report.skipped.find((folder) => folder.name === name)?.reason ?? 'not skipped', reason)
}

describe('what is deleted', () => {
  test('unreferenced files of a settled session, then the directories left empty', async () => {
    put(inTicket('frames/deep/0001.png'), '12345')
    put(inTicket('run.log'), '123')
    const report = await run()
    assert.equal(existsSync(join(scratch, TICKET)), false)
    assert.equal(existsSync(scratch), true)
    assert.deepEqual([report.deletedFiles, report.deletedBytes], [2, 8])
    assert.deepEqual(report.cleaned, [{ name: TICKET, files: 2, bytes: 8 }])
    assert.ok(log.some((line) => line.includes(`deleted 2 files (0.0 MB) from ${TICKET}`)))
    assert.ok(log.some((line) => line.includes('deleted 2 files (0.0 MB) from 1 session folders')))
  })

  test('only what nothing refers to: transcripts, orchestration, outcome records and a directory', async () => {
    transcript(
      CONVERSATION,
      JSON.stringify({ text: `[a](file:///${inTicket('a b.png').replaceAll('\\', '/').replaceAll(' ', '%20')})` })
    )
    record({ openQuestions: [question({ markdown: `See .toucan-scratch/${TICKET}/b.md`, resolvedAt: 'now' })] })
    put(join(outcomes, 'one.md'), `- .toucan-scratch/${TICKET}/c.md`)
    put(join(transcripts, 'q', 'other.jsonl'), `ls .toucan-scratch/${TICKET}/shots`)
    for (const file of ['a b.png', 'b.md', 'c.md', 'shots/1.png', 'd.md']) put(inTicket(file))
    const report = await run()
    assert.equal(report.deletedFiles, 1)
    assert.deepEqual(readdirSync(join(scratch, TICKET)).sort(), ['a b.png', 'b.md', 'c.md', 'shots'])
    assert.equal(existsSync(inTicket('shots/1.png')), true)
  })

  test('never files in the root, folders with other names or an attempt no record names', async () => {
    const files = [
      'root.png',
      'godot-check/a.png',
      `${TICKET}-gate/a.png`,
      'ticket-abc123-8/a.png',
      'orchestrator-notes/a.png',
      '.ticket-abc123-7/a.png'
    ]
    for (const file of files) put(join(scratch, file))
    transcript(ORCHESTRATION, 'wrote .toucan-scratch/orchestrator-notes/b.png')
    const report = await run()
    assert.equal(report.deletedFiles, 0)
    for (const file of files) assert.equal(existsSync(join(scratch, file)), true, file)
    assert.match(report.skipped.find(({ name }) => name === 'ticket-abc123-8')?.reason ?? '', /no orchestration record/)
  })

  test('a project without a scratch folder, or none at all, is no work', async () => {
    assert.deepEqual(await runWith(), [])
    assert.deepEqual(await runWith({ projects: [] }), [])
  })
})

describe('folders skipped as a whole', () => {
  beforeEach(() => void put(inTicket('a.png')))

  test('anything in it changed in the last 14 days', async () => {
    assert.equal(SCRATCH_RETENTION_DAYS, 14)
    touch(put(inTicket('sub/b.png')), 13.9)
    assertSkipped(await run(), /changed in the last 14 days/)
    assert.equal(existsSync(inTicket('a.png')), true)
    touch(inTicket('sub/b.png'), 14.1)
    assert.equal((await run()).deletedFiles, 2)
  })

  test('its session is live or on the canvas, by node, conversation or worktree', async () => {
    for (const session of [
      { nodeId: 'ticket-node' },
      { nodeId: 'a-later-node', conversationId: CONVERSATION },
      { nodeId: 'a-later-node', cwd: join(root, 'worktree-7') }
    ]) {
      assertSkipped(await run({ sessions: async () => [session] }), /session is open/)
    }
  })

  test('an earlier attempt of the ticket is live', async () => {
    record({ tickets: [ticket({ session: undefined, runs: [{ nodeId: 'old', branch: 'ticket/abc123/7' }] })] })
    assertSkipped(await run({ sessions: async () => [{ nodeId: 'old' }] }), /session is open/)
  })

  test('its ticket is not settled, in any orchestration that gave out the name', async () => {
    for (const mergeStatus of ['pending', 'unmerged'] as const) {
      record({ tickets: [ticket({ mergeStatus })] })
      assertSkipped(await run(), /ticket is not settled/)
    }
    record()
    record({
      conversationId: NODE,
      projectPath: join(root, 'elsewhere'),
      tickets: [ticket({ mergeStatus: 'pending' })]
    })
    assertSkipped(await run(), /ticket is not settled/)
  })

  test('only another project has a ticket of that name', async () => {
    record({ projectPath: join(root, 'elsewhere') })
    assertSkipped(await run(), /no orchestration record/)
  })

  test('its ticket has an open question or answer, or one anywhere names the folder', async () => {
    record({ openQuestions: [question({ id: 'A1', kind: 'answer', ticketId: '7' })] })
    assertSkipped(await run(), /ticket has an open question or answer/)
    record()
    record({ conversationId: NODE, openQuestions: [question({ markdown: `See ${TICKET.toUpperCase()}` })] })
    assertSkipped(await run(), /open question or answer refers to it/)
  })

  test('its conversation was written to in the last 14 days, as by another Toucan', async () => {
    touch(transcript(CONVERSATION, 'still talking'), 3)
    assertSkipped(await run(), /session was used in the last 14 days/)
  })

  test(
    'a tracked file names the folder: committed, staged, uncommitted or on an unmerged branch',
    async () => {
      const readme = join(project, 'README.md')
      writeFileSync(readme, `Run ${TICKET.toUpperCase()}\\setup.ps1`)
      assertSkipped(await run(), /tracked file/)
      git(project, 'add', '.')
      writeFileSync(readme, 'gone again')
      assertSkipped(await run(), /tracked file/)
      git(project, 'checkout', '-b', 'other')
      git(project, 'commit', '-m', 'names it')
      git(project, 'checkout', '-f', 'main')
      assertSkipped(await run(), /tracked file/)
      git(project, 'branch', '-D', 'other')
      const worktree = join(root, 'linked')
      git(project, 'worktree', 'add', '--detach', worktree)
      writeFileSync(join(worktree, 'README.md'), `see ${TICKET}`)
      assertSkipped(await run(), /tracked file/)
      git(project, 'worktree', 'remove', '--force', worktree)
      for (const encode of [(text: Buffer) => text, (text: Buffer) => text.swap16()]) {
        writeFileSync(readme, encode(Buffer.from(`\uFEFFsee ${TICKET}\\a.png\r\n`, 'utf16le')))
        assertSkipped(await run(), /tracked file/)
      }
      git(project, 'checkout', '-f', 'main')
      assert.equal((await run()).deletedFiles, 1)
    },
    GIT_FIXTURE_TIMEOUT
  )
})

describe('an orchestrator folder', () => {
  beforeEach(() => {
    put(join(scratch, ORCHESTRATOR, 'plan.json'))
    transcript(ORCHESTRATION, `wrote .toucan-scratch/${ORCHESTRATOR}/answer.md`)
  })
  const skipped = (report: ScratchCleanupReport, reason: RegExp): void => assertSkipped(report, reason, ORCHESTRATOR)

  test('is cleaned once the orchestration that names it is finished', async () => {
    put(join(scratch, ORCHESTRATOR, 'answer.md'))
    assert.equal((await run()).deletedFiles, 1)
    assert.deepEqual(readdirSync(join(scratch, ORCHESTRATOR)), ['answer.md'])
  })

  test('is skipped while its node is open, or its conversation under another node', async () => {
    skipped(await run({ sessions: async () => [{ nodeId: NODE }] }), /session is open/)
    skipped(await run({ sessions: async () => [{ nodeId: 'b', conversationId: ORCHESTRATION }] }), /session is open/)
  })

  test('is skipped with an unsettled ticket or an open question', async () => {
    record({ tickets: [ticket({ mergeStatus: 'pending' })] })
    skipped(await run(), /unsettled tickets/)
    record({ openQuestions: [question()] })
    skipped(await run(), /open question or answer/)
  })

  test('is skipped when no orchestration can be matched to it', async () => {
    transcript(ORCHESTRATION, 'nothing')
    skipped(await run(), /no orchestration record can be matched/)
  })
})

describe(
  'a git checkout in the folder',
  () => {
    let checkout: string
    beforeEach(() => {
      const origin = join(root, 'origin.git')
      git(root, 'clone', '--bare', project, origin)
      checkout = join(scratch, TICKET, 'src', 'clone')
      git(root, 'clone', origin, checkout)
    }, GIT_FIXTURE_TIMEOUT)

    test('goes with the folder when everything in it is published', async () => {
      assert.ok((await run()).deletedFiles > 5)
      assert.equal(existsSync(join(scratch, TICKET)), false)
    })

    test('keeps the folder with uncommitted, untracked, stashed or unpushed work', async () => {
      writeFileSync(join(checkout, 'README.md'), 'changed')
      assertSkipped(await run(), /uncommitted work/)
      git(checkout, 'stash')
      assertSkipped(await run(), /stashed work/)
      git(checkout, 'stash', 'drop')
      put(join(checkout, 'new.txt'))
      assertSkipped(await run(), /uncommitted work/)
      git(checkout, 'checkout', '-b', 'side')
      git(checkout, 'add', '.')
      git(checkout, 'commit', '-m', 'local')
      git(checkout, 'checkout', 'main')
      assertSkipped(await run(), /unpushed commits/)
    })

    test('keeps the folder with work git does not show: hidden edits, commits on no branch', async () => {
      for (const flag of ['skip-worktree', 'assume-unchanged']) {
        git(checkout, 'update-index', `--${flag}`, 'README.md')
        assertSkipped(await run(), /cannot be determined/)
        git(checkout, 'update-index', `--no-${flag}`, 'README.md')
      }
      git(checkout, 'checkout', '--detach')
      git(checkout, 'commit', '--allow-empty', '-m', 'on no branch')
      git(checkout, 'checkout', 'main')
      assertSkipped(await run(), /unpushed commits/)
    })

    test('keeps the folder when its state cannot be determined', async () => {
      const failing: GitRunner = (args, cwd, options) =>
        args.includes('status')
          ? Promise.resolve({ code: -1, stdout: '', stderr: 'timed out' })
          : runGitWithExecFile(args, cwd, options)
      assertSkipped(await run({ runGit: failing }), /cannot be determined/)
      // Without its HEAD, git answers for the project around the scratch folder instead.
      rmSync(join(checkout, '.git', 'HEAD'))
      assertSkipped(await run(), /cannot be determined/)
      rmSync(join(scratch, TICKET), { recursive: true, force: true })
      git(root, 'clone', '--bare', project, join(scratch, TICKET, 'copy.git'))
      assertSkipped(await run(), /bare repository/)
    })
  },
  GIT_FIXTURE_TIMEOUT
)

describe('failing closed', () => {
  beforeEach(() => void put(inTicket('a.png')))
  const assertNothing = (report: ScratchCleanupReport, reason: RegExp): void => {
    assert.match(report.failure ?? 'no failure', reason)
    assert.equal(report.deletedFiles, 0)
    assert.equal(existsSync(inTicket('a.png')), true)
    assert.ok(log.some((line) => reason.test(line)))
  }

  test('an unreadable orchestration record', async () => {
    put(join(records, 'claude-broken.json'), '{ "version": 2 }')
    assertNothing(await run(), /claude-broken\.json is not readable/)
    writeFileSync(join(records, 'claude-broken.json'), '{ cut off')
    assertNothing(await run(), /JSON/)
  })

  test('a transcript that cannot be read to its end', async () => {
    put(join(transcripts, 'p', 'rollout.jsonl.zst'), 'damaged')
    assertNothing(await run(), /could not be read/)
  })

  test('outcome records or transcripts that are not where they should be', async () => {
    rmSync(outcomes, { recursive: true })
    assertNothing(await run(), /outcome records were not found/)
    mkdirSync(outcomes)
    rmSync(transcripts, { recursive: true })
    assertNothing(await run(), /transcripts were not found/)
  })

  test('Toucan cannot say which sessions are open', async () => {
    assertNothing(await run({ sessions: () => Promise.reject(new Error('no canvas')) }), /no canvas/)
  })

  test('tracked files that cannot be searched, wholly or in part', async () => {
    const grep =
      (result: { code: number; stderr: string }): GitRunner =>
      (args, cwd, options) =>
        args.includes('grep') ? Promise.resolve({ stdout: '', ...result }) : runGitWithExecFile(args, cwd, options)
    assertNothing(await run({ runGit: grep({ code: 128, stderr: 'fatal: bad index' }) }), /could not be searched/)
    assertNothing(
      await run({ runGit: grep({ code: 1, stderr: "error: 'a.md': Permission denied" }) }),
      /could not be searched/
    )
    rmSync(join(project, '.git'), { recursive: true, force: true })
    assertNothing(await run(), /could not be searched/)
  })

  test('a source that becomes unreadable between the selection and the deletion', async () => {
    const report = await run(
      atRecheck(() => {
        throw new Error('gone')
      })
    )
    assertNothing(report, /gone/)
  })

  test('one project failing does not stop another whose references are complete', async () => {
    const other = repository(join(root, 'Other'))
    put(join(other, '.toucan-scratch', 'ticket-def456-1', 'a.png'))
    record({
      conversationId: NODE,
      projectPath: other,
      tickets: [ticket({ session: { branch: 'ticket/def456/1' } })]
    })
    rmSync(join(project, '.git'), { recursive: true, force: true })
    const [first, second] = await runWith({ projects: [project, other] })
    assert.match(first?.failure ?? '', /could not be searched/)
    assert.deepEqual([second?.failure, second?.deletedFiles], [undefined, 1])
  })
})

describe('links', () => {
  let outside: string
  beforeEach(() => {
    outside = join(root, 'outside')
    put(join(outside, 'precious.txt'))
  })

  test('are neither followed nor deleted', async () => {
    put(inTicket('a.png'))
    symlinkSync(outside, inTicket('linked'), 'junction')
    symlinkSync(outside, join(scratch, 'ticket-abc123-9'), 'junction')
    assert.equal((await run()).deletedFiles, 1)
    assert.deepEqual(readdirSync(join(scratch, TICKET)), ['linked'])
    assert.equal(existsSync(join(outside, 'precious.txt')), true)
    assert.equal(existsSync(join(scratch, 'ticket-abc123-9')), true)
  })

  test('a scratch folder that is a link is refused', async () => {
    put(join(outside, TICKET, 'a.png'))
    symlinkSync(outside, scratch, 'junction')
    assert.match((await run()).failure ?? '', /link/)
    assert.equal(existsSync(join(outside, TICKET, 'a.png')), true)
  })

  test('a directory swapped for one during the run is not deleted through', async () => {
    // The very same size and time, so only where the path leads tells the two apart.
    touch(put(inTicket('sub/precious.txt')), 40)
    touch(join(outside, 'precious.txt'), 40)
    const report = await run(
      atRecheck(() => {
        if (existsSync(join(root, 'moved'))) return []
        renameSync(inTicket('sub'), join(root, 'moved'))
        symlinkSync(outside, inTicket('sub'), 'junction')
        return []
      })
    )
    assert.deepEqual([report.deletedFiles, report.left], [0, 1])
    assert.equal(existsSync(join(outside, 'precious.txt')), true)
    assert.equal(existsSync(inTicket('sub')), true)
  })
})

describe('what happens during the run', () => {
  beforeEach(() => void put(inTicket('a.png')))

  test('a session that resumes keeps its folder', async () => {
    assertSkipped(await run(atRecheck(() => [{ nodeId: 'ticket-node' }])), /session is open/)
    assert.equal(existsSync(inTicket('a.png')), true)
  })

  /** Runs `then` once, after every reference was read and before anything is rechecked. */
  const afterSelection = (then: () => void): GitRunner => {
    let done = false
    return (args, cwd, options) => {
      if (args.includes('grep') && !done) {
        done = true
        then()
      }
      return runGitWithExecFile(args, cwd, options)
    }
  }

  test('a question another Toucan pins, or a ticket it reopens, keeps the folder', async () => {
    const pinned = afterSelection(() => record({ openQuestions: [question({ ticketId: '7' })] }))
    assertSkipped(await run({ runGit: pinned }), /open question/)
    record()
    const reopened = afterSelection(() => record({ tickets: [ticket({ mergeStatus: 'pending' })] }))
    assertSkipped(await run({ runGit: reopened }), /ticket is not settled/)
    assert.equal(existsSync(inTicket('a.png')), true)
  })

  test('a reference made since the selection keeps the file', async () => {
    put(inTicket('b.png'))
    const refers = (): string => put(join(transcripts, 'p', 'new.jsonl'), `.toucan-scratch/${TICKET}/a.png`)
    const report = await run({ runGit: afterSelection(refers) })
    assert.equal(report.deletedFiles, 1)
    assert.deepEqual(readdirSync(join(scratch, TICKET)), ['a.png'])
  })

  test('a file written since the selection makes the folder recent', async () => {
    const report = await run(
      atRecheck(() => {
        touch(put(inTicket('new.png')), 0)
        return []
      })
    )
    assertSkipped(report, /changed in the last 14 days/)
    assert.equal(existsSync(inTicket('a.png')), true)
  })

  test('two cleanups at once delete each file once and disturb nothing else', async () => {
    transcript(CONVERSATION, `.toucan-scratch/${TICKET}/kept.md`)
    for (let index = 0; index < 50; index += 1) put(inTicket(`frames/${index}.png`))
    put(inTicket('kept.md'))
    const reports = await Promise.all([run(), run()])
    assert.equal(reports[0].deletedFiles + reports[1].deletedFiles, 51)
    assert.deepEqual(readdirSync(join(scratch, TICKET)), ['kept.md'])
  })

  test.runIf(process.platform === 'win32')('a locked file is left and the rest still goes', async () => {
    put(inTicket('b.png'))
    const script = `$f=[IO.File]::Open('${inTicket('a.png')}','Open','Read','None'); 'locked'; [Console]::In.ReadLine() | Out-Null; $f.Close()`
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true })
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once('data', resolve)
        holder.once('error', reject)
        holder.once('exit', reject)
      })
      const report = await run()
      assert.deepEqual([report.deletedFiles, report.left, report.failure], [1, 1, undefined])
      assert.deepEqual(readdirSync(join(scratch, TICKET)), ['a.png'])
      assert.ok(log.some((line) => line.includes('1 files could not be deleted')))
    } finally {
      const closed = new Promise((resolve) => holder.once('exit', resolve))
      holder.stdin.end('\n')
      await closed
    }
  })
})
