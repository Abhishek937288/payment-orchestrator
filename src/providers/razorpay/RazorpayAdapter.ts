import Razorpay from 'razorpay'
import { hmacSha256, safeEqual, sha256 } from '../../shared/crypto'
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
import { mapOrderStatus, mapPaymentStatus } from './statusMap'

const MAX_NOTES = 15
const MAX_NOTE_LEN = 256

// Razorpay notes: up to 15 keys, string|number values, max 256 chars each.
const toNotes = (metadata: Record<string, unknown>): Record<string, string | number> => {
  const notes: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(metadata).slice(0, MAX_NOTES)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'number') {
      notes[key] = value
    } else {
      const str = typeof value === 'string' ? value : JSON.stringify(value)
      notes[key] = str.slice(0, MAX_NOTE_LEN)
    }
  }
  return notes
}

type RazorpaySdkError = { statusCode: number | string; error?: { code?: string; description?: string } }

const isRazorpaySdkError = (err: unknown): err is RazorpaySdkError =>
  typeof err === 'object' && err !== null && 'statusCode' in err

// Turn any SDK failure into a ProviderError. Never copy the raw error (it can hold creds).
const toProviderError = (err: unknown): ProviderError => {
  if (err instanceof ProviderError) return err

  if (isRazorpaySdkError(err)) {
    const status = Number(err.statusCode)
    const code = err.error?.code
    const message = err.error?.description ?? 'Razorpay request failed'
    // 4xx: Razorpay refused (bad keys, invalid currency, ...). Definitely nothing created.
    // 5xx: Razorpay broke mid-request. The order may or may not exist.
    const kind = status >= 400 && status < 500 ? 'rejected' : 'unknown'
    return new ProviderError('razorpay', kind, message, code, status)
  }

  // No HTTP response at all (network error, or the SDK's normalizeError crashing on it).
  return new ProviderError('razorpay', 'unknown', 'Razorpay unreachable')
}

type RazorpayClient = InstanceType<typeof Razorpay>

// A fresh client per call: no merchant's keys outlive the request or leak to another merchant.
const newClient = (creds: ProviderCreds): RazorpayClient =>
  new Razorpay({ key_id: creds.key_id, key_secret: creds.key_secret })

// Only the fields we read; the SDK's full payment object fits this shape.
type RzpPayment = { id: string; status: string; refund_status?: string | null }

// We store the ORDER id (order_...), but capture/refund need the PAYMENT id (pay_...)
// the customer created by paying that order. Accepts either kind of reference.
const listPayments = async (client: RazorpayClient, ref: string): Promise<RzpPayment[]> => {
  if (ref.startsWith('order_')) {
    const { items } = await client.orders.fetchPayments(ref)
    return items
  }
  return [await client.payments.fetch(ref)]
}

// Orders appear in the list API (and its `receipt` filter) only after a delay.
export const RAZORPAY_LIST_LAG_MS = 30 * 60_000

// One order can hold several payment attempts. The order's status for US is the
// most advanced attempt: refunded > captured > authorized; all attempts failed → failed;
// no attempt yet → created (customer hasn't paid).
export const deriveOrderStatus = (payments: readonly RzpPayment[]): PaymentStatus => {
  if (payments.some((p) => p.status === 'refunded' || p.refund_status === 'full')) return 'refunded'
  if (payments.some((p) => p.status === 'captured')) return 'captured'
  if (payments.some((p) => p.status === 'authorized')) return 'authorized'
  if (payments.length > 0 && payments.every((p) => p.status === 'failed')) return 'failed'
  return 'created'
}

// Razorpay event → the status it proves. `payment.failed` is deliberately NOT mapped:
// a failed attempt doesn't fail the order (the customer can retry with another card);
// the reconciler decides `failed` from all attempts (deriveOrderStatus).
const WEBHOOK_STATUS: Record<string, PaymentStatus> = {
  'payment.authorized': 'authorized',
  'payment.captured': 'captured',
  'order.paid': 'captured',
  'refund.processed': 'refunded',
}

type RzpWebhookBody = {
  event?: string
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; status?: string; refund_status?: string | null } }
    order?: { entity?: { id?: string; receipt?: string } }
    refund?: { entity?: { payment_id?: string } }
  }
}

