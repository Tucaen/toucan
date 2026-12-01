import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import {
  GIT_LAUNCH_FAILED,
  createWorktreeManager,
  gitResultFromExecFile,
  pollingGitConcurrency,
  type GitResult
} from '../src/main/git-worktree'

const PROJECT = 'D:\\Development\\Toucan'
const WORKTREE = 'D:\\Development\\Toucan-worktrees\\feature-login'

type Responder = (args: string[], cwd: string) => GitResult | undefined

const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' })
const fail = (stderr = 'boom', code = 1): GitResult => ({ code, stdout: '', stderr })

/** A healthy repository, which every stub falls back to for the commands its case does not care about. */
function healthyGit(args: string[], cwd: string): GitResult {
  const command = args.join(' ')
  if (command.startsWith('rev-parse --path-format=absolute --git-common-dir')) return ok(`${PROJECT}/.git\n`)
  if (command.startsWith('rev-parse --path-format=absolute --git-dir')) {
    return ok(cwd === PROJECT ? `${PROJECT}/.git\n` : `${PROJECT}/.git/worktrees/feature-login\n`)
  }
  if (command.startsWith('check-ref-format')) return ok()
  if (command.startsWith('show-ref')) return fail('', 1)
  if (command.startsWith('symbolic-ref')) return ok('main\n')
  if (command.startsWith('status')) return ok('# branch.oid abc123\n# branch.head feature/login\n')
  if (command.startsWith('stash list')) return ok('')
  if (command.startsWith('rev-list')) return ok('0\n')
  if (command.startsWith('worktree')) return ok()
  return ok()
}

/**
 * Only the commands a case actually cares about are stubbed; everything else falls back to a
 * healthy repository, so each test reads as "what is different here".
 */
function gitStub(responders: Responder[], calls: string[][] = []) {
  return async (args: string[], cwd: string): Promise<GitResult> => {
    calls.push(args)
    for (const responder of responders) {
      const result = responder(args, cwd)
      if (result) return result
    }
    return healthyGit(args, cwd)
  }
}

test('creating a worktree derives its directory and branches from the resolved HEAD', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({ runGit: gitStub([], calls), pathExists: () => false })

  const result = await manager.create({ projectPath: PROJECT, branch: 'feature/login' })

  assert.equal(result.ok, true)
  assert.deepEqual(result.worktree, { path: WORKTREE, branch: 'feature/login', baseRef: 'main' })
  assert.deepEqual(
    calls.find((args) => args[0] === 'worktree'),
    ['worktree', 'add', '-b', 'feature/login', WORKTREE, 'main']
  )
})

test('creating a worktree refuses to reuse an existing branch or directory', async () => {
  const existingBranch = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'show-ref' ? ok() : undefined)]),
    pathExists: () => false
  })
  const existingBranchResult = await existingBranch.create({ projectPath: PROJECT, branch: 'feature/login' })
  assert.equal(existingBranchResult.ok, false)
  assert.match(existingBranchResult.message!, /already exists/)

  const existingDirectory = createWorktreeManager({ runGit: gitStub([]), pathExists: () => true })
  const existingDirectoryResult = await existingDirectory.create({ projectPath: PROJECT, branch: 'feature/login' })
  assert.equal(existingDirectoryResult.ok, false)
  assert.match(existingDirectoryResult.message!, /already exists/)
})

test('creating a worktree outside a git repository fails before touching the filesystem', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub([(args) => (args[1] === '--path-format=absolute' ? fail() : undefined)], calls),
    pathExists: () => false
  })

  const result = await manager.create({ projectPath: PROJECT, branch: 'feature/login' })

  assert.equal(result.ok, false)
  assert.match(result.message!, /not a git repository/)
  assert.equal(
    calls.some((args) => args[0] === 'worktree'),
    false
  )
})

