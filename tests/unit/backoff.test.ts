import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKOFF_SCHEDULE_MS, MAX_ATTEMPTS, nextRetryDelayMs } from '../../src/webhooks/backoff'

afterEach(() => vi.unstubAllEnvs())

describe('webhook backoff (8.2)', () => {
  it('follows 1m, 5m, 30m, 2h, 6h with no jitter at the midpoint', () => {
    const mid = () => 0.5
    expect([1, 2, 3, 4, 5].map((a) => nextRetryDelayMs(a, mid))).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000])
  })

  it('stays within ±20% for any random value', () => {
    for (let attempt = 1; attempt <= BACKOFF_SCHEDULE_MS.length; attempt++) {
      const base = BACKOFF_SCHEDULE_MS[attempt - 1]!
      expect(nextRetryDelayMs(attempt, () => 0)).toBe(Math.round(base * 0.8))
      expect(nextRetryDelayMs(attempt, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.2))
      for (let i = 0; i < 200; i++) {
        const d = nextRetryDelayMs(attempt)!
        expect(d).toBeGreaterThanOrEqual(base * 0.8)
        expect(d).toBeLessThanOrEqual(base * 1.2)
      }
    }
  })

  it('jitter actually varies the delay', () => {
    const delays = new Set(Array.from({ length: 50 }, () => nextRetryDelayMs(1)))
    expect(delays.size).toBeGreaterThan(1)
  })

  it('gives up after the last scheduled retry (6 attempts total)', () => {
    expect(MAX_ATTEMPTS).toBe(6)
    expect(nextRetryDelayMs(6)).toBeNull()
  })

  it('WEBHOOK_BACKOFF_SCALE shrinks the schedule for demos and tests', () => {
    vi.stubEnv('WEBHOOK_BACKOFF_SCALE', '0.001')
    expect(nextRetryDelayMs(1, () => 0.5)).toBe(60)
  })
})
