import { strict as assert } from 'node:assert'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  PROCESS_OWNER_ENV,
  descendantsOf,
  endOwnedProcesses,
  environmentOwnedBy,
  killProcessTree,
  killProcessTreesNow,
  parseWindowsSnapshot,
  newProcessOwner,
  ownedInPsListing,
  processesInside,
  releaseFolder,
  type ProcessRecord
} from '../src/main/process-tree'

const record = (pid: number, ppid: number, extra: Partial<ProcessRecord> = {}): ProcessRecord => ({
  pid,
  ppid,
  ...extra
})

test('descendants follow parent links through every generation', () => {
  const table = [record(1, 0), record(10, 1), record(11, 10), record(12, 11), record(20, 1), record(30, 99)]
  assert.deepEqual(descendantsOf(table, [10]).sort(), [11, 12])
  assert.deepEqual(
    descendantsOf(table, [1]).sort((a, b) => a - b),
    [10, 11, 12, 20]
  )
})

test('a process older than the parent its PID names is no descendant: the PID was reused', () => {
  // 11 was started before 10 existed, so its parent was an earlier process that held PID 10.
  const table = [record(10, 1, { started: 500 }), record(11, 10, { started: 100 }), record(12, 10, { started: 600 })]
  assert.deepEqual(descendantsOf(table, [10]), [12])
})

test('descendants survive a parent-link cycle without looping', () => {
  const table = [record(1, 2), record(2, 1)]
  assert.deepEqual(descendantsOf(table, [1]), [2])
})

test('processes working or running from inside the folder are selected with their descendants', () => {
  const table = [
    record(1, 0, { cwd: 'C:\\Users\\me' }),
    // An orphan whose parent is gone: npm in the worktree, its watcher below it elsewhere.
    record(100, 4242, { cwd: 'C:\\Dev\\wt\\ticket-1\\' }),
    record(101, 100, { cwd: 'C:\\Dev\\wt\\ticket-1\\apps\\api\\' }),
    record(102, 101, { cwd: 'C:\\Users\\me\\' }),
    // An app binary built into the worktree, started from somewhere else.
    record(200, 1, { cwd: 'C:\\', executable: 'C:\\Dev\\wt\\ticket-1\\bin\\app.exe' }),
    // A sibling worktree whose name merely starts with the same characters.
    record(300, 1, { cwd: 'C:\\Dev\\wt\\ticket-10\\' }),
    // The user's own dev server in the main checkout.
    record(400, 1, { cwd: 'C:\\Dev\\project\\' })
  ]
  assert.deepEqual(
    processesInside(table, 'C:\\Dev\\wt\\ticket-1', { self: 1 }).sort((a, b) => a - b),
    [100, 101, 102, 200]
  )
})

test('folder matching ignores case, separator style and the extended-length prefix on Windows paths', () => {
  const table = [
    record(5, 0, { cwd: '\\\\?\\c:\\dev\\WT\\Ticket-1\\src' }),
    record(6, 0, { cwd: 'c:/dev/wt/ticket-1' })
  ]
  assert.deepEqual(processesInside(table, 'C:\\Dev\\wt\\ticket-1\\', { self: 1 }).sort(), [5, 6])
})

test('Toucan itself and every ancestor of it are never selected, even from inside the folder', () => {
  const table = [
    record(7, 1, { cwd: '/work/wt/t1' }),
    record(8, 7, { cwd: '/work/wt/t1' }),
    record(9, 8, { cwd: '/work/wt/t1' }),
    record(10, 9, { cwd: '/work/wt/t1' })
  ]
  // Toucan is 9: a dev build started from a shell in the worktree being removed.
  assert.deepEqual(processesInside(table, '/work/wt/t1', { self: 9 }), [10])
})

test('the Windows snapshot parses tab-separated rows and leaves unreadable fields absent', () => {
  const output = [
    '100\t4\t133000000000000000\tC:\\Program Files\\dotnet\\dotnet.exe\tC:\\Dev\\wt\\ticket-1\\',
    '101\t100\t0\t\t',
    'garbage',
    ''
  ].join('\r\n')
  assert.deepEqual(parseWindowsSnapshot(output), [
    {
      pid: 100,
      ppid: 4,
      started: 133000000000000000,
      executable: 'C:\\Program Files\\dotnet\\dotnet.exe',
      cwd: 'C:\\Dev\\wt\\ticket-1\\'
    },
    { pid: 101, ppid: 100 }
  ])
})

