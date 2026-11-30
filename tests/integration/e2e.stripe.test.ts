// End to end against REAL Stripe test mode, with every process running:
//   API (in-process) → Stripe → inbound webhook → state machine → outbox → relay → Kafka
//   → ledger-service + webhook-service → fake merchant.
// Covers the "Done when" of Phases 4 (full lifecycle), 6 (ordered events in Kafka),
// 7 (ledger rows), 8 (merchant webhooks) and 11 (reconciler fixes a lost webhook).
import Stripe from 'stripe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../../src/config/db'
import { ledgerRepo } from '../../src/modules/ledger/ledger.repo'
import { startFakeMerchant } from '../../src/webhooks/fakeMerchant'
import { reconcileOnce } from '../../src/workers/reconciler.job'
import {
  STRIPE_TEST_CREDS,
  api,
  closeConnections,
  collectPaymentEvents,
  createTestMerchant,
  deleteTestMerchants,
  spawnWorker,
  startApi,
  stopWorker,
  waitFor,
  warmUpStripe,
  workerReady,
} from './helpers'

const stripe = new Stripe(STRIPE_TEST_CREDS.key_secret)

let server: Awaited<ReturnType<typeof startApi>>
let client: ReturnType<typeof api>
let merchantId: string
let secret = ''
let fake: Awaited<ReturnType<typeof startFakeMerchant>>
const workers: ReturnType<typeof spawnWorker>[] = []

// What the customer does in Stripe Checkout / Elements: confirm with a test card.
const customerPays = (pi: string) => stripe.paymentIntents.confirm(pi, { payment_method: 'pm_card_visa' })

