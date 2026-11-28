// The contract every payment gateway adapter implements.
// This layer knows nothing about our DB: no imports from modules/ or config/db.

export type ProviderName = 'razorpay' | 'stripe'

// Our internal payment statuses. Adapters translate provider statuses into these
// (see razorpay/statusMap.ts in 3.2).
export type PaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'refunded'

// Decrypted credentials, in memory only. Never log, cache or return them.
export type ProviderCreds = {
  key_id: string
  key_secret: string
  webhook_secret: string
}

export type CreatePaymentReq = {
  paymentId: string // our pay_... id; sent as the provider-side reference (Razorpay `receipt`)
  amount: number // smallest currency unit (paise / cents); already validated as int > 0
  currency: string // ISO 4217, uppercase, e.g. 'INR'
  metadata: Record<string, unknown>
}

export type CaptureReq = {
  providerPaymentId: string // what we stored: Razorpay order_... (pay_... also accepted)
  amount: number // smallest unit; must equal the authorized amount
  currency: string // ISO 4217, required by Razorpay capture
}

export type RefundReq = {
  providerPaymentId: string // what we stored: Razorpay order_... (pay_... also accepted)
  amount: number // full refund: the whole captured amount, smallest unit
  paymentId: string // our pay_... id, sent as the refund receipt for traceability
}

// Normalized result returned by every adapter.
export type ProviderResult = {
  providerPaymentId: string // Razorpay order_... / Stripe pi_...
  status: PaymentStatus // already mapped to OUR status
  raw: unknown // original response, for debugging only; may hold customer data, so don't log as-is
}

export interface PaymentProvider {
  readonly name: ProviderName
  createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult>
  // Both must be safe to retry: if the provider already shows the action done, return success.
  capture(req: CaptureReq, creds: ProviderCreds): Promise<ProviderResult>
  refund(req: RefundReq, creds: ProviderCreds): Promise<ProviderResult> // full refund only
  // Phase 9:      verifyAndParseWebhook(rawBody, headers, creds)
  // Phase 10/11:  getStatus(providerRef, creds)
}