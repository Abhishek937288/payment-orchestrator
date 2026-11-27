import type { PaymentStatus } from '../PaymentProvider'
import { ProviderError } from '../errors'

// Literal unions copied from the SDK types (orders.d.ts / payments.d.ts),
// so we don't deep-import from razorpay/dist/types.
type RazorpayOrderStatus = 'created' | 'attempted' | 'paid'
type RazorpayPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed'

// Record<...> makes TypeScript error if a status is missing.
const ORDER_STATUS: Record<RazorpayOrderStatus, PaymentStatus> = {
  created: 'created',   // order exists, customer hasn't paid yet
  attempted: 'created', // a payment attempt was made but hasn't succeeded; still pending
  paid: 'captured',     // a payment against this order was captured
}

// Used from Phase 9 (webhooks) and Phase 11 (reconciler).
const PAYMENT_STATUS: Record<RazorpayPaymentStatus, PaymentStatus> = {
  created: 'created',
  authorized: 'authorized',
  captured: 'captured',
  refunded: 'refunded',
  failed: 'failed',
}

const lookup = <K extends string>(map: Record<K, PaymentStatus>, value: string, kind: string): PaymentStatus => {
  const status = map[value as K]
  if (!status) {
    // An unexpected value from the provider: don't guess, surface it.
    throw new ProviderError('razorpay', 'unknown', `Unknown Razorpay ${kind} status: ${value}`)
  }
  return status
}

export const mapOrderStatus = (s: string) => lookup(ORDER_STATUS, s, 'order')
export const mapPaymentStatus = (s: string) => lookup(PAYMENT_STATUS, s, 'payment')