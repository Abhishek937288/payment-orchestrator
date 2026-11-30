// 8.7: GET /v1/webhook-deliveries and POST /v1/webhook-deliveries/:id/replay
import { Router } from 'express'
import { z } from 'zod'
import { db } from '../../config/db'
import { deliveryRepo } from '../../modules/webhooks/delivery.repo'
import { attemptDelivery, toPublicDelivery } from '../../modules/webhooks/delivery.service'
import { httpError } from '../../shared/errors'
import { decodeCursor, encodeCursor } from '../pagination'

const DELIVERY_ID = /^whd_[0-9a-f]{32}$/

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  state: z.enum(['pending', 'delivered', 'retrying', 'failed']).optional(),
  cursor: z.string().optional(),
})

export const webhookDeliveriesRouter = Router()

webhookDeliveriesRouter.get('/', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  const parsed = listQuery.safeParse(req.query)
  if (!parsed.success) throw httpError(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'Invalid query')
  const { limit, state, cursor } = parsed.data

  const rows = await deliveryRepo.listByMerchant(db, req.merchant.id, limit + 1, state, decodeCursor(cursor))
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  res.status(200).json({
    data: page.map(toPublicDelivery),
    next_cursor: rows.length > limit && last ? encodeCursor(last) : null,
  })
})

webhookDeliveriesRouter.post('/:id/replay', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  const { id } = req.params as { id: string }
  if (!DELIVERY_ID.test(id)) throw httpError(404, 'delivery_not_found', 'Webhook delivery not found')

  const delivery = await deliveryRepo.findByIdAndMerchant(db, id, req.merchant.id)
  if (!delivery) throw httpError(404, 'delivery_not_found', 'Webhook delivery not found')

  const updated = await attemptDelivery(delivery, { mode: 'replay' })
  res.status(200).json(toPublicDelivery(updated))
})
