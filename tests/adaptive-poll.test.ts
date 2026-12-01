import { strict as assert } from 'node:assert'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { nextPollDelay, startAdaptivePoll } from '../src/renderer/src/adaptive-poll'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A read that takes exactly as long as the test says, counting how many of its runs overlap. */
function timedRead(durationMs: () => number) {
  let active = 0
  let peak = 0
  let calls = 0
  const read = async (): Promise<number> => {
    calls += 1
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, durationMs()))
    active -= 1
    return calls
  }
  return { read, calls: () => calls, peak: () => peak }
}

test('the next poll waits the base interval after a quick read, longer after a slow one', () => {
  assert.equal(nextPollDelay({ baseMs: 10_000, lastDurationMs: 300, background: false }), 10_000)
  // A read that took 7.7 s is backed off to five times that before the next one starts.
  assert.equal(nextPollDelay({ baseMs: 10_000, lastDurationMs: 7_700, background: false }), 38_500)
  assert.equal(nextPollDelay({ baseMs: 10_000, lastDurationMs: 300, background: true }), 60_000)
  assert.equal(nextPollDelay({ baseMs: 10_000, lastDurationMs: 60_000, background: true }), 120_000, 'capped')
})

test('a new poll never starts before the previous read has finished', async () => {
  // Each read takes longer than the base interval, which used to stack runs under setInterval.
  const reads = timedRead(() => 15_000)
  const poll = startAdaptivePoll({ read: reads.read, baseMs: 10_000 })

  await vi.advanceTimersByTimeAsync(120_000)
  poll.stop()
  assert.equal(reads.peak(), 1)
  // 15 s per read and 75 s of back-off after each: one read started at 0 s and one at 90 s.
  assert.equal(reads.calls(), 2)
})

test('results reach the caller, and nothing does once the poll is stopped', async () => {
  const seen: number[] = []
  const reads = timedRead(() => 100)
  const poll = startAdaptivePoll({ read: reads.read, onResult: (value) => seen.push(value), baseMs: 1_000 })

  await vi.advanceTimersByTimeAsync(100)
  assert.deepEqual(seen, [1])
  await vi.advanceTimersByTimeAsync(1_000)
  poll.stop()
  await vi.advanceTimersByTimeAsync(10_000)
  assert.deepEqual(seen, [1], 'the read in flight when stopped is dropped, and no further read starts')
  assert.equal(reads.calls(), 2)
})

test('a background poll slows down, and waking it reads at once when it is due', async () => {
  let background = true
  const reads = timedRead(() => 10)
  const poll = startAdaptivePoll({ read: reads.read, baseMs: 1_000, isBackground: () => background })

  await vi.advanceTimersByTimeAsync(5_000)
  assert.equal(reads.calls(), 1, 'hidden: the next read is six base intervals away')

  background = false
  poll.wake()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(reads.calls(), 2, 'back in view after more than the base interval: read now')

  await vi.advanceTimersByTimeAsync(20)
  poll.wake()
  await vi.advanceTimersByTimeAsync(500)
  assert.equal(reads.calls(), 2, 'a wake right after a read waits out the rest of the base interval')
  await vi.advanceTimersByTimeAsync(600)
  assert.equal(reads.calls(), 3)
  poll.stop()
})

test('a read that fails is retried on the normal schedule', async () => {
  let attempts = 0
  const poll = startAdaptivePoll({
    read: async () => {
      attempts += 1
      throw new Error('bridge gone')
    },
    baseMs: 1_000
  })
  await vi.advanceTimersByTimeAsync(2_500)
  poll.stop()
  assert.equal(attempts, 3)
})
