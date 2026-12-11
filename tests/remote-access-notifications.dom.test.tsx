import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { RemoteAccessDialog } from '../src/renderer/src/RemoteAccessDialog'
import type { RemoteAccessState } from '../src/shared/remote-access'

/**
 * The desktop's part in phone notifications (#2): it shows how many phones turned them on and can
 * send a test or turn them off, but never turns them on - only the phone's browser can ask.
 */
function state(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    settings: { enabled: true, port: 7391 },
    listening: true,
    token: 'pairing-token-value',
    tokenUpdatedAt: 1_000,
    addresses: [],
    ...overrides
  }
}

function renderDialog(remote: RemoteAccessState, sendTest = vi.fn(async () => ({ sent: 1, failed: 0 }))) {
  const clear = vi.fn()
  render(
    <RemoteAccessDialog
      state={remote}
      busy={false}
      onApply={() => undefined}
      onRegenerate={() => undefined}
      onCopyToken={() => undefined}
      onSendTestNotification={sendTest}
      onClearNotifications={clear}
      onClose={() => undefined}
    />
  )
  return { sendTest, clear }
}

describe('remote access dialog: phone notifications', () => {
  test('says nothing about notifications on a host that cannot send them', () => {
    renderDialog(state())
    expect(screen.queryByText('Phone notifications')).toBeNull()
  })

  test('with no phone subscribed, explains where they are turned on and offers no test', () => {
    renderDialog(state({ pushDevices: 0 }))
    expect(screen.getByText(/Turn them on in the companion on your phone/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Send test notification/ })).toBeNull()
  })

  test('sends a test notification and reports how many phones it reached', async () => {
    const { sendTest, clear } = renderDialog(state({ pushDevices: 2 }))
    expect(screen.getByText(/2 phones are told when Toucan needs you/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Send test notification/ }))
    expect(sendTest).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Sent to 1 phone.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn off for all phones' }))
    expect(clear).toHaveBeenCalledTimes(1)
  })
})
