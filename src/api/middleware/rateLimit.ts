// 12.1: per-merchant rate limit, fixed 60-second window in Redis (shared by all API
// instances). Over the limit → 429 with Retry-After. If Redis is unavailable the limiter
// fails open: rate limiting must never take payments down.
import type { NextFunction, Request, Response } from 'express'
import { redis } from '../../config/redis'
import { httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'

const WINDOW_SECONDS = 60
const limit = () => Number(process.env['RATE_LIMIT_PER_MINUTE'] ?? 300)

export const rateLimit = async (req: Request, res: Response, next: NextFunction) => {
  if (!req.merchant) return next()
  const window = Math.floor(Date.now() / 1000 / WINDOW_SECONDS)
  const key = `rl:${req.merchant.id}:${window}`

  let count: number
  try {
    const result = await Promise.race([
      redis.multi().incr(key).expire(key, WINDOW_SECONDS * 2).exec(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ])
    if (!result) return next() // Redis slow: fail open
    count = Number(result[0]?.[1] ?? 0)
  } catch (err) {
    logger.warn({ err }, 'rate limiter: redis unavailable, failing open')
    return next()
  }

  const max = limit()
  res.setHeader('X-RateLimit-Limit', String(max))
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)))
  if (count > max) {
    const retryAfter = WINDOW_SECONDS - (Math.floor(Date.now() / 1000) % WINDOW_SECONDS)
    res.setHeader('Retry-After', String(retryAfter))
    throw httpError(429, 'rate_limited', `Too many requests: limit is ${max} per minute`)
  }
  next()
}
