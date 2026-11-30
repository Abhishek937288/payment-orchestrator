import Stripe from 'stripe'
import { absenceIsDefinitive, lookupInconclusive, ProviderError } from '../errors'
import {
  WebhookSignatureError,
  type CaptureReq,
  type CreatePaymentReq,
  type PaymentProvider,
  type PaymentStatus,
  type ProviderCreds,
  type ProviderLookup,
  type ProviderResult,
  type ProviderWebhookEvent,
  type RefundReq,
  type WebhookHeaders,
} from '../PaymentProvider'
import { headerValue } from '../webhookUtils'
import { mapIntentStatus } from './statusMap'

export const STRIPE_SEARCH_LAG_MS = 10 * 60_000

// Stripe creds: key_secret = sk_test_..., webhook_secret = whsec_...; key_id is only a label.
const newClient = (creds: ProviderCreds) =>
  new Stripe(creds.key_secret, {
    maxNetworkRetries: 1, // safe: every mutating call carries an idempotency key
    timeout: 10_000,
  })

type StripeSdkError = { type: string; statusCode?: number; code?: string; message: string }

const isStripeError = (err: unknown): err is StripeSdkError =>
  typeof err === 'object' && err !== null && 'type' in err && typeof (err as { type: unknown }).type === 'string'

// Turn any SDK failure into a ProviderError. Never copy the raw error (it can hold request data).
const toProviderError = (err: unknown): ProviderError => {
  if (err instanceof ProviderError) return err
  if (isStripeError(err)) {
    const status = err.statusCode
    // Connection errors / 5xx / 429: outcome unknown. 4xx (bad key, bad request, card error): definite.
    const definite =
      err.type !== 'StripeConnectionError' &&
      err.type !== 'StripeAPIError' &&
      err.type !== 'StripeRateLimitError' &&
      status !== undefined &&
      status >= 400 &&
      status < 500
    return new ProviderError('stripe', definite ? 'rejected' : 'unknown', err.message, err.code ?? err.type, status)
  }
  return new ProviderError('stripe', 'unknown', 'Stripe unreachable')
}

// Stripe metadata: string values, ≤ 50 keys, keys ≤ 40 chars, values ≤ 500 chars.
const toMetadata = (paymentId: string, metadata: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(metadata).slice(0, 40)) {
    if (v === null || v === undefined) continue
    out[k.slice(0, 40)] = (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 500)
  }
  out['payment_id'] = paymentId // ours; lets webhooks and lookups find the payment
  return out
}

type IntentLike = {
  id: string
  status: string
  latest_charge?: string | { refunded?: boolean } | null
}

// A refunded intent stays `succeeded`; the charge says whether it was fully refunded.
const intentStatus = (pi: IntentLike): PaymentStatus => {
  const charge = pi.latest_charge
  if (pi.status === 'succeeded' && charge && typeof charge === 'object' && charge.refunded) return 'refunded'
  return mapIntentStatus(pi.status)
}

// Stripe event → the status it proves. `payment_intent.payment_failed` is NOT mapped:
// the intent returns to requires_payment_method and the customer may retry.
const WEBHOOK_STATUS: Record<string, PaymentStatus> = {
  'payment_intent.amount_capturable_updated': 'authorized',
  'payment_intent.succeeded': 'captured',
  'payment_intent.canceled': 'failed',
  'charge.refunded': 'refunded',
}

