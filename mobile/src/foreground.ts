/**
 * The moments a phone comes back: the page is shown again, a frozen page resumes, or the browser
 * says the network returned. Whatever the page held before one of them is suspect - sockets and
 * pooled connections may have died without a word, and every timer stood still - so this is the one
 * signal everything that keeps itself current listens to instead of waiting for its next turn.
 *
 * `awayMs` is how long the page was hidden, 0 for a network that returned while it was being looked
 * at. Several browser events describe one return, so a listener must tolerate being called again.
 */
export function onReturn(listener: (awayMs: number) => void): () => void {
  let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null

  const returned = (): void => {
    // A network that comes back behind a hidden page is noticed when the page is shown.
    if (document.visibilityState === 'hidden') return
    const awayMs = hiddenAt === null ? 0 : Date.now() - hiddenAt
    hiddenAt = null
    listener(awayMs)
  }
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') hiddenAt ??= Date.now()
    else returned()
  }
  /** Fires on every load too; only a page taken out of the back/forward cache was ever away. */
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) returned()
  }

  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pageshow', onPageShow)
  window.addEventListener('online', returned)
  return () => {
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pageshow', onPageShow)
    window.removeEventListener('online', returned)
  }
}
