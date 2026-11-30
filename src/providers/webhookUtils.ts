import type { WebhookHeaders } from './PaymentProvider'

// Header lookup that tolerates Node's lower-casing and repeated headers.
export const headerValue = (headers: WebhookHeaders, name: string): string | undefined => {
  const v = headers[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}
