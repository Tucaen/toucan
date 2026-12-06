import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { createWorkspaceFileIndex } from '../src/main/workspace-file-index'

const listing = (paths: string[]) => async () => ({ ok: true, paths })
const noGit = async (): Promise<{ ok: false }> => ({ ok: false })

test('a git checkout is listed through git, so .gitignore is honoured for free', async () => {
  const index = createWorkspaceFileIndex({ listTracked: listing(['README.md', 'src/main/index.ts']) })

  const result = await index.read('/repo')

  assert.equal(result.gitignored, true)
  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['README.md', 'src', 'src/main', 'src/main/index.ts']
  )
})

test('every directory on the way to a file is offerable, and each appears once', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: listing(['src/main/index.ts', 'src/main/terminal-manager.ts', 'src/shared/agent.ts'])
  })

  const result = await index.read('/repo')

  assert.deepEqual(
    result.entries.filter((entry) => entry.directory).map((entry) => entry.path),
    ['src', 'src/main', 'src/shared']
  )
})

test('git paths keep forward slashes whatever the platform reported', async () => {
  const index = createWorkspaceFileIndex({ listTracked: listing(['src\\main\\index.ts']) })

  const result = await index.read('D:\\repo')

  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['src', 'src/main', 'src/main/index.ts']
  )
})

test('a directory git cannot read falls back to a walk, and says .gitignore is not in force', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: noGit,
    walk: async () => ({ paths: ['notes.md'], truncated: false })
  })

  const result = await index.read('/scratch')

  assert.equal(result.gitignored, false)
  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['notes.md']
  )
})

test('the index is bounded, and says so rather than pretending to be complete', async () => {
  const many = Array.from({ length: 12 }, (_value, position) => `file-${position}.ts`)
  const index = createWorkspaceFileIndex({ listTracked: listing(many), limit: 5 })

  const result = await index.read('/repo')

  assert.equal(result.truncated, true)
  assert.equal(result.entries.length, 5)
})

test('a repeated read inside the cache window never walks the repository again', async () => {
  let reads = 0
  const index = createWorkspaceFileIndex({
    listTracked: async () => {
      reads += 1
      return { ok: true, paths: ['README.md'] }
    },
    now: () => 1_000,
    ttlMs: 10_000
  })

  await index.read('/repo')
  await index.read('/repo')

  assert.equal(reads, 1)
})

test('the cache expires, so a file created since the last read becomes mentionable', async () => {
  let clock = 0
  let reads = 0
  const index = createWorkspaceFileIndex({
    listTracked: async () => {
      reads += 1
      return { ok: true, paths: reads === 1 ? ['README.md'] : ['README.md', 'new.ts'] }
    },
    now: () => clock,
    ttlMs: 1_000
  })

  await index.read('/repo')
  clock = 5_000
  const result = await index.read('/repo')

  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['README.md', 'new.ts']
  )
})

test('concurrent reads of the same directory share one walk', async () => {
  let reads = 0
  const index = createWorkspaceFileIndex({
    listTracked: async () => {
      reads += 1
      return { ok: true, paths: ['README.md'] }
    }
  })

  await Promise.all([index.read('/repo'), index.read('/repo'), index.read('/repo')])

  assert.equal(reads, 1)
})

test('each working directory is indexed separately, so a worktree never shows the checkout', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async (root) => ({ ok: true, paths: [`${root === '/worktree' ? 'branch' : 'main'}.ts`] })
  })

  assert.equal((await index.read('/worktree')).entries[0].path, 'branch.ts')
  assert.equal((await index.read('/checkout')).entries[0].path, 'main.ts')
})

test('a directory with no path reports nothing rather than indexing the process cwd', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => {
      throw new Error('should never be asked')
    }
  })

  assert.deepEqual((await index.read('')).entries, [])
})

test('a listing that throws costs the completion, never the composer', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => {
      throw new Error('git exploded')
    },
    walk: async () => {
      throw new Error('walk exploded')
    }
  })

  const result = await index.read('/repo')

  assert.deepEqual(result.entries, [])
  assert.equal(result.gitignored, false)
})

test('the default walk skips heavy build directories and reports real files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toucan-file-index-'))
  try {
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, 'node_modules', 'react'), { recursive: true })
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, 'src', 'index.ts'), '')
    writeFileSync(join(root, 'node_modules', 'react', 'index.js'), '')
    writeFileSync(join(root, '.git', 'HEAD'), '')

    const index = createWorkspaceFileIndex({ listTracked: noGit })
    const result = await index.read(root)

    assert.deepEqual(
      result.entries.map((entry) => entry.path),
      ['src', 'src/index.ts']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const withIgnored =
  (paths: string[], extra: { collapsed?: string[]; truncated?: boolean } = {}) =>
  async () => ({
    ok: true,
    paths,
    ...extra
  })

test('untracked files carry their status; tracked ones carry none', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['README.md', 'src/new.ts', 'src/old.ts'], untracked: ['src/new.ts'] })
  })

  const result = await index.read('/repo')

  assert.deepEqual(
    result.entries.map((entry) => [entry.path, entry.gitStatus]),
    [
      ['README.md', undefined],
      ['src', undefined],
      ['src/new.ts', 'untracked'],
      ['src/old.ts', undefined]
    ]
  )
})

