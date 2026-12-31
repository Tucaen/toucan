import { parseRemotePong, type RemotePing } from '../../src/shared/remote-live-socket'
import { onReturn } from './foreground'
import { newLocalId } from './local-id'

/**
 * One socket to a host that is kept alive for as long as its screen is: opened, watched, and
 * replaced the moment it stops being one. What the frames mean is the caller's.
 *
 * It exists because a dead connection looks exactly like a quiet one. A phone that slept, or that
 * moved between networks under a VPN, is left holding a socket that still reads as open: the browser
 * reports nothing until the operating system gives up, and shows the old state as live meanwhile. So
 * silence is questioned (`ping`, see `remote-live-socket.ts`) and an unanswered question replaces the
 * socket. Coming back to the app asks at once, and after a long absence does not ask at all - the
 * host has dropped such a socket by then, and a new one costs less than waiting to find out.
 *
 * Every wait is bounded, and a slow link is given more time after each one that ran out, so a
 * connection that is merely slow is not replaced forever.
 */
export interface LiveSocketOptions {
  open(): WebSocket
  /** A frame that is not liveness traffic. */
  onFrame(data: unknown): void
  /** The socket is being asked whether it is still there; what is on screen may be old. */
  onChecking(): void
  /** It answered: everything sent before the question has arrived, so what is on screen is current. */
  onConfirmed(): void
  /** The socket is gone - closed, silent or given up on - and a new one is on its way. */
  onLost(): void
  /** Any sign of life, for whoever tracks whether the host is reachable. */
  onHeard?(): void
  /**
   * Whether something sent still waits for its verdict. Such a socket is always asked before it is
   * replaced: if it is alive the verdict is coming, and giving it up would report a delivered message
   * as unconfirmed.
   */
  awaitingVerdict?(): boolean
}

export interface LiveSocket {
  /** True only if the frame actually went out; a closed or throwing socket is a failed send. */
  send(frame: object): boolean
  close(): void
}

/**
 * How long a visible page lets a socket stay silent before asking it.
 * @internal exported for tests
 */
export const LIVE_SOCKET_QUIET_MS = 5_000
/**
 * How long an answer may take when nothing suggested trouble.
 * @internal exported for tests
 */
export const LIVE_SOCKET_ANSWER_MS = 4_000
/**
 * How long it may take right after a return, when a dead socket is likely and someone is waiting.
 * @internal exported for tests
 */
export const LIVE_SOCKET_RETURN_ANSWER_MS = 2_000
/**
 * Hidden for longer than this, a socket is replaced unasked: the host reaps silent ones after 30 s.
 * @internal exported for tests
 */
export const LIVE_SOCKET_AWAY_MS = 30_000
/** How long a joined socket may take to deliver its first frame. */
const FIRST_FRAME_MS = 15_000
/** An attempt this young was started by the same return (several events describe one). */
const FRESH_ATTEMPT_MS = 1_000

/**
 * How long one attempt may take to connect; longer after each failure, for links that need it.
 * @internal exported for tests
 */
export function connectDeadlineMs(attempt: number): number {
  return Math.min(6_000 + 2_000 * Math.max(attempt, 0), 15_000)
}

/**
 * Rejoin pacing: quick first retries for the blips (a locked phone, a switched network), bounded
 * so a host that is genuinely down is probed every few seconds rather than hammered or abandoned.
 * @internal exported for tests
 */
export function reconnectDelayMs(attempt: number): number {
  const bounded = Math.min(Math.max(attempt, 0), 4)
  return Math.min(500 * 2 ** bounded, 8_000)
}

