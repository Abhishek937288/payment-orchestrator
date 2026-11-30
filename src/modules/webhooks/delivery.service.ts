// 8.4: sending one outbound webhook and recording the outcome.
import type { Producer } from 'kafkajs'
import { db, type Db } from '../../config/db'
import { PRODUCER_ACKS, TOPICS } from '../../config/kafka'
import type { PaymentEvent } from '../../events/eventTypes'
import { logger } from '../../shared/logger'
import { MAX_ATTEMPTS, nextRetryDelayMs } from '../../webhooks/backoff'
import { SIGNATURE_HEADER, signPayload } from '../../webhooks/signature'
import { deliveryRepo, type DeliveryState } from './delivery.repo'
import { webhookEndpointService, type WebhookTarget } from './webhookEndpoint.service'

export const SEND_TIMEOUT_MS = 5_000

type DeliveryRow = NonNullable<Awaited<ReturnType<typeof deliveryRepo.findById>>>

export type SendOutcome = { ok: boolean; statusCode: number | null; error: string | null }

// POST the event, signed. 2xx = delivered; anything else (or no answer in 5 s) = failed attempt.
export const sendWebhook = async (target: WebhookTarget, event: PaymentEvent): Promise<SendOutcome> => {
  const rawBody = JSON.stringify(event)
  try {
    const res = await fetch(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'payment-orchestrator-webhooks/1.0',
        [SIGNATURE_HEADER]: signPayload(target.secret, rawBody),
        'X-Event-Id': event.eventId,
        'X-Event-Type': event.type,
      },
      body: rawBody,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      redirect: 'manual', // never follow redirects to somewhere the merchant didn't register
    })
    await res.body?.cancel().catch(() => {})
    return res.ok
      ? { ok: true, statusCode: res.status, error: null }
      : { ok: false, statusCode: res.status, error: `HTTP ${res.status}` }
  } catch (err) {
    const name = (err as Error).name
    const error = name === 'TimeoutError' ? `timeout after ${SEND_TIMEOUT_MS} ms` : `network error: ${(err as Error).message}`
    return { ok: false, statusCode: null, error }
  }
}

const publishExhausted = async (producer: Producer | undefined, delivery: DeliveryRow, lastError: string | null) => {
  if (!producer) return
  await producer.send({
    topic: TOPICS.DLQ,
    acks: PRODUCER_ACKS,
    messages: [
      {
        key: delivery.merchantId,
        value: JSON.stringify(delivery.payload),
        headers: {
          'dlq-source': 'webhook-service',
          'dlq-reason': `webhook delivery ${delivery.id} failed after ${MAX_ATTEMPTS} attempts: ${lastError ?? 'unknown'}`,
          'delivery-id': delivery.id,
        },
      },
    ],
  })
}

// Make one attempt for a delivery and record it.
//  - mode 'scheduled': normal flow (first send / retry worker). Failure → next backoff
//    slot, or `failed` + DLQ after the last attempt.
//  - mode 'replay': a manual replay (8.7). Success → delivered; failure leaves a failed
//    delivery failed (no new automatic retries) and keeps a retrying one on its schedule.
export const attemptDelivery = async (
  delivery: DeliveryRow,
  opts: { mode: 'scheduled' | 'replay'; producer?: Producer; conn?: Db } = { mode: 'scheduled' },
): Promise<DeliveryRow> => {
  const conn = opts.conn ?? db
  const event = delivery.payload as unknown as PaymentEvent
  const attempt = delivery.attempt + 1

  const target = await webhookEndpointService.loadTarget(delivery.merchantId)
  const outcome: SendOutcome = target
    ? await sendWebhook(target, event)
    : { ok: false, statusCode: null, error: 'no webhook endpoint configured' }

  let state: DeliveryState
  let nextRetryAt: Date | null = null
  if (outcome.ok) {
    state = 'delivered'
  } else if (opts.mode === 'replay' && delivery.state === 'failed') {
    state = 'failed'
  } else if (opts.mode === 'replay' && delivery.state === 'delivered') {
    state = 'delivered' // a failed re-send of something already delivered doesn't undo it
  } else {
    const delay = nextRetryDelayMs(attempt)
    if (delay === null) {
      state = 'failed'
    } else {
      state = 'retrying'
      nextRetryAt = new Date(Date.now() + delay)
    }
  }

  const updated = await deliveryRepo.recordAttempt(conn, delivery.id, delivery.attempt, {
    attempt,
    state,
    lastStatusCode: outcome.statusCode,
    lastError: outcome.error,
    nextRetryAt,
  })

  logger.info(
    { deliveryId: delivery.id, eventId: delivery.eventId, attempt, state, statusCode: outcome.statusCode, error: outcome.error },
    'webhook delivery attempt',
  )

  if (state === 'failed' && delivery.state !== 'failed' && opts.mode === 'scheduled') {
    await publishExhausted(opts.producer, delivery, outcome.error)
  }

  // null = someone else recorded this attempt first (lost race): return the fresh row.
  return updated ?? (await deliveryRepo.findById(conn, delivery.id)) ?? delivery
}

export const toPublicDelivery = (d: DeliveryRow) => ({
  id: d.id,
  event_id: d.eventId,
  event_type: (d.payload as { type?: string } | null)?.type ?? null,
  payment_id: (d.payload as { paymentId?: string } | null)?.paymentId ?? null,
  state: d.state,
  attempt: d.attempt,
  last_status_code: d.lastStatusCode,
  last_error: d.lastError,
  next_retry_at: d.nextRetryAt?.toISOString() ?? null,
  created_at: d.createdAt.toISOString(),
  updated_at: d.updatedAt.toISOString(),
})
