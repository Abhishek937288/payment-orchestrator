// 10.5: a per-provider circuit breaker backed by Redis counters, shared by every API
// instance. After FAILURE_THRESHOLD "unknown outcome" failures (timeouts, 5xx, network)
// within WINDOW_SECONDS, the provider is skipped while another provider is available.
// Definite rejections (4xx, e.g. one merchant's bad key) don't count: they say nothing
// about the provider's health.
//
// Redis is advisory here: if it is down or slow, the breaker fails OPEN-for-traffic
// (reports "closed") rather than blocking payments.
import { redis } from '../../config/redis'
import type { ProviderName } from '../../providers/PaymentProvider'
import { logger } from '../../shared/logger'

export const FAILURE_THRESHOLD = 5
export const WINDOW_SECONDS = 60
const REDIS_TIMEOUT_MS = 300

const key = (provider: ProviderName) => `cb:failures:${provider}`

const bounded = async <T>(op: Promise<T>, fallback: T): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      op,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), REDIS_TIMEOUT_MS)
      }),
    ])
  } catch (err) {
    logger.warn({ err }, 'circuit breaker: redis unavailable, failing open')
    return fallback
  } finally {
    clearTimeout(timer)
  }
}

export const circuitBreaker = {
  isOpen: async (provider: ProviderName): Promise<boolean> => {
    const count = await bounded(redis.get(key(provider)), null)
    return Number(count ?? 0) >= FAILURE_THRESHOLD
  },

  recordFailure: async (provider: ProviderName): Promise<void> => {
    await bounded(
      redis
        .multi()
        .incr(key(provider))
        .expire(key(provider), WINDOW_SECONDS, 'NX') // window starts at the first failure
        .exec(),
      null,
    )
  },

  recordSuccess: async (provider: ProviderName): Promise<void> => {
    await bounded(redis.del(key(provider)), 0)
  },

  reset: (provider: ProviderName) => redis.del(key(provider)),
}
