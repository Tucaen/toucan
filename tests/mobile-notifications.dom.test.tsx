import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import NotificationsPanel from '../mobile/src/NotificationsPanel'
import type { PushClient } from '../mobile/src/push-client'
import type { SavedHost } from '../mobile/src/hosts'

/** The phone's notification switch (#2), driven through a fake push client. */
const host = { id: 'h1', name: 'Work PC', origin: 'https://work.ts.net', token: 'token' } as SavedHost

function client(overrides: Partial<PushClient> = {}): PushClient {
  return {
    support: () => ({ kind: 'supported' }),
    state: vi.fn(async () => ({ ok: true as const, value: 'off' as const })),
    enable: vi.fn(async () => ({ ok: true as const })),
    disable: vi.fn(async () => ({ ok: true as const })),
    ...overrides
  }
}

describe('notifications panel', () => {
  test('explains what fixes a phone that cannot have notifications', () => {
    render(
      <NotificationsPanel
        host={host}
        offline={false}
        onUnauthorized={() => undefined}
        client={client({ support: () => ({ kind: 'unavailable', reason: 'insecure-context' }) })}
      />
    )
    expect(screen.getByText(/open the companion through tailscale serve/)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  test('is off until turned on, and turns off again', async () => {
    const push = client()
    render(<NotificationsPanel host={host} offline={false} onUnauthorized={() => undefined} client={push} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(push.enable).toHaveBeenCalledWith({ id: 'h1', origin: 'https://work.ts.net', token: 'token' })
    expect(await screen.findByText('You get a notification when Work PC needs you.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeTruthy()
    expect(push.disable).toHaveBeenCalledTimes(1)
  })

  test('shows why turning on failed, and hands a revoked token to re-pairing', async () => {
    const unauthorized = vi.fn()
    const push = client({
      enable: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, message: 'Notifications are blocked.' })
        .mockResolvedValueOnce({ ok: false, unauthorized: true, message: 'x' })
    })
    render(<NotificationsPanel host={host} offline={false} onUnauthorized={unauthorized} client={push} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText('Notifications are blocked.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
    await vi.waitFor(() => expect(unauthorized).toHaveBeenCalledTimes(1))
  })

  test('a host that does not send notifications gets no card', async () => {
    const push = client({
      state: vi.fn(async () => ({ ok: false as const, kind: 'unreachable' as const, message: '404' }))
    })
    const { container } = render(
      <NotificationsPanel host={host} offline={false} onUnauthorized={() => undefined} client={push} />
    )
    await vi.waitFor(() => expect(push.state).toHaveBeenCalled())
    expect(container.querySelector('.notifications')).toBeNull()
  })
})
