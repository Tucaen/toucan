import { useCallback, useEffect, useState } from 'react'
import type { SavedHost } from './hosts'
import { browserPushClient, type PushClient, type PushHostState } from './push-client'
import { pushUnavailableHint } from './push-support'

/**
 * "Tell me when Toucan needs me" (#2), per host: a permission, a question, a sign-in or an
 * orchestrator waiting on the reader. Off until the reader turns it on here - the browser's own
 * permission prompt can only be opened from a tap - and only ever about the host on screen, since
 * each paired PC holds its own subscription.
 *
 * Where the phone cannot have notifications at all, the card says why and what fixes it instead of
 * offering a switch that would fail. A host too old to send notifications gets no card.
 */
export default function NotificationsPanel({
  host,
  offline,
  onUnauthorized,
  client = browserPushClient
}: {
  host: SavedHost
  offline: boolean
  onUnauthorized(): void
  client?: PushClient
}): JSX.Element | null {
  const support = client.support()
  const [state, setState] = useState<PushHostState | 'unknown' | null>(null)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const { id, origin, token } = host

  useEffect(() => {
    if (support.kind !== 'supported') return
    let cancelled = false
    void client
      .state({ id, origin, token })
      .catch(() => ({ ok: false as const, kind: 'unreachable' as const, message: '' }))
      .then((result) => {
        if (cancelled) return
        // A host that does not answer the route (too old, or offline) is not one to offer this for.
        setState(result.ok ? result.value : 'unknown')
      })
    return () => {
      cancelled = true
    }
  }, [client, id, origin, token, support.kind])

  const toggle = useCallback(
    async (on: boolean): Promise<void> => {
      setPending(true)
      setProblem(null)
      const outcome = await (on ? client.enable({ id, origin, token }) : client.disable({ id, origin, token }))
      setPending(false)
      if (outcome.ok) {
        setState(on ? 'on' : 'off')
        return
      }
      if (outcome.unauthorized) onUnauthorized()
      else setProblem(outcome.message)
    },
    [client, id, origin, token, onUnauthorized]
  )

  if (support.kind !== 'supported') {
    return (
      <section className="notifications" data-state="unavailable" aria-label="Notifications">
        <p>{pushUnavailableHint(support.reason)}</p>
      </section>
    )
  }
  if (state === null || state === 'unknown') return null

  return (
    <section className="notifications" data-state={state} aria-label="Notifications">
      <p role="status">
        {state === 'on'
          ? `You get a notification when ${host.name} needs you.`
          : state === 'blocked'
            ? 'Notifications are blocked for the companion in this browser’s settings.'
            : `Get a notification when ${host.name} needs you.`}
      </p>
      {state !== 'blocked' && (
        <button type="button" disabled={pending || offline} onClick={() => void toggle(state !== 'on')}>
          {state === 'on' ? 'Turn off' : 'Turn on'}
        </button>
      )}
      {problem && <p role="alert">{problem}</p>}
    </section>
  )
}
