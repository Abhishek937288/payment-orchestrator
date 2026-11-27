import { describe, expect, it } from 'vitest'
import { decrypt, encrypt, generateKey, hmacSha256, safeEqual, sha256 } from '../../src/shared/crypto'

const IV_LENGTH = 12
const TAG_LENGTH = 16

// Flip one bit at a byte offset in a base64 blob.
const tamper = (blob: string, offset: number) => {
  const raw = Buffer.from(blob, 'base64')
  raw[offset] = (raw[offset] ?? 0) ^ 0x01
  return raw.toString('base64')
}

describe('encrypt / decrypt (AES-256-GCM)', () => {
  const plaintext = JSON.stringify({ key_id: 'rzp_test_abcd', key_secret: 's3cret', webhook_secret: 'wh_s3cret' })

  it('round trip: decrypt(encrypt(x)) returns x', () => {
    const key = generateKey()
    expect(decrypt(encrypt(plaintext, key), key).toString('utf8')).toBe(plaintext)
  })

  it('round trip works for binary data (wrapping a data key)', () => {
    const masterKey = generateKey()
    const dataKey = generateKey()
    expect(decrypt(encrypt(dataKey, masterKey), masterKey).equals(dataKey)).toBe(true)
  })

  it('wrong key throws instead of returning garbage', () => {
    const blob = encrypt(plaintext, generateKey())
    expect(() => decrypt(blob, generateKey())).toThrow()
  })

  it.each([
    ['IV', 0],
    ['auth tag', IV_LENGTH],
    ['ciphertext', IV_LENGTH + TAG_LENGTH],
  ])('tampered %s throws', (_part, offset) => {
    const key = generateKey()
    expect(() => decrypt(tamper(encrypt(plaintext, key), offset), key)).toThrow()
  })

  it('IVs differ: same plaintext and key give different output', () => {
    const key = generateKey()
    const a = encrypt(plaintext, key)
    const b = encrypt(plaintext, key)
    expect(a).not.toBe(b)
    expect(Buffer.from(a, 'base64').subarray(0, IV_LENGTH)).not.toEqual(Buffer.from(b, 'base64').subarray(0, IV_LENGTH))
  })

  it('output does not contain the plaintext', () => {
    const blob = encrypt(plaintext, generateKey())
    expect(blob).not.toContain('s3cret')
    expect(Buffer.from(blob, 'base64').toString('utf8')).not.toContain('s3cret')
  })

  it('rejects keys that are not 32 bytes', () => {
    expect(() => encrypt(plaintext, Buffer.alloc(16))).toThrow('32 bytes')
    expect(() => decrypt(encrypt(plaintext, generateKey()), Buffer.alloc(31))).toThrow('32 bytes')
  })

  it('rejects a blob too short to hold IV and tag', () => {
    expect(() => decrypt(Buffer.alloc(10).toString('base64'), generateKey())).toThrow('too short')
  })
})

describe('sha256', () => {
  it('matches the standard test vector', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('hmacSha256', () => {
  it('matches RFC 4231 test case 2', () => {
    expect(hmacSha256('Jefe', 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    )
  })

  it('changes when the secret changes', () => {
    expect(hmacSha256('secret-a', 'body')).not.toBe(hmacSha256('secret-b', 'body'))
  })
})

describe('safeEqual', () => {
  it('is true for equal strings', () => {
    expect(safeEqual('abc123', 'abc123')).toBe(true)
  })

  it('is false for different strings of the same length', () => {
    expect(safeEqual('abc123', 'abc124')).toBe(false)
  })

  it('is false (does not throw) for different lengths', () => {
    expect(safeEqual('abc', 'abcd')).toBe(false)
  })
})
