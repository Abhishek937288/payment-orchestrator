import { describe, expect, it } from 'vitest'
import { mapOrderStatus, mapPaymentStatus } from '../../src/providers/razorpay/statusMap'

describe('razorpay statusMap', () => {
  it('maps order statuses', () => {
    expect(mapOrderStatus('created')).toBe('created')
    expect(mapOrderStatus('attempted')).toBe('created')
    expect(mapOrderStatus('paid')).toBe('captured')
  })

  it('maps payment statuses', () => {
    for (const s of ['created', 'authorized', 'captured', 'refunded', 'failed']) {
      expect(mapPaymentStatus(s)).toBe(s)
    }
  })

  it('throws on an unknown status instead of guessing', () => {
    expect(() => mapOrderStatus('weird')).toThrow(/Unknown Razorpay order status/)
  })
})