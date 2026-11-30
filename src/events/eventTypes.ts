// 6.1: the payment event envelope. Every status change produces exactly one of these,
// written to the outbox in the same transaction and published to Kafka by the relay.
import type { PaymentStatus } from '../config/db'
import { ID_PREFIXES, newId } from '../shared/ids'

export const PAYMENT_EVENT_TYPES = [
  'payment.created',
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'payment.refunded',
  'payment.partially_refunded', // 12.5: money returned, payment stays `captured`
] as const

export type PaymentEventType = (typeof PAYMENT_EVENT_TYPES)[number]

// Status → the event announcing it. Record<> makes a new status a compile error until mapped.
export const EVENT_FOR_STATUS: Record<PaymentStatus, PaymentEventType> = {
  created: 'payment.created',
  authorized: 'payment.authorized',
  captured: 'payment.captured',
  failed: 'payment.failed',
  refunded: 'payment.refunded',
}

export type PaymentEventData = {
  amount: number // smallest currency unit
  amountRefunded: number // total refunded so far, including this event's refund
  refundAmount?: number // refund events only: the amount returned by THIS refund
  currency: string
  status: PaymentStatus
  provider: string | null
  providerPaymentId: string | null
}

export type PaymentEvent = {
  eventId: string // evt_...; consumers dedupe on this
  type: PaymentEventType
  paymentId: string // also the Kafka key, so one payment's events stay ordered
  merchantId: string
  version: number // payment.version after this change: lets consumers order or skip stale events
  ts: string // ISO time the change was committed
  requestId?: string // 12.3: the API request that caused it, when there was one
  data: PaymentEventData
}

// Only the payment fields an event needs (works with any payment row shape).
export type EventSourcePayment = {
  id: string
  merchantId: string
  amount: bigint
  amountRefunded: bigint
  currency: string
  status: PaymentStatus
  provider: string | null
  providerPaymentId: string | null
  version: number
}

export const isPaymentEventType = (t: string): t is PaymentEventType =>
  (PAYMENT_EVENT_TYPES as readonly string[]).includes(t)

export const buildPaymentEvent = (
  payment: EventSourcePayment,
  requestId?: string,
  overrides: { type?: PaymentEventType; refundAmount?: bigint } = {},
): PaymentEvent => ({
  eventId: newId(ID_PREFIXES.event),
  type: overrides.type ?? EVENT_FOR_STATUS[payment.status],
  paymentId: payment.id,
  merchantId: payment.merchantId,
  version: payment.version,
  ts: new Date().toISOString(),
  ...(requestId ? { requestId } : {}),
  data: {
    amount: Number(payment.amount),
    amountRefunded: Number(payment.amountRefunded),
    ...(overrides.refundAmount !== undefined ? { refundAmount: Number(overrides.refundAmount) } : {}),
    currency: payment.currency.trim(),
    status: payment.status,
    provider: payment.provider,
    providerPaymentId: payment.providerPaymentId,
  },
})

// Parse and minimally validate an event read from Kafka. Throws on garbage so the
// consumer can route it to the DLQ instead of crashing.
export const parsePaymentEvent = (raw: string): PaymentEvent => {
  const e = JSON.parse(raw) as Partial<PaymentEvent>
  if (
    typeof e.eventId !== 'string' ||
    typeof e.type !== 'string' ||
    !isPaymentEventType(e.type) ||
    typeof e.paymentId !== 'string' ||
    typeof e.merchantId !== 'string' ||
    typeof e.data !== 'object' ||
    e.data === null
  ) {
    throw new Error('malformed payment event')
  }
  return e as PaymentEvent
}
