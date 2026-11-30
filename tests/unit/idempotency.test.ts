import { describe, expect, it } from 'vitest'
import { outcomeFor, requestHash, stableStringify } from '../../src/api/middleware/idempotency'

describe('stableStringify', () => {
  it('sorts object keys at every level', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
  })

  it('keeps array order', () => {
    expect(stableStringify([3, 1, 2])).toBe('[3,1,2]')
  })

  it('treats undefined as null', () => {
    expect(stableStringify(undefined)).toBe('null')
  })
})

describe('requestHash', () => {
  const path = '/v1/payments/'
  const body = { amount: 50000, currency: 'INR', metadata: { order: 'A1', tag: 'x' } }

  it('is the same for the same body in a different key order', () => {
    const reordered = { metadata: { tag: 'x', order: 'A1' }, currency: 'INR', amount: 50000 }
    expect(requestHash('POST', path, body)).toBe(requestHash('POST', path, reordered))
  })

  it('differs when the body differs', () => {
    expect(requestHash('POST', path, body)).not.toBe(requestHash('POST', path, { ...body, amount: 99999 }))
  })

  it('differs when the path differs (key reused on another endpoint)', () => {
    expect(requestHash('POST', path, {})).not.toBe(requestHash('POST', '/v1/payments/pay_x/refund', {}))
  })

  it('treats a missing body and a null body the same', () => {
    expect(requestHash('POST', path, undefined)).toBe(requestHash('POST', path, null))
  })

  it('is a 64-char hex sha256', () => {
    expect(requestHash('POST', path, body)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('outcomeFor (5.5)', () => {
  it.each([200, 201, 400, 404, 409, 422])('stores %i (definite answer)', (code) => {
    expect(outcomeFor(code)).toBe('store')
  })

  it('stores 502: the provider may have acted and the body carries payment_id', () => {
    expect(outcomeFor(502)).toBe('store')
  })

  it.each([500, 503, 504])('releases %i so a retry can run fresh', (code) => {
    expect(outcomeFor(code)).toBe('release')
  })
})