test('status counts changed, untracked and stashed work, and unmerged commits without an upstream', async () => {
  const manager = createWorktreeManager({
    runGit: gitStub([
      (args) => {
        if (args[0] === 'status') {
          return ok(
            [
              '# branch.oid abc123',
              '# branch.head feature/login',
              '1 .M N... 100644 100644 100644 aaa bbb src/a.ts',
              '2 R. N... 100644 100644 100644 ccc ddd R100 src/b.ts',
              'u UU N... 100644 100644 100644 100644 eee fff ggg src/c.ts',
              '? notes.md',
              '? scratch.txt'
            ].join('\n')
          )
        }
        if (args[0] === 'stash') return ok('WIP on feature/login: abc Something\nOn main: def Elsewhere\n')
        if (args[0] === 'rev-list') return ok('4\n')
        return undefined
      }
    ]),
    pathExists: () => true
  })

  const status = await manager.status({ path: WORKTREE, branch: 'feature/login', baseRef: 'main' })

  assert.equal(status.exists, true)
  assert.equal(status.branch, 'feature/login')
  assert.equal(status.changedFiles, 3)
  assert.equal(status.untrackedFiles, 2)
  assert.equal(status.stashEntries, 1)
  assert.equal(status.hasUpstream, false)
  assert.equal(status.ahead, 4)
})

test('status reads ahead/behind from the upstream when the branch tracks one', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub(
      [
        (args) =>
          args[0] === 'status'
            ? ok('# branch.head feature/login\n# branch.upstream origin/feature/login\n# branch.ab +2 -5\n')
            : undefined
      ],
      calls
    ),
    pathExists: () => true
  })

  const status = await manager.status({ path: WORKTREE, branch: 'feature/login', baseRef: 'main' })

  assert.equal(status.hasUpstream, true)
  assert.equal(status.ahead, 2)
  assert.equal(status.behind, 5)
  // With an upstream there is no need to ask the base ref anything.
  assert.equal(
    calls.some((args) => args[0] === 'rev-list'),
    false
  )
})

test('a clean, merged worktree is removed and pruned', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({ runGit: gitStub([], calls), pathExists: () => true })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main'
  })

  assert.deepEqual(result, { ok: true, blockers: [] })
  assert.deepEqual(
    calls.find((args) => args[1] === 'remove'),
    ['worktree', 'remove', WORKTREE]
  )
  assert.ok(calls.some((args) => args[1] === 'prune'))
})

test('what still runs in a worktree is ended before git deletes it, and only once removal is allowed', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub([], calls),
    pathExists: () => true,
    releaseFolder: async (path) => void calls.push(['release', path])
  })

  await manager.remove({ projectPath: PROJECT, path: WORKTREE, branch: 'feature/login', baseRef: 'main' })
  const release = calls.findIndex((args) => args[0] === 'release')
  assert.deepEqual(calls[release], ['release', WORKTREE])
  assert.ok(release < calls.findIndex((args) => args[1] === 'remove'), 'released after git removed the folder')

  const blocked: string[][] = []
  const refusing = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'rev-list' ? ok('2\n') : undefined)], blocked),
    pathExists: () => true,
    releaseFolder: async (path) => void blocked.push(['release', path])
  })
  const refused = await refusing.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main'
  })
  assert.equal(refused.ok, false)
  assert.equal(
    blocked.some((args) => args[0] === 'release'),
    false,
    'a worktree that is kept had its processes ended'
  )
})

test('removal is refused with named blockers while unique work is present', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub(
      [
        (args) => {
          if (args[0] === 'status') return ok('# branch.head feature/login\n1 .M N... 1 1 1 a b src/a.ts\n? new.txt\n')
          if (args[0] === 'rev-list') return ok('3\n')
          return undefined
        }
      ],
      calls
    ),
    pathExists: () => true
  })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main'
  })

  assert.equal(result.ok, false)
  assert.deepEqual(result.blockers, [
    { kind: 'uncommitted-changes', files: 1 },
    { kind: 'untracked-files', files: 1 },
    { kind: 'unpublished-commits', commits: 3 }
  ])
  assert.equal(
    calls.some((args) => args[1] === 'remove'),
    false
  )
})

