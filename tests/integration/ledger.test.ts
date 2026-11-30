// Phase 7: ledger consumer. Idempotent on eventId, poison messages go to the DLQ.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../../src/config/db'
import { createProducer, kafka, PRODUCER_ACKS, TOPICS } from '../../src/config/kafka'
import { buildPaymentEvent, type PaymentEvent } from '../../src/events/eventTypes'
import { ledgerRepo } from '../../src/modules/ledger/ledger.repo'
import { paymentRepo } from '../../src/modules/payments/payment.repo'
import { ID_PREFIXES, newId } from '../../src/shared/ids'
import { handleLedgerEvent } from '../../src/workers/ledger.consumer'
import { closeConnections, createTestMerchant, deleteTestMerchants, spawnWorker, stopWorker, waitFor } from './helpers'

let merchantId: string
const producer = createProducer()

const newCapturedEvent = async (): Promise<PaymentEvent> => {
  const payment = await paymentRepo.insert(db, {
    id: newId(ID_PREFIXES.payment),
    merchantId,
    amount: 50_000n,
    currency: 'INR',
    metadata: {},
    status: 'captured',
  })
  return buildPaymentEvent(payment)
}

const publish = (key: string, value: string) =>
  producer.send({ topic: TOPICS.PAYMENT_EVENTS, acks: PRODUCER_ACKS, messages: [{ key, value }] })

beforeAll(async () => {
  merchantId = (await createTestMerchant('ledger')).merchantId
  await producer.connect()
})

afterAll(async () => {
  await producer.disconnect()
  await deleteTestMerchants()
  await closeConnections()
})

describe('ledger handler', () => {
  it('7.5: the same event handled twice → exactly one ledger row', async () => {
    const event = await newCapturedEvent()
    await handleLedgerEvent(event)
    await handleLedgerEvent(event)
    await Promise.all([handleLedgerEvent(event), handleLedgerEvent(event)]) // and concurrently

    const rows = await ledgerRepo.listByPayment(db, event.paymentId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.type).toBe('charge')
    expect(rows[0]!.amount).toBe(50_000n)
  })

  it('refund event → a refund entry; created/authorized/failed → nothing', async () => {
    const captured = await newCapturedEvent()
    const refunded: PaymentEvent = { ...captured, eventId: newId(ID_PREFIXES.event), type: 'payment.refunded' }
    await handleLedgerEvent(captured)
    await handleLedgerEvent(refunded)
    for (const type of ['payment.created', 'payment.authorized', 'payment.failed'] as const) {
      await handleLedgerEvent({ ...captured, eventId: newId(ID_PREFIXES.event), type })
    }
    const rows = await ledgerRepo.listByPayment(db, captured.paymentId)
    expect(rows.map((r) => r.type)).toEqual(['charge', 'refund'])
  })
})

describe('ledger-service process (real Kafka)', () => {
  it('7.5 + 7.3: duplicate delivery → one row; poison messages → DLQ, consumer keeps going', async () => {
    const ledger = spawnWorker('src/entrypoints/ledger.ts')

    // DLQ watcher with its own group, from the latest offset.
    const dlq: Array<{ reason: string; value: string }> = []
    const dlqConsumer = kafka.consumer({ groupId: `it-dlq-${Date.now()}` })
    await dlqConsumer.connect()
    await dlqConsumer.subscribe({ topic: TOPICS.DLQ, fromBeginning: false })
    await dlqConsumer.run({
      eachMessage: async ({ message }) => {
        dlq.push({ reason: message.headers?.['dlq-reason']?.toString() ?? '', value: message.value?.toString() ?? '' })
      },
    })
    await new Promise((r) => setTimeout(r, 3_000)) // let the DLQ consumer join its group

    try {
      const event = await newCapturedEvent()
      const malformedMarker = `not-json-${Date.now()}`
      const orphan: PaymentEvent = { ...event, eventId: newId(ID_PREFIXES.event), paymentId: `pay_missing_${Date.now()}` }

      await publish(event.paymentId, JSON.stringify(event))
      await publish(orphan.paymentId, JSON.stringify(orphan)) // FK violation: payment doesn't exist
      await publish('poison', malformedMarker) // not an event at all
      await publish(event.paymentId, JSON.stringify(event)) // duplicate delivery

      // Both poison messages reach the DLQ...
      await waitFor(async () => dlq.some((d) => d.value === malformedMarker) && dlq.some((d) => d.value.includes(orphan.eventId)), 90_000, 500)
      expect(dlq.find((d) => d.value === malformedMarker)!.reason).toMatch(/malformed/)

      // ...and the consumer kept going: exactly one ledger row for the duplicated event.
      const rows = await waitFor(async () => {
        const r = await ledgerRepo.listByPayment(db, event.paymentId)
        return r.length > 0 ? r : null
      }, 60_000)
      await new Promise((r) => setTimeout(r, 2_000)) // give the duplicate time to (not) land
      expect(await ledgerRepo.listByPayment(db, event.paymentId)).toHaveLength(1)
      expect(rows[0]!.eventId).toBe(event.eventId)
    } finally {
      await dlqConsumer.disconnect()
      await stopWorker(ledger)
    }
  }, 240_000)
})