// What Stripe would POST to us: a real PaymentIntent, signed with the endpoint secret.
const deliverStripeWebhook = async (type: string, pi: string) => {
  const intent = await stripe.paymentIntents.retrieve(pi)
  const payload = JSON.stringify({ id: `evt_e2e_${Date.now()}_${type}`, object: 'event', type, data: { object: intent } })
  const res = await fetch(`${server.baseUrl}/webhooks/stripe/${merchantId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_TEST_CREDS.webhook_secret }),
    },
    body: payload,
  })
  return { status: res.status, body: (await res.json()) as any }
}

beforeAll(async () => {
  await warmUpStripe()
  fake = await startFakeMerchant({ secret: () => secret, failRate: 0 })
  server = await startApi()
  const m = await createTestMerchant('e2e-stripe', [{ provider: 'stripe', creds: STRIPE_TEST_CREDS, priority: 1 }])
  merchantId = m.merchantId
  client = api(server.baseUrl, m.apiKey)
  secret = (await client.put('/v1/webhook-endpoint', { url: fake.url.replace('127.0.0.1', 'localhost') })).body.signing_secret

  const fast = { RELAY_POLL_MS: '100', WEBHOOK_BACKOFF_SCALE: '0.001', WEBHOOK_RETRY_POLL_MS: '200' }
  // Start one at a time and wait for each: three tsx processes compiling at once on a
  // small machine starve everything else (including our provider calls).
  for (const entry of ['src/entrypoints/relay.ts', 'src/entrypoints/ledger.ts', 'src/entrypoints/webhooks.ts']) {
    const w = spawnWorker(entry, fast)
    workers.push(w)
    await workerReady(w)
  }
}, 180_000)

afterAll(async () => {
  for (const w of workers) await stopWorker(w)
  await fake.close()
  await server.close()
  await deleteTestMerchants()
  await closeConnections()
})

describe('full payment lifecycle on Stripe test mode', () => {
  it('create → customer pays → webhook authorizes → capture → refund; events, ledger and merchant webhooks follow', async () => {
    // 1. Merchant creates a payment.
    const created = await client.post('/v1/payments', { amount: 2_000, currency: 'USD', metadata: { order: 'e2e-1' } }, { 'idempotency-key': `e2e-create-${Date.now()}` })
    expect(created.body).toMatchObject({ status: 'created' }) // shows the error body if not
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ status: 'created', provider: 'stripe', provider_payment_id: expect.stringMatching(/^pi_/) })
    const id: string = created.body.id
    const pi: string = created.body.provider_payment_id

    // 2. Customer pays (card authorized, funds held: capture_method=manual).
    expect((await customerPays(pi)).status).toBe('requires_capture')

    // 3. Stripe tells us via webhook → authorized.
    expect((await deliverStripeWebhook('payment_intent.amount_capturable_updated', pi)).body.outcome).toBe('applied')
    expect((await client.get(`/v1/payments/${id}`)).body.status).toBe('authorized')

    // 4. Merchant captures (real Stripe capture).
    const captured = await client.post(`/v1/payments/${id}/capture`)
    expect(captured).toMatchObject({ status: 200, body: { status: 'captured' } })
    expect((await stripe.paymentIntents.retrieve(pi)).status).toBe('succeeded')

    // Stripe's own `succeeded` webhook arrives afterwards: harmless duplicate.
    expect((await deliverStripeWebhook('payment_intent.succeeded', pi)).body.outcome).toBe('no_change')

    // 5. Merchant refunds (real Stripe refund), idempotently.
    const refundKey = `e2e-refund-${Date.now()}`
    const refunded = await client.post(`/v1/payments/${id}/refund`, undefined, { 'idempotency-key': refundKey })
    expect(refunded).toMatchObject({ status: 200, body: { status: 'refunded' } })
    const again = await client.post(`/v1/payments/${id}/refund`, undefined, { 'idempotency-key': refundKey })
    expect(again.status).toBe(200)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
    const refunds = await stripe.refunds.list({ payment_intent: pi })
    expect(refunds.data).toHaveLength(1) // exactly one refund at Stripe

    // Illegal moves still 409.
    expect((await client.post(`/v1/payments/${id}/capture`)).status).toBe(409)

    // 6. Kafka: the payment's events, in order, on one partition (keyed by payment id).
    const msgs = await collectPaymentEvents((m) => m.filter((x) => x.key === id).length >= 4, 90_000)
    const mine = msgs.filter((m) => m.key === id).sort((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)))
    expect(mine.map((m) => m.value.type)).toEqual(['payment.created', 'payment.authorized', 'payment.captured', 'payment.refunded'])
    // Row versions strictly increase (attaching the Stripe id after create also bumps the
    // version, without an event, so they need not be consecutive).
    const versions = mine.map((m) => m.value.version as number)
    expect(versions[0]).toBe(0)
    for (let i = 1; i < versions.length; i++) expect(versions[i]!).toBeGreaterThan(versions[i - 1]!)
    expect(new Set(mine.map((m) => m.partition)).size).toBe(1)
    expect(mine[0]!.value.requestId).toMatch(/^req_/) // 12.3: request id carried into events

    // 7. Ledger: one charge, one refund.
    const ledger = await waitFor(async () => {
      const rows = await ledgerRepo.listByPayment(db, id)
      return rows.length === 2 ? rows : null
    }, 60_000)
    expect(ledger.map((r) => [r.type, r.amount, r.currency])).toEqual([
      ['charge', 2_000n, 'USD'],
      ['refund', 2_000n, 'USD'],
    ])

    // 8. Merchant webhooks: all four events delivered, correctly signed.
    await waitFor(async () => fake.received.filter((r) => (r.body as { paymentId?: string })?.paymentId === id).length >= 4, 60_000)
    const hits = fake.received.filter((r) => (r.body as { paymentId?: string })?.paymentId === id)
    expect(hits.map((h) => h.type).sort()).toEqual(['payment.authorized', 'payment.captured', 'payment.created', 'payment.refunded'])
    expect(hits.every((h) => h.validSignature && h.answered === 200)).toBe(true)

    // 12.2: it shows up in the paginated list.
    const list = await client.get('/v1/payments?limit=5')
    expect(list.body.data.map((p: { id: string }) => p.id)).toContain(id)
  }, 240_000)

  it('11.4: webhook lost → the reconciler moves the payment to authorized and emits the event', async () => {
    const created = await client.post('/v1/payments', { amount: 3_100, currency: 'USD' }, { 'idempotency-key': `e2e-recon-${Date.now()}` })
    const id: string = created.body.id
    await customerPays(created.body.provider_payment_id)
    // No webhook is delivered ("disabled inbound webhooks").
    expect((await client.get(`/v1/payments/${id}`)).body.status).toBe('created')

    const summary = await reconcileOnce({ staleAfterMs: 0, abandonAfterMs: 86_400_000, batchSize: 50, merchantId })
    expect(summary.advanced).toBeGreaterThanOrEqual(1)
    expect((await client.get(`/v1/payments/${id}`)).body.status).toBe('authorized')

    // The fix flows downstream like any other change: event → merchant webhook.
    await waitFor(async () => fake.received.some((r) => r.type === 'payment.authorized' && (r.body as { paymentId?: string })?.paymentId === id), 60_000)

    // Running it again changes nothing.
    const second = await reconcileOnce({ staleAfterMs: 0, abandonAfterMs: 86_400_000, batchSize: 50, merchantId })
    expect(second.advanced).toBe(0)
  }, 180_000)

  it('12.5: partial refunds add up, concurrent refunds never over-refund, the last one completes it', async () => {
    const created = await client.post('/v1/payments', { amount: 2_000, currency: 'USD' }, { 'idempotency-key': `e2e-partial-${Date.now()}` })
    const id: string = created.body.id
    const pi: string = created.body.provider_payment_id
    await customerPays(pi)
    await deliverStripeWebhook('payment_intent.amount_capturable_updated', pi)
    expect((await client.post(`/v1/payments/${id}/capture`)).body.status).toBe('captured')

    const refund = (amount?: number) =>
      client.post(`/v1/payments/${id}/refund`, amount === undefined ? undefined : { amount }, {
        'idempotency-key': `e2e-pr-${Date.now()}-${Math.random()}`,
      })

    // 500 of 2000.
    const r1 = await refund(500)
    expect(r1).toMatchObject({ status: 200, body: { status: 'captured', amount_refunded: 500 } })

    // More than what's left → 422, nothing reserved.
    const tooMuch = await refund(2_000)
    expect(tooMuch.status).toBe(422)
    expect(tooMuch.body.error).toMatchObject({ code: 'refund_exceeds_balance', refundable: 1_500 })

    // Two concurrent 1000s with 1500 left: exactly one wins, the other is refused.
    const [a, b] = await Promise.all([refund(1_000), refund(1_000)])
    expect([a.status, b.status].sort()).toEqual([200, 422])

    // Refund the rest (no amount = everything left) → refunded.
    const last = await refund()
    expect(last).toMatchObject({ status: 200, body: { status: 'refunded', amount_refunded: 2_000 } })
    expect((await refund(1)).status).toBe(409) // nothing left: refunded is terminal

    // Stripe agrees: refunds summing to exactly the payment.
    const refunds = await stripe.refunds.list({ payment_intent: pi })
    expect(refunds.data.map((r) => r.amount).sort((x, y) => x - y)).toEqual([500, 500, 1_000])
    expect((await stripe.paymentIntents.retrieve(pi, { expand: ['latest_charge'] })).latest_charge).toMatchObject({ refunded: true })

    // Ledger: one charge, refunds that add up to it.
    const ledger = await waitFor(async () => {
      const rows = await ledgerRepo.listByPayment(db, id)
      return rows.filter((r) => r.type === 'refund').length === 3 ? rows : null
    }, 60_000)
    expect(ledger.filter((r) => r.type === 'charge').map((r) => r.amount)).toEqual([2_000n])
    expect(ledger.filter((r) => r.type === 'refund').reduce((sum, r) => sum + r.amount, 0n)).toBe(2_000n)

    // Event timeline.
    const events = await client.get(`/v1/payments/${id}/events`)
    expect(events.body.data.map((e: { type: string }) => e.type)).toEqual([
      'payment.created',
      'payment.authorized',
      'payment.captured',
      'payment.partially_refunded',
      'payment.partially_refunded',
      'payment.refunded',
    ])
  }, 240_000)
})