test('forcing past unsaved work removes the directory but never deletes the branch', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub(
      [
        (args) => (args[0] === 'status' ? ok('# branch.head feature/login\n1 .M N... 1 1 1 a b src/a.ts\n') : undefined)
      ],
      calls
    ),
    pathExists: () => true
  })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main',
    force: true
  })

  assert.deepEqual(result, { ok: true, blockers: [] })
  assert.deepEqual(
    calls.find((args) => args[1] === 'remove'),
    ['worktree', 'remove', '--force', WORKTREE]
  )
  assert.equal(
    calls.some((args) => args[0] === 'branch'),
    false
  )
})

test('force cannot remove the primary checkout', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub([], calls),
    pathExists: () => true
  })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: PROJECT,
    branch: 'main',
    baseRef: 'main',
    force: true
  })

  assert.equal(result.ok, false)
  assert.deepEqual(result.blockers, [{ kind: 'primary-worktree' }])
  assert.equal(
    calls.some((args) => args[1] === 'remove'),
    false
  )
})

test('force cannot remove a directory belonging to a different repository', async () => {
  const manager = createWorktreeManager({
    runGit: gitStub([
      (args, cwd) => (args[2] === '--git-common-dir' && cwd !== PROJECT ? ok('D:/Other/.git\n') : undefined)
    ]),
    pathExists: () => true
  })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main',
    force: true
  })

  assert.equal(result.ok, false)
  assert.deepEqual(result.blockers, [{ kind: 'not-a-worktree', detail: 'it belongs to a different repository' }])
})

test('a failed inspection blocks removal rather than assuming the worktree is clean', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'status' ? fail('fatal: unable to read index') : undefined)], calls),
    pathExists: () => true
  })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main',
    force: true
  })

  assert.equal(result.ok, false)
  assert.equal(result.blockers[0].kind, 'inspection-failed')
  assert.equal(
    calls.some((args) => args[1] === 'remove'),
    false
  )
})

test('a worktree whose directory is already gone is pruned without ceremony', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({ runGit: gitStub([], calls), pathExists: () => false })

  const result = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main'
  })

  assert.deepEqual(result, { ok: true, blockers: [] })
  assert.deepEqual(calls, [['worktree', 'prune']])
})

/*
 * The diff node (issue #144) asks the same manager for what a checkout changed against its base:
 * one call for the file list, one per file the reader opens - never the whole tree's hunks at once.
 */
test('diff lists tracked changes against the base plus untracked files, and diffFile reads one file', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub(
      [
        (args) => {
          const command = args.join(' ')
          if (command === 'diff -z -M --name-status main') return ok('M\0src/a.ts\0R100\0old.txt\0new.txt\0')
          if (command === 'diff -z -M --numstat main') return ok('3\t1\tsrc/a.ts\x000\t0\t\0old.txt\0new.txt\0')
          if (command === 'status --porcelain=v1 -z --untracked-files=all') return ok('?? notes.md\0 M src/a.ts\0')
          if (command === 'symbolic-ref --quiet --short HEAD') return ok('feature/login\n')
          if (command === 'diff -M main -- src/a.ts') return ok('--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n')
          if (command === 'diff -M main -- old.txt new.txt') return ok('@@ -1 +1 @@\n a\n')
          if (command === 'diff --no-index -- /dev/null notes.md')
            return { code: 1, stdout: '@@ -0,0 +1 @@\n+n\n', stderr: '' }
          return undefined
        }
      ],
      calls
    ),
    pathExists: () => true
  })

  const summary = await manager.diff({ path: WORKTREE, baseRef: 'main' })
  assert.deepEqual(summary, {
    ok: true,
    branch: 'feature/login',
    files: [
      { path: 'new.txt', status: 'renamed', oldPath: 'old.txt', added: 0, deleted: 0, binary: false },
      { path: 'notes.md', status: 'untracked' },
      { path: 'src/a.ts', status: 'modified', added: 3, deleted: 1, binary: false }
    ]
  })
  assert.equal(
    calls.some((args) => args[0] === 'diff' && args.includes('--name-status') && args.includes('--')),
    false,
    'the file list never carries a pathspec'
  )

  const files = summary.ok ? summary.files : []
  const modified = await manager.diffFile({ path: WORKTREE, baseRef: 'main', file: files[2] })
  assert.equal(modified.ok, true)
  assert.deepEqual(modified.ok && modified.hunks[0].lines, [
    { kind: 'removed', text: 'x' },
    { kind: 'added', text: 'y' }
  ])

  // A rename names both paths so git can still pair them inside one file's diff.
  const renamed = await manager.diffFile({ path: WORKTREE, baseRef: 'main', file: files[0] })
  assert.equal(renamed.ok, true)
  assert.ok(calls.some((args) => args.join(' ') === 'diff -M main -- old.txt new.txt'))

  // An untracked file has nothing in the base, so it is diffed against nothing; git exits 1 there.
  const untracked = await manager.diffFile({ path: WORKTREE, baseRef: 'main', file: files[1] })
  assert.equal(untracked.ok, true)
  assert.deepEqual(untracked.ok && untracked.hunks[0].lines, [{ kind: 'added', text: 'n' }])
})

