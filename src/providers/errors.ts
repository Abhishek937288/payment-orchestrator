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

// "Not found by our reference" from an eventually-consistent provider search, too soon to
// trust. Treated like any unknown outcome: never fail over, let the reconciler settle it.
export const LOOKUP_INCONCLUSIVE = 'LOOKUP_INCONCLUSIVE'
export const lookupInconclusive = (provider: ProviderName) =>
  new ProviderError(provider, 'unknown', `${provider} cannot confirm yet whether the payment exists`, LOOKUP_INCONCLUSIVE)

// Absence is only definitive once the payment is older than the provider's index lag.
export const absenceIsDefinitive = (createdAt: Date | undefined, lagMs: number) =>
  createdAt !== undefined && Date.now() - createdAt.getTime() > lagMs
