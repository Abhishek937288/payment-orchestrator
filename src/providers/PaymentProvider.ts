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
  amount: number // amount of THIS refund, smallest unit (12.5: may be partial)
  paymentId: string // our pay_... id
  // Unique per refund slot (derived from payment id + amount already refunded before it).
  // Provider-side idempotency: Stripe idempotency key / Razorpay refund receipt. A retried
  // call with the same key never creates a second refund.
  refundKey: string
}

// Normalized result returned by every adapter.
export type ProviderResult = {
  providerPaymentId: string // Razorpay order_... / Stripe pi_...
  status: PaymentStatus // already mapped to OUR status
  raw: unknown // original response, for debugging only; may hold customer data, so don't log as-is
}

// How to find a payment at the provider: by the provider's own id when we have it,
// otherwise by OUR id (sent as Razorpay `receipt` / Stripe metadata at creation).
export type ProviderLookup = {
  paymentId: string
  providerPaymentId?: string | null
  // When our payment was created. Provider search/list APIs are eventually consistent:
  // "not found by our reference" only PROVES absence once the payment is older than the
  // provider's indexing lag. Younger than that, the adapter must answer "inconclusive".
  createdAt?: Date
}

export type WebhookHeaders = Record<string, string | string[] | undefined>

// A verified, normalized provider webhook.
export type ProviderWebhookEvent = {
  providerEventId: string // dedupe key (provider_webhook_events PK)
  type: string // provider's event name, e.g. 'payment.captured' / 'payment_intent.succeeded'
  status: PaymentStatus | null // our status this event proves; null = nothing to apply (logged, acked)
  providerPaymentId: string | null // Razorpay order_... / Stripe pi_...
  paymentId: string | null // our pay_... when the provider echoes it back (receipt / metadata)
  raw: unknown
}

// Thrown when a webhook's signature does not verify: the route answers 400.
export class WebhookSignatureError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message)
    this.name = 'WebhookSignatureError'
  }
}

export interface PaymentProvider {
  readonly name: ProviderName
  createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult>
  // Both must be safe to retry: if the provider already shows the action done, return success.
  capture(req: CaptureReq, creds: ProviderCreds): Promise<ProviderResult>
  refund(req: RefundReq, creds: ProviderCreds): Promise<ProviderResult> // full or partial (12.5)
  // Current status at the provider; null = the provider DEFINITELY has no record of this
  // payment. Throws ProviderError(kind 'unknown', code LOOKUP_INCONCLUSIVE) when it can't
  // tell yet. Used after a timeout (10.4) and by the reconciler (11).
  getStatus(ref: ProviderLookup, creds: ProviderCreds): Promise<ProviderResult | null>
  // Verify the signature over the RAW body, then normalize. Throws WebhookSignatureError.
  verifyAndParseWebhook(rawBody: Buffer, headers: WebhookHeaders, creds: ProviderCreds): ProviderWebhookEvent
}