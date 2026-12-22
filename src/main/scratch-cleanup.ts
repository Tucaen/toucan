import { lstatSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCRATCH_RETENTION_DAYS } from '../shared/scratch-directory'
import { errorMessage } from '../shared/text'
import {
  deletableFiles,
  selectScratchCleanup,
  type ScratchFolder,
  type ScratchSelection,
  type ScratchSelectionOptions
} from './scratch-selection'
import { isReferenced, readScratchTree, scratchEntries, type ScratchEntry } from './scratch-tree'

/**
 * The startup cleanup of the projects' scratch folders: `scratch-selection.ts` says what may go, and
 * this deletes it file by file, checking again right before that nothing changed. Everything here is
 * synchronous file work on purpose: it runs in a worker thread (`scratch-cleanup-worker.ts`), where
 * blocking costs nobody anything, while asynchronous calls would share main's file system threads.
 */

export interface ScratchCleanupReport {
  projectPath: string
  deletedFiles: number
  deletedBytes: number
  cleaned: { name: string; files: number; bytes: number }[]
  skipped: { name: string; reason: string }[]
  /** Files meant to go that could not be deleted: locked, changed or moved meanwhile. */
  left: number
  /** Why the project was given up, before anything was deleted or part-way. */
  failure?: string
}

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`

/** How long a folder's last recheck counts while its files are being deleted. */
const RECHECK_MS = 2_000

/** Whether the directory is still where it was found, and not reached through a link put in its place. */
const isInPlace = (directory: string): boolean => realpathSync.native(directory) === directory

/** Deletes one file if it is still the very file that was selected; false leaves it. */
function deleteFile(entry: ScratchEntry): boolean {
  try {
    if (!isInPlace(dirname(entry.path))) return false
    const now = lstatSync(entry.path)
    if (!now.isFile() || now.size !== entry.size || now.mtimeMs !== entry.mtimeMs) return false
    unlinkSync(entry.path)
    return true
  } catch {
    // Locked by whoever has it open, or already gone.
    return false
  }
}

/** Removes a directory that is empty by now; the file system refuses any other. */
function deleteEmptyDirectory(path: string): void {
  try {
    // `rmdir` would remove a junction as readily as a directory.
    if (isInPlace(path) && lstatSync(path).isDirectory()) rmdirSync(path)
  } catch {
    // Not empty, or in use.
  }
}

async function cleanFolder(
  folder: ScratchFolder,
  selection: ScratchSelection,
  report: ScratchCleanupReport,
  log: (message: string) => void
): Promise<void> {
  const cleaned = { name: folder.name, files: 0, bytes: 0 }
  const skip = (reason: string): void => void report.skipped.push({ name: folder.name, reason })
  try {
    const refusal = await selection.recheck(folder)
    if (refusal) return skip(refusal)
    let checkedAt = Date.now()
    try {
      if (readScratchTree(folder.path, selection.cutoff) === 'recent') {
        return skip(`it changed in the last ${SCRATCH_RETENTION_DAYS} days`)
      }
    } catch (error) {
      return skip(`it could not be read: ${errorMessage(error)}`)
    }

    // A checkout's repository goes first: a run cut short then leaves plain files, which the next
    // one can judge, rather than a checkout whose missing files read as uncommitted work.
    const files = deletableFiles(folder)
    const inRepository = (entry: ScratchEntry): boolean => /[\\/]\.git(?:[\\/]|$)/i.test(entry.path)
    for (const file of [...files.filter(inRepository), ...files.filter((entry) => !inRepository(entry))]) {
      if (Date.now() - checkedAt > RECHECK_MS) {
        const interrupted = await selection.recheck(folder)
        if (interrupted) return skip(interrupted)
        checkedAt = Date.now()
      }
      if (isReferenced(file)) continue
      if (deleteFile(file)) {
        cleaned.files += 1
        cleaned.bytes += file.size
      } else report.left += 1
    }
    for (const entry of scratchEntries(folder.root)) {
      if (entry.kind === 'directory' && !isReferenced(entry)) deleteEmptyDirectory(entry.path)
    }
    if (!folder.root.referenced) deleteEmptyDirectory(folder.path)
  } finally {
    if (cleaned.files > 0) {
      report.cleaned.push(cleaned)
      // At once rather than with the project's summary, which quitting Toucan part-way would lose.
      log(`${report.projectPath}: deleted ${cleaned.files} files (${megabytes(cleaned.bytes)}) from ${folder.name}`)
    }
    report.deletedFiles += cleaned.files
    report.deletedBytes += cleaned.bytes
  }
}

export async function runScratchCleanup(
  options: ScratchSelectionOptions & { log(message: string): void }
): Promise<ScratchCleanupReport[]> {
  const selection = await selectScratchCleanup(options)
  const reports: ScratchCleanupReport[] = []
  let stopped: string | undefined
  for (const project of selection.projects) {
    const report: ScratchCleanupReport = {
      projectPath: project.projectPath,
      deletedFiles: 0,
      deletedBytes: 0,
      cleaned: [],
      skipped: [...project.skipped],
      left: 0,
      ...(project.failure ? { failure: project.failure } : {})
    }
    reports.push(report)
    try {
      if (stopped && project.folders.length > 0) throw new Error(stopped)
      for (const folder of project.folders) await cleanFolder(folder, selection, report, options.log)
    } catch (error) {
      // Only `recheck` rejects, and what it could not read may be about any project.
      stopped = errorMessage(error)
      report.failure = stopped
    }
    for (const line of describeReport(report)) options.log(line)
  }
  return reports
}

/** Names a log line carries before it only counts the rest. */
const NAMES_LOGGED = 20

/** One project's summary: what was deleted in all, and why the other session folders were left alone. */
function describeReport(report: ScratchCleanupReport): string[] {
  const project = report.projectPath
  const lines = [
    `${project}: deleted ${report.deletedFiles} files (${megabytes(report.deletedBytes)}) from ${report.cleaned.length} session folders` +
      (report.left > 0 ? `; ${report.left} files could not be deleted` : '') +
      (report.failure ? `; stopped, nothing more is deleted in this run: ${report.failure}` : '')
  ]
  const byReason = new Map<string, string[]>()
  for (const { name, reason } of report.skipped) byReason.set(reason, [...(byReason.get(reason) ?? []), name])
  for (const [reason, names] of byReason) {
    const more = names.length > NAMES_LOGGED ? ` and ${names.length - NAMES_LOGGED} more` : ''
    lines.push(`${project}: kept ${names.length} folders, ${reason}: ${names.slice(0, NAMES_LOGGED).join(', ')}${more}`)
  }
  return lines
}
