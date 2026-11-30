import type { PaymentStatus } from '../PaymentProvider'
import { ProviderError } from '../errors'

// Stripe PaymentIntent statuses (we create intents with capture_method: 'manual').
type StripeIntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'succeeded'
  | 'canceled'

// Record<...> makes TypeScript error if a status is missing.
const INTENT_STATUS: Record<StripeIntentStatus, PaymentStatus> = {
  requires_payment_method: 'created', // waiting for the customer (also after a declined card: they can retry)
  requires_confirmation: 'created',
  requires_action: 'created', // 3DS etc.
  processing: 'created',
  requires_capture: 'authorized', // funds held, waiting for our capture
  succeeded: 'captured',
  canceled: 'failed',
}

export const mapIntentStatus = (s: string): PaymentStatus => {
  const status = INTENT_STATUS[s as StripeIntentStatus]
  if (!status) throw new ProviderError('stripe', 'unknown', `Unknown Stripe PaymentIntent status: ${s}`)
  return status
}
