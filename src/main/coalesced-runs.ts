/**
 * At most one run per key at a time. A request while a run is in flight does not start a second
 * run beside it: it schedules exactly one follow-up, which starts once the current run has settled
 * and which every request arriving in the meantime shares. A request after that waits for the
 * follow-up the same way, so a key never has more than one run going and one queued.
 *
 * The follow-up exists instead of simply joining the in-flight run because that run may have read
 * its state before the request was made - after Toucan's own branch switch, say - and handing its
 * answer back would report the state the caller just changed.
 *
 * A key names one request: the queued follow-up runs the task of the first request that asked for
 * it, so two callers must only share a key when either task would answer both.
 */
export function createCoalescedRuns(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  /** Present while a run for the key is in flight; `startFollowUp` once one has been asked for. */
  const inFlight = new Map<string, { followUp?: Promise<unknown>; startFollowUp?: () => void }>()

  const begin = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const slot: { followUp?: Promise<unknown>; startFollowUp?: () => void } = {}
    inFlight.set(key, slot)
    // An async wrapper turns a task that throws synchronously into a rejection, so it still settles.
    const run = (async () => task())()
    const settle = (): void => {
      inFlight.delete(key)
      slot.startFollowUp?.()
    }
    run.then(settle, settle)
    return run
  }

  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const slot = inFlight.get(key)
    if (!slot) return begin(key, task)
    if (!slot.followUp) {
      slot.followUp = new Promise<T>((resolve, reject) => {
        slot.startFollowUp = () => void begin(key, task).then(resolve, reject)
      })
    }
    return slot.followUp as Promise<T>
  }
}