/**
 * A process that stays alive until killed, started in `cwd` with `env` added to its environment;
 * its own child too when `child`, which inherits that environment. `args` only ride its command line.
 */
function sleeper(
  cwd: string,
  child?: { cwd: string; detached?: boolean },
  extra: { env?: NodeJS.ProcessEnv; args?: string[] } = {}
): ChildProcess {
  const inner = child
    ? `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: ${JSON.stringify(child.cwd)}, stdio: 'ignore', detached: ${Boolean(child.detached)}, windowsHide: true }); c.unref(); process.stdout.write(String(c.pid) + '\\n');`
    : `process.stdout.write('0\\n');`
  const started = spawn(process.execPath, ['-e', `${inner} setInterval(() => {}, 1000)`, ...(extra.args ?? [])], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extra.env }
  })
  // A kill in the cleanup may race the test's own; neither is the thing under test.
  started.on('error', () => {})
  return started
}

const firstLine = (child: ChildProcess): Promise<number> =>
  new Promise((resolve, reject) => {
    let text = ''
    child.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      if (text.includes('\n')) resolve(Number(text.trim()))
    })
    child.on('error', reject)
  })

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(condition: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((wait) => setTimeout(wait, 100))
  }
  return condition()
}

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null

/**
 * Ends `children`, waits until each has really exited, then removes `folders`. `kill()` only asks
 * the OS to end a process, and on Windows a folder cannot be removed while any process still has
 * it as its working directory, so removing straight after the kill fails with EPERM. Only the
 * asynchronous `rm` retries that error (the synchronous `rmSync` throws it at once), for the
 * moment Windows needs to release the handle after the process is gone.
 */
async function endAndRemove(children: ChildProcess[], folders: string[]): Promise<void> {
  await Promise.all(
    children.map(async (child) => {
      if (hasExited(child)) return
      const exited = new Promise((done) => child.once('exit', done))
      child.kill()
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 10_000))])
    })
  )
  for (const folder of folders) await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}

test('killing a session tree takes the grandchildren a parent kill alone would leave behind', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-tree-')))
  const parent = sleeper(folder, { cwd: folder })
  const grandchild = await firstLine(parent)
  try {
    assert.ok(alive(grandchild))
    await killProcessTree(parent)
    assert.ok(await waitUntil(() => !alive(grandchild)), 'the grandchild outlived its tree')
    assert.ok(await waitUntil(() => parent.exitCode !== null || parent.signalCode !== null))
  } finally {
    if (alive(grandchild)) process.kill(grandchild)
    await endAndRemove([parent], [folder])
  }
}, 30_000)

test('a teardown ends every tree before returning, even beside a root that has already exited', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-teardown-')))
  const parents = [sleeper(folder, { cwd: folder }), sleeper(folder, { cwd: folder })]
  const grandchildren = await Promise.all(parents.map(firstLine))
  const gone = sleeper(folder)
  await firstLine(gone)
  const goneExited = new Promise((done) => gone.once('exit', done))
  gone.kill()
  await goneExited
  try {
    killProcessTreesNow([gone, ...parents])
    // Synchronous: the trees are ended by the time it returns, give or take the OS reaping them.
    assert.ok(await waitUntil(() => grandchildren.every((pid) => !alive(pid)), 2_000), 'a grandchild outlived teardown')
  } finally {
    for (const pid of grandchildren) if (alive(pid)) process.kill(pid)
    await endAndRemove(parents, [folder])
  }
}, 30_000)

test('releasing a folder ends an orphan working inside it and spares a process working elsewhere', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-release-')))
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-elsewhere-')))
  // The parent starts the orphan-to-be and is then killed alone, so nothing links it to a session.
  const parent = sleeper(elsewhere, { cwd: folder, detached: true })
  const orphan = await firstLine(parent)
  const bystander = sleeper(elsewhere)
  await firstLine(bystander)
  try {
    parent.kill()
    await waitUntil(() => parent.exitCode !== null || parent.signalCode !== null)
    assert.ok(alive(orphan))
    const released = await releaseFolder(folder)
    assert.ok(released.includes(orphan), `released ${released.join(', ')} without ${orphan}`)
    assert.ok(await waitUntil(() => !alive(orphan)), 'the orphan outlived the release')
    assert.ok(alive(bystander.pid!), 'a process outside the folder was killed')
  } finally {
    if (alive(orphan)) process.kill(orphan)
    await endAndRemove([parent, bystander], [folder, elsewhere])
  }
}, 120_000)

