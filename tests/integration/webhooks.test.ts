// Phase 8: outbound merchant webhooks, end to end through a real webhook-service process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../../src/config/db'
import { createProducer, kafka, PRODUCER_ACKS, TOPICS } from '../../src/config/kafka'
import type { PaymentEvent } from '../../src/events/eventTypes'
import { ID_PREFIXES, newId } from '../../src/shared/ids'
import { startFakeMerchant } from '../../src/webhooks/fakeMerchant'
import { api, closeConnections, createTestMerchant, deleteTestMerchants, spawnWorker, startApi, stopWorker, waitFor } from './helpers'

let server: Awaited<ReturnType<typeof startApi>>
let client: ReturnType<typeof api>
let merchantId: string
let secret = ''
let fake: Awaited<ReturnType<typeof startFakeMerchant>>
let worker: ReturnType<typeof spawnWorker>
const producer = createProducer()
const dlq: Array<{ reason: string; deliveryId: string }> = []
const dlqConsumer = kafka.consumer({ groupId: `it-webhook-dlq-${Date.now()}` })

const publishEvent = async (type: PaymentEvent['type'] = 'payment.captured') => {
  const event: PaymentEvent = {
    eventId: newId(ID_PREFIXES.event),
    type,
    paymentId: newId(ID_PREFIXES.payment),
    merchantId,
    version: 1,
    ts: new Date().toISOString(),
    data: { amount: 1234, amountRefunded: 0, currency: 'INR', status: 'captured', provider: 'razorpay', providerPaymentId: 'order_x' },
  }
  await producer.send({
    topic: TOPICS.PAYMENT_EVENTS,
    acks: PRODUCER_ACKS,
    messages: [{ key: event.paymentId, value: JSON.stringify(event) }],
  })
  return event
}

const deliveryFor = (eventId: string) => db.orm.public.WebhookDelivery.where({ eventId, merchantId }).first()

beforeAll(async () => {
  fake = await startFakeMerchant({ secret: () => secret, failRate: 0 })
  server = await startApi()
  const m = await createTestMerchant('webhooks')
  merchantId = m.merchantId
  client = api(server.baseUrl, m.apiKey)

  const res = await client.put('/v1/webhook-endpoint', { url: fake.url.replace('127.0.0.1', 'localhost') })
  expect(res.status).toBe(200)
  secret = res.body.signing_secret

  await producer.connect()
  await dlqConsumer.connect()
  await dlqConsumer.subscribe({ topic: TOPICS.DLQ, fromBeginning: false })
  await dlqConsumer.run({
    eachMessage: async ({ message }) => {
      dlq.push({
        reason: message.headers?.['dlq-reason']?.toString() ?? '',
        deliveryId: message.headers?.['delivery-id']?.toString() ?? '',
      })
    },
  })

  // 1 min → 60 ms ... 6 h → 21.6 s: the whole schedule runs in ~30 s.
  worker = spawnWorker('src/entrypoints/webhooks.ts', { WEBHOOK_BACKOFF_SCALE: '0.001', WEBHOOK_RETRY_POLL_MS: '100' })
  // Wait until the worker's consumer group is live: send a probe and wait for its delivery.
  const probe = await publishEvent('payment.created')
  await waitFor(() => deliveryFor(probe.eventId).then((d) => d?.state === 'delivered'), 120_000, 500)
}, 180_000)

afterAll(async () => {
  await stopWorker(worker)
  await dlqConsumer.disconnect()
  await producer.disconnect()
  await fake.close()
  await server.close()
  await deleteTestMerchants()
  await closeConnections()
})

describe('PUT /v1/webhook-endpoint (8.1)', () => {
  it('returns a whsec_ signing secret once; GET never shows it', async () => {
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/)
    const res = await client.get('/v1/webhook-endpoint')
    expect(res.body).toEqual({ url: expect.stringContaining('/webhooks') })
    expect(JSON.stringify(res.body)).not.toContain('whsec_')
  })

  it.each(['http://example.com/hook', 'ftp://example.com', 'not a url', 'https://user:pass@example.com/x'])(
    'rejects %s',
    async (url) => {
      const res = await client.put('/v1/webhook-endpoint', { url })
      expect(res.status).toBe(400)
    },
  )
})

describe('delivery (8.4, 8.5)', () => {
  it('delivers on the first attempt with a valid signature and event headers', async () => {
    fake.setFailRate(0)
    const event = await publishEvent()
    const d = await waitFor(() => deliveryFor(event.eventId).then((x) => (x?.state === 'delivered' ? x : null)), 60_000)
    expect(d.attempt).toBe(1)
    expect(d.lastStatusCode).toBe(200)

    const hit = fake.received.find((r) => r.eventId === event.eventId)!
    expect(hit.validSignature).toBe(true)
    expect(hit.type).toBe('payment.captured')
    expect(hit.body).toMatchObject({ eventId: event.eventId, paymentId: event.paymentId })
  })

  it('a duplicate event (same eventId published twice) creates one delivery and one send', async () => {
    fake.setFailRate(0)
    const event = await publishEvent()
    await producer.send({
      topic: TOPICS.PAYMENT_EVENTS,
      acks: PRODUCER_ACKS,
      messages: [{ key: event.paymentId, value: JSON.stringify(event) }],
    })
    await waitFor(() => deliveryFor(event.eventId).then((x) => x?.state === 'delivered'), 60_000)
    await new Promise((r) => setTimeout(r, 2_000))
    expect(fake.received.filter((r) => r.eventId === event.eventId)).toHaveLength(1)
    expect(await db.orm.public.WebhookDelivery.where({ eventId: event.eventId }).all()).toHaveLength(1)
  })
})

