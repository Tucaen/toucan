import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { createKeyedSerialQueue, createSerialQueue } from '../src/main/serial-queue'

test('tasks run one at a time in submission order', async () => {
  const enqueue = createSerialQueue()
  const order: string[] = []
  let releaseFirst!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const first = enqueue(async () => {
    order.push('first started')
    await gate
    order.push('first finished')
  })
  const second = enqueue(async () => {
    order.push('second started')
  })

  releaseFirst()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first started', 'first finished', 'second started'])
})

test('a failed task rejects its caller without blocking or poisoning later tasks', async () => {
  const enqueue = createSerialQueue()

  await assert.rejects(
    enqueue(() => Promise.reject(new Error('disk full'))),
    /disk full/
  )
  assert.equal(await enqueue(async () => 'still running'), 'still running')
})

test('returns each task its own result', async () => {
  const enqueue = createSerialQueue()
  const [a, b] = await Promise.all([enqueue(async () => 1), enqueue(async () => 2)])
  assert.equal(a, 1)
  assert.equal(b, 2)
})

test('a keyed queue serializes each key on its own and lets different keys run side by side', async () => {
  const enqueue = createKeyedSerialQueue()
  const running = new Map<string, number>()
  let peakPerKey = 0
  let peakOverall = 0
  const task = (key: string) => async (): Promise<string> => {
    running.set(key, (running.get(key) ?? 0) + 1)
    peakPerKey = Math.max(peakPerKey, running.get(key) ?? 0)
    peakOverall = Math.max(
      peakOverall,
      [...running.values()].reduce((sum, count) => sum + count, 0)
    )
    await new Promise((resolve) => setImmediate(resolve))
    running.set(key, (running.get(key) ?? 1) - 1)
    return key
  }

  const results = await Promise.all([
    enqueue('a', task('a')),
    enqueue('a', task('a')),
    enqueue('b', task('b')),
    enqueue('a', task('a'))
  ])
  assert.deepEqual(results, ['a', 'a', 'b', 'a'])
  assert.equal(peakPerKey, 1)
  assert.equal(peakOverall, 2)

  await assert.rejects(
    enqueue('a', async () => {
      throw new Error('boom')
    }),
    /boom/
  )
  assert.equal(await enqueue('a', async () => 'after a failure'), 'after a failure')
})
