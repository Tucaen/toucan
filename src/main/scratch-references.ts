import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { join } from 'node:path'
import { createZstdDecompress, gunzipSync } from 'node:zlib'
import type { AgentProvider } from '../shared/agent-provider'
import { errorMessage } from '../shared/text'
import { scratchNameKey, type ScratchEntry } from './scratch-tree'

/**
 * Which files of the scratch folder something still refers to. The startup cleanup
 * (`scratch-cleanup.ts`) deletes what no session, record or document mentions, so this module's one
 * bias is to over-keep: a text that might name a file does name it, and a source that cannot be read
 * to its end throws rather than counting as "says nothing".
 *
 * It searches raw bytes for a candidate folder's name and matches what follows against the files
 * that really exist, instead of parsing paths out of the text. That is what makes one rule cover
 * file URLs, either slash, any depth of JSON escaping, relative paths and names with spaces: none of
 * them has to be recognised, only compared.
 */

/** Read per step, and how much text after a folder's name can still belong to the path it starts. */
const CHUNK_BYTES = 1024 * 1024
const PATH_WINDOW = 4096
/** Kept from the previous step so a folder name, or the link or `-worktrees` it is part of, is never cut in two. */
const LOOKBEHIND = 1024

const FOLDER_NAME = /(?:ticket|orchestrator)-[0-9a-z-]+/gi
/** `<project>-worktrees/ticket-...` is the ticket's worktree, which shares the scratch folder's name. */
const WORKTREE_PREFIX = /-worktrees(?:[\\/]|%5c|%2f)+$/i
/** The text before a folder's name when it is in the target of a Markdown link. */
const LINK_TARGET = /\]\([^()\r\n]*$/
const SEPARATORS = /^[\\/]+/
/** Ends the literal part of a name nothing on disk matches: whitespace, quoting, or a placeholder. */
const LITERAL_NAME = /^(?:(?!\.\.)[^\s"'`<>|*?\\/,;:()[\]{}$%=&\uFFFD…])*/u
/** A glob, a template or a shortened name: what follows could be any file. */
const PLACEHOLDER = /^(?:[*?[{$\uFFFD…]|%[0-9a-z]|<[a-z]|\.\.\.)/iu
/** An encoded character of a name, which the decoded reading of the text answers for; `%03d` is a placeholder. */
const ENCODED_CHARACTER = /^%(?!\d+d)[2-9a-f][0-9a-f]/i
/** An underscore only counts with more of a name behind it: `_the frames_` is emphasis in Markdown. */
const NAME_CONTINUES = /^[-.]?_*[\p{L}\p{N}]/u

const decodeUnicodeEscapes = (text: string): string =>
  text.replace(/\\+u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))

const decodePercent = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'))

/** `"\303\234bersicht.png"`, as git prints a name that is not ASCII. */
const decodeOctal = (text: string): string =>
  text.replace(/(?:\\+3[0-7]{2}(?:\\+2[0-7]{2})+)+/g, (run) =>
    Buffer.from((run.match(/\d+/g) ?? []).map((byte) => parseInt(byte, 8))).toString('utf8')
  )

/** `before\ shot.png` in a shell command, `before\_shot.png` in Markdown. */
const dropPunctuationEscapes = (text: string): string => text.replace(/\\+(?=[^\p{L}\p{N}\\/])/gu, '')

/** A URL inside a URL is percent-encoded twice. */
const DECODERS = [decodeUnicodeEscapes, decodeOctal, decodePercent, decodePercent, dropPunctuationEscapes]

/** Every reading of one text: as written, and with each kind of escaping it may carry undone. */
function readings(text: string): Set<string> {
  const found = new Set([text])
  for (const decode of DECODERS) {
    for (const reading of [...found]) found.add(decode(reading))
  }
  return new Set([...found].map(scratchNameKey))
}

const literalStart = (text: string): string => LITERAL_NAME.exec(text)?.[0] ?? ''

/** Marks what `text`, the part of a path below `directory`, refers to. */
function markBelow(directory: ScratchEntry, text: string, maybeEscape: boolean): void {
  const isSessionFolder = directory.parent === undefined
  let named = false
  for (const length of directory.nameLengths ?? []) {
    const matches = length <= text.length ? directory.children?.get(text.slice(0, length)) : undefined
    if (!matches) continue
    const rest = text.slice(length)
    const separator = SEPARATORS.exec(rest)?.[0]
    const whole = separator !== undefined || !NAME_CONTINUES.test(rest)
    // `run` in `run-*.log` is only where a pattern starts, even if there is a file of that name too.
    named ||= whole && !PLACEHOLDER.test(rest.slice(literalStart(rest).length))
    for (const entry of matches) {
      if (!entry.children) entry.referenced = true
      else if (separator !== undefined) markBelow(entry, rest.slice(separator.length), isEscape(separator, rest))
      else if (whole) entry.referenced = true
    }
  }
  if (named) return

  const step = /^(\.\.?)(?:[\\/]+|$)/.exec(text)
  if (step) {
    const target = step[1] === '.' ? directory : directory.parent
    if (target) markBelow(target, text.slice(step[0].length), false)
    return
  }

  const literal = literalStart(text)
  if (ENCODED_CHARACTER.test(text.slice(literal.length))) return
  if (literal === '') {
    // The directory itself was named. For a session's own folder that says nothing: Toucan writes it
    // into every ticket prompt. A placeholder there could still be any file in it.
    if (!isSessionFolder || PLACEHOLDER.test(text)) directory.referenced = true
    return
  }
  // No such name: a glob or template past its literal part, a shortened path, a name without its extension.
  for (const [name, entries] of directory.children ?? []) {
    if (name.startsWith(literal)) for (const entry of entries) entry.referenced = true
  }
  // `...\frames\nNext line` in JSON: the "separator" was the start of an escape, so `frames` ended there.
  if (maybeEscape && !isSessionFolder) directory.referenced = true
}

function isEscape(separator: string, rest: string): boolean {
  return separator.endsWith('\\') && /^[abefnrtuvx0-9]/i.test(rest.slice(separator.length))
}

/** The candidate folders by name key; two projects may each have a folder of one name. */
export type ScratchFolders = ReadonlyMap<string, readonly ScratchEntry[]>

/** Finds mentions in a byte stream fed piece by piece; `onFolder` hears every folder named at all. */
function createMentionScanner(folders: ScratchFolders, onFolder: (name: string) => void) {
  let carried: Buffer = Buffer.alloc(0)

  const mention = (bytes: Buffer, start: number, token: string): void => {
    let name = token.toLowerCase()
    while (!folders.has(name) && name.endsWith('-')) name = name.slice(0, -1)
    const roots = folders.get(name)
    if (!roots) return
    const before = bytes.toString('latin1', Math.max(0, start - LOOKBEHIND), start)
    if (WORKTREE_PREFIX.test(before.slice(-24))) return
    onFolder(name)
    const from = start + name.length
    const window = bytes.toString('utf8', from, from + PATH_WINDOW)
    const line = window.split(/[\r\n\0]/, 1)[0] ?? ''
    // A path longer than the window is one whose end is unknown.
    const tail = line.length === window.length && bytes.length > from + PATH_WINDOW ? `${line}…` : line
    // Toucan's own prompts name the folder in plain text; a link to it was made for someone to open.
    if (/^[\\/]*(?:[)>\s"]|%2f\))/i.test(tail) && LINK_TARGET.test(before)) {
      for (const root of roots) root.referenced = true
    }
    for (const reading of readings(tail)) {
      const separator = SEPARATORS.exec(reading)?.[0]
      if (separator === undefined) continue
      for (const root of roots) markBelow(root, reading.slice(separator.length), false)
    }
  }

  return (chunk: Buffer, last: boolean): void => {
    const bytes = carried.length > 0 ? Buffer.concat([carried, chunk]) : chunk
    const text = bytes.toString('latin1')
    // A name found later than this is looked at again once the text after it has been read too.
    const settled = last ? Infinity : bytes.length - PATH_WINDOW
    let resume = bytes.length - LOOKBEHIND
    FOLDER_NAME.lastIndex = 0
    for (let match = FOLDER_NAME.exec(text); match; match = FOLDER_NAME.exec(text)) {
      if (match.index >= settled) {
        resume = match.index - LOOKBEHIND
        break
      }
      mention(bytes, match.index, match[0])
    }
    // Copied, because the caller reuses the chunk's memory for the next read.
    carried = last ? Buffer.alloc(0) : Buffer.from(bytes.subarray(Math.max(0, resume)))
  }
}

/**
 * Where each zstd frame of `bytes` ends. Codex compresses finished rollouts, and Node's decoder ends
 * without an error on a truncated file and after the first of several frames, so whether the whole
 * file was read has to be decided here (RFC 8878, sections 3.1.1 and 3.1.2).
 * @internal exported for tests
 */
export function zstdFrames(bytes: Buffer): Buffer[] {
  const frames: Buffer[] = []
  let at = 0
  const need = (end: number): number => {
    if (end > bytes.length) throw new Error('the compressed transcript is incomplete')
    return end
  }
  while (at < bytes.length) {
    const start = at
    const magic = bytes.readUInt32LE(need(at + 4) - 4)
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      at = need(at + 8 + bytes.readUInt32LE(need(at + 8) - 4))
      continue
    }
    if (magic !== 0xfd2fb528) throw new Error('the compressed transcript is not readable')
    const descriptor = bytes[need(at + 5) - 1]
    const singleSegment = (descriptor & 0x20) !== 0
    const sizeFlag = descriptor >> 6
    const sizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag
    at += 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] + sizeBytes
    for (let lastBlock = false; !lastBlock;) {
      const header = bytes.readUIntLE(need(at + 3) - 3, 3)
      lastBlock = (header & 1) === 1
      // An RLE block stores one byte however long it unpacks to.
      at = need(at + 3 + (((header >> 1) & 3) === 1 ? 1 : header >> 3))
    }
    if (descriptor & 4) at = need(at + 4)
    frames.push(bytes.subarray(start, at))
  }
  return frames
}

type Feed = (chunk: Buffer, last: boolean) => void

async function feedZstd(bytes: Buffer, feed: Feed): Promise<void> {
  for (const frame of zstdFrames(bytes)) {
    const decoder = createZstdDecompress()
    decoder.end(frame)
    for await (const chunk of decoder) feed(chunk as Buffer, false)
  }
  feed(Buffer.alloc(0), true)
}

/** Compressed forms this cannot read: a transcript in one of them is a source that was not read. */
const UNREADABLE_ARCHIVE = /\.(?:xz|bz2|lz4|br|7z|zip|zstd)$/i

/** Feeds one file's text to `feed`. Synchronous but for zstd: it runs in a worker thread of its own. */
async function feedFile(path: string, feed: Feed): Promise<void> {
  if (UNREADABLE_ARCHIVE.test(path)) throw new Error('its compression is not supported')
  if (/\.zst$/i.test(path)) return feedZstd(readFileSync(path), feed)
  if (/\.gz$/i.test(path)) return feed(gunzipSync(readFileSync(path)), true)
  const handle = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
    let read = readSync(handle, buffer, 0, CHUNK_BYTES, 0)
    const mark = read >= 2 ? buffer.readUInt16BE(0) : 0
    if (mark === 0xfffe || mark === 0xfeff) {
      // UTF-16, which PowerShell 5 writes: its bytes would never match a name.
      const whole = readFileSync(path)
      const even = Buffer.from(whole.subarray(0, whole.length & ~1))
      return feed(Buffer.from((mark === 0xfeff ? even.swap16() : even).toString('utf16le'), 'utf8'), true)
    }
    const size = fstatSync(handle).size
    let position = 0
    while (read > 0) {
      feed(buffer.subarray(0, read), false)
      position += read
      read = readSync(handle, buffer, 0, CHUNK_BYTES, position)
    }
    if (position < size) throw new Error('it was cut short while being read')
    feed(Buffer.alloc(0), true)
  } finally {
    closeSync(handle)
  }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

export interface ScratchReferenceSources {
  /**
   * Where each provider keeps its transcripts, subagents and saved tool results included: first where
   * it writes them now, then wherever else some may be, which need not exist.
   */
  transcripts: { provider: AgentProvider; directories: string[] }[]
  /** One orchestration record per file; read again as records by the selection. */
  recordsDirectory: string
  /** One outcome record per file. */
  outcomesDirectory: string
  /** Single files that may not exist yet: the saved canvas (drafts, file nodes), session messages. */
  files: string[]
}

interface SourceFile {
  size: number
  mtimeMs: number
}

/** Whether there is nothing at `path`. A link whose target is out of reach is something that cannot be read. */
function isAbsent(path: string, error: unknown): boolean {
  if (!isMissing(error)) return false
  try {
    lstatSync(path)
    return false
  } catch (linkError) {
    return isMissing(linkError)
  }
}

/** Lists every file under `directory`; false when it does not exist. Anything else unreadable throws. */
function listFiles(directory: string, found: Map<string, SourceFile>, visited = new Set<string>()): boolean {
  let names: string[]
  try {
    const real = realpathSync.native(directory)
    if (visited.has(real)) return true
    visited.add(real)
    names = readdirSync(directory)
  } catch (error) {
    if (isAbsent(directory, error)) return false
    throw error
  }
  for (const name of names) {
    const path = join(directory, name)
    try {
      // Followed, unlike in the scratch folder: this only reads.
      const info = statSync(path)
      if (info.isDirectory()) listFiles(path, found, visited)
      else if (info.isFile()) found.set(path, { size: info.size, mtimeMs: info.mtimeMs })
    } catch (error) {
      // Gone since the listing: Codex just compressed it, and the next `refresh` lists the result.
      if (!isAbsent(path, error)) throw error
    }
  }
  return true
}

export interface ScratchReferences {
  /**
   * Reads every source that is new or changed since the last call and marks what it refers to.
   * Rejects when any of them could not be read completely: nothing may be deleted then.
   */
  refresh(): Promise<void>
  /** Paths of the sources that name this folder at all. */
  namedIn(folder: string): ReadonlySet<string>
  /** When a conversation's transcript was last written, or undefined when it has none. */
  conversationChangedAt(conversationId: string): number | undefined
}

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi

export function createScratchReferences(folders: ScratchFolders, sources: ScratchReferenceSources): ScratchReferences {
  const scanned = new Map<string, SourceFile>()
  const naming = new Map<string, Set<string>>()
  let changedAt = new Map<string, number>()

  /** A provider without transcripts is one that is not used - unless a record says it was. */
  const assertUnused = (provider: AgentProvider, listed: ReadonlyMap<string, SourceFile>): void => {
    const used = new RegExp(`"provider":\\s*"${provider}"|^provider:\\s*"?${provider}\\b`, 'm')
    for (const path of listed.keys()) {
      if (used.test(readFileSync(path, 'utf8'))) throw new Error(`the ${provider} transcripts were not found`)
    }
  }

  const list = (): Map<string, SourceFile> => {
    const listed = new Map<string, SourceFile>()
    // Toucan creates this folder on start, so a missing one is a wrong path, not an empty index.
    if (!listFiles(sources.outcomesDirectory, listed)) throw new Error('the outcome records were not found')
    listFiles(sources.recordsDirectory, listed)
    const records = new Map(listed)
    changedAt = new Map()
    for (const { provider, directories } of sources.transcripts) {
      const transcripts = new Map<string, SourceFile>()
      const present = directories.map((directory) => listFiles(directory, transcripts))
      if (!present[0]) assertUnused(provider, records)
      for (const [path, info] of transcripts) {
        listed.set(path, info)
        for (const [id] of path.matchAll(UUID)) {
          const key = id.toLowerCase()
          changedAt.set(key, Math.max(changedAt.get(key) ?? 0, info.mtimeMs))
        }
      }
    }
    for (const path of sources.files) {
      try {
        const { size, mtimeMs } = statSync(path)
        listed.set(path, { size, mtimeMs })
      } catch (error) {
        if (!isAbsent(path, error)) throw error
      }
    }
    return listed
  }

  return {
    async refresh() {
      for (const [path, info] of list()) {
        const known = scanned.get(path)
        if (known && known.size === info.size && known.mtimeMs === info.mtimeMs) continue
        const scan = createMentionScanner(folders, (name) => {
          const paths = naming.get(name) ?? new Set<string>()
          naming.set(name, paths.add(path))
        })
        try {
          await feedFile(path, scan)
        } catch (error) {
          if (isMissing(error)) continue
          throw new Error(`${path} could not be read: ${errorMessage(error)}`, { cause: error })
        }
        scanned.set(path, info)
      }
    },
    namedIn: (folder) => naming.get(scratchNameKey(folder)) ?? new Set(),
    conversationChangedAt: (conversationId) => changedAt.get(conversationId.toLowerCase())
  }
}