describe('retries (8.6)', () => {
  it('failures retry on schedule, then succeed', async () => {
    fake.setFailRate(1)
    const event = await publishEvent()
    // Wait for 2 failed attempts, then let the merchant recover.
    await waitFor(() => deliveryFor(event.eventId).then((x) => (x?.attempt ?? 0) >= 2), 60_000, 50)
    fake.setFailRate(0)
    const d = await waitFor(() => deliveryFor(event.eventId).then((x) => (x?.state === 'delivered' ? x : null)), 60_000)
    expect(d.attempt).toBeGreaterThanOrEqual(3)

    const hits = fake.received.filter((r) => r.eventId === event.eventId)
    expect(hits.map((h) => h.answered).slice(-1)).toEqual([200])
    expect(hits.every((h) => h.validSignature)).toBe(true)
    // No retry fires before its scheduled delay (scaled 1 min → 60 ms, 5 min → 300 ms,
    // minus the 20% jitter). Gaps can be longer: polling and DB round trips add to them.
    const gaps = hits.slice(1).map((h, i) => h.at.getTime() - hits[i]!.at.getTime())
    const minimum = [48, 240, 1_440, 5_760, 17_280]
    gaps.forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(minimum[i]!))
  }, 120_000)

  it('exhausted retries end as failed and go to the DLQ; replay then delivers', async () => {
    fake.setFailRate(1)
    const event = await publishEvent()
    const d = await waitFor(() => deliveryFor(event.eventId).then((x) => (x?.state === 'failed' ? x : null)), 120_000, 500)
    expect(d.attempt).toBe(6) // 1 + 5 retries
    expect(d.lastStatusCode).toBe(500)
    expect(d.nextRetryAt).toBeNull()
    await waitFor(async () => dlq.some((m) => m.deliveryId === d.id), 30_000)

    // 8.7: listed as failed...
    const list = await client.get('/v1/webhook-deliveries?state=failed')
    expect(list.status).toBe(200)
    expect(list.body.data.map((x: { id: string }) => x.id)).toContain(d.id)

    // ...and a manual replay delivers it once the merchant is back.
    fake.setFailRate(0)
    const replay = await client.post(`/v1/webhook-deliveries/${d.id}/replay`)
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ id: d.id, state: 'delivered', attempt: 7, last_status_code: 200 })
  }, 180_000)

  it('8.8: with the fake merchant failing ~50%, every delivery still ends delivered or failed, all signed', async () => {
    fake.setFailRate(0.5)
    const events = await Promise.all(Array.from({ length: 5 }, () => publishEvent()))
    for (const e of events) {
      await waitFor(() => deliveryFor(e.eventId).then((x) => x?.state === 'delivered' || x?.state === 'failed'), 120_000, 500)
    }
    const hits = fake.received.filter((r) => events.some((e) => e.eventId === r.eventId))
    expect(hits.every((h) => h.validSignature)).toBe(true)
  }, 180_000)
})

describe('GET /v1/webhook-deliveries (8.7)', () => {
  it('paginates with a cursor and is scoped to the merchant', async () => {
    const page1 = await client.get('/v1/webhook-deliveries?limit=2')
    expect(page1.status).toBe(200)
    expect(page1.body.data).toHaveLength(2)
    expect(page1.body.next_cursor).toEqual(expect.any(String))
    const page2 = await client.get(`/v1/webhook-deliveries?limit=2&cursor=${page1.body.next_cursor}`)
    expect(page2.body.data.length).toBeGreaterThan(0)
    const ids1 = page1.body.data.map((d: { id: string }) => d.id)
    for (const d of page2.body.data) expect(ids1).not.toContain(d.id)

    const other = await createTestMerchant('webhooks-other')
    const otherList = await api(server.baseUrl, other.apiKey).get('/v1/webhook-deliveries')
    expect(otherList.body.data).toEqual([])
  })

  it('replay of another merchant’s delivery → 404', async () => {
    const other = await createTestMerchant('webhooks-other-2')
    const mine = await client.get('/v1/webhook-deliveries?limit=1')
    const res = await api(server.baseUrl, other.apiKey).post(`/v1/webhook-deliveries/${mine.body.data[0].id}/replay`)
    expect(res.status).toBe(404)
  })
})
