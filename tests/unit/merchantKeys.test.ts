import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { generateApiKey, hashApiKey } from '../../src/modules/merchants/merchant.service'

describe('generateApiKey', () => {
  it('is sk_live_ followed by 64 hex chars (32 random bytes)', () => {
    expect(generateApiKey()).toMatch(/^sk_live_[0-9a-f]{64}$/)
  })

  it('never repeats', () => {
    const keys = new Set(Array.from({ length: 10_000 }, generateApiKey))
    expect(keys.size).toBe(10_000)
  })
})

describe('hashApiKey', () => {
  it('is the SHA-256 hex digest of the full key', () => {
    const key = 'sk_live_' + 'a'.repeat(64)
    expect(hashApiKey(key)).toBe(createHash('sha256').update(key).digest('hex'))
  })

  it('returns 64 hex chars and never the key itself', () => {
    const key = generateApiKey()
    const hash = hashApiKey(key)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain(key)
  })

  it('is deterministic: the same key always gives the same hash', () => {
    const key = generateApiKey()
    expect(hashApiKey(key)).toBe(hashApiKey(key))
  })

  it('gives different hashes for different keys, even one char apart', () => {
    const key = generateApiKey()
    const tweaked = key.slice(0, -1) + (key.endsWith('0') ? '1' : '0')
    expect(hashApiKey(key)).not.toBe(hashApiKey(tweaked))
  })
})
