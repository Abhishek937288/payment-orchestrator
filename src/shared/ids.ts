import { randomBytes } from 'node:crypto'

// Prefixed IDs (Stripe style) so an ID's kind is obvious in logs, webhooks and URLs.
export const ID_PREFIXES = {
  merchant: 'mer',
providerConfig: 'prv',   // was 'pcf'; matches the plan's example response (prv_...),
  payment: 'pay',
  event: 'evt',
  webhookDelivery: 'whd',
} as const

export type IdPrefix = (typeof ID_PREFIXES)[keyof typeof ID_PREFIXES]

// 16 random bytes (128 bits) as hex: collision-safe without a DB round trip.
export const newId = (prefix: IdPrefix): string => `${prefix}_${randomBytes(16).toString('hex')}`
