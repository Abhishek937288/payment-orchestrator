// 6.6: kill the relay mid-run, restart it, verify no event is lost (duplicates are fine)
// and each payment's events stay in order. Real relay processes, real DB, real Kafka.
import { afterAll, describe, expect, it } from 'vitest'
import { db } from '../../src/config/db'
import type { PaymentEvent } from '../../src/events/eventTypes'
import { outboxRepo } from '../../src/modules/outbox/outbox.repo'
import { ID_PREFIXES, newId } from '../../src/shared/ids'
import { closeConnections, collectPaymentEvents, spawnWorker, stopWorker, waitFor } from './helpers'

const RUN = Date.now().toString(36)
const PAYMENTS = Array.from({ length: 4 }, (_, i) => `pay_relaytest_${RUN}_${i}`)
const EVENTS_PER_PAYMENT = 10
const TOTAL = PAYMENTS.length * EVENTS_PER_PAYMENT

const eventIds: string[] = []

const publishedCount = async () =>
  (await db.orm.public.Outbox.where((o) => o.eventId.in(eventIds)).where({ published: true }).select('id').all()).length

afterAll(async () => {
  await db.orm.public.Outbox.where((o) => o.eventId.in(eventIds)).deleteAndCount()
  await closeConnections()
})

describe('outbox relay crash safety', () => {
  it('6.6: SIGKILL mid-run, restart → every event published, per-payment order kept', async () => {
    // Synthetic events (no real merchant/payment: consumers skip them). `version` = sequence
    // number, so ordering per payment can be checked on the Kafka side.
    for (let seq = 0; seq < EVENTS_PER_PAYMENT; seq++) {
      for (const paymentId of PAYMENTS) {
        const event: PaymentEvent = {
          eventId: newId(ID_PREFIXES.event),
          type: 'payment.created',
          paymentId,
          merchantId: `mer_relaytest_${RUN}`,
          version: seq,
          ts: new Date().toISOString(),
          data: { amount: 100, amountRefunded: 0, currency: 'INR', status: 'created', provider: null, providerPaymentId: null },
        }
        eventIds.push(event.eventId)
        await outboxRepo.insertOutbox(db, event)
      }
    }

    // Tiny batches so the run takes long enough to kill it in the middle.
    const env = { RELAY_BATCH_SIZE: '2', RELAY_POLL_MS: '50' }
    const first = spawnWorker('src/entrypoints/relay.ts', env)
    await waitFor(async () => (await publishedCount()) >= 6, 60_000, 100)
    await stopWorker(first, 'SIGKILL') // no graceful shutdown: a real crash

    const afterCrash = await publishedCount()
    expect(afterCrash).toBeGreaterThan(0)
    expect(afterCrash).toBeLessThan(TOTAL) // it really died mid-run

    const second = spawnWorker('src/entrypoints/relay.ts', env)
    try {
      await waitFor(async () => (await publishedCount()) === TOTAL, 120_000, 250)
    } finally {
      await stopWorker(second)
    }

    // Kafka side: every event arrived (duplicates allowed).
    const wanted = new Set(eventIds)
    const msgs = await collectPaymentEvents(
      (m) => new Set(m.filter((x) => wanted.has(x.value?.eventId)).map((x) => x.value.eventId)).size === TOTAL,
      90_000,
    )
    const ours = msgs.filter((m) => wanted.has(m.value?.eventId))
    expect(new Set(ours.map((m) => m.value.eventId)).size).toBe(TOTAL)

    // Keyed by paymentId: one partition per payment, and versions in order of first arrival.
    for (const paymentId of PAYMENTS) {
      const forPayment = ours.filter((m) => m.key === paymentId)
      expect(new Set(forPayment.map((m) => m.partition)).size).toBe(1)
      const firstSeen: number[] = []
      for (const m of forPayment.sort((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)))) {
        if (!firstSeen.includes(m.value.version)) firstSeen.push(m.value.version)
      }
      expect(firstSeen).toEqual([...Array(EVENTS_PER_PAYMENT).keys()])
    }
  }, 300_000)
})
