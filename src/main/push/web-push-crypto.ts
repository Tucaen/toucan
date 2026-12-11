import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign
} from 'node:crypto'

/**
 * The two halves of Web Push a sender has to get exactly right, written against `node:crypto`
 * rather than pulled in as a package: RFC 8291 message encryption (`aes128gcm`, RFC 8188) and RFC
 * 8292 VAPID, the signed claim that tells a push service which application server is sending.
 *
 * Both are small and both are pinned by published vectors - the encryption reproduces RFC 8291's
 * example byte for byte (`tests/web-push-crypto.test.ts`) - so owning them costs less than a
 * dependency whose transitive tree would ship inside the app and talk to the network on its behalf.
 *
 * Nothing here does I/O. Sending, timeouts and what a push service's answer means are
 * `web-push-sender.ts`.
 */

/** A subscription's two keys, base64url as `PushSubscription.toJSON()` hands them over. */
export interface WebPushSubscriptionKeys {
  /** The user agent's P-256 public key, uncompressed (65 bytes). */
  p256dh: string
  /** The 16-byte authentication secret. */
  auth: string
}

/** The application server's VAPID keypair, base64url: uncompressed public point and raw scalar. */
export interface VapidKeys {
  publicKey: string
  privateKey: string
}

/** RFC 8188's record size; one record holds every payload this app sends, padding included. */
const RECORD_SIZE = 4096
const TAG_LENGTH = 16

/** @internal exported for tests */
export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/** @internal exported for tests */
export function base64UrlDecode(text: string): Buffer {
  return Buffer.from(text, 'base64url')
}

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/**
 * Encrypts one push message for one subscription (RFC 8291 section 3.4, single record).
 *
 * `fixed` exists for the RFC's own test vector only: production must use a fresh ephemeral key and
 * salt per message, which is what leaving it out does.
 */
export function encryptWebPushPayload(
  subscription: WebPushSubscriptionKeys,
  plaintext: Uint8Array,
  fixed?: { serverPrivateKey: Buffer; salt: Buffer }
): Buffer {
  const uaPublic = base64UrlDecode(subscription.p256dh)
  const authSecret = base64UrlDecode(subscription.auth)
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('The subscription key is not a P-256 point.')
  if (authSecret.length !== 16) throw new Error('The subscription secret is not 16 bytes.')
  // One record, so the payload plus its delimiter and the tag must fit the record size.
  if (plaintext.length + 1 + TAG_LENGTH > RECORD_SIZE) throw new Error('The push payload is too large.')

  const ecdh = createECDH('prime256v1')
  if (fixed) ecdh.setPrivateKey(fixed.serverPrivateKey)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const salt = fixed?.salt ?? randomBytes(16)
  const ecdhSecret = ecdh.computeSecret(uaPublic)

  // HKDF written out: each Expand is a single block, so it is one HMAC over `info || 0x01`.
  const prkKey = hmac(authSecret, ecdhSecret)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic, Buffer.from([1])])
  const ikm = hmac(prkKey, keyInfo)
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'latin1')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'latin1')).subarray(0, 12)

  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // 0x02 marks the last (here: only) record; no further padding is added.
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(plaintext)),
    cipher.update(Buffer.from([2])),
    cipher.final()
  ])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header[20] = asPublic.length
  return Buffer.concat([header, asPublic, encrypted, cipher.getAuthTag()])
}

/** A new VAPID keypair. Generated once per install and kept (`push-store.ts`). */
export function generateVapidKeys(): VapidKeys {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = privateKey.export({ format: 'jwk' })
  const pub = publicKey.export({ format: 'jwk' })
  if (!jwk.d || !pub.x || !pub.y) throw new Error('Could not export the VAPID keypair.')
  return {
    publicKey: base64UrlEncode(Buffer.concat([Buffer.from([4]), base64UrlDecode(pub.x), base64UrlDecode(pub.y)])),
    privateKey: jwk.d
  }
}

/** True when both halves decode to the sizes a P-256 VAPID keypair has. */
export function isVapidKeys(value: unknown): value is VapidKeys {
  if (!value || typeof value !== 'object') return false
  const { publicKey, privateKey } = value as Partial<VapidKeys>
  if (typeof publicKey !== 'string' || typeof privateKey !== 'string') return false
  const point = base64UrlDecode(publicKey)
  return point.length === 65 && point[0] === 0x04 && base64UrlDecode(privateKey).length === 32
}

/** Twelve hours: RFC 8292 caps `exp` at 24h, and some services refuse anything near the cap. */
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60

/**
 * The `Authorization` header for one push request (RFC 8292 section 3): an ES256 JWT whose audience
 * is the push service's origin, plus the public key it verifies against.
 *
 * `subject` is a contact the push service may use; it identifies the *application*, never the
 * user, because whatever is put here is sent to Google, Mozilla, Apple or Microsoft with every push.
 */
export function vapidAuthorization(options: {
  endpoint: string
  keys: VapidKeys
  subject: string
  now?: number
}): string {
  const audience = new URL(options.endpoint).origin
  const issuedAt = Math.floor((options.now ?? Date.now()) / 1000)
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = base64UrlEncode(
    Buffer.from(JSON.stringify({ aud: audience, exp: issuedAt + VAPID_LIFETIME_SECONDS, sub: options.subject }))
  )
  const point = base64UrlDecode(options.keys.publicKey)
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: options.keys.privateKey,
      x: base64UrlEncode(point.subarray(1, 33)),
      y: base64UrlEncode(point.subarray(33, 65))
    },
    format: 'jwk'
  })
  // JWS wants the raw r||s pair; Node's default is DER, which every push service refuses.
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${header}.${claims}.${base64UrlEncode(signature)}, k=${options.keys.publicKey}`
}
