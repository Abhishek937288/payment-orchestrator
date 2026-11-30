// Phase 9: inbound provider webhooks (Razorpay, Stripe).
//
//   verify signature on the RAW body (9.1)  →  400 if invalid
//   ONE transaction:
//     record (provider, provider_event_id)   →  already there? duplicate: 200, do nothing (9.3)
//     find our payment, walk it forward through the state machine, write outbox rows (9.4)
//     an out-of-order / illegal status is ignored and logged (9.5)
//   200
//
// Everything after the signature check answers 200 (even "unknown payment"), because a
// non-2xx makes the provider retry for days an event we will never be able to apply.
// A failure INSIDE the transaction rolls back the dedupe row too, so the provider's
// retry gets processed again.
import { db, type Db, type PaymentMetadata } from '../../config/db'
import { ProviderError } from '../../providers/errors'
import {
  WebhookSignatureError,
  type ProviderName,
  type ProviderWebhookEvent,
  type WebhookHeaders,
} from '../../providers/PaymentProvider'
import { getProvider, isSupported } from '../../providers/registry'
import { AppError, httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'
import { paymentRepo } from '../payments/payment.repo'
import { paymentService } from '../payments/payment.service'
import { providerConfigService } from '../providers/providerConfig.service'

export type WebhookOutcome = 'applied' | 'duplicate' | 'ignored' | 'unmatched' | 'no_change'

const recordEvent = async (tx: Db, provider: ProviderName, event: ProviderWebhookEvent): Promise<boolean> => {
  const inserted = await tx.orm.public.ProviderWebhookEvent.createAndCount(
    [{ provider, providerEventId: event.providerEventId, payload: event.raw as PaymentMetadata }],
    { onConflict: 'skip', conflictOn: ['provider', 'providerEventId'] },
  )
  return inserted === 1
}

const findPayment = async (tx: Db, merchantId: string, provider: ProviderName, event: ProviderWebhookEvent) => {
  if (event.paymentId) {
    const p = await paymentRepo.findByIdAndMerchant(tx, event.paymentId, merchantId)
    if (p) return p
  }
  if (event.providerPaymentId) {
    return paymentRepo.findByProviderPaymentId(tx, merchantId, provider, event.providerPaymentId)
  }
  return null
}

export const providerWebhookService = {
  handle: async (
    providerParam: string,
    merchantId: string,
    rawBody: Buffer,
    headers: WebhookHeaders,
  ): Promise<{ outcome: WebhookOutcome; eventId: string }> => {
    if (providerParam !== 'razorpay' && providerParam !== 'stripe') {
      throw httpError(404, 'not_found', 'Unknown provider')
    }
    const provider: ProviderName = providerParam
    if (!isSupported(provider)) throw httpError(404, 'not_found', 'Unknown provider')

    // The merchant's webhook secret for this provider. Unknown merchant/provider → 404.
    let creds
    try {
      creds = await providerConfigService.loadDecryptedCredentials(merchantId, provider)
    } catch (err) {
      if (err instanceof AppError) throw httpError(404, 'not_found', 'Unknown webhook endpoint')
      throw err
    }

    let event: ProviderWebhookEvent
    try {
      event = getProvider(provider).verifyAndParseWebhook(rawBody, headers, creds)
    } catch (err) {
      if (err instanceof WebhookSignatureError || err instanceof SyntaxError || err instanceof ProviderError) {
        logger.warn({ provider, merchantId }, 'rejected inbound webhook: invalid signature or body')
        throw httpError(400, 'invalid_signature', 'Webhook signature verification failed')
      }
      throw err
    }

    const log = { provider, merchantId, providerEventId: event.providerEventId, type: event.type }

    const outcome = await db.transaction(async (tx): Promise<WebhookOutcome> => {
      if (!(await recordEvent(tx, provider, event))) return 'duplicate'
      if (!event.status) return 'ignored' // recorded, but proves no status change

      const payment = await findPayment(tx, merchantId, provider, event)
      if (!payment) return 'unmatched'

      const result = await paymentService.advanceTo(payment, event.status, {
        source: `webhook.${provider}`,
        tx,
        // Attach the provider id if we never stored it (e.g. create timed out).
        extra: !payment.providerPaymentId && event.providerPaymentId ? { providerPaymentId: event.providerPaymentId } : undefined,
      })
      return result.applied ? 'applied' : 'no_change'
    })

    logger.info({ ...log, outcome, status: event.status }, 'inbound webhook processed')
    return { outcome, eventId: event.providerEventId }
  },
}
