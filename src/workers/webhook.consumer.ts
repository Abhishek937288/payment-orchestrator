// 8.5: webhook consumer (groupId `webhook-service`). For every payment event, create the
// merchant's delivery row (once: UNIQUE(event_id, merchant_id)) and attempt the first send.
// Failures are retried by the retry worker (8.6), not by holding up this partition.
import type { Producer } from 'kafkajs'
import { db, type PaymentMetadata } from '../config/db'
import type { PaymentEvent } from '../events/eventTypes'
import { merchantRepo } from '../modules/merchants/merchant.repo'
import { deliveryRepo } from '../modules/webhooks/delivery.repo'
import { attemptDelivery } from '../modules/webhooks/delivery.service'
import { ID_PREFIXES, newId } from '../shared/ids'
import { logger } from '../shared/logger'

export const WEBHOOK_GROUP_ID = 'webhook-service'

// If the first attempt never happens (crash right after the insert), the retry worker
// picks the pending row up after this grace period.
const FIRST_ATTEMPT_GRACE_MS = 30_000

export const makeWebhookHandler = (producer?: Producer) => async (event: PaymentEvent): Promise<void> => {
  const merchant = await merchantRepo.findById(db, event.merchantId)
  if (!merchant) {
    logger.warn({ eventId: event.eventId, merchantId: event.merchantId }, 'event for unknown merchant, skipped')
    return
  }
  if (!merchant.webhookUrl) return // merchant hasn't registered an endpoint

  const created = await deliveryRepo.createIfAbsent(db, {
    id: newId(ID_PREFIXES.webhookDelivery),
    eventId: event.eventId,
    merchantId: event.merchantId,
    payload: event as unknown as PaymentMetadata,
    nextRetryAt: new Date(Date.now() + FIRST_ATTEMPT_GRACE_MS),
  })
  if (!created) {
    logger.info({ eventId: event.eventId }, 'delivery already exists (duplicate event), not re-sending')
    return
  }

  const delivery = await deliveryRepo.findByEvent(db, event.eventId, event.merchantId)
  if (delivery) await attemptDelivery(delivery, { mode: 'scheduled', producer })
}