test('diff reports a missing directory, a non-repository and a failed git run as distinct states', async () => {
  const missing = createWorktreeManager({ runGit: gitStub([]), pathExists: () => false })
  assert.deepEqual(await missing.diff({ path: WORKTREE, baseRef: 'main' }), {
    ok: false,
    reason: 'missing',
    message: `${WORKTREE} is not on disk`
  })

  const notRepo = createWorktreeManager({
    runGit: gitStub([
      (args) => (args[1] === '--path-format=absolute' ? fail('fatal: not a git repository') : undefined)
    ]),
    pathExists: () => true
  })
  const notRepoResult = await notRepo.diff({ path: WORKTREE, baseRef: 'main' })
  assert.equal(notRepoResult.ok, false)
  assert.equal(!notRepoResult.ok && notRepoResult.reason, 'not-a-repository')

  const failing = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'diff' ? fail('fatal: bad revision') : undefined)]),
    pathExists: () => true
  })
  const failed = await failing.diff({ path: WORKTREE, baseRef: 'gone' })
  assert.deepEqual(failed, { ok: false, reason: 'failed', message: 'fatal: bad revision' })

  const fileFailure = await failing.diffFile({
    path: WORKTREE,
    baseRef: 'gone',
    file: { path: 'src/a.ts', status: 'modified' }
  })
  assert.deepEqual(fileFailure, { ok: false, message: 'fatal: bad revision' })
})

test('the current branch is read from HEAD and falls back to a detached commit', async () => {
  const onBranch = createWorktreeManager({ runGit: gitStub([]), pathExists: () => true })
  assert.deepEqual(await onBranch.currentBranch(PROJECT), { isRepository: true, branch: 'main' })

  const detached = createWorktreeManager({
    runGit: gitStub([
      (args) => (args[0] === 'symbolic-ref' ? fail('', 1) : undefined),
      (args) => (args[0] === 'rev-parse' && args[1] === '--short' ? ok('9f1c2ab\n') : undefined)
    ]),
    pathExists: () => true
  })
  assert.deepEqual(await detached.currentBranch(PROJECT), { isRepository: true, detachedHead: '9f1c2ab' })

  // A repository with no commits has neither a symbolic ref nor a resolvable HEAD, and must not
  // be reported as "not a repository" - the row simply has no branch to name.
  const empty = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'symbolic-ref' || args[0] === 'rev-parse' ? fail('', 128) : undefined)]),
    pathExists: () => true
  })
  assert.deepEqual(await empty.currentBranch(PROJECT), { isRepository: false })
})

