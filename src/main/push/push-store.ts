import type { RemotePushSubscription } from '../../shared/remote-push'
import { isNeedsHumanHostId } from '../../shared/needs-human'
import { createDurableJsonStoreSync } from '../durable-json-store'
import { PLAINTEXT_TOKEN_VAULT, type TokenVault } from '../remote/token-vault'
import { generateVapidKeys, isVapidKeys, type VapidKeys } from './web-push-crypto'

/**
 * The durable half of phone notifications: this install's VAPID keypair and the subscriptions paired
 * phones registered. Its own file beside `remote-access.json`, for the reason that one is not in the
 * workspace snapshot - it holds a secret, and the host needs it before any window exists.
 *
 * The VAPID private key is sealed with the same vault as the pairing token. It is less sensitive -
 * whoever holds it can only send to the push endpoints stored next to it, which are themselves
 * capability URLs - but it is still a signing key, and it costs nothing to keep it out of backups.
 * A sealed key that will not open (record moved to another machine, keyring reset) is replaced by a
 * new keypair, and the subscriptions go with it: each was minted against the old public key, so
 * every push service would refuse a message signed by the new one.
 */
export interface StoredPushSubscription extends RemotePushSubscription {
  /** The phone's own id for this host, for the notification link; absent when it sent none. */
  hostId?: string
  createdAt: number
}

export interface PushStore {
  vapidKeys(): VapidKeys
  subscriptions(): readonly StoredPushSubscription[]
  /** Adds or refreshes (same endpoint) one subscription. */
  subscribe(subscription: RemotePushSubscription, hostId?: string): void
  /** True when the endpoint was subscribed. */
  unsubscribe(endpoint: string): boolean
  /** Forgets every subscription, keeping the keypair. */
  clear(): void
}

export interface PushStoreOptions {
  path: string
  vault?: TokenVault
  now?: () => number
  generateKeys?: () => VapidKeys
  log?: (message: string) => void
}

/** More phones than anyone pairs; past it the oldest subscription makes room. */
const SUBSCRIPTION_LIMIT = 20

interface StoredRecord {
  version: 1
  publicKey: string
  /** Present only where the vault cannot seal. */
  privateKey?: string
  privateKeySealed?: string
  subscriptions: StoredPushSubscription[]
}

function isStoredSubscription(value: unknown): value is StoredPushSubscription {
  if (!value || typeof value !== 'object') return false
  const subscription = value as Partial<StoredPushSubscription>
  return (
    typeof subscription.endpoint === 'string' &&
    typeof subscription.keys?.p256dh === 'string' &&
    typeof subscription.keys.auth === 'string' &&
    typeof subscription.createdAt === 'number' &&
    (subscription.hostId === undefined || isNeedsHumanHostId(subscription.hostId))
  )
}

export function createPushStore(options: PushStoreOptions): PushStore {
  const vault = options.vault ?? PLAINTEXT_TOKEN_VAULT
  const now = options.now ?? Date.now
  const generateKeys = options.generateKeys ?? generateVapidKeys

  interface State {
    keys: VapidKeys
    subscriptions: StoredPushSubscription[]
  }

  /** Set whenever the file on disk is not already the record in its final, sealed shape. */
  let rewrite = false
  const fresh = (): StoredRecord => {
    rewrite = true
    const keys = generateKeys()
    return { version: 1, publicKey: keys.publicKey, privateKey: keys.privateKey, subscriptions: [] }
  }

  /** Reads the file into the *plain* shape: `privateKeySealed` never survives a parse. */
  const parse = (value: unknown): StoredRecord | null => {
    if (!value || typeof value !== 'object' || (value as StoredRecord).version !== 1) return null
    const stored = value as StoredRecord
    const privateKey =
      typeof stored.privateKeySealed === 'string' ? vault.open(stored.privateKeySealed) : stored.privateKey
    if (!isVapidKeys({ publicKey: stored.publicKey, privateKey })) {
      options.log?.('the stored push key could not be opened on this PC; phones must turn notifications on again')
      return fresh()
    }
    const subscriptions = Array.isArray(stored.subscriptions) ? stored.subscriptions.filter(isStoredSubscription) : []
    // A key written in the clear by a host that had no keyring then is sealed once it has one.
    if (typeof stored.privateKeySealed !== 'string') rewrite = true
    return { version: 1, publicKey: stored.publicKey, privateKey: privateKey as string, subscriptions }
  }

  const toStored = (state: State): StoredRecord => {
    const sealed = vault.seal(state.keys.privateKey)
    return {
      version: 1,
      publicKey: state.keys.publicKey,
      ...(sealed === null ? { privateKey: state.keys.privateKey } : { privateKeySealed: sealed }),
      subscriptions: state.subscriptions
    }
  }

  const store = createDurableJsonStoreSync<StoredRecord>({
    path: options.path,
    parse,
    fallback: fresh,
    log: options.log
  })
  /**
   * Read on first use rather than at construction, so an install that never turns notifications on
   * never generates a key or writes a file.
   */
  let loaded: State | null = null
  const current = (): State => {
    if (loaded) return loaded
    const initial = store.read()
    const keys = { publicKey: initial.publicKey, privateKey: initial.privateKey ?? '' }
    loaded = isVapidKeys(keys)
      ? { keys, subscriptions: initial.subscriptions }
      : { keys: generateKeys(), subscriptions: [] }
    if (rewrite || !isVapidKeys(keys)) store.save(toStored(loaded))
    return loaded
  }
  const persist = (next: State): void => {
    loaded = next
    store.save(toStored(next))
  }

  return {
    vapidKeys: () => current().keys,
    subscriptions: () => current().subscriptions,
    subscribe(subscription, hostId): void {
      const state = current()
      const others = state.subscriptions.filter((entry) => entry.endpoint !== subscription.endpoint)
      const entry: StoredPushSubscription = {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
        ...(hostId === undefined ? {} : { hostId }),
        createdAt: now()
      }
      persist({ ...state, subscriptions: [...others, entry].slice(-SUBSCRIPTION_LIMIT) })
    },
    unsubscribe(endpoint): boolean {
      const state = current()
      const remaining = state.subscriptions.filter((entry) => entry.endpoint !== endpoint)
      if (remaining.length === state.subscriptions.length) return false
      persist({ ...state, subscriptions: remaining })
      return true
    },
    clear(): void {
      const state = current()
      if (state.subscriptions.length > 0) persist({ ...state, subscriptions: [] })
    }
  }
}
