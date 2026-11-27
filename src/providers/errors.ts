import type { ProviderName } from './PaymentProvider'

// 'rejected' = the provider definitely refused (4xx: bad keys, bad currency). Nothing was created.
// 'unknown'  = no clear answer (network error, timeout, 5xx). The order MAY exist.
//              Never mark the payment failed on this; the reconciler / getStatus settles it.
export type ProviderErrorKind = 'rejected' | 'unknown'

export class ProviderError extends Error {
  constructor(
    public readonly provider: ProviderName,
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly providerCode?: string, // e.g. 'BAD_REQUEST_ERROR'
    public readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

// Timed out waiting for the provider. Outcome unknown: the request may still succeed upstream.
export class ProviderTimeoutError extends ProviderError {
  constructor(provider: ProviderName, ms: number) {
    super(provider, 'unknown', `${provider} did not respond within ${ms} ms`, 'TIMEOUT')
    this.name = 'ProviderTimeoutError'
  }
}
