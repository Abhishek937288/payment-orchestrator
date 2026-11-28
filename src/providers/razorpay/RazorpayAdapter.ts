import Razorpay from 'razorpay'
import { ProviderError } from '../errors'
import type {
  CaptureReq,
  CreatePaymentReq,
  PaymentProvider,
  ProviderCreds,
  ProviderResult,
  RefundReq,
} from '../PaymentProvider'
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

      // Already fully refunded (retry after a timeout): success, don't refund twice.
      const alreadyRefunded = payments.find((p) => p.status === 'refunded' || p.refund_status === 'full')
      if (alreadyRefunded) {
        return { providerPaymentId: req.providerPaymentId, status: 'refunded', raw: alreadyRefunded }
      }

      const captured = payments.find((p) => p.status === 'captured')
      if (!captured) {
        throw new ProviderError('razorpay', 'rejected', 'No captured payment to refund', 'NOT_CAPTURED')
      }

      // Full refund: amount explicit (= whole payment) so a mismatch is rejected, not partial.
      const refund = await client.payments.refund(captured.id, {
        amount: req.amount,
        receipt: req.paymentId,
      })

      // 'pending' and 'processed' both mean Razorpay accepted it; money moves later.
      if (refund.status === 'failed') {
        throw new ProviderError('razorpay', 'rejected', 'Razorpay refund failed', 'REFUND_FAILED')
      }

      return { providerPaymentId: req.providerPaymentId, status: 'refunded', raw: refund }
    } catch (err) {
      throw toProviderError(err)
    }
  },
}