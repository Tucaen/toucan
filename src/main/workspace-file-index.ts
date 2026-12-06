import { execFile } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hiddenProcessOptions } from './background-process'
import {
  WORKSPACE_FILE_INDEX_LIMIT,
  type WorkspaceFileEntry,
  type WorkspaceFileGitStatus,
  type WorkspaceFileIndex,
  type WorkspaceFileIndexOptions as ReadOptions
} from '../shared/workspace-files'

/** What a listing produced: `ok: false` means this source could not speak for the directory. */
export interface TrackedFileListing {
  ok: boolean
  /** Every file git is not ignoring: tracked and untracked alike. */
  paths?: string[]
  /** The subset of `paths` git has never been told about. */
  untracked?: string[]
}

/** The files git ignores, bounded by what the index has left of its budget. */
export interface IgnoredFileListing {
  ok: boolean
  paths?: string[]
  /** Ignored directories reported as one entry and not walked. */
  collapsed?: string[]
  /** The budget ran out before every ignored file was listed. */
  truncated?: boolean
}

export interface WalkResult {
  paths: string[]
  truncated: boolean
}

export interface WorkspaceFileIndexOptions {
  /** Reads the directory through git, so git's own exclude rules shape the list. */
  listTracked?(root: string, limit: number): Promise<TrackedFileListing>
  /** Only asked for when the reader wants ignored files too; `budget` is what the limit has left. */
  listIgnored?(root: string, budget: number): Promise<IgnoredFileListing>
  /** Used only where git cannot speak for the directory. */
  walk?(root: string, limit: number): Promise<WalkResult>
  now?(): number
  ttlMs?: number
  limit?: number
}

export interface WorkspaceFileIndexReader {
  read(root: string, options?: ReadOptions): Promise<WorkspaceFileIndex>
}

/**
 * How long one directory's listing is reused. Long enough that typing a path never spawns git
 * twice, short enough that a file created a moment ago is mentionable without restarting.
 */
const DEFAULT_TTL_MS = 15_000

/** git's own output cap. A repository past this is already past what the picker will show. */
const GIT_MAX_BUFFER = 16 * 1024 * 1024

/**
 * Directories the fallback walk never descends into. This list only matters where git cannot
 * answer - inside a checkout `.gitignore` is the authority, and this would be second-guessing it.
 */
const UNWALKED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'dist-out',
  'out',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  'target',
  'vendor'
])

/**
 * Ignored directories that are never opened, even when the reader asked for ignored files:
 * dependency trees and tool caches, where one directory can hold more files than the whole
 * budget and nobody opens a file there by name. They are listed as one collapsed entry instead.
 * Build output (`dist`, `out`) is deliberately not here - it is small enough to browse and a
 * person does go looking for it - so it is walked, and the shared budget bounds the worst case.
 */
const COLLAPSED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  '.gradle',
  '.cache',
  'target'
])

/**
 * `--cached --others --exclude-standard` is exactly "everything in the working tree that git is
 * not ignoring": tracked files plus untracked ones, minus `.gitignore`, `.git/info/exclude` and
 * the global excludes. `-z` keeps unusual filenames intact instead of arriving quoted, and paths
 * come back relative to the directory git was run in - the node's own working directory.
 */
const listWithGit = (root: string): Promise<TrackedFileListing> =>
  new Promise((resolve) => {
    execFile(
      'git',
      // `-t` prefixes each path with its state - `?` is a file git has never been told about -
      // which is what tells an untracked file from a tracked one without a second git process.
      ['ls-files', '-z', '-t', '--cached', '--others', '--exclude-standard'],
      hiddenProcessOptions({ cwd: root, maxBuffer: GIT_MAX_BUFFER }),
      (error, stdout) => {
        if (error) return resolve({ ok: false })
        const paths: string[] = []
        const untracked: string[] = []
        for (const record of stdout.split('\0')) {
          if (record.length < 3) continue
          const path = record.slice(2)
          paths.push(path)
          if (record[0] === '?') untracked.push(path)
        }
        resolve({ ok: true, paths, untracked })
      }
    )
  })

