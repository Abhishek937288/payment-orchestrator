// Phase 10: provider failover, timeout safety and the circuit breaker, with REAL Razorpay
// and Stripe test-mode APIs. Only the timeout itself is simulated (a delayed adapter).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../../src/config/db'
import { circuitBreaker, FAILURE_THRESHOLD } from '../../src/modules/providers/circuitBreaker'
import { razorpayAdapter } from '../../src/providers/razorpay/RazorpayAdapter'
import { stripeAdapter } from '../../src/providers/stripe/StripeAdapter'
import {
  RAZORPAY_TEST_CREDS,
  STRIPE_TEST_CREDS,
  api,
  closeConnections,
  createTestMerchant,
  deleteTestMerchants,
  sleep,
  startApi,
  warmUpRazorpay,
  warmUpStripe,
} from './helpers'

let server: Awaited<ReturnType<typeof startApi>>
const realRazorpayCreate = razorpayAdapter.createPayment.bind(razorpayAdapter)

const merchantWith = async (name: string, razorpayCreds: typeof RAZORPAY_TEST_CREDS, stripeCreds = STRIPE_TEST_CREDS) => {
  const m = await createTestMerchant(name, [
    { provider: 'razorpay', creds: razorpayCreds, priority: 1 },
    { provider: 'stripe', creds: stripeCreds, priority: 2 },
  ])
  return api(server.baseUrl, m.apiKey)
}

const create = (client: ReturnType<typeof api>, amount = 50_000) =>
  client.post('/v1/payments', { amount, currency: 'INR' }, { 'idempotency-key': `fo-${Date.now()}-${Math.random()}` })

beforeAll(async () => {
  await warmUpRazorpay()
  await warmUpStripe()
  process.env['PROVIDER_TIMEOUT_MS'] = '8000' // short enough for quick timeout tests, long enough for this network
  server = await startApi()
  await circuitBreaker.reset('razorpay')
  await circuitBreaker.reset('stripe')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await circuitBreaker.reset('razorpay')
  await circuitBreaker.reset('stripe')
})

afterAll(async () => {
  delete process.env['PROVIDER_TIMEOUT_MS']
  await server.close()
  await deleteTestMerchants()
  await closeConnections()
})

describe('failover (10.3)', () => {
  it('definite failure: Razorpay rejects a bad key → the payment succeeds on Stripe', async () => {
    const client = await merchantWith('fo-badkey', { ...RAZORPAY_TEST_CREDS, key_secret: 'definitely_wrong' })
    const res = await create(client)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ status: 'created', provider: 'stripe', provider_payment_id: expect.stringMatching(/^pi_/) })
    // A merchant's bad key says nothing about Razorpay's health: no circuit failure counted.
    expect(await circuitBreaker.isOpen('razorpay')).toBe(false)
  })

  it('every provider rejects → 502 provider_error and the payment ends failed', async () => {
    const client = await merchantWith(
      'fo-allbad',
      { ...RAZORPAY_TEST_CREDS, key_secret: 'wrong' },
      { ...STRIPE_TEST_CREDS, key_secret: 'sk_test_wrong' },
    )
    const res = await create(client)
    expect(res.status).toBe(502)
    expect(res.body.error).toMatchObject({ code: 'provider_error', status: 'failed' })
    expect((await client.get(`/v1/payments/${res.body.error.payment_id}`)).body.status).toBe('failed')
  })
})

