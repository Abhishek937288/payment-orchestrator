// 9.2 / 10.2: POST /webhooks/:provider/:merchantId. Mounted with express.raw BEFORE
// express.json: the signature is computed over the exact bytes the provider sent, and a
// JSON parse + re-stringify would change them.
import express, { Router } from 'express'
import { providerWebhookService } from '../../modules/providerWebhooks/providerWebhook.service'
import { httpError } from '../../shared/errors'

const MERCHANT_ID = /^mer_[0-9a-f]{32}$/

export const inboundWebhooksRouter = Router()

inboundWebhooksRouter.post('/:provider/:merchantId', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const { provider, merchantId } = req.params as { provider: string; merchantId: string }
  if (!MERCHANT_ID.test(merchantId)) throw httpError(404, 'not_found', 'Unknown webhook endpoint')
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)

  const { outcome, eventId } = await providerWebhookService.handle(provider, merchantId, raw, req.headers)
  res.status(200).json({ received: true, outcome, event_id: eventId })
})