test('the current branch reports no repository for a missing path or a non-repository', async () => {
  const missing = createWorktreeManager({ runGit: gitStub([]), pathExists: () => false })
  assert.deepEqual(await missing.currentBranch(PROJECT), { isRepository: false })

  // Outside a repository every git command dies with 128 - `symbolic-ref` included, which is the
  // only command the branch read runs there.
  const notARepository = createWorktreeManager({
    runGit: gitStub([() => fail('fatal: not a git repository', 128)]),
    pathExists: () => true
  })
  assert.deepEqual(await notARepository.currentBranch(PROJECT), { isRepository: false })
})

test('listing branches asks git for the worktree of each and reports a non-repository as such', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({
    runGit: gitStub(
      [(args) => (args[0] === 'branch' ? ok('main\t*\tD:/Development/Toucan\nfeature/login\t \t\n') : undefined)],
      calls
    ),
    pathExists: () => true
  })

  const listed = await manager.listBranches(PROJECT)

  assert.equal(listed.ok, true)
  assert.deepEqual(
    listed.branches.map((branch) => branch.name),
    ['main', 'feature/login']
  )
  const branchCall = calls.find((args) => args[0] === 'branch')
  assert.ok(branchCall?.some((arg) => arg.startsWith('--format=') && arg.includes('%(worktreepath)')))

  const missing = createWorktreeManager({ runGit: gitStub([]), pathExists: () => false })
  assert.deepEqual(await missing.listBranches(PROJECT), { ok: false, branches: [], message: 'Not a git repository' })
})

test('checking out a branch verifies it is local first and surfaces the refusal from git', async () => {
  const calls: string[][] = []
  const manager = createWorktreeManager({ runGit: gitStub([], calls), pathExists: () => true })

  assert.deepEqual(await manager.checkoutBranch({ path: PROJECT, branch: 'feature/login' }), { ok: true })
  assert.deepEqual(calls.at(-1), ['checkout', 'feature/login', '--'])

  // A name that only exists on a remote is refused before git gets a chance to create it.
  const remoteOnly = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'rev-parse' && args[1] === '--verify' ? fail('', 1) : undefined)]),
    pathExists: () => true
  })
  const refused = await remoteOnly.checkoutBranch({ path: PROJECT, branch: 'origin-only' })
  assert.equal(refused.ok, false)
  assert.match(refused.message ?? '', /not a local branch/)

  const dirty = createWorktreeManager({
    runGit: gitStub([
      (args) =>
        args[0] === 'checkout'
          ? fail('error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts')
          : undefined
    ]),
    pathExists: () => true
  })
  const blocked = await dirty.checkoutBranch({ path: PROJECT, branch: 'feature/login' })
  assert.equal(blocked.ok, false)
  assert.match(blocked.message ?? '', /would be overwritten/)
})