describe('timeouts (10.4): never a second payment at another provider', () => {
  it('Razorpay creates the order but answers too late → real lookup is inconclusive → 502, no failover', async () => {
    // Razorpay's order list lags by minutes, so "not found by receipt" right after a
    // timeout proves nothing: we must NOT try Stripe.
    const client = await merchantWith('fo-slow', RAZORPAY_TEST_CREDS)
    vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(async (req, creds) => {
      const result = await realRazorpayCreate(req, creds) // the order IS created at Razorpay...
      await sleep(10_000) // ...but the answer arrives after our 8 s timeout
      return result
    })
    const stripeCreate = vi.spyOn(stripeAdapter, 'createPayment')

    const res = await create(client)
    expect(res.status).toBe(502)
    expect(res.body.error).toMatchObject({ code: 'provider_unavailable', status: 'created' })
    expect(stripeCreate).not.toHaveBeenCalled() // no second payment anywhere
    const row = await db.orm.public.Payment.where({ id: res.body.error.payment_id }).first()
    expect(row).toMatchObject({ status: 'created', provider: 'razorpay', providerPaymentId: null })
  }, 60_000)

  it('lookup FINDS the late order → it is attached, no failover', async () => {
    const client = await merchantWith('fo-found', RAZORPAY_TEST_CREDS)
    let creation: ReturnType<typeof realRazorpayCreate> | undefined
    vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(async (req, creds) => {
      creation = realRazorpayCreate(req, creds)
      const result = await creation
      await sleep(10_000)
      return result
    })
    // A strongly consistent lookup sees the order as soon as it exists (even when the
    // real create is still in flight when our timeout fires): simulate that answer.
    vi.spyOn(razorpayAdapter, 'getStatus').mockImplementation(async () => (creation ? await creation : null))
    const stripeCreate = vi.spyOn(stripeAdapter, 'createPayment')

    const res = await create(client)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ provider: 'razorpay', provider_payment_id: (await creation!).providerPaymentId })
    expect(stripeCreate).not.toHaveBeenCalled()
  }, 60_000)

  it('timeout and the lookup DEFINITIVELY says "nothing here" → safe to fail over to Stripe', async () => {
    const client = await merchantWith('fo-hang', RAZORPAY_TEST_CREDS)
    vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(() => new Promise(() => {})) // never answers
    vi.spyOn(razorpayAdapter, 'getStatus').mockResolvedValue(null) // definitive absence
    const res = await create(client)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ provider: 'stripe', provider_payment_id: expect.stringMatching(/^pi_/) })
  }, 60_000)

  it('timeout AND the lookup times out too → 502 provider_unavailable, payment stays created, no failover', async () => {
    const client = await merchantWith('fo-blackout', RAZORPAY_TEST_CREDS)
    vi.spyOn(razorpayAdapter, 'createPayment').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(razorpayAdapter, 'getStatus').mockImplementation(() => new Promise(() => {}))
    const stripeCreate = vi.spyOn(stripeAdapter, 'createPayment')

    const res = await create(client)
    expect(res.status).toBe(502)
    expect(res.body.error).toMatchObject({ code: 'provider_unavailable', status: 'created' })
    expect(stripeCreate).not.toHaveBeenCalled()
    const row = await db.orm.public.Payment.where({ id: res.body.error.payment_id }).first()
    expect(row).toMatchObject({ status: 'created', provider: 'razorpay' }) // reconciler settles it later
  }, 60_000)
})

describe('circuit breaker (10.5)', () => {
  it(`after ${FAILURE_THRESHOLD} unknown-outcome failures Razorpay is skipped`, async () => {
    const client = await merchantWith('fo-breaker', RAZORPAY_TEST_CREDS)
    for (let i = 0; i < FAILURE_THRESHOLD; i++) await circuitBreaker.recordFailure('razorpay')
    expect(await circuitBreaker.isOpen('razorpay')).toBe(true)

    const rzpCreate = vi.spyOn(razorpayAdapter, 'createPayment')
    const res = await create(client)
    expect(res.status).toBe(201)
    expect(res.body.provider).toBe('stripe')
    expect(rzpCreate).not.toHaveBeenCalled()
  })

  it('a success closes the circuit again', async () => {
    for (let i = 0; i < FAILURE_THRESHOLD; i++) await circuitBreaker.recordFailure('stripe')
    await circuitBreaker.recordSuccess('stripe')
    expect(await circuitBreaker.isOpen('stripe')).toBe(false)
  })
})
