import { cacheableAsShell, CLIENT_CACHE, IMMUTABLE_ASSET_PREFIX, PRECACHED_SHELL } from './service-worker-policy'

/**
 * The two caching strategies the worker carries out, with the runtime handed in.
 *
 * They live here rather than in `sw.ts` for one reason: `sw.ts` registers its listeners against
 * the worker's own `self` the moment it is imported, so nothing inside it can be reached from a
 * test. Taking `caches` and `fetch` as an argument makes the strategies ordinary functions, and
 * leaves `sw.ts` as what its docblock already claims it is - plumbing that carries verdicts out.
 *
 * Which requests reach either of these is `service-worker-policy.ts`; neither decides that here.
 */
export interface ServiceWorkerRuntime {
  caches: CacheStorage
  fetch(request: Request): Promise<Response>
}

/**
 * Network first for a page load, because the desktop is the authority on everything the page then
 * asks for and a cached shell is only ever a way to open the app at all.
 *
 * First, not only: a phone that just woke often opens the app before its network or its tunnel is back,
 * and a request sent then does not fail, it hangs. So past `SHELL_DEADLINE_MS` the cached shell opens
 * instead; the page says for itself that it is still connecting. The late reply is then dropped rather
 * than cached: no page loads the bundle it names, so the next offline open would find a shell without one.
 *
 * The reply is cached only when it *is* a shell: a navigation to `/sw.js` or `/icon-192.png` is
 * still a navigation, and caching one under the shell's key is how the next offline open would
 * serve a PNG in place of the app. See `cacheableAsShell`.
 */
export async function shellFirst(runtime: ServiceWorkerRuntime, request: Request): Promise<Response> {
  let openedCached = false
  const network = (async () => {
    const response = await runtime.fetch(request)
    if (!openedCached && cacheableAsShell(response)) {
      const cache = await runtime.caches.open(CLIENT_CACHE)
      await cache.put(PRECACHED_SHELL, response.clone())
    }
    return response
  })()
  try {
    const first = await Promise.race([network, deadline(SHELL_DEADLINE_MS)])
    if (first) return first
    const cached = await openableShell(runtime)
    if (!cached) return await network
    openedCached = true
    // Nobody waits for it any more, so its failure is nobody's news.
    network.catch(() => undefined)
    return cached
  } catch (error) {
    const cached = await runtime.caches.match(PRECACHED_SHELL)
    if (cached) return cached
    throw error
  }
}

/** @internal exported for tests */
export const SHELL_DEADLINE_MS = 2_500

function deadline(ms: number): Promise<null> {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms))
}

/**
 * The cached shell, if everything it loads is cached with it. The network is slow here rather than
 * gone, so a shell whose bundle would have to come over it is no faster than waiting for the real one.
 */
async function openableShell(runtime: ServiceWorkerRuntime): Promise<Response | undefined> {
  const cached = await runtime.caches.match(PRECACHED_SHELL)
  if (!cached) return undefined
  const assets = (await cached.clone().text()).match(new RegExp(`${IMMUTABLE_ASSET_PREFIX}[^"'\\s>]+`, 'g')) ?? []
  const held = await Promise.all(assets.map((asset) => runtime.caches.match(asset)))
  return held.every(Boolean) ? cached : undefined
}

/** Cache first, sound only for content-addressed URLs: a changed asset is a different request. */
export async function cacheFirst(runtime: ServiceWorkerRuntime, request: Request): Promise<Response> {
  const cache = await runtime.caches.open(CLIENT_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await runtime.fetch(request)
  if (response.ok) await cache.put(request, response.clone())
  return response
}
