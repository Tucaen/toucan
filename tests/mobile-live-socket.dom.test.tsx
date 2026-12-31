import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  connectDeadlineMs,
  LIVE_SOCKET_ANSWER_MS,
  LIVE_SOCKET_AWAY_MS,
  LIVE_SOCKET_QUIET_MS,
  LIVE_SOCKET_RETURN_ANSWER_MS,
  openLiveSocket,
  type LiveSocket
} from '../mobile/src/live-socket'
import { hidePage, installPageVisibility, PhoneSocket, showPage } from './helpers/phone-page'

/**
 * Noticing a dead connection. None of these sockets ever reports a close: that is what a phone holds
 * after it slept or changed network, and waiting for the browser to say so was the reported minute.
 */

const FRAME = { type: 'workspace' }
let live: LiveSocket
let verdictPending = false
const seen = { frames: 0, checking: vi.fn(), confirmed: vi.fn(), lost: vi.fn() }

const sockets = (): PhoneSocket[] => PhoneSocket.instances
const wait = (ms: number): void => void vi.advanceTimersByTime(ms)

beforeEach(() => {
  vi.useFakeTimers()
  installPageVisibility()
  PhoneSocket.reset()
  verdictPending = false
  seen.frames = 0
  for (const spy of [seen.checking, seen.confirmed, seen.lost]) spy.mockReset()
  vi.stubGlobal('WebSocket', PhoneSocket)
  live = openLiveSocket({
    open: () => new WebSocket('ws://work-pc:1789/api/workspace'),
    onFrame: () => (seen.frames += 1),
    onChecking: seen.checking,
    onConfirmed: seen.confirmed,
    onLost: seen.lost,
    awaitingVerdict: () => verdictPending
  })
})

afterEach(() => {
  live.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('while the phone is being looked at', () => {
  test('a silent socket is asked, and one that answers is kept', () => {
    sockets()[0]!.join(FRAME)
    wait(10 * LIVE_SOCKET_QUIET_MS)
    assert.equal(sockets().length, 1)
    expect(seen.lost).not.toHaveBeenCalled()
    expect(seen.checking).not.toHaveBeenCalled()
  })

  test('one that does not answer is replaced within seconds, with no backoff on top', () => {
    sockets()[0]!.join(FRAME)
    PhoneSocket.answering = false
    wait(LIVE_SOCKET_QUIET_MS + LIVE_SOCKET_ANSWER_MS)
    expect(seen.lost).toHaveBeenCalledTimes(1)
    assert.equal(sockets().length, 2)
  })

  test('a link still delivering frames is catching up, not dead', () => {
    sockets()[0]!.join(FRAME)
    PhoneSocket.answering = false
    wait(LIVE_SOCKET_QUIET_MS + 1)
    sockets()[0]!.deliver(FRAME)
    wait(LIVE_SOCKET_ANSWER_MS)
    assert.equal(sockets().length, 1)
  })

  test('a host too old to answer is never taken for a dead one', () => {
    sockets()[0]!.join(FRAME, false)
    PhoneSocket.answering = false
    wait(10 * 60_000)
    assert.equal(sockets().length, 1)
    assert.deepEqual(sockets()[0]!.sent, [])
  })

  test('a first frame that needs longer than the wait gets longer on the next attempt', () => {
    const open = (): void => {
      sockets().at(-1)!.readyState = PhoneSocket.OPEN
      sockets().at(-1)!.onopen?.()
    }
    open()
    wait(15_000)
    assert.equal(sockets().length, 2)
    open()
    wait(29_999)
    assert.equal(sockets().length, 2)
    sockets()[1]!.deliver(FRAME)
    wait(60_000)
    assert.equal(sockets().length, 2)
  })

  test('a connection attempt that hangs is given up on, with more time for the next', () => {
    wait(connectDeadlineMs(0))
    assert.equal(sockets().length, 2)
    wait(connectDeadlineMs(1) - 1)
    assert.equal(sockets().length, 2)
    wait(1)
    assert.equal(sockets().length, 3)
  })
})

describe('coming back to the app', () => {
  test('after a long absence the socket is replaced at once', () => {
    sockets()[0]!.join(FRAME)
    hidePage()
    wait(LIVE_SOCKET_AWAY_MS)
    showPage()
    expect(seen.lost).toHaveBeenCalledTimes(1)
    assert.equal(sockets().length, 2)
  })

  test('after a short one it is asked, and what is shown is confirmed by the answer', () => {
    sockets()[0]!.join(FRAME)
    hidePage()
    wait(2_000)
    showPage()
    expect(seen.checking).toHaveBeenCalledTimes(1)
    expect(seen.confirmed).toHaveBeenCalledTimes(1)
    assert.equal(sockets().length, 1)
  })

  test('without an answer it is replaced after the short deadline', () => {
    sockets()[0]!.join(FRAME)
    hidePage()
    PhoneSocket.answering = false
    showPage()
    wait(LIVE_SOCKET_RETURN_ANSWER_MS - 1)
    assert.equal(sockets().length, 1)
    wait(1)
    assert.equal(sockets().length, 2)
  })

  test('a socket that still owes a verdict is asked before it is given up, however long the absence', () => {
    sockets()[0]!.join(FRAME)
    verdictPending = true
    hidePage()
    wait(LIVE_SOCKET_AWAY_MS)
    showPage()
    expect(seen.lost).not.toHaveBeenCalled()
    expect(seen.confirmed).toHaveBeenCalledTimes(1)
  })

  test('an older host that owes a verdict keeps its socket, since it cannot be asked', () => {
    sockets()[0]!.join(FRAME, false)
    verdictPending = true
    hidePage()
    wait(1_000)
    showPage()
    expect(seen.lost).not.toHaveBeenCalled()
    verdictPending = false
    hidePage()
    showPage()
    assert.equal(sockets().length, 2)
  })

  test('a backoff earned while away is not waited out', () => {
    for (let index = 0; index < 5; index += 1) {
      sockets().at(-1)!.drop()
      if (index < 4) wait(8_000)
    }
    const before = sockets().length
    hidePage()
    showPage()
    assert.equal(sockets().length, before + 1)
  })

  test('a returning network counts as a return', () => {
    sockets()[0]!.join(FRAME)
    window.dispatchEvent(new Event('online'))
    expect(seen.checking).toHaveBeenCalledTimes(1)
  })

  test('an attempt this same return started is left alone by its other events', () => {
    sockets()[0]!.join(FRAME)
    hidePage()
    wait(LIVE_SOCKET_AWAY_MS)
    showPage()
    window.dispatchEvent(new Event('online'))
    assert.equal(sockets().length, 2)
  })
})
