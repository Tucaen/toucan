import { execFile } from 'node:child_process'
import { hiddenProcessOptions } from './background-process'
import { existsSync, lstatSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import type {
  WorktreeCreateRequest,
  WorktreeCreateResult,
  WorktreeDiscoverRequest,
  WorktreeDiscoverResult,
  WorktreeRemovalBlocker,
  WorktreeRemoveRequest,
  WorktreeRemoveResult,
  WorktreeStatus,
  WorktreeStatusRequest
} from '../shared/worktree'
import {
  branchNameProblem,
  deriveWorktreeDirectory,
  discoverWorktrees,
  isForcibleBlocker,
  normalizeWorktreePath,
  worktreePathKey,
  parseWorktreeList
} from '../shared/worktree'
import { errorMessage } from '../shared/text'
import {
  LOCAL_BRANCH_FORMAT,
  parseLocalBranches,
  type GitBranchListResult,
  type GitBranchState,
  type GitHeadState,
  type GitCheckoutRequest,
  type GitCheckoutResult
} from '../shared/git-branch'
import type { GitDiffRequest, GitDiffSummary, GitFileDiff, GitFileDiffRequest } from '../shared/git-diff'
import { changedFilesFromGit, parseUnifiedDiff } from '../shared/git-diff'
import { describeRemovalFailure, detachLinks, removeTree } from './worktree-leftover'
import type { FolderRelease } from './process-tree'
import { createCoalescedRuns } from './coalesced-runs'
import { createConcurrencyLimit } from './concurrency-limit'
import { createKeyedSerialQueue } from './serial-queue'

export interface GitResult {
  /** A git exit status, or `GIT_LAUNCH_FAILED` when git never ran at all. */
  code: number
  stdout: string
  stderr: string
}

/**
 * git never ran: the binary is missing from PATH, the spawn was refused, or the child died
 * outside an exit status. `execFile` reports all of those as a *string* `error.code`
 * (`ENOENT`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`), which is not an exit status, so folding them
 * into `1` made every caller answer "not a git repository" for a git that was simply absent.
 *
 * Every caller inside this module reports it as prose, so nothing outside needs the code itself.
 * @internal exported for tests
 */
export const GIT_LAUNCH_FAILED = -1

/**
 * Turns one `execFile` callback into a `GitResult`.
 * @internal exported for tests
 */
export function gitResultFromExecFile(
  error: { code?: unknown; message?: string; killed?: boolean } | null,
  stdout: string,
  stderr: string
): GitResult {
  if (!error) return { code: 0, stdout: stdout ?? '', stderr: stderr ?? '' }
  // Only a run given a `timeoutMs` is ever killed by `execFile`; its own message would read as a crash.
  if (error.killed)
    return { code: GIT_LAUNCH_FAILED, stdout: stdout ?? '', stderr: 'git did not answer in time and was stopped' }
  if (typeof error.code === 'number') return { code: error.code, stdout: stdout ?? '', stderr: stderr ?? '' }
  return { code: GIT_LAUNCH_FAILED, stdout: stdout ?? '', stderr: (stderr ?? '').trim() || (error.message ?? '') }
}

/**
 * The message for a git that never ran, or null when it ran and merely failed. Separate from
 * `gitFailureMessage` because several callers have a precise thing to say about a *failed* git
 * ("not a local branch", "is not a git repository") that would be a lie about an absent one.
 */
function gitUnavailable(result: GitResult): string | null {
  if (result.code !== GIT_LAUNCH_FAILED) return null
  return `git could not be run: ${result.stderr.trim() || 'unknown error'}`
}

/**
 * The one message for a failed git run: a launch failure names itself so the reader knows the
 * answer is about their machine and not about their checkout, and everything else keeps git's
 * own words.
 */
function gitFailureMessage(result: GitResult, fallback: string): string {
  return gitUnavailable(result) || result.stderr.trim() || result.stdout.trim() || fallback
}

/** `timeoutMs` stops a run that has not finished by then; absent, a run may take as long as it takes. */
export type GitRunner = (args: string[], cwd: string, options?: { timeoutMs?: number }) => Promise<GitResult>

export interface WorktreeManagerOptions {
  runGit?: GitRunner
  pathExists?(path: string): boolean
  /** Absent, nothing still running in a removed worktree is ended. */
  releaseFolder?: FolderRelease
  /** How many polling git processes may run at once; absent, `pollingGitConcurrency()`. */
  pollingConcurrency?: number
}

/**
 * The cap on git processes Toucan's polling reads may run at once, across every checkout. Each
 * worktree badge, branch chip and diff node re-reads on a timer, and with a dozen worktrees those
 * reads used to start side by side - on a four-core machine that left dozens of `git status` runs
 * competing for the same disk and CPU until each took seconds. Half the cores, between 2 and 4.
 * @internal exported for tests
 */
export function pollingGitConcurrency(cores = availableParallelism()): number {
  return Math.min(4, Math.max(2, Math.floor(cores / 2)))
}

export interface WorktreeManager {
  create(request: WorktreeCreateRequest): Promise<WorktreeCreateResult>
  status(request: WorktreeStatusRequest): Promise<WorktreeStatus>
  /**
   * Refuses unless every blocker is either absent or explicitly forced. Removing a worktree
   * never deletes its branch, so the worst a forced removal can cost is uncommitted and
   * untracked files - which is exactly what the returned blockers name.
   */
  remove(request: WorktreeRemoveRequest): Promise<WorktreeRemoveResult>
  /**
   * Every worktree git knows about that the workspace has no record of. Read-only and
   * best-effort: a repository that cannot be inspected reports nothing rather than failing the
   * caller.
   */
  discover(request: WorktreeDiscoverRequest): Promise<WorktreeDiscoverResult>
  /**
   * Whether git knows this path as a checkout at all. Here rather than beside its one caller
   * because it is the same `rev-parse` probe `discover` and `remove` already lean on, and a second
   * way of asking would eventually answer differently.
   */
  isRepository(path: string): Promise<boolean>
  /**
   * Which branch a checkout is on right now. Read-only and best-effort like `isRepository`,
   * which it deliberately answers as part of its result: a caller that only wants to show a
   * branch would otherwise have to ask git the same question twice.
   */
  currentBranch(path: string): Promise<GitBranchState>
  /**
   * The full `HEAD` commit of a checkout and the branch it is on. Unlike `currentBranch`, which
   * feeds a display, this is a claim a reader diffs against, so it answers `null` for anything that
   * has no commit to name - a missing path, a non-repository, an unborn branch, or a git that will
   * not run - rather than a guess.
   */
  headState(path: string): Promise<GitHeadState | null>
  /**
   * Every local branch of a checkout, each with the worktree that already has it checked out so
   * the switcher can refuse those up front. Remote-only branches are deliberately not listed:
   * picking one would create a tracking branch, which is a different operation than switching.
   */
  listBranches(path: string): Promise<GitBranchListResult>
  /**
   * Checks an existing local branch out. The branch is verified first because a bare
   * `git checkout <name>` would otherwise happily create one from a same-named remote branch.
   */
  checkoutBranch(request: GitCheckoutRequest): Promise<GitCheckoutResult>
  /**
   * What a checkout has changed against its base: the file list only, with counts. Hunks are
   * read per file through `diffFile`, never for the whole tree at once, so a large review costs
   * one bounded git run per file the reader actually opens.
   */
  diff(request: GitDiffRequest): Promise<GitDiffSummary>
  diffFile(request: GitFileDiffRequest): Promise<GitFileDiff>
}

const GIT_MAX_BUFFER = 8 * 1024 * 1024

/**
 * How long a polled git may run. Far beyond the 7-8 s a large `status` took on a loaded machine, so
 * only a git that hangs - on a lock, a network drive, a credential prompt - is ever stopped; the next
 * poll simply asks again.
 */
const POLL_TIMEOUT_MS = 60_000

/**
 * Git for Windows refuses paths beyond `MAX_PATH` unless `core.longpaths` is on, and a worktree
 * holding deep ignored build output then fails `worktree remove` half-way. Toucan's own git runs
 * always lift the limit; the setting is a no-op elsewhere, so it is applied on Windows only.
 */
const LONG_PATHS = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []

/** Runs git hidden, never rejecting: a git that will not start is `GIT_LAUNCH_FAILED`. */
export const runGitWithExecFile: GitRunner = (args, cwd, options) =>
  new Promise<GitResult>((resolve) => {
    execFile(
      'git',
      [...LONG_PATHS, ...args],
      hiddenProcessOptions({ cwd, maxBuffer: GIT_MAX_BUFFER, timeout: options?.timeoutMs ?? 0 }),
      (error, stdout, stderr) => {
        resolve(gitResultFromExecFile(error, stdout, stderr))
      }
    )
  })

const emptyStatus = (message?: string): WorktreeStatus => ({
  exists: false,
  changedFiles: 0,
  untrackedFiles: 0,
  ahead: 0,
  behind: 0,
  hasUpstream: false,
  stashEntries: 0,
  ...(message ? { message } : {})
})

/** Git paths come back with forward slashes even on Windows, so compare on one shape. */
function normalizeGitPath(value: string): string {
  return worktreePathKey(value.trim())
}

function parsePorcelainStatus(
  stdout: string
): Pick<WorktreeStatus, 'branch' | 'head' | 'changedFiles' | 'untrackedFiles' | 'ahead' | 'behind' | 'hasUpstream'> {
  let branch: string | undefined
  let head: string | undefined
  let changedFiles = 0
  let untrackedFiles = 0
  let ahead = 0
  let behind = 0
  let hasUpstream = false

  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim()
      branch = value === '(detached)' ? undefined : value
    } else if (line.startsWith('# branch.oid ')) {
      const value = line.slice('# branch.oid '.length).trim()
      head = value === '(initial)' ? undefined : value
    } else if (line.startsWith('# branch.upstream ')) {
      hasUpstream = true
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/)
      if (match) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      changedFiles += 1
    } else if (line.startsWith('? ')) {
      untrackedFiles += 1
    }
  }

  return { branch, head, changedFiles, untrackedFiles, ahead, behind, hasUpstream }
}