test('a git that cannot be launched is a distinct result, not a numeric exit code', () => {
  // `execFile` reports a missing binary as a *string* `code`, which is not an exit status at all.
  assert.deepEqual(gitResultFromExecFile({ code: 'ENOENT', message: 'spawn git ENOENT' }, '', ''), {
    code: GIT_LAUNCH_FAILED,
    stdout: '',
    stderr: 'spawn git ENOENT'
  })
  assert.deepEqual(
    gitResultFromExecFile({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout maxBuffer exceeded' }, '', ''),
    { code: GIT_LAUNCH_FAILED, stdout: '', stderr: 'stdout maxBuffer exceeded' }
  )
  assert.deepEqual(gitResultFromExecFile({ code: 128, message: 'fatal' }, '', 'fatal: bad'), {
    code: 128,
    stdout: '',
    stderr: 'fatal: bad'
  })
  assert.deepEqual(gitResultFromExecFile(null, 'main\n', ''), { code: 0, stdout: 'main\n', stderr: '' })
})

test('a git that will not run says so rather than claiming the checkout is not a repository', async () => {
  const unavailable = async (): Promise<GitResult> => ({
    code: GIT_LAUNCH_FAILED,
    stdout: '',
    stderr: 'spawn git ENOENT'
  })
  const manager = createWorktreeManager({ runGit: unavailable, pathExists: () => true })

  const created = await manager.create({ projectPath: PROJECT, branch: 'feature/login' })
  assert.deepEqual(created, { ok: false, message: 'git could not be run: spawn git ENOENT' })

  const status = await manager.status({ path: WORKTREE, branch: 'feature/login', baseRef: 'main' })
  assert.equal(status.message, 'git could not be run: spawn git ENOENT')

  const branches = await manager.listBranches(PROJECT)
  assert.deepEqual(branches, { ok: false, branches: [], message: 'git could not be run: spawn git ENOENT' })

  const diff = await manager.diff({ path: WORKTREE, baseRef: 'main' })
  assert.deepEqual(diff, { ok: false, reason: 'failed', message: 'git could not be run: spawn git ENOENT' })

  const removed = await manager.remove({
    projectPath: PROJECT,
    path: WORKTREE,
    branch: 'feature/login',
    baseRef: 'main'
  })
  assert.deepEqual(removed, {
    ok: false,
    blockers: [{ kind: 'inspection-failed', detail: 'git could not be run: spawn git ENOENT' }]
  })

  const discovered = await manager.discover({ projectPath: PROJECT, known: [] })
  assert.equal(discovered.message, 'git could not be run: spawn git ENOENT')
})

test('a runner that rejects outright still answers with git’s own reason', async () => {
  // The real runner resolves every outcome, but an injected one - or a future runner that awaits
  // something of its own - can reject; no method may turn that into a healthy-looking answer.
  const rejecting = (): Promise<GitResult> =>
    Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }))
  const manager = createWorktreeManager({ runGit: rejecting, pathExists: () => true })

  assert.deepEqual(await manager.create({ projectPath: PROJECT, branch: 'feature/login' }), {
    ok: false,
    message: 'spawn git ENOENT'
  })
  assert.equal(
    (await manager.status({ path: WORKTREE, branch: 'feature/login', baseRef: 'main' })).message,
    'spawn git ENOENT'
  )
  assert.deepEqual(await manager.listBranches(PROJECT), {
    ok: false,
    branches: [],
    message: 'spawn git ENOENT'
  })
  assert.deepEqual(await manager.currentBranch(PROJECT), { isRepository: false })
  assert.equal(await manager.isRepository(PROJECT), false)
})

test('the code state names the full HEAD commit and its branch, and nothing outside a commit (Tucaen/toucan#17)', async () => {
  const calls: string[][] = []
  const onBranch = createWorktreeManager({
    runGit: gitStub(
      [(args) => (args[0] === 'rev-parse' && args.includes('HEAD') ? ok(`${'a'.repeat(40)}\n`) : undefined)],
      calls
    ),
    pathExists: () => true
  })
  assert.deepEqual(await onBranch.headState(WORKTREE), { commit: 'a'.repeat(40), branch: 'main' })
  assert.ok(calls.every((args) => args[0] !== 'rev-parse' || args.includes('--verify')))

  const detached = createWorktreeManager({
    runGit: gitStub([
      (args) => (args[0] === 'rev-parse' && args.includes('HEAD') ? ok(`${'b'.repeat(40)}\n`) : undefined),
      (args) => (args[0] === 'symbolic-ref' ? fail('', 1) : undefined)
    ]),
    pathExists: () => true
  })
  assert.deepEqual(await detached.headState(WORKTREE), { commit: 'b'.repeat(40) })

  // Not a checkout, no commit yet, or no git at all: the code state is unknown, never a guess.
  const unknown = createWorktreeManager({
    runGit: gitStub([(args) => (args[0] === 'rev-parse' ? fail('fatal: not a git repository', 128) : undefined)]),
    pathExists: () => true
  })
  assert.equal(await unknown.headState(WORKTREE), null)
  const missing = createWorktreeManager({ runGit: gitStub([]), pathExists: () => false })
  assert.equal(await missing.headState(WORKTREE), null)
})

