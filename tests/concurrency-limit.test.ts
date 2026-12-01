import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { createConcurrencyLimit } from '../src/main/concurrency-limit'

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function deferred(): { promise: Promise<void>; resolve(): void; reject(error: unknown): void } {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('never runs more tasks at once than the cap, and starts waiting ones in order', async () => {
  const limit = createConcurrencyLimit(2)
  const started: number[] = []
  const finish = Array.from({ length: 5 }, () => deferred())
  let active = 0
  let peak = 0

  const results = finish.map((gate, index) =>
    limit(async () => {
      started.push(index)
      active += 1
      peak = Math.max(peak, active)
      await gate.promise
      active -= 1
      return index
    })
  )

  await flush()
  assert.deepEqual(started, [0, 1])
  finish[1].resolve()
  await flush()
  assert.deepEqual(started, [0, 1, 2], 'a finished task hands its slot to the oldest waiting one')
  finish[0].resolve()
  finish[2].resolve()
  await flush()
  assert.deepEqual(started, [0, 1, 2, 3, 4])
  finish[3].resolve()
  finish[4].resolve()

  assert.deepEqual(await Promise.all(results), [0, 1, 2, 3, 4])
  assert.equal(peak, 2)
})

test('a failing task rejects its caller and still frees its slot', async () => {
  const limit = createConcurrencyLimit(1)
  const failing = limit(async () => {
    throw new Error('git crashed')
  })
  const next = limit(async () => 'ran')
  await assert.rejects(failing, /git crashed/)
  assert.equal(await next, 'ran')

  const throwing = limit(() => {
    throw new Error('sync throw')
  })
  await assert.rejects(throwing, /sync throw/)
  assert.equal(await limit(async () => 'still free'), 'still free')
})

test('a cap below one is refused, because it would never run anything', () => {
  assert.throws(() => createConcurrencyLimit(0), RangeError)
  assert.throws(() => createConcurrencyLimit(1.5), RangeError)
})
