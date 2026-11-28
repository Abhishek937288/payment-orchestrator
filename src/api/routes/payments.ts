import { Router } from 'express'
import { z } from 'zod'
import { paymentService, toPublicPayment } from '../../modules/payments/payment.service'
import { httpError } from '../../shared/errors'
import { ID_PREFIXES, newId } from '../../shared/ids'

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
    .refine((m) => Object.keys(m).length <= 20, 'at most 20 keys')
    .refine((m) => JSON.stringify(m).length <= 500, 'too large (max 500 chars as JSON)')
    .default({}),
})

const PAYMENT_ID = /^pay_[0-9a-f]{32}$/

const noBody = z.strictObject({})

const assertNoBody = (body: unknown) => {
  // Express 5: req.body is undefined when no JSON body was sent.
  if (!noBody.safeParse(body ?? {}).success) {
    throw httpError(400, 'invalid_request', 'This endpoint takes no body (full amount only; partial refunds are not supported)')
  }
}

export const paymentsRouter = Router()

paymentsRouter.post('/', async (req, res) => {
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

paymentsRouter.get('/:id', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params
  // Malformed ids can't exist: same 404 as "not yours", without a DB round trip.
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')

  const payment = await paymentService.getPayment(req.merchant.id, id)
  res.status(200).json(toPublicPayment(payment))
})


paymentsRouter.post('/:id/capture', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')
  assertNoBody(req.body)

  const payment = await paymentService.capturePayment(req.merchant.id, id)
  res.status(200).json(toPublicPayment(payment))
})

paymentsRouter.post('/:id/refund', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { id } = req.params
  if (!PAYMENT_ID.test(id)) throw httpError(404, 'payment_not_found', 'Payment not found')
  assertNoBody(req.body)

  const payment = await paymentService.refundPayment(req.merchant.id, id)
  res.status(200).json(toPublicPayment(payment))
})