test('every launch gets its own process owner', () => {
  const owners = new Set(Array.from({ length: 50 }, newProcessOwner))
  assert.equal(owners.size, 50)
  for (const owner of owners) assert.match(owner, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
})

test('only an exact marker entry in its environment proves a process is owned', () => {
  const owner = newProcessOwner()
  const mark = `${PROCESS_OWNER_ENV}=${owner}`
  assert.equal(environmentOwnedBy(['PATH=/usr/bin', mark], [owner]), true)
  assert.equal(environmentOwnedBy(['PATH=/usr/bin'], [owner]), false)
  // Another session's process.
  assert.equal(environmentOwnedBy([`${PROCESS_OWNER_ENV}=${newProcessOwner()}`], [owner]), false)
  // The owner merely appearing somewhere is no proof.
  assert.equal(environmentOwnedBy([`${mark}0`, `X${mark}`, `OTHER=${owner}`, owner], [owner]), false)
  assert.equal(environmentOwnedBy([mark], []), false)
})

test('a ps listing with environments yields the processes carrying one of the markers, never self', () => {
  const owner = newProcessOwner()
  const other = newProcessOwner()
  const listing = [
    `  101 node server.js TERM=xterm ${PROCESS_OWNER_ENV}=${owner} PATH=/bin`,
    `  102 node other.js ${PROCESS_OWNER_ENV}=${other}`,
    `  103 node ${PROCESS_OWNER_ENV}=${owner}0`,
    `  104 zsh HOME=/Users/me`,
    `  105 node ${PROCESS_OWNER_ENV}=${owner}`,
    'garbage',
    ''
  ].join('\n')
  assert.deepEqual(ownedInPsListing(listing, [owner], { self: 105 }), [101])
  assert.deepEqual(ownedInPsListing(listing, [owner, other], { self: 1 }), [101, 102, 105])
})

test('ending a session without owners looks at nothing', async () => {
  assert.deepEqual(await endOwnedProcesses([]), [])
})

test("ending a session's own processes takes its orphans and spares every process without its marker", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-owned-')))
  const owner = newProcessOwner()
  // The adapter starts the orphan-to-be and is then killed alone, so no parent link reaches it.
  const adapter = sleeper(folder, { cwd: folder, detached: true }, { env: { [PROCESS_OWNER_ENV]: owner } })
  const orphan = await firstLine(adapter)
  const bystanders = [
    // The user's own dev server, working in the same worktree.
    sleeper(folder),
    // Another session's process.
    sleeper(folder, undefined, { env: { [PROCESS_OWNER_ENV]: newProcessOwner() } }),
    // The marker on its command line only: the proof is read from the environment. `ps` prints
    // both on one line, so macOS cannot tell them apart.
    ...(process.platform === 'darwin' ? [] : [sleeper(folder, undefined, { args: [`${PROCESS_OWNER_ENV}=${owner}`] })])
  ]
  await Promise.all(bystanders.map(firstLine))
  try {
    adapter.kill()
    await waitUntil(() => adapter.exitCode !== null || adapter.signalCode !== null)
    assert.ok(alive(orphan))
    assert.deepEqual(await endOwnedProcesses([owner]), [orphan])
    assert.ok(await waitUntil(() => !alive(orphan)), 'the orphan outlived its session')
    for (const bystander of bystanders) assert.ok(alive(bystander.pid!), `${bystander.pid} was ended without proof`)
  } finally {
    if (alive(orphan)) process.kill(orphan)
    await endAndRemove([adapter, ...bystanders], [folder])
  }
}, 120_000)

test("stops that come together share one sweep, which ends every one of their sessions' orphans", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'toucan-owned-batch-')))
  const owners = [newProcessOwner(), newProcessOwner()]
  const adapters = owners.map((owner) =>
    sleeper(folder, { cwd: folder, detached: true }, { env: { [PROCESS_OWNER_ENV]: owner } })
  )
  const orphans = await Promise.all(adapters.map(firstLine))
  try {
    for (const adapter of adapters) adapter.kill()
    await waitUntil(() => adapters.every((adapter) => adapter.exitCode !== null || adapter.signalCode !== null))
    const [first, second] = await Promise.all(owners.map((owner) => endOwnedProcesses([owner])))
    assert.deepEqual(first, second, 'each stop started its own sweep')
    assert.deepEqual([...first].sort(), [...orphans].sort())
    assert.ok(await waitUntil(() => orphans.every((pid) => !alive(pid))), 'an orphan outlived its session')
  } finally {
    for (const pid of orphans) if (alive(pid)) process.kill(pid)
    await endAndRemove(adapters, [folder])
  }
}, 120_000)