export const razorpayAdapter: PaymentProvider = {
  name: 'razorpay',

  async createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult> {
    const client = newClient(creds)

    try {
      const order = await client.orders.create({
        amount: req.amount,     // already in paise; do NOT multiply by 100
        currency: req.currency,
        receipt: req.paymentId, // our pay_... id (36 chars, limit 40): provider-side reference
        notes: toNotes(req.metadata),
      })

      return {
        providerPaymentId: order.id, // order_...
        status: mapOrderStatus(order.status),
        raw: order,
      }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async capture(req: CaptureReq, creds: ProviderCreds): Promise<ProviderResult> {
    const client = newClient(creds)

    try {
      const payments = await listPayments(client, req.providerPaymentId)

      // Already captured (auto-capture, or a retry after a timeout): success, don't capture twice.
      const alreadyCaptured = payments.find((p) => p.status === 'captured')
      if (alreadyCaptured) {
        return { providerPaymentId: req.providerPaymentId, status: 'captured', raw: alreadyCaptured }
      }

      const authorized = payments.find((p) => p.status === 'authorized')
      if (!authorized) {
        throw new ProviderError('razorpay', 'rejected', 'No authorized payment to capture', 'NOT_AUTHORIZED')
      }

      const captured = await client.payments.capture(authorized.id, req.amount, req.currency)
      return {
        providerPaymentId: req.providerPaymentId, // keep the reference we store (order_...)
        status: mapPaymentStatus(captured.status),
        raw: captured,
      }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async refund(req: RefundReq, creds: ProviderCreds): Promise<ProviderResult> {
    const client = newClient(creds)

    try {
      const payments = await listPayments(client, req.providerPaymentId)
      // The captured payment (a partially refunded one is still `captured`; fully refunded is `refunded`).
      const captured = payments.find((p) => p.status === 'captured' || p.status === 'refunded')
      if (!captured) {
        throw new ProviderError('razorpay', 'rejected', 'No captured payment to refund', 'NOT_CAPTURED')
      }

      // Idempotency: a refund carrying this refundKey as its receipt already exists → it's ours
      // (a retry after a timeout). Return it instead of refunding again.
      const existing = await client.payments.fetchMultipleRefund(captured.id, { count: 100 })
      const prior = existing.items.find((r) => r.receipt === req.refundKey)
      const refund =
        prior ??
        (await client.payments.refund(captured.id, {
          amount: req.amount,
          receipt: req.refundKey,
          notes: { payment_id: req.paymentId },
        }))

      // 'pending' and 'processed' both mean Razorpay accepted it; money moves later.
      if (refund.status === 'failed') {
        throw new ProviderError('razorpay', 'rejected', 'Razorpay refund failed', 'REFUND_FAILED')
      }

      return { providerPaymentId: req.providerPaymentId, status: 'refunded', raw: refund }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  async getStatus(ref: ProviderLookup, creds: ProviderCreds): Promise<ProviderResult | null> {
    const client = newClient(creds)

    try {
      let orderId = ref.providerPaymentId ?? null
      if (!orderId) {
        // No provider id stored (e.g. we timed out before saving it): find the order by
        // our id, which createPayment sent as the order `receipt`.
        const { items } = await client.orders.all({ receipt: ref.paymentId, count: 1 })
        orderId = items[0]?.id ?? null
        if (!orderId) {
          // Razorpay's order list lags (observed: minutes). Absence is only proof later.
          if (absenceIsDefinitive(ref.createdAt, RAZORPAY_LIST_LAG_MS)) return null
          throw lookupInconclusive('razorpay')
        }
      }

      const payments = await listPayments(client, orderId)
      return { providerPaymentId: orderId, status: deriveOrderStatus(payments), raw: payments }
    } catch (err) {
      throw toProviderError(err)
    }
  },

  verifyAndParseWebhook(rawBody: Buffer, headers: WebhookHeaders, creds: ProviderCreds): ProviderWebhookEvent {
    // Razorpay signs the exact raw body: hex HMAC-SHA256 with the webhook secret.
    const signature = headerValue(headers, 'x-razorpay-signature')
    if (!signature || !safeEqual(hmacSha256(creds.webhook_secret, rawBody), signature)) {
      throw new WebhookSignatureError()
    }

    const body = JSON.parse(rawBody.toString('utf8')) as RzpWebhookBody
    const type = body.event ?? 'unknown'
    const payment = body.payload?.payment?.entity
    const order = body.payload?.order?.entity

    let status = WEBHOOK_STATUS[type] ?? null
    // Only a FULL refund moves us to `refunded` (partial refunds aren't modelled).
    if (type === 'refund.processed' && !(payment?.status === 'refunded' || payment?.refund_status === 'full')) {
      status = null
    }

    return {
      // Razorpay sends a unique id per event in this header; fall back to the body hash.
      providerEventId: headerValue(headers, 'x-razorpay-event-id') ?? sha256(rawBody),
      type,
      status,
      providerPaymentId: payment?.order_id ?? order?.id ?? null, // we store the ORDER id
      paymentId: order?.receipt ?? null, // our pay_... (order.paid carries the order entity)
      raw: body,
    }
  },
}