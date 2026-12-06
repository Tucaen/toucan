import { render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { AppHeader, type AppHeaderProps } from '../src/renderer/src/AppHeader'

/**
 * The unread chip pulses a few times and then rests: an animation that never ends keeps an
 * idle window rendering every frame. So the pulse is only worth anything if it plays again when
 * there is something new to see - that is, when the count rises. Restarting a finished CSS
 * animation means a new element, so what these tests pin is the chip's DOM identity.
 */

function props(unreadTotal: number): AppHeaderProps {
  return {
    status: { working: 0, stalled: 0 },
    unreadTotal,
    describeUnread: () => `${unreadTotal} unread`,
    saveFailed: false,
    notice: null,
    onDismissNotice: vi.fn(),
    recoveredFromBackup: false,
    onDismissRecovery: vi.fn(),
    usage: { providers: {}, refresh: vi.fn() },
    appUpdate: { snapshot: null, busy: false, announceError: false, check: vi.fn(), restart: vi.fn() },
    remoteState: null,
    activeProject: undefined,
    onOpenAdapterManagement: vi.fn(),
    onOpenOrchestrationSettings: vi.fn(),
    onOpenCommandGuardSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenRemoteAccess: vi.fn()
  }
}

const chip = (): HTMLElement => screen.getByText(/unread$/)

describe('the unread chip pulse', () => {
  test('a rising count replaces the chip, so its pulse plays again', () => {
    const { rerender } = render(<AppHeader {...props(2)} />)
    const first = chip()
    rerender(<AppHeader {...props(3)} />)
    expect(chip()).toHaveTextContent('3 unread')
    expect(chip()).not.toBe(first)
  })

  test('a falling or unchanged count keeps the resting chip as it is', () => {
    const { rerender } = render(<AppHeader {...props(3)} />)
    const first = chip()
    rerender(<AppHeader {...props(3)} />)
    expect(chip()).toBe(first)
    rerender(<AppHeader {...props(1)} />)
    expect(chip()).toHaveTextContent('1 unread')
    expect(chip()).toBe(first)
  })
})