/**
 * A git that answers only when the test lets it, and records every run and how many of them were
 * going at once - overall and per subcommand.
 */
function heldGit(answer: (args: string[], cwd: string) => GitResult = healthyGit) {
  const calls: string[][] = []
  const pending: { args: string[]; cwd: string; release(): void }[] = []
  const active = new Map<string, number>()
  const peaks = new Map<string, number>()
  const enter = (key: string, step: number): void => {
    const next = (active.get(key) ?? 0) + step
    active.set(key, next)
    peaks.set(key, Math.max(peaks.get(key) ?? 0, next))
  }
  const runGit = (args: string[], cwd: string): Promise<GitResult> =>
    new Promise((resolve) => {
      calls.push(args)
      enter('*', 1)
      enter(args[0], 1)
      pending.push({
        args,
        cwd,
        release: () => {
          enter('*', -1)
          enter(args[0], -1)
          resolve(answer(args, cwd))
        }
      })
    })
  /**
   * Lets every git run started so far finish, round after round, until nothing new starts -
   * except the runs `held` picks, which stay pending.
   */
  const drain = async (held: (args: string[]) => boolean = () => false): Promise<void> => {
    for (let round = 0; round < 100; round += 1) {
      await settle()
      const ready = pending.filter((run) => !held(run.args))
      if (ready.length === 0) return
      ready.forEach((run) => {
        pending.splice(pending.indexOf(run), 1)
        run.release()
      })
    }
    throw new Error('git kept being asked for more')
  }
  return { runGit, calls, pending, drain, peak: (command = '*') => peaks.get(command) ?? 0 }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('status refreshes of one worktree never run side by side: one in flight, one shared follow-up', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true, pollingConcurrency: 8 })
  const request = { path: WORKTREE, branch: 'feature/login', baseRef: 'main' }

  const requests = Array.from({ length: 6 }, () => manager.status(request))
  await settle()
  assert.equal(git.pending.filter((run) => run.args[0] === 'status').length, 1, 'no second git status beside the first')
  await git.drain()
  await Promise.all(requests)

  assert.equal(git.peak('status'), 1)
  assert.equal(git.calls.filter((args) => args[0] === 'status').length, 2, 'the in-flight run plus one follow-up')
})

test('the polling reads of every worktree together never run more git processes than the cap', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true, pollingConcurrency: 2 })
  const worktrees = Array.from({ length: 15 }, (_, index) => `${WORKTREE}-${index}`)

  const reads = worktrees.flatMap((path) => [
    manager.status({ path, branch: 'feature/login', baseRef: 'main' }),
    manager.currentBranch(path),
    manager.diff({ path, baseRef: 'main' }),
    manager.headState(path)
  ])
  await settle()
  assert.equal(git.pending.length, 2, '60 reads asked for at once start two git processes')
  await git.drain()
  await Promise.all(reads)
  assert.equal(git.peak(), 2)
})

test('creating a worktree does not wait behind the polling cap', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => false, pollingConcurrency: 1 })

  const poll = manager.currentBranch(PROJECT)
  const create = manager.create({ projectPath: PROJECT, branch: 'feature/other' })
  await settle()
  assert.ok(
    git.pending.some((run) => run.args[0] === 'check-ref-format'),
    'create starts its own git while the polling slot is taken'
  )
  await git.drain()
  await Promise.all([poll, create])
})

test('different reads of one worktree take turns, while another checkout goes ahead', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true, pollingConcurrency: 8 })

  const reads = [
    manager.status({ path: WORKTREE, branch: 'feature/login', baseRef: 'main' }),
    manager.diff({ path: WORKTREE, baseRef: 'main' }),
    manager.currentBranch(PROJECT)
  ]
  await settle()
  const startedIn = (cwd: string): string[] => git.pending.filter((run) => run.cwd === cwd).map((run) => run.args[0])
  assert.deepEqual(startedIn(WORKTREE).sort(), ['stash', 'status'], 'the diff waits until the status read is through')
  assert.deepEqual(startedIn(PROJECT), ['symbolic-ref'], 'another checkout does not wait for this one')

  await git.drain()
  await Promise.all(reads)
  assert.ok(
    git.calls.some((args) => args[0] === 'diff'),
    'the diff still runs once its turn comes'
  )
})

