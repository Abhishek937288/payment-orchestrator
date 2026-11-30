// Outbound webhook signatures (8.4). Stripe-style: the signed string is
// `${timestamp}.${rawBody}`, so a captured request can't be replayed later with a
// fresh timestamp, and any change to the body breaks the signature.
//   X-Signature: t=1732950000,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
import { hmacSha256, safeEqual } from '../shared/crypto'

export const SIGNATURE_HEADER = 'X-Signature'
export const DEFAULT_TOLERANCE_SECONDS = 300

export const signPayload = (secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)) =>
  `t=${timestamp},v1=${hmacSha256(secret, `${timestamp}.${rawBody}`)}`

// For merchants (and our fake merchant server): constant-time check + timestamp window.
export const verifySignature = (
  secret: string,
  rawBody: string,
  header: string | undefined,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  now = Math.floor(Date.now() / 1000),
): boolean => {
  if (!header) return false
  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const i = kv.indexOf('=')
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]
    }),
  )
  const t = Number(parts['t'])
  const v1 = parts['v1']
  if (!Number.isInteger(t) || !v1) return false
  if (Math.abs(now - t) > toleranceSeconds) return false
  return safeEqual(hmacSha256(secret, `${t}.${rawBody}`), v1)
}
