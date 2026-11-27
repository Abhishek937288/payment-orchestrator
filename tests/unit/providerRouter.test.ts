import { describe, expect, it } from 'vitest'
import { selectProviders } from '../../src/modules/providers/router'

describe('selectProviders', () => {
  it('orders active providers by priority (lower first)', () => {
    expect(
      selectProviders([
        { provider: 'razorpay', priority: 2, isActive: true },
        { provider: 'razorpay', priority: 1, isActive: true },
      ]),
    ).toEqual(['razorpay', 'razorpay'])
  })

  it('drops inactive providers', () => {
    expect(selectProviders([{ provider: 'razorpay', priority: 1, isActive: false }])).toEqual([])
  })

  it('drops providers without an adapter (stripe until Phase 10)', () => {
    expect(
      selectProviders([
        { provider: 'stripe', priority: 1, isActive: true },
        { provider: 'razorpay', priority: 5, isActive: true },
      ]),
    ).toEqual(['razorpay'])
  })

  it('returns an empty list when nothing is configured', () => {
    expect(selectProviders([])).toEqual([])
  })
})