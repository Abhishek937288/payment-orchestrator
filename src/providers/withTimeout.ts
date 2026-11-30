import { ProviderTimeoutError } from './errors'
import type { ProviderName } from './PaymentProvider'

export const PROVIDER_TIMEOUT_MS = 10_000

// Overridable for tests and demos (e.g. PROVIDER_TIMEOUT_MS=2000), read at call time.
export const providerTimeoutMs = (): number => Number(process.env['PROVIDER_TIMEOUT_MS'] ?? PROVIDER_TIMEOUT_MS)

// Races a provider call against a timer. It does NOT cancel the underlying request
// (the Razorpay SDK can't abort), so a timeout means "unknown", never "failed".
export const withTimeout = <T>(
  provider: ProviderName,
  promise: Promise<T>,
  ms: number = providerTimeoutMs(),
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderTimeoutError(provider, ms)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}