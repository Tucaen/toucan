import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { createCoalescedRuns } from '../src/main/coalesced-runs'

interface Gate<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A task that counts how many of its runs overlap and finishes only when the test says so. */
function controlledTask() {
  const runs: Gate<number>[] = []
  let active = 0
  let peak = 0
  const task = (): Promise<number> => {
    const run = gate<number>()
    runs.push(run)
    active += 1
    peak = Math.max(peak, active)
    return run.promise.finally(() => {
      active -= 1
    })
  }
  return { task, runs, peak: () => peak }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('a request while a run is in flight never starts a second run beside it', async () => {
  const coalesce = createCoalescedRuns()
  const { task, runs, peak } = controlledTask()

  const first = coalesce('worktree-a', task)
  const second = coalesce('worktree-a', task)
  await flush()
  assert.equal(runs.length, 1, 'the second request waits for the first run to settle')

  runs[0].resolve(1)
  assert.equal(await first, 1)
  await flush()
  assert.equal(runs.length, 2, 'it then gets a follow-up run of its own')
  runs[1].resolve(2)
  assert.equal(await second, 2, 'the follow-up answers with state read after the request was made')
  assert.equal(peak(), 1)
})

test('every request during one run shares exactly one follow-up', async () => {
  const coalesce = createCoalescedRuns()
  const { task, runs, peak } = controlledTask()

  const first = coalesce('worktree-a', task)
  const waiting = [coalesce('worktree-a', task), coalesce('worktree-a', task), coalesce('worktree-a', task)]
  runs[0].resolve(1)
  await first
  await flush()
  assert.equal(runs.length, 2, 'three requests, one follow-up')
  runs[1].resolve(2)
  assert.deepEqual(await Promise.all(waiting), [2, 2, 2])

  // Once everything has settled the key is idle again, so the next request runs at once.
  const later = coalesce('worktree-a', task)
  await flush()
  assert.equal(runs.length, 3)
  runs[2].resolve(3)
  assert.equal(await later, 3)
  assert.equal(peak(), 1)
})

test('a request during the follow-up queues the next follow-up, still one run at a time', async () => {
  const coalesce = createCoalescedRuns()
  const { task, runs, peak } = controlledTask()

  void coalesce('worktree-a', task)
  const followUp = coalesce('worktree-a', task)
  runs[0].resolve(1)
  await flush()
  assert.equal(runs.length, 2)
  const next = coalesce('worktree-a', task)
  await flush()
  assert.equal(runs.length, 2, 'the follow-up is running, so this one waits for it')
  runs[1].resolve(2)
  assert.equal(await followUp, 2)
  await flush()
  runs[2].resolve(3)
  assert.equal(await next, 3)
  assert.equal(peak(), 1)
})

test('different keys run independently', async () => {
  const coalesce = createCoalescedRuns()
  const { task, runs } = controlledTask()

  const a = coalesce('worktree-a', task)
  const b = coalesce('worktree-b', task)
  await flush()
  assert.equal(runs.length, 2)
  runs[1].resolve(2)
  runs[0].resolve(1)
  assert.deepEqual(await Promise.all([a, b]), [1, 2])
})

test('a failed run rejects its own callers and does not block the follow-up', async () => {
  const coalesce = createCoalescedRuns()
  const { task, runs } = controlledTask()

  const failing = coalesce('worktree-a', task)
  const followUp = coalesce('worktree-a', task)
  runs[0].reject(new Error('index.lock'))
  await assert.rejects(failing, /index\.lock/)
  await flush()
  runs[1].resolve(2)
  assert.equal(await followUp, 2)
})

test('a task that throws synchronously still releases its key', async () => {
  const coalesce = createCoalescedRuns()
  await assert.rejects(
    coalesce('worktree-a', () => {
      throw new Error('bad request')
    }),
    /bad request/
  )
  assert.equal(await coalesce('worktree-a', async () => 'next'), 'next')
})