export function openLiveSocket(options: LiveSocketOptions): LiveSocket {
  let disposed = false
  let socket: WebSocket | null = null
  let opened = false
  let spoke = false
  let startedAt = 0
  let attempt = 0
  let answersPings = false
  /** The ping still unanswered, and whether anything else arrived since it was asked. */
  let asked: { id: string; heardSince: boolean } | null = null
  /** Doubles with every question that ran out, so a slow link stops being mistaken for a dead one. */
  let patience = 1
  let retry: number | undefined
  let deadline: number | undefined
  let quiet: number | undefined

  const clearTimers = (): void => {
    window.clearTimeout(retry)
    window.clearTimeout(deadline)
    window.clearTimeout(quiet)
  }

  /** Lets go of the current socket without hearing from it again; its close is nobody's news. */
  const abandon = (): void => {
    const previous = socket
    socket = null
    opened = false
    asked = null
    clearTimers()
    if (!previous) return
    previous.onopen = null
    previous.onmessage = null
    previous.onclose = null
    previous.close()
  }

  const replace = (): void => {
    abandon()
    options.onLost()
    if (!disposed) connect()
  }

  const closed = (): void => {
    abandon()
    options.onLost()
    if (disposed) return
    retry = window.setTimeout(connect, reconnectDelayMs(attempt))
    attempt += 1
  }

  const gaveUp = (): void => {
    attempt += 1
    replace()
  }

  const write = (frame: object): boolean => {
    if (!socket || !opened || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const ask = (answerMs: number): void => {
    const ping: RemotePing = { type: 'ping', id: newLocalId() }
    window.clearTimeout(quiet)
    asked = { id: ping.id, heardSince: false }
    awaitAnswer(answerMs)
    if (!write(ping)) gaveUp()
  }

  const awaitAnswer = (answerMs: number): void => {
    window.clearTimeout(deadline)
    deadline = window.setTimeout(() => {
      // Something came through meanwhile: the link is busy catching up, not dead.
      if (asked?.heardSince) {
        asked.heardSince = false
        awaitAnswer(answerMs)
        return
      }
      patience = Math.min(patience * 2, 4)
      gaveUp()
    }, answerMs * patience)
  }

  const listenForSilence = (): void => {
    window.clearTimeout(quiet)
    if (!answersPings || asked) return
    quiet = window.setTimeout(() => {
      // Nobody is looking; the return asks.
      if (document.visibilityState === 'hidden') listenForSilence()
      else ask(LIVE_SOCKET_ANSWER_MS)
    }, LIVE_SOCKET_QUIET_MS)
  }

  const heard = (data: unknown): void => {
    const pong = parseRemotePong(data)
    if (pong) {
      answersPings = true
      if (asked && pong.id === asked.id) {
        asked = null
        patience = 1
        window.clearTimeout(deadline)
        options.onConfirmed()
      }
    } else {
      if (asked) asked.heardSince = true
      else window.clearTimeout(deadline)
      spoke = true
      options.onFrame(data)
    }
    options.onHeard?.()
    listenForSilence()
  }

  const connect = (): void => {
    abandon()
    startedAt = Date.now()
    spoke = false
    answersPings = false
    let next: WebSocket
    try {
      next = options.open()
    } catch {
      // A browser refuses some addresses outright (`ws:` from an HTTPS page) by throwing.
      closed()
      return
    }
    socket = next
    deadline = window.setTimeout(gaveUp, connectDeadlineMs(attempt))
    next.onopen = () => {
      opened = true
      attempt = 0
      window.clearTimeout(deadline)
      deadline = window.setTimeout(gaveUp, FIRST_FRAME_MS)
    }
    next.onmessage = (event) => heard(event.data)
    next.onclose = closed
  }

  const stopWatchingReturns = onReturn((awayMs) => {
    if (socket && !(opened && spoke)) {
      if (Date.now() - startedAt < FRESH_ATTEMPT_MS) return
      attempt = 0
      replace()
      return
    }
    attempt = 0
    if (!socket) {
      connect()
      return
    }
    const longGone = awayMs >= LIVE_SOCKET_AWAY_MS && !options.awaitingVerdict?.()
    if (!answersPings || longGone) {
      replace()
      return
    }
    options.onChecking()
    ask(LIVE_SOCKET_RETURN_ANSWER_MS)
  })

  connect()
  return {
    send: write,
    close: () => {
      disposed = true
      stopWatchingReturns()
      abandon()
    }
  }
}