test('ignored files are only listed when asked for, and then marked ignored', async () => {
  let asked = 0
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['README.md'] }),
    listIgnored: async () => {
      asked += 1
      return { ok: true, paths: ['out/main.js', '.env'] }
    }
  })

  const narrow = await index.read('/repo')
  assert.equal(asked, 0)
  assert.equal(narrow.includesIgnored, undefined)
  assert.deepEqual(
    narrow.entries.map((entry) => entry.path),
    ['README.md']
  )

  const wide = await index.read('/repo', { includeIgnored: true })
  assert.equal(wide.includesIgnored, true)
  assert.equal(wide.gitignored, true)
  assert.deepEqual(
    wide.entries.filter((entry) => !entry.directory).map((entry) => [entry.path, entry.gitStatus]),
    [
      ['.env', 'ignored'],
      ['README.md', undefined],
      ['out/main.js', 'ignored']
    ]
  )
})

test('the narrow and the wide listing are cached apart', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['a.ts'] }),
    listIgnored: withIgnored(['b.log'])
  })

  const wide = await index.read('/repo', { includeIgnored: true })
  const narrow = await index.read('/repo')

  assert.equal(wide.entries.length, 2)
  assert.equal(narrow.entries.length, 1)
})

test('a directory is ignored or untracked only when everything under it is', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({
      ok: true,
      paths: ['mixed/kept.ts', 'mixed/new.ts', 'fresh/a.ts', 'fresh/b.ts'],
      untracked: ['mixed/new.ts', 'fresh/a.ts', 'fresh/b.ts']
    }),
    listIgnored: withIgnored(['mixed/debug.log', 'logs/a.log', 'logs/b.log'])
  })

  const result = await index.read('/repo', { includeIgnored: true })
  const status = (path: string) => result.entries.find((entry) => entry.path === path)?.gitStatus

  assert.equal(status('mixed'), undefined)
  assert.equal(status('fresh'), 'untracked')
  assert.equal(status('logs'), 'ignored')
})

test('ignored files only spend what the other files left of the budget', async () => {
  let budget = -1
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['a.ts', 'b.ts', 'c.ts'] }),
    listIgnored: async (_root, left) => {
      budget = left
      return { ok: true, paths: ['x.log', 'y.log', 'z.log'], truncated: true }
    },
    limit: 5
  })

  const result = await index.read('/repo', { includeIgnored: true })

  assert.equal(budget, 2)
  assert.equal(result.entries.length, 5)
  assert.equal(result.truncated, true)
  assert.deepEqual(
    result.entries.filter((entry) => entry.gitStatus === 'ignored').map((entry) => entry.path),
    ['x.log', 'y.log']
  )
})

test('a full budget skips the ignored listing and says the list is cut', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['a.ts', 'b.ts'] }),
    listIgnored: async () => {
      throw new Error('should never be asked')
    },
    limit: 2
  })

  const result = await index.read('/repo', { includeIgnored: true })

  assert.equal(result.truncated, true)
  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['a.ts', 'b.ts']
  )
})

test('collapsed dependency directories are reported, not listed', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['a.ts'] }),
    listIgnored: withIgnored(['dist/app.js'], { collapsed: ['node_modules'] })
  })

  const result = await index.read('/repo', { includeIgnored: true })

  assert.deepEqual(result.collapsed, ['node_modules'])
  assert.equal(
    result.entries.some((entry) => entry.path.startsWith('node_modules')),
    false
  )
})

test('ignored files that cannot be listed leave the rest of the list intact', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: async () => ({ ok: true, paths: ['a.ts'] }),
    listIgnored: async () => {
      throw new Error('git exploded')
    }
  })

  const result = await index.read('/repo', { includeIgnored: true })

  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['a.ts']
  )
  assert.equal(result.includesIgnored, true)
})

test('a directory that is not a checkout gives no git status, even when ignored files were asked for', async () => {
  const index = createWorkspaceFileIndex({
    listTracked: noGit,
    walk: async () => ({ paths: ['notes.md'], truncated: false })
  })

  const result = await index.read('/scratch', { includeIgnored: true })

  assert.equal(result.gitignored, false)
  assert.equal(result.includesIgnored, undefined)
  assert.equal(result.entries[0].gitStatus, undefined)
})

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

test('against a real repository: tracked, untracked and ignored files are told apart and node_modules is not walked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toucan-file-index-git-'))
  try {
    git(root, 'init', '-q')
    writeFileSync(join(root, '.gitignore'), 'node_modules/\nout/\n*.log\n')
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, 'out'))
    mkdirSync(join(root, 'node_modules', 'react'), { recursive: true })
    writeFileSync(join(root, 'src', 'tracked.ts'), '')
    writeFileSync(join(root, 'src', 'untracked.ts'), '')
    writeFileSync(join(root, 'out', 'main.js'), '')
    writeFileSync(join(root, 'debug.log'), '')
    writeFileSync(join(root, 'node_modules', 'react', 'index.js'), '')
    git(root, 'add', '.gitignore', 'src/tracked.ts')

    const wide = await createWorkspaceFileIndex().read(root, { includeIgnored: true })
    const files = Object.fromEntries(
      wide.entries.filter((entry) => !entry.directory).map((entry) => [entry.path, entry.gitStatus])
    )

    assert.deepEqual(files, {
      '.gitignore': undefined,
      'debug.log': 'ignored',
      'out/main.js': 'ignored',
      'src/tracked.ts': undefined,
      'src/untracked.ts': 'untracked'
    })
    assert.deepEqual(wide.collapsed, ['node_modules'])
    assert.equal(wide.truncated, false)

    const narrow = await createWorkspaceFileIndex().read(root)
    assert.deepEqual(
      narrow.entries.filter((entry) => !entry.directory).map((entry) => entry.path),
      ['.gitignore', 'src/tracked.ts', 'src/untracked.ts']
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
