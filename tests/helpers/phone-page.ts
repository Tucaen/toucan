import { vi } from 'vitest'

/** The phone's page as its browser drives it: hidden, shown again, and holding sockets that can die silently. */

let hidden = false

export function installPageVisibility(): void {
  hidden = false
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
}

export function hidePage(): void {
  hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
}

export function showPage(): void {
  hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
}

export class PhoneSocket {
  static instances: PhoneSocket[] = []
  static readonly OPEN = 1
  /** Whether a socket answers pings, like a live connection to a current host. */
  static answering = true
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  sent: { type: string; id?: string; requestId?: string }[] = []

  constructor(
    readonly url: string,
    readonly protocols?: string[]
  ) {
    PhoneSocket.instances.push(this)
  }

  static reset(): void {
    PhoneSocket.instances = []
    PhoneSocket.answering = true
  }

  static to(path: string): PhoneSocket[] {
    return PhoneSocket.instances.filter((socket) => new URL(socket.url).pathname === path)
  }

  send(raw: string): void {
    const frame = JSON.parse(raw) as PhoneSocket['sent'][number]
    this.sent.push(frame)
    if (frame.type === 'ping' && PhoneSocket.answering) this.deliver({ type: 'pong', id: frame.id })
  }

  close(): void {
    this.readyState = 3
  }

  /** The handshake completes and the host sends `frame`, then the greeting that says it answers pings. */
  join(frame: object, greets = true): void {
    this.readyState = PhoneSocket.OPEN
    this.onopen?.()
    this.deliver(frame)
    if (greets) this.deliver({ type: 'pong' })
  }

  deliver(frame: object): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  drop(): void {
    this.readyState = 3
    this.onclose?.()
  }
}
