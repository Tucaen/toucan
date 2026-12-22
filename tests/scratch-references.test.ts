import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { createScratchReferences, zstdFrames, type ScratchReferenceSources } from '../src/main/scratch-references'
import { isReferenced, readScratchTree, scratchEntries, type ScratchEntry } from '../src/main/scratch-tree'
import { fileUrlOf } from '../src/shared/local-file-link'

const FOLDER = 'ticket-abc123-7'
const FILES = [
  'before shot.png',
  'notes.md',
  'render.py',
  'Übersicht.png',
  'frames/0001.png',
  'frames/0002.png',
  'frames/deep/0003.png',
  'frames-old/0001.png',
  'other/log.txt'
]

let root: string
let scratch: string
let transcripts: string
let sources: ScratchReferenceSources

const put = (path: string, contents: string | Buffer = 'x'): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  return path
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'toucan scratch refs-'))
  scratch = join(root, 'My Project', '.toucan-scratch')
  for (const file of FILES) put(join(scratch, FOLDER, file))
  transcripts = join(root, 'claude', 'projects')
  mkdirSync(join(root, 'outcomes'))
  sources = {
    transcripts: [{ provider: 'claude', directories: [transcripts] }],
    recordsDirectory: join(root, 'records'),
    outcomesDirectory: join(root, 'outcomes'),
    files: [join(root, 'canvas.json')]
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))

function candidate(): ScratchEntry {
  const tree = readScratchTree(join(scratch, FOLDER), Infinity)
  assert.notEqual(tree, 'recent')
  return (tree as Exclude<typeof tree, 'recent'>).root
}

const kept = (folder: ScratchEntry): string[] =>
  [...scratchEntries(folder)]
    .filter((entry) => entry.kind === 'file' && isReferenced(entry))
    .map((entry) => entry.path.slice(folder.path.length + 1).replaceAll('\\', '/'))
    .sort()

/** What is kept when `text` is all any session ever wrote. */
async function keptBy(text: string): Promise<string[]> {
  put(join(transcripts, 'p', 'session.jsonl'), text)
  const folder = candidate()
  await createScratchReferences(new Map([[FOLDER, [folder]]]), sources).refresh()
  return kept(folder)
}

const inFolder = (file: string): string => join(scratch, FOLDER, file)
const windows = (file: string): string => `D:\\Dev\\My Project\\.toucan-scratch\\${FOLDER}\\${file}`

