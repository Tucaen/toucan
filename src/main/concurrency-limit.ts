/**
 * Runs at most `max` tasks at once; the rest wait in arrival order and start as slots free up.
 * Callers get their own task's result, and a failed task rejects its caller without keeping its
 * slot. Unlike `createSerialQueue`, which exists to order work, this exists to bound it: the tasks
 * are independent and may finish in any order.
 */
export function createConcurrencyLimit(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(max) || max < 1)
    throw new RangeError(`A concurrency limit needs a whole number >= 1, not ${max}`)
  let active = 0
  const waiting: (() => void)[] = []

  const acquire = (): Promise<void> | undefined => {
    if (active < max) {
      active += 1
      return undefined
    }
    return new Promise<void>((resolve) => waiting.push(resolve))
  }
  // A freed slot passes straight to the oldest waiter, so `active` only drops when nobody waits.
  const release = (): void => {
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }

  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire()
    try {
      return await task()
    } finally {
      release()
    }
  }
}
