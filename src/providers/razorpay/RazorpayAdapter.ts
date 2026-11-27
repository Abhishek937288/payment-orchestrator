import Razorpay from 'razorpay'
import { ProviderError } from '../errors'
import type { CreatePaymentReq, PaymentProvider, ProviderCreds, ProviderResult } from '../PaymentProvider'
import { mapOrderStatus } from './statusMap'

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

export const razorpayAdapter: PaymentProvider = {
  name: 'razorpay',

  async createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult> {
    // A fresh client per call: no merchant's keys outlive the request or leak to another merchant.
    const client = new Razorpay({ key_id: creds.key_id, key_secret: creds.key_secret })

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
}