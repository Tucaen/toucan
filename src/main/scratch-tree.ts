import { lstatSync, readdirSync, type Stats } from 'node:fs'
import { join } from 'node:path'

/** The one form names and text are compared in: Windows paths differ freely in case and composition. */
export function scratchNameKey(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

/** One file or directory of a session's scratch folder, as the startup cleanup found it. */
export interface ScratchEntry {
  path: string
  /** Absent on the session's own folder. */
  parent?: ScratchEntry
  /** `other` is a link or anything else that is no plain file or directory: never followed, never deleted. */
  kind: 'file' | 'directory' | 'other'
  size: number
  mtimeMs: number
  /** Something refers to this entry; on a directory it covers everything below. */
  referenced: boolean
  /** Directories only, by `scratchNameKey`: names a case-sensitive file system tells apart may share a key. */
  children?: Map<string, ScratchEntry[]>
  /** The lengths the keys of `children` have, so a text can be looked up without trying every name. */
  nameLengths?: Set<number>
}

export interface ScratchTree {
  root: ScratchEntry
  /** Git checkouts in the tree, by directory. */
  checkouts: string[]
  /** What makes the state of a repository in the tree unknowable, when there is such a thing. */
  unknownRepository?: string
}

/**
 * When a file or directory last changed. The creation time counts because a copy or an unpacked
 * archive keeps old modification times, and a directory's modification time shows a file moved into
 * or out of it. The metadata change time does not: one permission or indexing sweep over a disk
 * moves it for every file at once.
 */
const changedAt = (info: Stats): number => Math.max(info.mtimeMs, info.birthtimeMs)

const isGitDirectory = (path: string): boolean => /[\\/]\.git$/i.test(path)

/**
 * The whole tree of one session folder, or `'recent'` as soon as anything in it changed after
 * `cutoff`. Throws when any part cannot be listed: a folder is judged whole or not at all.
 */
export function readScratchTree(path: string, cutoff: number): ScratchTree | 'recent' {
  const info = lstatSync(path)
  if (!info.isDirectory()) throw new Error('it is not a directory')
  const root: ScratchEntry = { path, kind: 'directory', size: 0, mtimeMs: info.mtimeMs, referenced: false }
  const tree: ScratchTree = { root, checkouts: [] }
  if (changedAt(info) > cutoff) return 'recent'

  const pending = [root]
  for (let directory = pending.pop(); directory; directory = pending.pop()) {
    const children = new Map<string, ScratchEntry[]>()
    directory.children = children
    directory.nameLengths = new Set()
    for (const listed of readdirSync(directory.path, { withFileTypes: true })) {
      const entryPath = join(directory.path, listed.name)
      const entryInfo = lstatSync(entryPath)
      const kind = entryInfo.isDirectory() ? 'directory' : entryInfo.isFile() ? 'file' : 'other'
      if (changedAt(entryInfo) > cutoff) return 'recent'
      const entry: ScratchEntry = {
        path: entryPath,
        parent: directory,
        kind,
        size: entryInfo.size,
        mtimeMs: entryInfo.mtimeMs,
        referenced: false
      }
      const key = scratchNameKey(listed.name)
      children.set(key, [...(children.get(key) ?? []), entry])
      directory.nameLengths.add(key.length)
      if (kind === 'directory') pending.push(entry)
      if (key === '.git') tree.checkouts.push(directory.path)
    }
    if (children.has('head') && children.has('objects') && children.has('refs')) {
      if (!isGitDirectory(directory.path)) tree.unknownRepository ??= `${directory.path} is a bare repository`
    }
    if (/[\\/]\.git[\\/](?:modules|worktrees)$/i.test(directory.path) && children.size > 0) {
      tree.unknownRepository ??= `${directory.path} holds the state of other checkouts`
    }
  }
  return tree
}

/** Every entry of the tree, each directory after everything in it. */
export function* scratchEntries(directory: ScratchEntry): Generator<ScratchEntry> {
  for (const entries of directory.children?.values() ?? []) {
    for (const entry of entries) {
      if (entry.children) yield* scratchEntries(entry)
      yield entry
    }
  }
}

/** Whether something refers to the entry itself or to a directory it is in. */
export function isReferenced(entry: ScratchEntry): boolean {
  for (let at: ScratchEntry | undefined = entry; at; at = at.parent) if (at.referenced) return true
  return false
}
