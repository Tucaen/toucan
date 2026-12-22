import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import {
  isOrchestrationRecord,
  isTicketSettled,
  openOrchestrationQuestions,
  orchestratorFolderName,
  ticketFolderName,
  type OrchestrationRecord,
  type OrchestrationTicket
} from '../shared/orchestration'
import { pathIdentity } from '../shared/paths'
import { SCRATCH_DIRECTORY_NAME, SCRATCH_RETENTION_DAYS } from '../shared/scratch-directory'
import { errorMessage } from '../shared/text'
import type { GitRunner } from './git-worktree'
import {
  createScratchReferences,
  type ScratchFolders,
  type ScratchReferences,
  type ScratchReferenceSources
} from './scratch-references'
import { isReferenced, readScratchTree, scratchEntries, scratchNameKey, type ScratchEntry } from './scratch-tree'

/**
 * Decides, without changing anything, which files of the projects' scratch folders the startup
 * cleanup may delete. `scratch-cleanup.ts` does the deleting and asks `recheck` again first. The
 * folders hold what is in no git history, so whatever cannot be settled here keeps the file.
 */

/** A session Toucan runs right now, or one whose node is on the canvas and so may run any moment. */
export interface ScratchSession {
  nodeId: string
  conversationId?: string
  cwd?: string
}

export interface ScratchSelectionOptions {
  /** The main checkouts of the projects Toucan knows. */
  projects: string[]
  sources: ScratchReferenceSources
  /** Asked again before every deletion; a rejection stops the run. */
  sessions(): Promise<ScratchSession[]>
  runGit: GitRunner
  now?: () => number
}

export interface ScratchFolder {
  name: string
  path: string
  root: ScratchEntry
}

/** A session folder left alone as a whole. */
export interface SkippedFolder {
  name: string
  reason: string
}

export const CHANGED_RECENTLY = `it changed in the last ${SCRATCH_RETENTION_DAYS} days`

export interface ScratchProjectSelection {
  projectPath: string
  scratchPath: string
  /** Folders whose unreferenced files may go. */
  folders: ScratchFolder[]
  skipped: SkippedFolder[]
  /** Set when nothing may be deleted in this project in this run; `folders` is empty then. */
  failure?: string
}

export interface ScratchSelection {
  projects: ScratchProjectSelection[]
  /** The time nothing in a folder may have changed since. */
  cutoff: number
  /**
   * Whether the folder may still be cleaned: its session, its records and everything written since
   * the selection are read again. Answers why not, or undefined. Rejects when a source could not be
   * read, which ends the run.
   */
  recheck(folder: ScratchFolder): Promise<string | undefined>
}

/** The files of a folder nothing refers to, as far as the references read by now say. */
export function deletableFiles(folder: ScratchFolder): ScratchEntry[] {
  return [...scratchEntries(folder.root)].filter((entry) => entry.kind === 'file' && !isReferenced(entry))
}

const GIT_TIMEOUT_MS = 120_000
const utf16 = (word: string): string => [...word].join('\\x00')
/**
 * Any session folder's name, for `git grep`, in UTF-8 or UTF-16: one pattern is searched many times
 * faster than all names, and as a Perl one several times faster than as an extended one.
 */
const FOLDER_NAME_PATTERN = `(?:ticket|orchestrator)-[0-9a-z-]+|(?:${utf16('ticket-')}|${utf16('orchestrator-')})(?:\\x00[0-9a-z-])+`

/** Every record, or a rejection: a record that cannot be read may be the one that protects a folder. */
function readRecords(directory: string): OrchestrationRecord[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const record: unknown = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (!isOrchestrationRecord(record)) throw new Error(`the orchestration record ${name} is not readable`)
      return record
    })
}

interface TicketOwner {
  record: OrchestrationRecord
  ticket: OrchestrationTicket
}

/** The tickets one of whose sessions was given this folder: Toucan names it after the attempt's branch. */
function ticketOwners(name: string, records: readonly OrchestrationRecord[]): TicketOwner[] {
  return records.flatMap((record) =>
    record.tickets
      .filter((ticket) =>
        [ticket.session, ...(ticket.runs ?? [])].some(
          (attempt) => attempt?.branch !== undefined && scratchNameKey(ticketFolderName(attempt.branch)) === name
        )
      )
      .map((ticket) => ({ record, ticket }))
  )
}

