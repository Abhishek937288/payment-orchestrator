import { Router } from 'express'
import { z } from 'zod'
import { paymentService, toPublicPayment } from '../../modules/payments/payment.service'
import { httpError } from '../../shared/errors'
import { ID_PREFIXES, newId } from '../../shared/ids'
import { withIdempotency } from '../middleware/idempotency'
import { decodeCursor, encodeCursor } from '../pagination'
import { db } from '../../config/db'
import { outboxRepo } from '../../modules/outbox/outbox.repo'

const createPaymentBody = z.strictObject({
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), // smallest unit (paise)
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'must be a 3-letter ISO currency code')
    .transform((c) => c.toUpperCase()),
  metadata: z
    .record(z.string().max(40), z.json())
    .refine((m) => Object.keys(m).length <= 20, 'at most 20 keys')
    .refine((m) => JSON.stringify(m).length <= 500, 'too large (max 500 chars as JSON)')
    .default({}),
})

const PAYMENT_ID = /^pay_[0-9a-f]{32}$/

// Capture takes no body: it always captures the full authorized amount.
const noBody = z.strictObject({})

// 12.5: refund body is optional. No amount = refund everything still refundable.
const refundBody = z.strictObject({
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), // smallest unit
})

const assertNoBody = (body: unknown) => {
  // Express 5: req.body is undefined when no JSON body was sent.
  if (!noBody.safeParse(body ?? {}).success) {
    throw httpError(400, 'invalid_request', 'This endpoint takes no body (it always captures the full authorized amount)')
  }
}

export const paymentsRouter = Router()

// Idempotency-Key required: creating a payment must be safely retryable (Phase 5).
paymentsRouter.post('/', withIdempotency, async (req, res) => {
  const parsed = createPaymentBody.safeParse(req.body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw httpError(400, 'invalid_request', issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid body')
  }
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { amount, currency, metadata } = parsed.data
  const payment = await paymentService.createPayment({
    id: newId(ID_PREFIXES.payment),
    merchantId: req.merchant.id,
    amount: BigInt(amount),
    currency,
    metadata,
  })
  res.status(201).json(toPublicPayment(payment))
})

// 12.2: newest first, cursor pagination: ?limit=20&cursor=<next_cursor from the previous page>
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
})

paymentsRouter.get('/', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  const parsed = listQuery.safeParse(req.query)
  if (!parsed.success) throw httpError(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'Invalid query')
  const { limit, cursor } = parsed.data

  // Fetch one extra row to know whether another page exists.
  const rows = await paymentService.listPayments(req.merchant.id, limit + 1, decodeCursor(cursor))
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  res.status(200).json({
    data: page.map(toPublicPayment),
    next_cursor: rows.length > limit && last ? encodeCursor(last) : null,
  })
})

paymentsRouter.get('/:id', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params
  // Malformed ids can't exist: same 404 as "not yours", without a DB round trip.
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')

  const payment = await paymentService.getPayment(req.merchant.id, id)
  res.status(200).json(toPublicPayment(payment))
})


// The payment's event timeline (from the outbox), oldest first. Used by the dashboard.
paymentsRouter.get('/:id/events', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  const { id } = req.params as { id: string }
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')
  await paymentService.getPayment(req.merchant.id, id) // 404 unless it's this merchant's
  const rows = await outboxRepo.findByAggregate(db, id)
  res.status(200).json({
    data: rows.map((r) => ({
      event_id: r.eventId,
      type: r.eventType,
      published: r.published,
      created_at: r.createdAt.toISOString(),
      payload: r.payload,
    })),
  })
})

paymentsRouter.post('/:id/capture', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')
  assertNoBody(req.body)

  const payment = await paymentService.capturePayment(req.merchant.id, id)
  res.status(200).json(toPublicPayment(payment))
})

// Idempotency-Key required: a retried refund must never refund twice (Phase 5).
paymentsRouter.post('/:id/refund', withIdempotency, async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params as { id: string }
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')
  const parsed = refundBody.safeParse(req.body ?? {})
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw httpError(400, 'invalid_request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid body')
  }

  const amount = parsed.data.amount === undefined ? undefined : BigInt(parsed.data.amount)
  const payment = await paymentService.refundPayment(req.merchant.id, id, amount)
  res.status(200).json(toPublicPayment(payment))
})