export const stripeAdapter: PaymentProvider = {
  name: 'stripe',

  async createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult> {
    const stripe = newClient(creds)
    try {
      const pi = await stripe.paymentIntents.create(
        {
          amount: req.amount,
          currency: req.currency.toLowerCase(),
          capture_method: 'manual', // authorize now, capture via our /capture endpoint
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          metadata: toMetadata(req.paymentId, req.metadata),
        },
        // 5.4: our payment id is the provider-side idempotency key: a retried create
        // returns the SAME intent instead of creating a second one.
        { idempotencyKey: `create_${req.paymentId}` },
      )
      return { providerPaymentId: pi.id, status: intentStatus(pi), raw: pi }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async capture(req: CaptureReq, creds: ProviderCreds): Promise<ProviderResult> {
    const stripe = newClient(creds)
    try {
      const pi = await stripe.paymentIntents.retrieve(req.providerPaymentId)
      // Already captured (retry after a timeout): success, don't capture twice.
      if (pi.status === 'succeeded') return { providerPaymentId: pi.id, status: 'captured', raw: pi }
      if (pi.status !== 'requires_capture') {
        throw new ProviderError('stripe', 'rejected', `Payment is not authorized (Stripe status ${pi.status})`, 'NOT_AUTHORIZED')
      }
      const captured = await stripe.paymentIntents.capture(
        pi.id,
        { amount_to_capture: req.amount },
        { idempotencyKey: `capture_${pi.id}` },
      )
      return { providerPaymentId: captured.id, status: intentStatus(captured), raw: captured }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async refund(req: RefundReq, creds: ProviderCreds): Promise<ProviderResult> {
    const stripe = newClient(creds)
    try {
      const pi = await stripe.paymentIntents.retrieve(req.providerPaymentId)
      if (pi.status !== 'succeeded') {
        throw new ProviderError('stripe', 'rejected', `Payment is not captured (Stripe status ${pi.status})`, 'NOT_CAPTURED')
      }
      // The refundKey is the idempotency key: a retry after a timeout returns the SAME refund.
      const refund = await stripe.refunds.create(
        { payment_intent: pi.id, amount: req.amount, metadata: { payment_id: req.paymentId } },
        { idempotencyKey: req.refundKey },
      )
      if (refund.status === 'failed' || refund.status === 'canceled') {
        throw new ProviderError('stripe', 'rejected', `Stripe refund ${refund.status}`, 'REFUND_FAILED')
      }
      // 'pending' / 'succeeded' / 'requires_action': Stripe accepted it; money moves later.
      return { providerPaymentId: pi.id, status: 'refunded', raw: refund }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async getStatus(ref: ProviderLookup, creds: ProviderCreds): Promise<ProviderResult | null> {
    const stripe = newClient(creds)
    try {
      if (ref.providerPaymentId) {
        const pi = await stripe.paymentIntents.retrieve(ref.providerPaymentId, { expand: ['latest_charge'] })
        return { providerPaymentId: pi.id, status: intentStatus(pi), raw: pi }
      }
      // No provider id stored (we timed out before saving it): find it by our id in metadata.
      const found = await stripe.paymentIntents.search({
        query: `metadata['payment_id']:'${ref.paymentId}'`,
        limit: 1,
        expand: ['data.latest_charge'],
      })
      const pi = found.data[0]
      if (pi) return { providerPaymentId: pi.id, status: intentStatus(pi), raw: pi }
      // Stripe search is eventually consistent ("typically within a minute").
      if (absenceIsDefinitive(ref.createdAt, STRIPE_SEARCH_LAG_MS)) return null
      throw lookupInconclusive('stripe')
    } catch (err) {
      throw toProviderError(err)
    }
  },

  verifyAndParseWebhook(rawBody: Buffer, headers: WebhookHeaders, creds: ProviderCreds): ProviderWebhookEvent {
    const signature = headerValue(headers, 'stripe-signature')
    if (!signature) throw new WebhookSignatureError()

    let event: { id: string; type: string; data: { object: unknown } }
    try {
      // Verifies the HMAC over the raw body AND the timestamp (replay protection, 5 min tolerance).
      event = newClient(creds).webhooks.constructEvent(rawBody, signature, creds.webhook_secret)
    } catch {
      throw new WebhookSignatureError()
    }

    const obj = event.data.object as {
      object?: string
      id?: string
      payment_intent?: string | null
      refunded?: boolean
      metadata?: Record<string, string>
    }
    let status = WEBHOOK_STATUS[event.type] ?? null
    // Only a FULL refund moves us to `refunded`.
    if (event.type === 'charge.refunded' && !obj.refunded) status = null

    const providerPaymentId = obj.object === 'payment_intent' ? (obj.id ?? null) : (obj.payment_intent ?? null)
    return {
      providerEventId: event.id,
      type: event.type,
      status,
      providerPaymentId,
      paymentId: obj.metadata?.['payment_id'] ?? null,
      raw: event,
    }
  },
}
