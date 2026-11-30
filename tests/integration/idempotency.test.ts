// Phase 5: idempotency through the real API and the real DB.
// The Razorpay adapter is stubbed (with a delay so parallel requests truly overlap):
// these tests are about OUR key handling, not Razorpay's availability. Real-provider
// calls are covered by the end-to-end tests.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../../src/config/db'
import { razorpayAdapter } from '../../src/providers/razorpay/RazorpayAdapter'
import { RAZORPAY_TEST_CREDS, api, createTestMerchant, deleteTestMerchants, startApi } from './helpers'

let server: Awaited<ReturnType<typeof startApi>>
let client: ReturnType<typeof api>
let merchantId: string

const body = { amount: 50_000, currency: 'INR', metadata: { order: 'idem-test' } }

beforeAll(async () => {
  vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(async (req) => {
    await new Promise((r) => setTimeout(r, 800))
    return { providerPaymentId: `order_stub${req.paymentId.slice(4, 18)}`, status: 'created', raw: {} }
  })
  server = await startApi()
  const m = await createTestMerchant('idempotency', [
    { provider: 'razorpay', creds: RAZORPAY_TEST_CREDS, priority: 1 },
  ])
  merchantId = m.merchantId
  client = api(server.baseUrl, m.apiKey)
})

afterAll(async () => {
  await server.close()
  await deleteTestMerchants()
  await db.close()
})

const paymentsOfMerchant = () => db.orm.public.Payment.where({ merchantId }).all()

describe('Idempotency-Key on POST /v1/payments', () => {
  it('5.3: missing header → 400 and nothing created', async () => {
    const res = await client.post('/v1/payments', body)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('idempotency_key_required')
  })

  it('5.3: malformed header → 400', async () => {
    const res = await client.post('/v1/payments', body, { 'idempotency-key': 'has spaces in it' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('invalid_idempotency_key')
  })

  it('5.6: 10 parallel identical requests → one payment row, consistent responses', async () => {
    const key = `parallel-${Date.now()}`
    const before = (await paymentsOfMerchant()).length

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => client.post('/v1/payments', body, { 'idempotency-key': key })),
    )

    // Exactly one row created.
    expect((await paymentsOfMerchant()).length).toBe(before + 1)

    // Every response is the winner's 201 (replayed) or "in progress" 409. Never a second payment.
    const created = responses.filter((r) => r.status === 201)
    const busy = responses.filter((r) => r.status === 409)
    expect(created.length + busy.length).toBe(10)
    expect(created.length).toBeGreaterThanOrEqual(1)
    expect(new Set(created.map((r) => r.body.id)).size).toBe(1)
    for (const r of busy) expect(r.body.error.code).toBe('idempotency_in_progress')

    // Once settled, a retry replays the same answer.
    const replay = await client.post('/v1/payments', body, { 'idempotency-key': key })
    expect(replay.status).toBe(201)
    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect(replay.body.id).toBe(created[0]!.body.id)
    expect((await paymentsOfMerchant()).length).toBe(before + 1)
  })

  it('replay ignores key order in the body (same request, different JSON order)', async () => {
    const key = `order-${Date.now()}`
    const first = await client.post('/v1/payments', body, { 'idempotency-key': key })
    const reordered = { metadata: { order: 'idem-test' }, currency: 'INR', amount: 50_000 }
    const second = await client.post('/v1/payments', reordered, { 'idempotency-key': key })
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(second.body.id).toBe(first.body.id)
  })

  it('5.7: same key with a different body → 422 and nothing created', async () => {
    const key = `mismatch-${Date.now()}`
    const first = await client.post('/v1/payments', body, { 'idempotency-key': key })
    expect(first.status).toBe(201)
    const count = (await paymentsOfMerchant()).length

    const second = await client.post('/v1/payments', { ...body, amount: 99_999 }, { 'idempotency-key': key })
    expect(second.status).toBe(422)
    expect(second.body.error.code).toBe('idempotency_key_reused')
    expect((await paymentsOfMerchant()).length).toBe(count)
  })

  it('a deterministic 4xx (invalid body) is stored and replayed too', async () => {
    const key = `bad-body-${Date.now()}`
    const first = await client.post('/v1/payments', { amount: -1, currency: 'INR' }, { 'idempotency-key': key })
    const again = await client.post('/v1/payments', { amount: -1, currency: 'INR' }, { 'idempotency-key': key })
    expect(first.status).toBe(400)
    expect(again.status).toBe(400)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
  })

  it('keys are per merchant: another merchant can use the same key', async () => {
    const key = `shared-${Date.now()}`
    const other = await createTestMerchant('idempotency-other', [
      { provider: 'razorpay', creds: RAZORPAY_TEST_CREDS, priority: 1 },
    ])
    const otherClient = api(server.baseUrl, other.apiKey)
    const a = await client.post('/v1/payments', body, { 'idempotency-key': key })
    const b = await otherClient.post('/v1/payments', body, { 'idempotency-key': key })
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    expect(a.body.id).not.toBe(b.body.id)
  })
})

describe('Idempotency-Key on POST /v1/payments/:id/refund', () => {
  it('missing header → 400', async () => {
    const res = await client.post('/v1/payments/pay_00000000000000000000000000000000/refund')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('idempotency_key_required')
  })

  it('an illegal refund (409) is stored and replayed, not re-executed', async () => {
    const created = await client.post('/v1/payments', body, { 'idempotency-key': `for-refund-${Date.now()}` })
    const key = `refund-${Date.now()}`
    const first = await client.post(`/v1/payments/${created.body.id}/refund`, undefined, { 'idempotency-key': key })
    const again = await client.post(`/v1/payments/${created.body.id}/refund`, undefined, { 'idempotency-key': key })
    expect(first.status).toBe(409)
    expect(again.status).toBe(409)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
    expect(again.body).toEqual(first.body)
  })
})
