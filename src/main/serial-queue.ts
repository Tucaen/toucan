/**
 * Serializes async tasks: each starts only after the previous one settled, callers get their own
 * task's result, and a failed task rejects its caller without blocking or poisoning later tasks.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task)
    queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

/**
 * `createSerialQueue` per key: tasks under one key run one at a time in submission order, tasks
 * under different keys do not wait for each other. A key that has gone idle is forgotten, so a
 * long-lived queue keyed by checkout path does not keep every path it has ever seen.
 */
export function createKeyedSerialQueue(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>()
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}
