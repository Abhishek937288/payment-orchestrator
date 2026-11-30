import type { NextFunction, Request, Response } from 'express'
import { db, type IdempotencyResponseBody } from '../../config/db'
import { idempotencyRepo } from '../../modules/idempotency/idempotency.repo'
import { sha256 } from '../../shared/crypto'
import { httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'

export const IDEMPOTENCY_HEADER = 'Idempotency-Key'

// 1-255 printable ASCII, no spaces: fits UUIDs and any sane key, keeps junk out of the DB.
const KEY_FORMAT = /^[\x21-\x7E]{1,255}$/

// An in_progress key older than this is treated as abandoned (process crashed
// mid-request) and may be taken over by a retry with the same request.
export const STALE_IN_PROGRESS_MS = 60_000

// JSON with object keys sorted at every level, so the same body in a different
// key order produces the same string (and hash). Arrays keep their order.
export const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const entries = Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

// Fingerprint of a request. Method + path are included so a key reused on a
// different endpoint is a mismatch (422), not a replay of another endpoint's answer.
export const requestHash = (method: string, path: string, body: unknown): string =>
  sha256(stableStringify({ method: method.toUpperCase(), path, body: body ?? null }))

// 5.5: what to do with the key once the handler has answered.
//  - < 500: a definite answer (success or a deterministic 4xx). Store and replay it.
//  - 502:   the provider call happened or may have happened, and the body carries the
//           payment_id. Store it: releasing would let a retry create a SECOND payment.
//  - other 5xx: our own failure, nothing reliable happened. Release so a retry runs fresh.
export type KeyOutcome = 'store' | 'release'
export const outcomeFor = (statusCode: number): KeyOutcome =>
  statusCode < 500 || statusCode === 502 ? 'store' : 'release'

// Wrap res.json so whatever the handler OR the error handler sends is stored
// first, then sent. Store-before-send: once the merchant sees a response,
// a retry is guaranteed to replay it.
const captureResponse = (res: Response, merchantId: string, key: string) => {
  const send = res.json.bind(res)
  let settled = false

  res.json = ((body: unknown) => {
    if (settled) return send(body)
    settled = true
    const code = res.statusCode

    const write =
      outcomeFor(code) === 'store'
        ? idempotencyRepo.complete(db, merchantId, key, code, body as IdempotencyResponseBody)
        : idempotencyRepo.release(db, merchantId, key)

    write
      .catch((err: unknown) => {
        // Work is done; don't hide the answer. The key stays in_progress until it goes stale.
        logger.error({ err, merchantId, key, code }, 'could not settle idempotency key')
      })
      .finally(() => send(body))

    return res
  }) as Response['json']

  // A response that never went through res.json (res.send / res.end / socket error):
  // free the key rather than leave it stuck in_progress.
  res.on('finish', () => {
    if (settled) return
    settled = true
    idempotencyRepo.release(db, merchantId, key).catch((err: unknown) => {
      logger.error({ err, merchantId, key }, 'could not release idempotency key')
    })
  })
}

const inProgress = () =>
  httpError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is being processed; retry shortly')

export const withIdempotency = async (req: Request, res: Response, next: NextFunction) => {
  // Must run after requireAuth: keys are scoped per merchant.
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const key = req.get(IDEMPOTENCY_HEADER)
  if (!key) {
    throw httpError(400, 'idempotency_key_required', `${IDEMPOTENCY_HEADER} header is required`)
  }
  if (!KEY_FORMAT.test(key)) {
    throw httpError(400, 'invalid_idempotency_key', `${IDEMPOTENCY_HEADER} must be 1-255 printable characters without spaces`)
  }

  const merchantId = req.merchant.id
  const hash = requestHash(req.method, req.baseUrl + req.path, req.body)

  // First time this key is seen: we own it. Record the response, run the handler.
  if (await idempotencyRepo.claim(db, { merchantId, key, requestHash: hash })) {
    captureResponse(res, merchantId, key)
    return next()
  }

  // The key already exists.
  const existing = await idempotencyRepo.find(db, merchantId, key)

  // Released between our claim attempt and this read: nothing to replay yet.
  if (!existing) throw inProgress()

  // Checked before status: a different body is a client bug, not "retry later".
  if (existing.requestHash !== hash) {
    throw httpError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request')
  }

  if (existing.status === 'in_progress') {
    // Abandoned by a crashed process? Take it over atomically (only one retry can win).
    const staleBefore = new Date(Date.now() - STALE_IN_PROGRESS_MS)
    if (await idempotencyRepo.takeOverStale(db, merchantId, key, staleBefore)) {
      logger.warn({ merchantId, key }, 'took over stale in_progress idempotency key')
      captureResponse(res, merchantId, key)
      return next()
    }
    throw inProgress()
  }

  // Completed: replay the exact stored answer.
  res
    .status(existing.responseCode ?? 200)
    .set('Idempotent-Replayed', 'true')
    .json(existing.responseBody)
}
