/**
 * Where a file stands against git, for a picker that shows files git does not track. Tracked is the
 * absence of a status - the common case costs nothing on the wire - and a directory that is not a
 * git checkout reports no status at all, because "untracked" there would be a claim nobody checked.
 */
export type WorkspaceFileGitStatus = 'untracked' | 'ignored'

/**
 * One entry the composer's `@` picker can offer. Paths are relative to the index's root and
 * always use forward slashes, so a Windows index and the reference the agent finally receives
 * read the same on both sides of the IPC boundary.
 */
export interface WorkspaceFileEntry {
  path: string
  directory: boolean
  /**
   * `untracked` (new, not ignored) or `ignored` (matched by `.gitignore` or another exclude rule);
   * absent for a tracked file. A directory carries one only when everything listed under it does.
   */
  gitStatus?: WorkspaceFileGitStatus
}

/**
 * A bounded snapshot of the files under one working directory. `truncated` and `gitignored` are
 * part of the contract rather than diagnostics: a picker that silently hides half a repository,
 * or silently stops honouring `.gitignore` when a directory is not a git checkout, is lying to
 * the reader about what the agent can be pointed at.
 */
export interface WorkspaceFileIndex {
  /** The directory the paths are relative to - a node's resolved `workingDirectory`. */
  root: string
  entries: WorkspaceFileEntry[]
  /** The walk hit `WORKSPACE_FILE_INDEX_LIMIT` and stopped; the picker says so. */
  truncated: boolean
  /** Whether `.gitignore` (and git's other exclude sources) shaped this list. */
  gitignored: boolean
  /**
   * The list was asked to include ignored files too (`includeIgnored`), each carrying its status.
   * `gitignored` stays true in that case: git still decided what is ignored, it just is not hiding it.
   */
  includesIgnored?: boolean
  /**
   * Ignored directories listed as one entry and deliberately not walked (`node_modules` and its
   * kind), so the picker can say what it did not open instead of pretending they are empty.
   */
  collapsed?: string[]
}

export interface WorkspaceFileIndexOptions {
  /**
   * Also list the files git ignores (build output, local config), marked `ignored`. Off for the
   * composer's `@` mention, which stays an index of what the project means to contain.
   */
  includeIgnored?: boolean
}

/**
 * How many files one directory may contribute. Large enough for any repository a person works
 * in, small enough that the list crosses IPC and is ranked in the renderer without a stutter.
 */
export const WORKSPACE_FILE_INDEX_LIMIT = 20_000

export interface WorkspaceFilesApi {
  /**
   * A bounded, cached listing of one working directory for the composer's `@` picker. Always the
   * node's resolved `workingDirectory` - a worktree session must never be offered the checkout's
   * files, since the reference it inserts would point at the wrong tree.
   */
  index(root: string, options?: WorkspaceFileIndexOptions): Promise<WorkspaceFileIndex>
}