test('removing a worktree checks it for unique work only once a running poll of it is through', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true, pollingConcurrency: 8 })
  const isWorkCheck = (args: string[]): boolean => args[0] === 'status' && args[1] === '--porcelain=v2'

  const poll = manager.diff({ path: WORKTREE, baseRef: 'main' })
  const removal = manager.remove({ projectPath: PROJECT, path: WORKTREE, branch: 'feature/login', baseRef: 'main' })
  // The poll's two `git diff` runs stay pending, so the poll stays in progress.
  await git.drain((args) => args[0] === 'diff')
  assert.ok(!git.calls.some(isWorkCheck), 'the removal waits for the poll before reading the checkout')

  await git.drain()
  await Promise.all([poll, removal])
  assert.ok(git.calls.some(isWorkCheck), 'the removal reads the checkout once the poll is through')
})

test('re-reading an open file diff goes through the polling cap and is shared', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true, pollingConcurrency: 1 })
  const request = { path: WORKTREE, baseRef: 'main', file: { path: 'src/app.ts', status: 'modified' as const } }

  const branch = manager.currentBranch(PROJECT)
  const reads = Array.from({ length: 3 }, () => manager.diffFile(request))
  await settle()
  assert.deepEqual(
    git.pending.map((run) => run.args[0]),
    ['symbolic-ref'],
    'the file diff waits for the polling slot'
  )

  await git.drain()
  await branch
  assert.deepEqual(
    (await Promise.all(reads)).map((result) => result.ok),
    [true, true, true]
  )
  assert.equal(git.calls.filter((args) => args[0] === 'diff').length, 2, 'one read and one shared follow-up')
})

test('a polled git that never answers is stopped, so it cannot hold a slot of the cap for good', async () => {
  let timeouts: (number | undefined)[] = []
  const manager = createWorktreeManager({
    runGit: async (args, cwd, options) => {
      timeouts.push(options?.timeoutMs)
      return healthyGit(args, cwd)
    },
    pathExists: (path) => path === PROJECT
  })
  await manager.currentBranch(PROJECT)
  assert.ok(timeouts.length > 0 && timeouts.every((ms) => (ms ?? 0) > 0), 'every polled git has a time limit')
  timeouts = []
  await manager.create({ projectPath: PROJECT, branch: 'feature/other' })
  assert.ok(
    timeouts.length > 0 && timeouts.every((ms) => ms === undefined),
    'creating a worktree may take as long as it takes'
  )

  assert.deepEqual(gitResultFromExecFile({ code: null, killed: true, message: 'Command failed: git status' }, '', ''), {
    code: GIT_LAUNCH_FAILED,
    stdout: '',
    stderr: 'git did not answer in time and was stopped'
  })
})

test('every chat in one checkout shares the branch read instead of each starting its own', async () => {
  const git = heldGit()
  const manager = createWorktreeManager({ runGit: git.runGit, pathExists: () => true })

  const reads = Array.from({ length: 10 }, () => manager.currentBranch(WORKTREE))
  await git.drain()
  assert.deepEqual(
    await Promise.all(reads),
    Array.from({ length: 10 }, () => ({ isRepository: true, branch: 'main' }))
  )
  assert.equal(git.calls.filter((args) => args[0] === 'symbolic-ref').length, 2)
  assert.ok(
    git.calls.every((args) => !args.includes('--git-common-dir')),
    'symbolic-ref already tells a checkout from a non-repository'
  )
})

test('the polling cap is half the cores, never below two and never above four', () => {
  assert.deepEqual(
    [1, 2, 4, 6, 8, 16, 64].map((cores) => pollingGitConcurrency(cores)),
    [2, 2, 2, 3, 4, 4, 4]
  )
})
