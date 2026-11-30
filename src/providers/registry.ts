import { httpError } from '../shared/errors'
import type { PaymentProvider, ProviderName } from './PaymentProvider'
import { razorpayAdapter } from './razorpay/RazorpayAdapter'
import { stripeAdapter } from './stripe/StripeAdapter'

// Name → adapter instance. Adapters are stateless (creds arrive with each call),
// so one instance safely serves every merchant.
// Partial: 'stripe' is a valid DB enum value before its adapter exists (Phase 10).
const providers: Partial<Record<ProviderName, PaymentProvider>> = {
  razorpay: razorpayAdapter,
  stripe: stripeAdapter, // Phase 10
}

export const getProvider = (name: ProviderName): PaymentProvider => {
  const provider = providers[name]
  if (!provider) {
    throw httpError(422, 'provider_not_supported', `Provider ${name} is not available`)
  }
  return provider
}

// True when an adapter exists for this provider (e.g. false for 'stripe' until Phase 10).
export const isSupported = (name: ProviderName): boolean => providers[name] !== undefined