/**
 * Everything git ignores, within `budget` files. `--directory` makes git name a wholly ignored
 * directory once instead of enumerating it, so `node_modules` costs one record, not a hundred
 * thousand; each such directory is then walked here (dependency trees excepted, which stay one
 * collapsed entry) with the same budget, so the answer is bounded however the tree looks.
 */
const listIgnoredWithGit = (root: string, budget: number): Promise<IgnoredFileListing> =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
      hiddenProcessOptions({ cwd: root, maxBuffer: GIT_MAX_BUFFER }),
      (error, stdout) => {
        if (error) return resolve({ ok: false })
        expandIgnored(root, stdout.split('\0').filter(Boolean), budget).then(resolve, () => resolve({ ok: false }))
      }
    )
  })

async function expandIgnored(root: string, records: readonly string[], budget: number): Promise<IgnoredFileListing> {
  const paths: string[] = []
  const collapsed: string[] = []
  const directories: string[] = []
  let truncated = false
  for (const record of records) {
    if (record.endsWith('/')) directories.push(record.slice(0, -1))
    else if (paths.length < budget) paths.push(record)
    else truncated = true
  }
  for (const directory of directories) {
    if (COLLAPSED_DIRECTORIES.has(directory.slice(directory.lastIndexOf('/') + 1))) {
      collapsed.push(directory)
      continue
    }
    const left = budget - paths.length
    if (left <= 0) {
      truncated = true
      continue
    }
    const walked = await walkDirectory(root, left, directory, COLLAPSED_DIRECTORIES)
    paths.push(...walked.paths)
    if (walked.truncated) truncated = true
  }
  return { ok: true, paths, collapsed, truncated }
}

/**
 * The non-git fallback: a breadth-first walk that stops at the same cap the index publishes, so
 * a directory nobody has put under version control still offers something without the walk
 * itself becoming the reason the composer stutters.
 */
async function walkDirectory(
  root: string,
  limit: number,
  start = '',
  skip: ReadonlySet<string> = UNWALKED_DIRECTORIES
): Promise<WalkResult> {
  const paths: string[] = []
  const queue: string[] = [start]
  while (queue.length > 0 && paths.length < limit) {
    const relative = queue.shift() as string
    let entries: Dirent<string>[]
    try {
      entries = await readdir(relative ? join(root, relative) : root, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      // Symbolic links are never followed: one link back up the tree would walk forever.
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) queue.push(child)
        continue
      }
      if (!entry.isFile()) continue
      if (paths.length === limit) break
      paths.push(child)
    }
  }
  return { paths, truncated: paths.length >= limit && queue.length > 0 }
}

interface ListedFile {
  path: string
  status?: WorkspaceFileGitStatus
}

/**
 * Turns a flat list of files into what the picker offers: every file, plus every directory
 * on the way to one, each named once and sorted so a directory sits immediately above the files
 * it contains. Directories are offerable because narrowing to a folder is how a reader points at
 * a part of the tree they cannot yet name a file in. A directory takes a git status only when
 * every file under it shares that status, so a folder of mixed files never reads as ignored.
 */