const ORCHESTRATOR_FOLDER_PREFIX = orchestratorFolderName('')
const isOrchestratorFolder = (name: string): boolean => name.startsWith(ORCHESTRATOR_FOLDER_PREFIX)
/** The names Toucan hands to sessions (a node id is a UUID). A folder a session named itself is the user's to clear. */
const SESSION_FOLDER = /^(?:ticket-[0-9a-z-]*[0-9a-z]|orchestrator-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/

interface Knowledge {
  records: OrchestrationRecord[]
  sessions: ScratchSession[]
}

/** Why the folder is not to be touched at all, or undefined. `references` once they have been read. */
function protection(
  name: string,
  projectPath: string,
  { records, sessions }: Knowledge,
  cutoff: number,
  references?: ScratchReferences
): string | undefined {
  const nodes = new Set<string>()
  const conversations = new Set<string>()
  const worktrees = new Set<string>()
  const key = scratchNameKey(name)
  const mentions = (text: string): boolean => text.toLowerCase().includes(key)

  if (isOrchestratorFolder(key)) {
    nodes.add(key.slice(ORCHESTRATOR_FOLDER_PREFIX.length))
    if (references) {
      // No record says which node an orchestration ran in, so it is every orchestration whose own
      // conversation or record names the folder: one too many only keeps more.
      const named = [...references.namedIn(key)].map((path) => path.toLowerCase())
      const owners = records.filter((record) =>
        named.some((path) => path.includes(record.conversationId.toLowerCase()))
      )
      if (!owners.some((record) => pathIdentity(record.projectPath) === pathIdentity(projectPath))) {
        return 'no orchestration record can be matched to it'
      }
      for (const record of owners) {
        conversations.add(record.conversationId)
        if (record.tickets.some((ticket) => !isTicketSettled(ticket.mergeStatus))) {
          return 'its orchestration has unsettled tickets'
        }
        if (openOrchestrationQuestions(record).length > 0) return 'its orchestration has an open question or answer'
      }
    }
  } else {
    const owners = ticketOwners(key, records)
    if (!owners.some(({ record }) => pathIdentity(record.projectPath) === pathIdentity(projectPath))) {
      return 'no orchestration record names a ticket session with this folder'
    }
    for (const { record, ticket } of owners) {
      if (!isTicketSettled(ticket.mergeStatus)) return 'its ticket is not settled'
      if (openOrchestrationQuestions(record).some((question) => question.ticketId === ticket.id)) {
        return 'its ticket has an open question or answer'
      }
      for (const attempt of [ticket.session, ...(ticket.runs ?? [])]) {
        if (attempt?.nodeId) nodes.add(attempt.nodeId.toLowerCase())
        if (attempt?.conversationId) conversations.add(attempt.conversationId)
        if (attempt?.worktreePath) worktrees.add(pathIdentity(attempt.worktreePath))
      }
    }
  }

  if (records.some((record) => openOrchestrationQuestions(record).some((question) => mentions(question.markdown)))) {
    return 'an open question or answer refers to it'
  }
  const open = sessions.some(
    (session) =>
      nodes.has(session.nodeId.toLowerCase()) ||
      (session.conversationId !== undefined && conversations.has(session.conversationId)) ||
      (session.cwd !== undefined && worktrees.has(pathIdentity(session.cwd)))
  )
  if (open) return 'its session is open'
  // Another Toucan's session is not in `sessions`, but every session writes its transcript.
  if (references && [...conversations].some((id) => (references.conversationChangedAt(id) ?? 0) > cutoff)) {
    return `its session was used in the last ${SCRATCH_RETENTION_DAYS} days`
  }
  return undefined
}

/** Why a checkout in the folder rules the folder out, or undefined when all its work is published. */
async function unpublishedWork(directory: string, runGit: GitRunner): Promise<string | undefined> {
  // No optional locks: a status that refreshes the index would count as a change of the folder.
  const git = (...args: string[]) =>
    runGit(['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], directory, { timeoutMs: GIT_TIMEOUT_MS })
  const unknown = `the state of the git checkout ${directory} cannot be determined`
  // A broken `.git` makes git answer for the project around the scratch folder instead.
  const top = await git('rev-parse', '--path-format=absolute', '--show-toplevel')
  if (top.code !== 0) return unknown
  try {
    if (pathIdentity(realpathSync.native(top.stdout.trim())) !== pathIdentity(directory)) return unknown
  } catch {
    return unknown
  }
  const status = await git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')
  if (status.code !== 0) return unknown
  if (status.stdout.trim() !== '') return `the git checkout ${directory} has uncommitted work`
  // Files git was told not to look at: an edit to one of them shows in no status.
  const flags = await git('ls-files', '-v')
  if (flags.code !== 0 || /^(?:[a-z]|S) /m.test(flags.stdout)) return unknown
  const stash = await git('rev-parse', '--verify', '--quiet', 'refs/stash')
  if (stash.code === 0) return `the git checkout ${directory} has stashed work`
  if (stash.code !== 1) return unknown
  // The reflog has the commits made without a branch and left again.
  const tips = ['HEAD', '--branches', '--tags', '--reflog']
  const unpushed = await git('rev-list', '--max-count=1', ...tips, '--not', '--remotes')
  if (unpushed.code !== 0) return unknown
  if (unpushed.stdout.trim() !== '') return `the git checkout ${directory} has unpushed commits`
  return undefined
}

/**
 * Which of `names` the project's tracked files mention: as they are staged, as they are on disk
 * in every worktree, and on every local branch that is not merged. Rejects unless all were searched.
 */
async function namedInTrackedFiles(projectPath: string, names: string[], runGit: GitRunner): Promise<Set<string>> {
  const git = async (args: string[], accept: number[], cwd = projectPath): Promise<string> => {
    const result = await runGit(['-c', 'core.fsmonitor=false', ...args], cwd, { timeoutMs: GIT_TIMEOUT_MS })
    // `git grep` skips a file it cannot open and still answers 0 or 1; it only says so.
    if (!accept.includes(result.code) || /^(?:error|fatal):/m.test(result.stderr)) {
      throw new Error(`its tracked files could not be searched: ${result.stderr.trim() || `git ${args[0]} failed`}`)
    }
    return result.stdout
  }
  await git(['rev-parse', '--verify', 'HEAD'], [0])
  const branches = (await git(['for-each-ref', '--no-merged=HEAD', '--format=%(refname)', 'refs/heads'], [0]))
    .split(/\r?\n/)
    .filter(Boolean)
  const worktrees = (await git(['worktree', 'list', '--porcelain'], [0]))
    .split(/\r?\n\r?\n/)
    .slice(1)
    .filter((worktree) => !/^(?:bare|prunable)\b/m.test(worktree))
    .flatMap((worktree) => /^worktree (.+)$/m.exec(worktree)?.[1]?.trim() ?? [])
  const found = new Set<string>()
  const search = async (cwd: string, option: string[], tree: string[]): Promise<void> => {
    const flags = ['--threads=2', '-a', '-h', '-o', '-i', '-P', ...option, '-e', FOLDER_NAME_PATTERN]
    const args = ['grep', ...flags, ...tree, '--', ':/']
    const text = (await git(args, [0, 1], cwd)).replaceAll('\0', '').toLowerCase()
    // Compared by content, since a name can end in a hyphen that belongs to the sentence after it.
    for (const name of names) if (text.includes(name)) found.add(name)
  }
  await search(projectPath, ['--cached'], [])
  for (const checkout of [projectPath, ...worktrees]) await search(checkout, [], [])
  for (const branch of branches) await search(projectPath, [], [branch])
  return found
}

/** The scratch folder's real path, or null when the project has none. A link in its place is refused. */
function scratchRoot(projectPath: string): string | null {
  const path = join(projectPath, SCRATCH_DIRECTORY_NAME)
  try {
    if (!lstatSync(path).isDirectory()) throw new Error('the scratch folder is a link or not a directory')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  // Every path below is built on this one, so a directory swapped for a link later no longer resolves to itself.
  return realpathSync.native(path)
}

/** Fills in the session folders of one project that are old enough, idle and free of git work, and the others with why not. */
async function candidateFolders(
  project: ScratchProjectSelection,
  knowledge: Knowledge,
  cutoff: number,
  runGit: GitRunner
): Promise<void> {
  for (const listed of readdirSync(project.scratchPath, { withFileTypes: true })) {
    const name = listed.name
    if (!listed.isDirectory() || !SESSION_FOLDER.test(scratchNameKey(name))) continue
    const skip = (reason: string): void => void project.skipped.push({ name, reason })
    const path = join(project.scratchPath, name)
    const protectedBy = protection(name, project.projectPath, knowledge, cutoff)
    if (protectedBy) {
      skip(protectedBy)
      continue
    }
    try {
      const tree = readScratchTree(path, cutoff)
      if (tree === 'recent') {
        skip(CHANGED_RECENTLY)
        continue
      }
      let blocked = tree.unknownRepository
      for (const checkout of tree.checkouts) blocked ??= await unpublishedWork(checkout, runGit)
      if (blocked) skip(blocked)
      else project.folders.push({ name, path, root: tree.root })
    } catch (error) {
      skip(`it could not be read: ${errorMessage(error)}`)
    }
  }
}

export async function selectScratchCleanup(options: ScratchSelectionOptions): Promise<ScratchSelection> {
  const cutoff = (options.now ?? Date.now)() - SCRATCH_RETENTION_DAYS * 24 * 60 * 60 * 1000
  const learn = async (): Promise<Knowledge> => ({
    records: readRecords(options.sources.recordsDirectory),
    sessions: await options.sessions()
  })

  const projects: ScratchProjectSelection[] = []
  const fail = (project: ScratchProjectSelection, error: unknown): void => {
    project.failure = errorMessage(error)
    project.folders = []
  }
  const roots = new Set<string>()
  for (const projectPath of options.projects) {
    const project: ScratchProjectSelection = { projectPath, scratchPath: '', folders: [], skipped: [] }
    try {
      const root = scratchRoot(projectPath)
      if (root === null || roots.has(pathIdentity(root))) continue
      roots.add(pathIdentity(root))
      project.scratchPath = root
      projects.push(project)
      await candidateFolders(project, await learn(), cutoff, options.runGit)
    } catch (error) {
      if (!projects.includes(project)) projects.push(project)
      fail(project, error)
    }
  }

  const projectOf = new Map(projects.flatMap((project) => project.folders.map((folder) => [folder, project] as const)))
  const folders = new Map<string, ScratchEntry[]>()
  for (const { name, root } of projectOf.keys()) {
    folders.set(scratchNameKey(name), [...(folders.get(scratchNameKey(name)) ?? []), root])
  }
  const references = createScratchReferences(folders satisfies ScratchFolders, options.sources)
  const recheck = async (folder: ScratchFolder): Promise<string | undefined> => {
    const project = projectOf.get(folder)
    if (!project) return 'it was not selected'
    await references.refresh()
    return protection(folder.name, project.projectPath, await learn(), cutoff, references)
  }
  const selection: ScratchSelection = { projects, cutoff, recheck }
  if (projectOf.size === 0) return selection

  try {
    await references.refresh()
    const knowledge = await learn()
    for (const project of projects) {
      project.folders = project.folders.filter((folder) => {
        const reason = protection(folder.name, project.projectPath, knowledge, cutoff, references)
        if (reason) project.skipped.push({ name: folder.name, reason })
        return reason === undefined
      })
    }
  } catch (error) {
    // Every project's files may be mentioned in any transcript, so none is cleaned without all of them.
    for (const project of projects) if (project.folders.length > 0) fail(project, error)
    return selection
  }

  for (const project of projects) {
    if (project.folders.length === 0) continue
    try {
      const names = project.folders.map(({ name }) => scratchNameKey(name))
      const tracked = await namedInTrackedFiles(project.projectPath, names, options.runGit)
      project.folders = project.folders.filter(({ name }) => {
        const named = tracked.has(scratchNameKey(name))
        if (named) project.skipped.push({ name, reason: 'a tracked file of the project names it' })
        return !named
      })
    } catch (error) {
      fail(project, error)
    }
  }
  return selection
}
