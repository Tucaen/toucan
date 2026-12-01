import { useEffect, useRef, type RefObject } from 'react'

/** A read that took this many times longer than usual is a loaded machine: back off by as much. */
const SLOW_READ_FACTOR = 5
/** A hidden window or a node scrolled off the canvas still catches up, just six times less often. */
const BACKGROUND_FACTOR = 6
/** However slow and hidden, a poll is never further apart than this. */
const MAX_POLL_DELAY_MS = 120_000

/**
 * How long to wait after a read finished before starting the next. Never less than the base
 * interval; after a slow read at least five times what it took, so a machine already struggling
 * is not handed the next read the moment it finishes the last; and six times that for a poll
 * nobody can see right now.
 * @internal exported for tests
 */
export function nextPollDelay(timing: { baseMs: number; lastDurationMs: number; background: boolean }): number {
  const delay = Math.max(timing.baseMs, timing.lastDurationMs * SLOW_READ_FACTOR)
  return Math.min(MAX_POLL_DELAY_MS, timing.background ? delay * BACKGROUND_FACTOR : delay)
}

export interface AdaptivePollOptions<T> {
  read(): Promise<T>
  onResult?(value: T): void
  baseMs: number
  /** Whether nobody can see the result right now; asked each time the next read is scheduled. */
  isBackground?(): boolean
}

export interface AdaptivePoll {
  /** Reads now if the next read is already due in the foreground, else re-plans it on that basis. */
  wake(): void
  stop(): void
}

/**
 * Polls `read` at once and then again and again, each time only after the previous read has
 * finished - unlike `setInterval`, which starts the next run on the clock whether or not the last
 * one came back, and so stacks git processes on a machine too loaded to answer within the
 * interval. The wait between reads adapts through `nextPollDelay`. A read that fails is simply
 * tried again on the same schedule; `read` decides what a failure means to its caller.
 */
export function startAdaptivePoll<T>(options: AdaptivePollOptions<T>): AdaptivePoll {
  let stopped = false
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastDurationMs = 0
  let lastFinishedAt = 0

  const delay = (background: boolean): number => nextPollDelay({ baseMs: options.baseMs, lastDurationMs, background })

  const schedule = (ms: number): void => {
    clearTimeout(timer)
    timer = setTimeout(() => void run(), Math.max(0, ms))
  }

  const run = async (): Promise<void> => {
    timer = undefined
    running = true
    const startedAt = Date.now()
    try {
      const value = await options.read()
      if (!stopped) options.onResult?.(value)
    } catch {
      // Retried on the next tick like any other read.
    } finally {
      running = false
      lastFinishedAt = Date.now()
      lastDurationMs = lastFinishedAt - startedAt
    }
    if (!stopped) schedule(delay(options.isBackground?.() ?? false))
  }

  void run()
  return {
    wake() {
      if (stopped || running) return
      schedule(lastFinishedAt + delay(false) - Date.now())
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    }
  }
}

/**
 * Wakes `poll` whenever the window is shown again, so what slowed down while it was hidden is
 * current as soon as it can be seen. Returns the function that stops listening.
 */
export function wakeWhenWindowShown(poll: AdaptivePoll): () => void {
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') poll.wake()
  }
  document.addEventListener('visibilitychange', onVisibility)
  return () => document.removeEventListener('visibilitychange', onVisibility)
}

/**
 * `startAdaptivePoll` for a component: restarts whenever `read` changes (memoize it on what it
 * reads), hands each result to the latest `onResult`, and counts as background while the window is
 * hidden or - given a `target` - while that element is off screen. Coming back into view wakes the
 * poll, so what was slowed down in the background is current again as soon as it can be seen.
 * Where `IntersectionObserver` is missing (jsdom) the target counts as on screen. A change of
 * `refreshKey` restarts the poll with an immediate read, for a caller that knows the state has
 * probably just moved.
 */
export function useAdaptivePoll<T>(
  read: () => Promise<T>,
  options: {
    baseMs: number
    onResult?: (value: T) => void
    target?: RefObject<HTMLElement | null>
    refreshKey?: unknown
  }
): void {
  const { baseMs, target, refreshKey } = options
  const onResult = useRef(options.onResult)
  onResult.current = options.onResult

  useEffect(() => {
    let onScreen = true
    const poll = startAdaptivePoll({
      read,
      onResult: (value) => onResult.current?.(value),
      baseMs,
      isBackground: () => !onScreen || document.visibilityState === 'hidden'
    })
    const stopWaking = wakeWhenWindowShown(poll)
    const element = target?.current
    const observer =
      element && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            const visible = entries.some((entry) => entry.isIntersecting)
            if (visible && !onScreen) poll.wake()
            onScreen = visible
          })
        : undefined
    if (element) observer?.observe(element)
    return () => {
      poll.stop()
      stopWaking()
      observer?.disconnect()
    }
  }, [baseMs, read, target, refreshKey])
}