function toEntries(listed: readonly ListedFile[]): WorkspaceFileEntry[] {
  const directories = new Map<string, WorkspaceFileGitStatus | 'mixed' | undefined>()
  const files: WorkspaceFileEntry[] = []
  for (const { path, status } of listed) {
    const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!normalized) continue
    files.push(
      status ? { path: normalized, directory: false, gitStatus: status } : { path: normalized, directory: false }
    )
    let cut = normalized.lastIndexOf('/')
    while (cut > 0) {
      const directory = normalized.slice(0, cut)
      directories.set(directory, directories.has(directory) && directories.get(directory) !== status ? 'mixed' : status)
      cut = normalized.lastIndexOf('/', cut - 1)
    }
  }
  return [
    ...[...directories].map(([path, status]): WorkspaceFileEntry => {
      return status && status !== 'mixed' ? { path, directory: true, gitStatus: status } : { path, directory: true }
    }),
    ...files
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

interface CacheEntry {
  readAt: number
  index: Promise<WorkspaceFileIndex>
}

/**
 * A bounded, cached listing of one working directory, so the composer's `@` picker can narrow a
 * repository on every keystroke without any keystroke costing a directory walk. Every read is
 * keyed on the resolved working directory a node was launched in - a worktree's index is its own,
 * never the checkout's - and failure is always an empty index rather than a rejected promise:
 * losing the completion is a far smaller thing than losing the composer.
 */
export function createWorkspaceFileIndex(options: WorkspaceFileIndexOptions = {}): WorkspaceFileIndexReader {
  const listTracked = options.listTracked ?? listWithGit
  const listIgnored = options.listIgnored ?? listIgnoredWithGit
  const walk = options.walk ?? walkDirectory
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  const limit = options.limit ?? WORKSPACE_FILE_INDEX_LIMIT
  const cache = new Map<string, CacheEntry>()

  const build = async (root: string, includeIgnored: boolean): Promise<WorkspaceFileIndex> => {
    try {
      const tracked = await listTracked(root, limit)
      if (tracked.ok) {
        const paths = tracked.paths ?? []
        const untracked = new Set(tracked.untracked ?? [])
        const kept = paths.slice(0, limit)
        const listed: ListedFile[] = kept.map((path) =>
          untracked.has(path) ? { path, status: 'untracked' } : { path }
        )
        let truncated = paths.length > limit
        let collapsed: string[] = []
        if (includeIgnored && kept.length < limit) {
          // Ignored files only ever spend what the tracked and untracked ones left over, so a
          // build directory can never push a source file out of the list.
          try {
            const ignored = await listIgnored(root, limit - kept.length)
            if (ignored.ok) {
              for (const path of (ignored.paths ?? []).slice(0, limit - kept.length))
                listed.push({ path, status: 'ignored' })
              collapsed = ignored.collapsed ?? []
              truncated = truncated || ignored.truncated === true
            }
          } catch {
            // The ignored files are a bonus: losing them leaves the tracked list intact.
          }
        } else if (includeIgnored) {
          truncated = true
        }
        return {
          root,
          entries: toEntries(listed),
          truncated,
          gitignored: true,
          ...(includeIgnored ? { includesIgnored: true, collapsed } : {})
        }
      }
    } catch {
      // Falls through to the walk: a git that cannot run is the same situation as no repository.
    }
    try {
      const walked = await walk(root, limit)
      return {
        root,
        entries: toEntries(walked.paths.map((path) => ({ path }))),
        truncated: walked.truncated,
        gitignored: false
      }
    } catch {
      return { root, entries: [], truncated: false, gitignored: false }
    }
  }

  return {
    read(root: string, readOptions: ReadOptions = {}): Promise<WorkspaceFileIndex> {
      if (!root) return Promise.resolve({ root, entries: [], truncated: false, gitignored: false })
      const includeIgnored = readOptions.includeIgnored === true
      // The two listings differ, so each is cached on its own: the picker's wider read must not
      // be served to the composer, nor the composer's narrower one to the picker.
      const key = includeIgnored ? `${root}:ignored` : root
      const cached = cache.get(key)
      // An in-flight read is shared rather than restarted, so the burst of keystrokes that opens
      // the picker cannot spawn one git process per character.
      if (cached && now() - cached.readAt < ttlMs) return cached.index
      const entry: CacheEntry = { readAt: now(), index: build(root, includeIgnored) }
      cache.set(key, entry)
      return entry.index
    }
  }
}
