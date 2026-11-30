// Phase 12: rate limiting, pagination, request IDs, TTL cleanup, event timeline.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../../src/config/db'
import { cleanupOnce, IDEMPOTENCY_TTL_MS } from '../../src/jobs/cleanup.job'
import { outboxRepo } from '../../src/modules/outbox/outbox.repo'
import { razorpayAdapter } from '../../src/providers/razorpay/RazorpayAdapter'
import { RAZORPAY_TEST_CREDS, api, closeConnections, createTestMerchant, deleteTestMerchants, startApi } from './helpers'

let server: Awaited<ReturnType<typeof startApi>>

const merchant = async (name: string) => {
  const m = await createTestMerchant(name, [{ provider: 'razorpay', creds: RAZORPAY_TEST_CREDS, priority: 1 }])
  return { ...m, client: api(server.baseUrl, m.apiKey) }
}
const create = (client: ReturnType<typeof api>, headers: Record<string, string> = {}) =>
  client.post('/v1/payments', { amount: 1_000, currency: 'INR' }, { 'idempotency-key': `p-${Date.now()}-${Math.random()}`, ...headers })

beforeAll(async () => {
  // Provider calls aren't the subject here.
  vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(async (req) => ({
    providerPaymentId: `order_stub${req.paymentId.slice(4, 18)}`,
    status: 'created',
    raw: {},
  }))
  server = await startApi()
})

afterAll(async () => {
  delete process.env['RATE_LIMIT_PER_MINUTE']
  await server.close()
  await deleteTestMerchants()
  await closeConnections()
})

describe('12.1 rate limiting per merchant', () => {
  it('over the limit → 429 with Retry-After; other merchants unaffected', async () => {
    process.env['RATE_LIMIT_PER_MINUTE'] = '5'
    try {
      const a = await merchant('rl-a')
      const b = await merchant('rl-b')
      // Fixed 60 s windows: don't start within 15 s of a boundary, or the counter resets mid-test.
      const intoWindow = (Date.now() / 1000) % 60
      if (intoWindow > 45) await new Promise((r) => setTimeout(r, (61 - intoWindow) * 1000))
      const statuses: number[] = []
      for (let i = 0; i < 7; i++) statuses.push((await a.client.get('/v1/payments')).status)
      expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
      expect(statuses.slice(5)).toEqual([429, 429])

      const limited = await a.client.get('/v1/payments')
      expect(limited.body.error.code).toBe('rate_limited')
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
      expect((await b.client.get('/v1/payments')).status).toBe(200)
    } finally {
      delete process.env['RATE_LIMIT_PER_MINUTE']
    }
  })
})

describe('12.2 GET /v1/payments pagination', () => {
  it('newest first; pages never overlap and cover everything', async () => {
    const { client } = await merchant('list')
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push((await create(client)).body.id)

    const seen: string[] = []
    let cursor: string | null = null
    do {
      const res = await client.get(`/v1/payments?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
      expect(res.status).toBe(200)
      expect(res.body.data.length).toBeLessThanOrEqual(2)
      seen.push(...res.body.data.map((p: { id: string }) => p.id))
      cursor = res.body.next_cursor
    } while (cursor)

    expect(seen).toEqual([...ids].reverse())
  })

  it('bad cursor / bad limit → 400', async () => {
    const { client } = await merchant('list-bad')
    expect((await client.get('/v1/payments?cursor=garbage')).status).toBe(400)
    expect((await client.get('/v1/payments?limit=1000')).status).toBe(400)
  })
})

describe('12.3 request IDs', () => {
  it('echoes a caller-supplied X-Request-Id and stamps it on the outbox event', async () => {
    const { client } = await merchant('reqid')
    const res = await create(client, { 'x-request-id': 'trace-abc-123' })
    expect(res.headers.get('x-request-id')).toBe('trace-abc-123')
    const [event] = await outboxRepo.findByAggregate(db, res.body.id)
    expect((event!.payload as { requestId?: string }).requestId).toBe('trace-abc-123')
  })

  it('generates one when missing or unsafe', async () => {
    const { client } = await merchant('reqid-2')
    expect((await client.get('/v1/payments')).headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{24}$/)
    const res = await fetch(`${server.baseUrl}/health`, { headers: { 'x-request-id': 'bad id with spaces' } })
    expect(res.headers.get('x-request-id')).toMatch(/^req_/)
  })
})

describe('GET /v1/payments/:id/events (dashboard timeline)', () => {
  it('lists the payment’s events and is merchant-scoped', async () => {
    const { client } = await merchant('timeline')
    const created = await create(client)
    const res = await client.get(`/v1/payments/${created.body.id}/events`)
    expect(res.status).toBe(200)
    expect(res.body.data.map((e: { type: string }) => e.type)).toEqual(['payment.created'])

    const other = await merchant('timeline-other')
    expect((await other.client.get(`/v1/payments/${created.body.id}/events`)).status).toBe(404)
  })
})

describe('12.4 TTL cleanup', () => {
  it('deletes completed idempotency keys past the TTL, keeps fresh ones', async () => {
    const { merchantId, client } = await merchant('cleanup')
    const fresh = `fresh-${Date.now()}`
    const old = `old-${Date.now()}`
    await create(client, { 'idempotency-key': fresh })
    await create(client, { 'idempotency-key': old })
    // Age one key past the TTL.
    await db.orm.public.IdempotencyKey.where({ merchantId, key: old }).update({
      createdAt: new Date(Date.now() - IDEMPOTENCY_TTL_MS - 60_000),
    })

    const result = await cleanupOnce()
    expect(result.idempotencyKeys).toBeGreaterThanOrEqual(1)
    expect(await db.orm.public.IdempotencyKey.where({ merchantId, key: old }).first()).toBeNull()
    expect(await db.orm.public.IdempotencyKey.where({ merchantId, key: fresh }).first()).not.toBeNull()
  })
})

describe('error handling', () => {
  it('malformed JSON → 400 invalid_json (not 500); unknown route → 404', async () => {
    const { apiKey } = await merchant('errors')
    const res = await fetch(`${server.baseUrl}/v1/payments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'idempotency-key': 'x1' },
      body: '{"amount": 5,',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_json')
    expect((await fetch(`${server.baseUrl}/nope`)).status).toBe(404)
  })
})
