import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useAdaptivePoll } from '../src/renderer/src/adaptive-poll'

let visibility: DocumentVisibilityState = 'visible'
vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)

afterEach(() => {
  visibility = 'visible'
  vi.useRealTimers()
})

const setVisibility = (next: DocumentVisibilityState): void => {
  visibility = next
  document.dispatchEvent(new Event('visibilitychange'))
}

test('a hidden window polls six times less often, and showing it again reads at once', async () => {
  vi.useFakeTimers()
  const read = vi.fn(async () => 'state')
  const { unmount } = renderHook(() => useAdaptivePoll(read, { baseMs: 1_000 }))
  await act(async () => {})
  expect(read).toHaveBeenCalledTimes(1)

  visibility = 'hidden'
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000)
  })
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  expect(read).toHaveBeenCalledTimes(2)

  await act(async () => {
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(read).toHaveBeenCalledTimes(3)
  unmount()
})

test('a changed refresh key reads at once instead of waiting out the interval', async () => {
  vi.useFakeTimers()
  const read = vi.fn(async () => 'state')
  const { rerender } = renderHook(({ key }) => useAdaptivePoll(read, { baseMs: 10_000, refreshKey: key }), {
    initialProps: { key: 1 }
  })
  await act(async () => {})
  expect(read).toHaveBeenCalledTimes(1)

  rerender({ key: 2 })
  await act(async () => {})
  expect(read).toHaveBeenCalledTimes(2)
})
