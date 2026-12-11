import { strict as assert } from 'node:assert'
import { createECDH, createHmac, createPublicKey, createDecipheriv, verify } from 'node:crypto'
import { describe, test } from 'vitest'
import {
  base64UrlDecode,
  base64UrlEncode,
  encryptWebPushPayload,
  generateVapidKeys,
  vapidAuthorization
} from '../src/main/push/web-push-crypto'

/** RFC 8291 Section 5 / Appendix A: the one published end-to-end example of aes128gcm Web Push. */
const RFC8291 = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
}

/** The receiving half of RFC 8291, written out independently so a round trip is a real check. */
function decrypt(body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, authSecret: Buffer): string {
  const salt = body.subarray(0, 16)
  const idLength = body[20]
  const asPublic = body.subarray(21, 21 + idLength)
  const ciphertext = body.subarray(21 + idLength)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(uaPrivate)
  const secret = ecdh.computeSecret(asPublic)
  const hmac = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest()
  const prkKey = hmac(authSecret, secret)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])])
  const ikm = hmac(prkKey, keyInfo)
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()])
  const delimiter = padded.lastIndexOf(2)
  return padded.subarray(0, delimiter).toString('utf8')
}

describe('Web Push payload encryption (RFC 8291)', () => {
  test('reproduces the RFC 8291 example byte for byte', () => {
    const body = encryptWebPushPayload(
      { p256dh: RFC8291.uaPublic, auth: RFC8291.authSecret },
      Buffer.from(RFC8291.plaintext),
      { serverPrivateKey: base64UrlDecode(RFC8291.asPrivate), salt: base64UrlDecode(RFC8291.salt) }
    )
    assert.equal(base64UrlEncode(body), RFC8291.body)
  })

  test('a fresh ephemeral key and salt still decrypt on the receiving side', () => {
    const receiver = createECDH('prime256v1')
    receiver.generateKeys()
    const auth = Buffer.from('0123456789abcdef')
    const body = encryptWebPushPayload(
      { p256dh: base64UrlEncode(receiver.getPublicKey()), auth: base64UrlEncode(auth) },
      Buffer.from('{"title":"Toucan needs you"}')
    )
    assert.equal(decrypt(body, receiver.getPrivateKey(), receiver.getPublicKey(), auth), '{"title":"Toucan needs you"}')
    // Two encryptions of one message never share a salt or a key.
    const again = encryptWebPushPayload(
      { p256dh: base64UrlEncode(receiver.getPublicKey()), auth: base64UrlEncode(auth) },
      Buffer.from('{"title":"Toucan needs you"}')
    )
    assert.notDeepEqual(again.subarray(0, 16), body.subarray(0, 16))
  })

  test('refuses subscription keys of the wrong shape instead of encrypting to them', () => {
    assert.throws(() => encryptWebPushPayload({ p256dh: 'AAAA', auth: RFC8291.authSecret }, Buffer.from('x')))
    assert.throws(() => encryptWebPushPayload({ p256dh: RFC8291.uaPublic, auth: 'AAAA' }, Buffer.from('x')))
  })
})

describe('VAPID (RFC 8292)', () => {
  test('signs an ES256 JWT for the push service origin that verifies against the public key', () => {
    const keys = generateVapidKeys()
    assert.equal(base64UrlDecode(keys.publicKey).length, 65)
    assert.equal(base64UrlDecode(keys.privateKey).length, 32)
    const header = vapidAuthorization({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def',
      keys,
      subject: 'https://github.com/Tucaen/toucan',
      now: 1_700_000_000_000
    })
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header)
    assert.ok(match, header)
    assert.equal(match[2], keys.publicKey)
    const [encodedHeader, encodedClaims, signature] = match[1].split('.')
    assert.deepEqual(JSON.parse(base64UrlDecode(encodedHeader).toString()), { typ: 'JWT', alg: 'ES256' })
    assert.deepEqual(JSON.parse(base64UrlDecode(encodedClaims).toString()), {
      aud: 'https://fcm.googleapis.com',
      exp: 1_700_000_000 + 12 * 60 * 60,
      sub: 'https://github.com/Tucaen/toucan'
    })
    const point = base64UrlDecode(keys.publicKey)
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: base64UrlEncode(point.subarray(1, 33)),
        y: base64UrlEncode(point.subarray(33))
      },
      format: 'jwk'
    })
    const signed = Buffer.from(`${encodedHeader}.${encodedClaims}`)
    // Raw r||s, as JWS requires - a DER signature would be refused by every push service.
    assert.equal(base64UrlDecode(signature).length, 64)
    assert.ok(verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, base64UrlDecode(signature)))
  })
})