describe('the forms a file is referred to in', () => {
  const forms: [string, string, string][] = [
    ['a file URL with percent-encoding', `[a](${fileUrlOf(windows('before shot.png'))})`, 'before shot.png'],
    ['a file URL with encoded umlauts', `[a](${fileUrlOf(windows('Übersicht.png'))})`, 'Übersicht.png'],
    ['encoded separators', `x%5C.toucan-scratch%5C${FOLDER}%5Cnotes.md`, 'notes.md'],
    ['an absolute path with backslashes', `see ${windows('notes.md')}.`, 'notes.md'],
    ['an absolute path with slashes', `see ${windows('notes.md').replaceAll('\\', '/')}, then`, 'notes.md'],
    ['a Git Bash path', `cat "/d/Dev/My Project/.toucan-scratch/${FOLDER}/before shot.png"`, 'before shot.png'],
    ['JSON-escaped backslashes', JSON.stringify({ text: `${windows('notes.md')}\nnext` }), 'notes.md'],
    ['JSON inside JSON', JSON.stringify(JSON.stringify({ text: `${windows('notes.md')}\nnext` })), 'notes.md'],
    ['JSON with escaped umlauts', `.toucan-scratch/${FOLDER}/\\u00dcbersicht.png`, 'Übersicht.png'],
    ['a relative path', `.toucan-scratch/${FOLDER}/render.py`, 'render.py'],
    ['a URL inside a URL', `?u=${encodeURIComponent(fileUrlOf(windows('before shot.png')))}`, 'before shot.png'],
    ['a name as git quotes it', `".toucan-scratch/${FOLDER}/\\303\\234bersicht.png"`, 'Übersicht.png'],
    ['another case', windows('NOTES.MD').toUpperCase(), 'notes.md'],
    ['shell-escaped spaces', `.toucan-scratch/${FOLDER}/before\\ shot.png`, 'before shot.png'],
    ['a name without its extension', `.toucan-scratch/${FOLDER}/render`, 'render.py'],
    ['a clipped path', `.toucan-scratch/${FOLDER}/befo…`, 'before shot.png'],
    ['a glob', `.toucan-scratch/${FOLDER}/not*.md`, 'notes.md'],
    ['a step through another directory', `.toucan-scratch/${FOLDER}/other/../notes.md`, 'notes.md']
  ]
  for (const [form, text, file] of forms) {
    test(form, async () => assert.deepEqual(await keptBy(text), [file]))
  }

  test('a directory keeps everything below it, and not its namesake', async () => {
    const below = ['frames/0001.png', 'frames/0002.png', 'frames/deep/0003.png']
    for (const text of [
      `${windows('frames')} and more`,
      `.toucan-scratch/${FOLDER}/frames/`,
      `.toucan-scratch/${FOLDER}/frames`,
      JSON.stringify(`${windows('frames')}\nnext`),
      JSON.stringify(`${windows('frames')}\n\nnext`),
      ...['\n', '\n\n', '\r\n', '\t'].flatMap((space) => {
        const text = JSON.stringify(`.toucan-scratch/${FOLDER}/frames/${space}Next`)
        return [text, JSON.stringify(text)]
      }),
      JSON.stringify(`[all](${fileUrlOf(windows('frames'))}/)\nNext`),
      `_see .toucan-scratch/${FOLDER}/frames_ now`
    ]) {
      assert.deepEqual(await keptBy(text), below, text)
    }
  })

  test('a pattern is one even where its beginning is the name of a file or directory', async () => {
    const run = ['run', 'run-1.log', 'run.2.log', 'run_3.log']
    for (const file of [...run, 'shots/a.png', 'shots-after/a.png']) put(inFolder(file))
    for (const rest of ['run*.log', 'run-*.log', 'run_%d.log', 'run.{1,2}.log', 'run…', 'run_$i.log', 'run?2.log']) {
      const names = await keptBy(`.toucan-scratch/${FOLDER}/${rest}`)
      const prefix = /^run[-_.]?/.exec(rest)![0]
      for (const name of run) if (name.startsWith(prefix)) assert.ok(names.includes(name), `${rest}: ${name}`)
    }
    assert.deepEqual(await keptBy(`.toucan-scratch/${FOLDER}/shots*/a.png`), ['shots-after/a.png', 'shots/a.png'])
  })

  test('a link to the session folder itself keeps all of it', async () => {
    for (const end of ['', '/']) {
      const link = `[results](${fileUrlOf(windows('')).replace(/\/$/, '')}${end})`
      assert.equal((await keptBy(JSON.stringify(`${link}\nNext`))).length, FILES.length, link)
    }
  })

  test('a placeholder right below the session folder could be any file in it', async () => {
    for (const rest of ['*.png', '${name}.png', '%s.png', '<name>.png']) {
      assert.equal((await keptBy(`.toucan-scratch/${FOLDER}/${rest}`)).length, FILES.length, rest)
    }
  })

  test('the session folder itself, its worktree, other folders and missing files keep nothing', async () => {
    for (const text of [
      `Put them in your own subfolder ${join(scratch, FOLDER)}, never directly in the scratch folder`,
      `.toucan-scratch/${FOLDER}/ `,
      `D:\\Dev\\My Project-worktrees\\${FOLDER}\\notes.md`,
      `.toucan-scratch/${FOLDER}-2/notes.md`,
      `.toucan-scratch/${FOLDER}/gone/notes.md`,
      `.toucan-scratch/${FOLDER}/zzz.md`
    ]) {
      assert.deepEqual(await keptBy(text), [], text)
    }
  })
})