/**
 * Stashes live in the repository's common directory, not in the worktree, so the only
 * link back to a worktree is the message git writes when creating them.
 */
function countStashesOnBranch(stdout: string, branch: string): number {
  return stdout.split(/\r?\n/).filter((line) => {
    const match = line.match(/^(?:WIP on|On) ([^:]+):/)
    return match?.[1].trim() === branch
  }).length
}

export function createWorktreeManager(options: WorktreeManagerOptions = {}): WorktreeManager {
  const runGit = options.runGit ?? runGitWithExecFile
  const pathExists = options.pathExists ?? existsSync

  /*
   * The reads the renderer polls - `status`, `currentBranch`, `headState`, `diff`, `diffFile` and
   * `discover` - run their git through `pollGit`, which shares one concurrency cap across every
   * checkout; the app creates exactly one manager, so this is the app-wide cap. A polled git that
   * hangs is stopped after `POLL_TIMEOUT_MS` so it cannot hold a slot of the cap for good. What a
   * person or the orchestrator asked for - create, remove, switch - keeps `runGit` and never queues
   * behind a poll.
   *
   * On top of the cap, `pollRead` coalesces each read per checkout and request - a read asked for
   * while the same one is running waits for it and then runs once more for everyone who asked
   * meanwhile (see `createCoalescedRuns`) - and runs the reads of one checkout one after another,
   * so a checkout never has two refreshes of any kind going at once.
   */
  const pollingLimit = createConcurrencyLimit(options.pollingConcurrency ?? pollingGitConcurrency())
  const pollGit: GitRunner = (args, cwd) => pollingLimit(() => runGit(args, cwd, { timeoutMs: POLL_TIMEOUT_MS }))
  const coalesce = createCoalescedRuns()
  const checkoutLane = createKeyedSerialQueue()
  const inCheckoutLane = <T>(path: string, task: () => Promise<T>): Promise<T> =>
    checkoutLane(worktreePathKey(path), task)
  const pollRead = <T>(read: string, path: string, detail: string[], task: () => Promise<T>): Promise<T> =>
    coalesce([read, worktreePathKey(path), ...detail].join('\0'), () => inCheckoutLane(path, task))

  /**
   * `path` is null both for a directory that is no checkout and for a git that would not start;
   * `unavailable` is what tells those apart, and is the message a caller should prefer.
   */
  const readCommonDir = async (
    cwd: string,
    git: GitRunner = runGit
  ): Promise<{ path: string | null; unavailable?: string }> => {
    const result = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)
    const unavailable = gitUnavailable(result)
    if (unavailable) return { path: null, unavailable }
    return { path: result.code === 0 && result.stdout.trim() ? normalizeGitPath(result.stdout) : null }
  }

  const resolveBaseRef = async (projectPath: string, git: GitRunner = runGit): Promise<string> => {
    const symbolic = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], projectPath)
    if (symbolic.code === 0 && symbolic.stdout.trim()) return symbolic.stdout.trim()
    const head = await git(['rev-parse', 'HEAD'], projectPath)
    return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : 'HEAD'
  }

  const readStatus = async (request: WorktreeStatusRequest, git: GitRunner): Promise<WorktreeStatus> => {
    if (!pathExists(request.path)) return emptyStatus()

    // Independent reads run side by side: on Windows every git process costs up to a second to
    // start, which dominated create and remove when each waited for the one before it.
    const [status, stash] = await Promise.all([
      git(['status', '--porcelain=v2', '--branch', '--untracked-files=all'], request.path),
      git(['stash', 'list', '--format=%gs'], request.path)
    ])
    if (status.code !== 0) {
      return { ...emptyStatus(gitFailureMessage(status, 'git status failed')), exists: true }
    }

    const parsed = parsePorcelainStatus(status.stdout)
    const stashEntries = stash.code === 0 ? countStashesOnBranch(stash.stdout, parsed.branch ?? request.branch) : 0

    // Without an upstream there is nothing to be "ahead" of, so fall back to the ref the
    // branch was cut from: those are the commits a teardown would strand.
    let ahead = parsed.ahead
    if (!parsed.hasUpstream) {
      const unmerged = await git(['rev-list', '--count', `${request.baseRef}..HEAD`], request.path)
      ahead = unmerged.code === 0 ? Number(unmerged.stdout.trim()) || 0 : 0
    }

    return { exists: true, ...parsed, ahead, stashEntries }
  }

  /**
   * `worktree remove` drops the registration even when it could not empty the folder, so what is
   * left was already judged clean by the blocker checks above: finish the deletion git started.
   * A worktree that is still registered was not removed at all and keeps git's own message.
   * Answers undefined once the folder is gone, else the message to report.
   */
  const finishHalfRemoved = async (request: WorktreeRemoveRequest, message: string): Promise<string | undefined> => {
    const listed = await runGit(['worktree', 'list', '--porcelain'], request.projectPath)
    // The primary checkout is always listed, so an empty answer is no evidence of absence.
    const entries = listed.code === 0 ? parseWorktreeList(listed.stdout) : []
    if (entries.length === 0) return message
    const key = worktreePathKey(request.path)
    if (entries.some((entry) => worktreePathKey(entry.path) === key)) {
      return describeRemovalFailure(request.path, message)
    }
    try {
      await removeTree(request.path)
      return undefined
    } catch (error) {
      return describeRemovalFailure(
        request.path,
        `${message}; deleting the leftover folder failed: ${errorMessage(error)}`
      )
    }
  }

  /** `discover` without its coalescing and its catch. */
  const readDiscovery = async (request: WorktreeDiscoverRequest): Promise<WorktreeDiscoverResult> => {
    const listed = await pollGit(['worktree', 'list', '--porcelain'], request.projectPath)
    if (listed.code !== 0) {
      return { worktrees: [], message: gitFailureMessage(listed, 'git worktree list failed') }
    }

    const defaultBranch = await resolveBaseRef(request.projectPath, pollGit)
    const entries = parseWorktreeList(listed.stdout)
    // An empty/malformed successful response is not evidence of absence. lstat preserves
    // broken .git links and permission failures; neither permits forgetting a checkout.
    // Git still lists a checkout deleted behind its back, until a prune; `prunable` is its own
    // verdict that the folder is gone, so such an entry is neither available nor rediscovered.
    const live = entries.filter((entry) => !entry.prunable)
    const gone = new Set(entries.filter((entry) => entry.prunable).map((entry) => worktreePathKey(entry.path)))
    const registered = new Set(live.map((entry) => worktreePathKey(entry.path)))
    const stalePaths =
      entries.length === 0
        ? []
        : request.known.filter((path) => {
            if (gone.has(worktreePathKey(path))) return true
            if (registered.has(worktreePathKey(path))) return false
            try {
              lstatSync(join(normalizeWorktreePath(path), '.git'))
              return false
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === 'ENOENT'
            }
          })

    return {
      stalePaths,
      availablePaths: live.map((entry) => entry.path),
      worktrees: discoverWorktrees(
        entries,
        request.known.map((path) => ({ path })),
        defaultBranch
      )
    }
  }

  /** `diff` without its coalescing and its catch. */
  const readDiff = async (request: GitDiffRequest): Promise<GitDiffSummary> => {
    if (!pathExists(request.path)) {
      return { ok: false, reason: 'missing', message: `${request.path} is not on disk` }
    }
    const commonDir = await readCommonDir(request.path, pollGit)
    if (commonDir.unavailable) return { ok: false, reason: 'failed', message: commonDir.unavailable }
    if (commonDir.path === null) {
      return { ok: false, reason: 'not-a-repository', message: `${request.path} is not a git repository` }
    }
    const [nameStatus, numstat, status, symbolic] = await Promise.all([
      pollGit(['diff', '-z', '-M', '--name-status', request.baseRef], request.path),
      pollGit(['diff', '-z', '-M', '--numstat', request.baseRef], request.path),
      pollGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], request.path),
      pollGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], request.path)
    ])
    const failure = [nameStatus, numstat, status].find((result) => result.code !== 0)
    if (failure) {
      return { ok: false, reason: 'failed', message: gitFailureMessage(failure, 'git diff failed') }
    }
    const branch = symbolic.code === 0 ? symbolic.stdout.trim() || undefined : undefined
    return {
      ok: true,
      ...(branch ? { branch } : {}),
      files: changedFilesFromGit({ nameStatus: nameStatus.stdout, numstat: numstat.stdout, status: status.stdout })
    }
  }

  /** `diffFile` without its coalescing and its catch. */
  const readFileDiff = async (request: GitFileDiffRequest): Promise<GitFileDiff> => {
    const { file } = request
    // An untracked file has nothing in the base to compare with, so it is shown whole against
    // nothing; `--no-index` exits 1 whenever the two sides differ, which here is always.
    const result =
      file.status === 'untracked'
        ? await pollGit(['diff', '--no-index', '--', '/dev/null', file.path], request.path)
        : await pollGit(
            ['diff', '-M', request.baseRef, '--', ...(file.oldPath ? [file.oldPath] : []), file.path],
            request.path
          )
    const accepted = result.code === 0 || (file.status === 'untracked' && result.code === 1)
    if (!accepted) return { ok: false, message: gitFailureMessage(result, 'git diff failed') }
    return { ok: true, ...parseUnifiedDiff(result.stdout) }
  }

  return {
    async create(request): Promise<WorktreeCreateResult> {
      const problem = branchNameProblem(request.branch)
      if (problem) return { ok: false, message: problem }

      try {
        // Read-only checks, asked all at once (see `readStatus`) and judged in their original order.
        const [commonDir, format, existingBranch, resolvedBaseRef] = await Promise.all([
          readCommonDir(request.projectPath),
          runGit(['check-ref-format', `refs/heads/${request.branch}`], request.projectPath),
          runGit(['show-ref', '--verify', '--quiet', `refs/heads/${request.branch}`], request.projectPath),
          request.baseRef?.trim() ? Promise.resolve(request.baseRef.trim()) : resolveBaseRef(request.projectPath)
        ])
        if (!commonDir.path) {
          return { ok: false, message: commonDir.unavailable ?? `${request.projectPath} is not a git repository` }
        }

        if (format.code !== 0) {
          return { ok: false, message: gitUnavailable(format) ?? `git rejected the branch name "${request.branch}"` }
        }

        if (existingBranch.code === 0) {
          return { ok: false, conflict: true, message: `Branch "${request.branch}" already exists in this repository` }
        }

        const directory = normalizeWorktreePath(deriveWorktreeDirectory(request.projectPath, request.branch))
        if (pathExists(directory)) return { ok: false, conflict: true, message: `${directory} already exists` }

        const baseRef = resolvedBaseRef
        const added = await runGit(['worktree', 'add', '-b', request.branch, directory, baseRef], request.projectPath)
        if (added.code !== 0) {
          return { ok: false, message: gitFailureMessage(added, 'git worktree add failed') }
        }

        return { ok: true, worktree: { path: directory, branch: request.branch, baseRef } }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },

    async status(request): Promise<WorktreeStatus> {
      try {
        return await pollRead('status', request.path, [request.branch, request.baseRef], () =>
          readStatus(request, pollGit)
        )
      } catch (error) {
        return { ...emptyStatus(errorMessage(error)), exists: pathExists(request.path) }
      }
    },

    async remove(request): Promise<WorktreeRemoveResult> {
      try {
        // A directory that is already gone leaves nothing to lose; prune the stale
        // registration so git and the workspace agree again.
        if (!pathExists(request.path)) {
          await runGit(['worktree', 'prune'], request.projectPath)
          return { ok: true, blockers: [] }
        }

        const [projectCommonDir, worktreeCommonDir, gitDir] = await Promise.all([
          readCommonDir(request.projectPath),
          readCommonDir(request.path),
          runGit(['rev-parse', '--path-format=absolute', '--git-dir'], request.path)
        ])
        // A git that will not start is no evidence about this worktree, so it blocks removal as a
        // failed inspection rather than as the verdict "this is not a worktree".
        const unavailable = projectCommonDir.unavailable ?? worktreeCommonDir.unavailable
        if (unavailable) return { ok: false, blockers: [{ kind: 'inspection-failed', detail: unavailable }] }
        if (!projectCommonDir.path || !worktreeCommonDir.path) {
          return {
            ok: false,
            blockers: [{ kind: 'not-a-worktree', detail: 'no git repository found' }]
          }
        }
        if (projectCommonDir.path !== worktreeCommonDir.path) {
          return {
            ok: false,
            blockers: [{ kind: 'not-a-worktree', detail: 'it belongs to a different repository' }]
          }
        }

        if (gitDir.code !== 0) {
          const detail = gitFailureMessage(gitDir, 'git rev-parse --git-dir failed')
          return { ok: false, blockers: [{ kind: 'inspection-failed', detail }] }
        }
        // A linked worktree has its own git dir under the common dir; the primary shares it.
        if (normalizeGitPath(gitDir.stdout) === worktreeCommonDir.path) {
          return { ok: false, blockers: [{ kind: 'primary-worktree' }] }
        }

        // In the checkout's lane, so the blocker check never races a poll of the same checkout.
        const status = await inCheckoutLane(request.path, () => readStatus(request, runGit))
        if (status.message) {
          return { ok: false, blockers: [{ kind: 'inspection-failed', detail: status.message }] }
        }

        const blockers: WorktreeRemovalBlocker[] = []
        if (status.changedFiles > 0) blockers.push({ kind: 'uncommitted-changes', files: status.changedFiles })
        if (status.untrackedFiles > 0) blockers.push({ kind: 'untracked-files', files: status.untrackedFiles })
        if (status.stashEntries > 0) blockers.push({ kind: 'stashed-changes', entries: status.stashEntries })
        if (status.ahead > 0) blockers.push({ kind: 'unpublished-commits', commits: status.ahead })

        const refused = request.force ? blockers.filter((blocker) => !isForcibleBlocker(blocker)) : blockers
        if (refused.length > 0) return { ok: false, blockers: refused }

        // Past every blocker check: a dev server or watcher a session left behind there would hold
        // the folder open on Windows, and keep running from a deleted checkout elsewhere.
        await options.releaseFolder?.(request.path)
        // Git for Windows would follow a junction into its target.
        detachLinks(request.path)
        const removed = await runGit(
          ['worktree', 'remove', ...(request.force ? ['--force'] : []), request.path],
          request.projectPath
        )
        if (removed.code !== 0) {
          const left = await finishHalfRemoved(request, gitFailureMessage(removed, 'git worktree remove failed'))
          if (left !== undefined) return { ok: false, blockers: [], message: left }
        }

        // `worktree remove` already dropped this worktree's own registration; the prune only tidies
        // unrelated stale ones, so the caller does not wait for it.
        void runGit(['worktree', 'prune'], request.projectPath).catch(() => {})
        return { ok: true, blockers: [] }
      } catch (error) {
        return { ok: false, blockers: [{ kind: 'inspection-failed', detail: errorMessage(error) }] }
      }
    },

    async discover(request): Promise<WorktreeDiscoverResult> {
      try {
        return await pollRead('discover', request.projectPath, request.known.map(worktreePathKey), () =>
          readDiscovery(request)
        )
      } catch (error) {
        return { worktrees: [], message: errorMessage(error) }
      }
    },

    async diff(request): Promise<GitDiffSummary> {
      try {
        return await pollRead('diff', request.path, [request.baseRef], () => readDiff(request))
      } catch (error) {
        return { ok: false, reason: 'failed', message: errorMessage(error) }
      }
    },

    async diffFile(request): Promise<GitFileDiff> {
      const { file } = request
      try {
        // The open diff panel re-reads its file on every refresh, so this is a polled read too.
        return await pollRead(
          'diff-file',
          request.path,
          [request.baseRef, file.status, file.oldPath ?? '', file.path],
          () => readFileDiff(request)
        )
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },

    async currentBranch(path): Promise<GitBranchState> {
      // Like `isRepository`, a git that will not run answers `isRepository: false` - `GitBranchState`
      // feeds a branch indicator with nowhere to put a message, and hiding the row is the honest
      // display for "this cannot be determined". The surfaces that must explain themselves -
      // `create`, `status`, `listBranches`, `diff`, `remove` - all carry the message instead.
      try {
        if (!pathExists(path)) return { isRepository: false }
        return await pollRead('branch', path, [], async (): Promise<GitBranchState> => {
          // Every chat node polls this, so it is one git run in the common case: `symbolic-ref
          // --quiet` exits 0 on a branch (an unborn one included), 1 on a detached HEAD, and 128
          // outside a repository - the answer a separate `rev-parse --git-common-dir` used to give.
          const symbolic = await pollGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], path)
          if (symbolic.code === 0 && symbolic.stdout.trim()) {
            return { isRepository: true, branch: symbolic.stdout.trim() }
          }
          if (symbolic.code !== 1) return { isRepository: false }
          const head = await pollGit(['rev-parse', '--short', 'HEAD'], path)
          const detachedHead = head.code === 0 ? head.stdout.trim() : ''
          return { isRepository: true, ...(detachedHead ? { detachedHead } : {}) }
        })
      } catch {
        return { isRepository: false }
      }
    },

    async headState(path): Promise<GitHeadState | null> {
      try {
        if (!pathExists(path)) return null
        return await pollRead('head', path, [], async (): Promise<GitHeadState | null> => {
          const head = await pollGit(['rev-parse', '--verify', '--quiet', 'HEAD'], path)
          const commit = head.code === 0 ? head.stdout.trim() : ''
          if (!commit) return null
          const symbolic = await pollGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], path)
          const branch = symbolic.code === 0 ? symbolic.stdout.trim() : ''
          return { commit, ...(branch ? { branch } : {}) }
        })
      } catch {
        return null
      }
    },

    async listBranches(path): Promise<GitBranchListResult> {
      try {
        if (!pathExists(path)) return { ok: false, branches: [], message: 'Not a git repository' }
        const commonDir = await readCommonDir(path)
        if (commonDir.path === null) {
          return { ok: false, branches: [], message: commonDir.unavailable ?? 'Not a git repository' }
        }
        const listed = await runGit(['branch', '--list', `--format=${LOCAL_BRANCH_FORMAT}`], path)
        if (listed.code !== 0) {
          return { ok: false, branches: [], message: gitFailureMessage(listed, 'git branch failed') }
        }
        return { ok: true, branches: parseLocalBranches(listed.stdout) }
      } catch (error) {
        return { ok: false, branches: [], message: errorMessage(error) }
      }
    },

    async checkoutBranch(request): Promise<GitCheckoutResult> {
      try {
        const branch = request.branch.trim()
        if (!branch) return { ok: false, message: 'No branch named' }
        const exists = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], request.path)
        if (exists.code !== 0) {
          return { ok: false, message: gitUnavailable(exists) ?? `${branch} is not a local branch` }
        }
        const checkout = await runGit(['checkout', branch, '--'], request.path)
        if (checkout.code !== 0) {
          return { ok: false, message: gitFailureMessage(checkout, `git checkout ${branch} failed`) }
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },

    async isRepository(path): Promise<boolean> {
      // Anything that is not a repository - a missing path, a git that will not run - is `false`,
      // because every caller uses this to decide whether it may promise history keeps something.
      try {
        return pathExists(path) && (await readCommonDir(path)).path !== null
      } catch {
        return false
      }
    }
  }
}
