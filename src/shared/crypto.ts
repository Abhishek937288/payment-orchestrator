import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const KEY_LENGTH = 32 // bytes (256 bits)
const IV_LENGTH = 12  // bytes, the recommended size for GCM
const TAG_LENGTH = 16 // bytes, GCM auth tag

const assertKey = (key: Buffer) => {
    if (key.length !== KEY_LENGTH) throw new Error(`encryption key must be ${KEY_LENGTH} bytes`)
}

// New random 32-byte key. Used for per-config data keys.
export const generateKey = (): Buffer => randomBytes(KEY_LENGTH)

// AES-256-GCM encrypt. Output: base64( iv | tag | ciphertext ).
export const encrypt = (plaintext: string | Buffer, key: Buffer): string => {
  assertKey(key)
  const iv = randomBytes(IV_LENGTH) // fresh IV on every call
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ciphertext]).toString('base64')
}

// Reverse of encrypt. Throws if the key is wrong or the blob was changed.
export const decrypt = (blob: string, key: Buffer): Buffer => {
  assertKey(key)
  const raw = Buffer.from(blob, 'base64')
  if (raw.length < IV_LENGTH + TAG_LENGTH) throw new Error('ciphertext too short')

  const iv = raw.subarray(0, IV_LENGTH)
  const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
  const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH)

  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]) // final() throws on a bad tag
}


// One-way hash, hex. For API keys and idempotency request hashes.
export const sha256 = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex')

// Keyed signature, hex. For signing and checking webhooks.
export const hmacSha256 = (secret: string | Buffer, data: string | Buffer): string =>
  createHmac('sha256', secret).update(data).digest('hex')


// Constant-time comparison. A length difference returns false straight away
// (timingSafeEqual throws on unequal lengths). That's fine for fixed-length
// hex signatures.
export const safeEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}