describe('reading the sources', () => {
  test('a reference across the read boundary is found, wherever it falls', async () => {
    const mention = `.toucan-scratch/${FOLDER}/notes.md`
    for (const offset of [-4200, -4096, -mention.length, -20, -1, 0]) {
      const text = `${' '.repeat(1024 * 1024 + offset)}${mention}${' '.repeat(5000)}`
      assert.deepEqual(await keptBy(text), ['notes.md'], String(offset))
    }
  })

  test('compressed and UTF-16 transcripts are read, subagent and tool result files included', async () => {
    put(join(transcripts, 'a.jsonl.zst'), zstdCompressSync(`.toucan-scratch/${FOLDER}/notes.md`))
    put(
      join(transcripts, 'b.jsonl.zst'),
      Buffer.concat([zstdCompressSync('nothing'), zstdCompressSync(`.toucan-scratch/${FOLDER}/render.py`)])
    )
    put(join(transcripts, 'c.jsonl.gz'), gzipSync(`.toucan-scratch/${FOLDER}/other/log.txt`))
    put(
      join(transcripts, 's', 'tool-results', 'r.txt'),
      Buffer.from(`\uFEFF.toucan-scratch\\${FOLDER}\\before shot.png`, 'utf16le')
    )
    put(join(transcripts, 's', 'subagents', 'agent.jsonl'), `.toucan-scratch/${FOLDER}/frames/0001.png`)
    assert.deepEqual(await keptBy(''), ['before shot.png', 'frames/0001.png', 'notes.md', 'other/log.txt', 'render.py'])
  })

  test('orchestration records, outcome records and the saved canvas count', async () => {
    mkdirSync(transcripts, { recursive: true })
    put(join(sources.recordsDirectory, 'claude-1.json'), JSON.stringify(windows('notes.md')))
    put(join(sources.outcomesDirectory, 'one.md'), `- .toucan-scratch/${FOLDER}/render.py`)
    put(sources.files[0]!, JSON.stringify({ draft: fileUrlOf(inFolder('before shot.png')) }))
    assert.deepEqual(await keptBy(''), ['before shot.png', 'notes.md', 'render.py'])
  })

  test('a refresh reads what was written since, and says who named the folder and when', async () => {
    const id = '01a20333-5187-74b0-985a-50280a2fe5f2'
    const path = put(join(transcripts, 'p', `${id}.jsonl`), 'nothing yet')
    const folder = candidate()
    const references = createScratchReferences(new Map([[FOLDER, [folder]]]), sources)
    await references.refresh()
    assert.deepEqual(kept(folder), [])
    assert.equal(references.namedIn(FOLDER).size, 0)

    writeFileSync(path, `.toucan-scratch/${FOLDER}/notes.md`)
    utimesSync(path, 1_900_000_000, 1_900_000_000)
    await references.refresh()
    assert.deepEqual(kept(folder), ['notes.md'])
    assert.deepEqual([...references.namedIn(FOLDER)], [path])
    assert.equal(references.conversationChangedAt(id.toUpperCase()), 1_900_000_000_000)
  })

  const refresh = (): Promise<void> => createScratchReferences(new Map(), sources).refresh()

  test('a truncated, damaged or unsupported archive is a source that was not read', async () => {
    const whole = zstdCompressSync('x'.repeat(100_000))
    const path = put(join(transcripts, 'a.jsonl.zst'), whole)
    await refresh()
    for (const broken of [
      whole.subarray(0, whole.length - 1),
      Buffer.concat([whole, Buffer.from('junk')]),
      Buffer.from('not zstd at all')
    ]) {
      writeFileSync(path, broken)
      await assert.rejects(refresh, /could not be read/)
    }
    rmSync(path)
    put(join(transcripts, 'a.jsonl.xz'))
    await assert.rejects(refresh, /not supported/)
  })

  test('missing outcome records are a wrong path, and missing transcripts only an unused provider', async () => {
    await refresh()
    put(join(sources.outcomesDirectory, 'one.md'), '---\nprovider: claude\n---\n')
    await assert.rejects(refresh, /claude transcripts were not found/)
    // A relocated home that is out of reach is not made up for by what was left in the old one.
    const old = join(root, 'old')
    mkdirSync(old)
    sources.transcripts[0]!.directories.push(old)
    await assert.rejects(refresh, /claude transcripts were not found/)
    mkdirSync(transcripts, { recursive: true })
    await refresh()
    rmSync(sources.outcomesDirectory, { recursive: true })
    await assert.rejects(refresh, /outcome records were not found/)
  })
})

test('a link among the transcripts whose target is out of reach is a source that was not read', async () => {
  mkdirSync(transcripts, { recursive: true })
  const target = join(root, 'offline')
  mkdirSync(target)
  symlinkSync(target, join(transcripts, 'moved'), 'junction')
  const refresh = (): Promise<void> => createScratchReferences(new Map(), sources).refresh()
  await refresh()
  rmSync(target, { recursive: true })
  await assert.rejects(refresh, /ENOENT/)
})

test('zstd frames are told apart whatever their header carries', () => {
  const frames = ['', 'a', 'b'.repeat(300), 'c'.repeat(200_000)].map((text) => zstdCompressSync(text))
  // A skippable frame carries no content.
  const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 1, 2])
  assert.deepEqual(zstdFrames(Buffer.concat([frames[0]!, skippable, ...frames.slice(1)])), frames)
})
