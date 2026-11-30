// Phase 9 (+ Stripe from 10.2): inbound provider webhooks through the real route, real DB.
import Stripe from 'stripe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../../src/config/db'
import { outboxRepo } from '../../src/modules/outbox/outbox.repo'
import { paymentRepo } from '../../src/modules/payments/payment.repo'
import { hmacSha256 } from '../../src/shared/crypto'
import { ID_PREFIXES, newId } from '../../src/shared/ids'
import {
  RAZORPAY_TEST_CREDS,
  STRIPE_TEST_CREDS,
  closeConnections,
  createTestMerchant,
  deleteTestMerchants,
  startApi,
} from './helpers'

let server: Awaited<ReturnType<typeof startApi>>
let merchantId: string
const stripe = new Stripe('sk_test_dummy')

const newPayment = async (provider: 'razorpay' | 'stripe', providerPaymentId: string) =>
  paymentRepo.insert(db, {
    id: newId(ID_PREFIXES.payment),
    merchantId,
    amount: 50_000n,
    currency: 'INR',
    metadata: {},
    status: 'created',
    provider,
  }).then((p) => paymentRepo.updateStatus(db, p.id, p.version, { status: 'created', providerPaymentId }).then((u) => u!))

const postRazorpay = async (body: object, opts: { eventId?: string; secret?: string; tamper?: boolean; merchant?: string } = {}) => {
  const raw = JSON.stringify(body)
  const sig = hmacSha256(opts.secret ?? RAZORPAY_TEST_CREDS.webhook_secret, raw)
  const res = await fetch(`${server.baseUrl}/webhooks/razorpay/${opts.merchant ?? merchantId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': sig,
      'x-razorpay-event-id': opts.eventId ?? `evt_rzp_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    },
    body: opts.tamper ? raw.replace('"captured"', '"refunded"').replace('"authorized"', '"captured"') : raw,
  })
  return { status: res.status, body: (await res.json()) as any }
}

const rzpEvent = (event: string, orderId: string, paymentStatus: string, extra: object = {}) => ({
  entity: 'event',
  event,
  payload: { payment: { entity: { id: `pay_rzp_${Math.random().toString(36).slice(2)}`, order_id: orderId, status: paymentStatus, ...extra } } },
})

const eventsOf = async (paymentId: string) => (await outboxRepo.findByAggregate(db, paymentId)).map((o) => o.eventType)
const statusOf = async (paymentId: string) => (await paymentRepo.findById(db, paymentId))!.status

beforeAll(async () => {
  server = await startApi()
  merchantId = (
    await createTestMerchant('provider-webhooks', [
      { provider: 'razorpay', creds: RAZORPAY_TEST_CREDS, priority: 1 },
      { provider: 'stripe', creds: STRIPE_TEST_CREDS, priority: 2 },
    ])
  ).merchantId
})

afterAll(async () => {
  await server.close()
  await deleteTestMerchants()
  await closeConnections()
})

describe('POST /webhooks/razorpay/:merchantId', () => {
  it('9.4: payment.authorized then payment.captured → status follows, one outbox event each', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    const a = await postRazorpay(rzpEvent('payment.authorized', p.providerPaymentId!, 'authorized'))
    expect(a).toMatchObject({ status: 200, body: { outcome: 'applied' } })
    expect(await statusOf(p.id)).toBe('authorized')

    const c = await postRazorpay(rzpEvent('payment.captured', p.providerPaymentId!, 'captured'))
    expect(c.body.outcome).toBe('applied')
    expect(await statusOf(p.id)).toBe('captured')
    expect(await eventsOf(p.id)).toEqual(['payment.authorized', 'payment.captured'])
  })

  it('9.2: invalid signatures → 400 and nothing changes (tampered, wrong secret)', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    const tampered = await postRazorpay(rzpEvent('payment.authorized', p.providerPaymentId!, 'authorized'), { tamper: true })
    const wrong = await postRazorpay(rzpEvent('payment.authorized', p.providerPaymentId!, 'authorized'), { secret: 'nope' })
    expect(tampered.status).toBe(400)
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.code).toBe('invalid_signature')
    expect(await statusOf(p.id)).toBe('created')
    expect(await eventsOf(p.id)).toEqual([])
  })

  it('9.3: the same event delivered twice → 200 both times, applied once', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    const body = rzpEvent('payment.authorized', p.providerPaymentId!, 'authorized')
    const eventId = `evt_dup_${Date.now()}`
    const first = await postRazorpay(body, { eventId })
    const second = await postRazorpay(body, { eventId })
    const [third, fourth] = await Promise.all([postRazorpay(body, { eventId }), postRazorpay(body, { eventId })])
    expect(first.body.outcome).toBe('applied')
    for (const r of [second, third, fourth]) expect(r).toMatchObject({ status: 200, body: { outcome: 'duplicate' } })
    expect(await eventsOf(p.id)).toEqual(['payment.authorized'])
  })

  it('9.5: an out-of-order event is ignored and logged, not applied', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    await postRazorpay(rzpEvent('payment.captured', p.providerPaymentId!, 'captured'))
    const late = await postRazorpay(rzpEvent('payment.authorized', p.providerPaymentId!, 'authorized'))
    expect(late).toMatchObject({ status: 200, body: { outcome: 'no_change' } })
    expect(await statusOf(p.id)).toBe('captured')
  })

  it('a lost "authorized" webhook: captured arrives first → walks created → authorized → captured', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    await postRazorpay({ event: 'order.paid', payload: { order: { entity: { id: p.providerPaymentId, receipt: p.id } } } })
    expect(await statusOf(p.id)).toBe('captured')
    expect(await eventsOf(p.id)).toEqual(['payment.authorized', 'payment.captured'])
  })

  it('full refund webhook → refunded', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    await postRazorpay(rzpEvent('payment.captured', p.providerPaymentId!, 'captured'))
    const r = await postRazorpay(rzpEvent('refund.processed', p.providerPaymentId!, 'refunded', { refund_status: 'full' }))
    expect(r.body.outcome).toBe('applied')
    expect(await statusOf(p.id)).toBe('refunded')
  })

  it('payment.failed (one attempt) → recorded but ignored; unknown payment → 200 unmatched', async () => {
    const p = await newPayment('razorpay', `order_wh_${Date.now()}`)
    const f = await postRazorpay(rzpEvent('payment.failed', p.providerPaymentId!, 'failed'))
    expect(f.body.outcome).toBe('ignored')
    expect(await statusOf(p.id)).toBe('created')
    const u = await postRazorpay(rzpEvent('payment.captured', 'order_does_not_exist', 'captured'))
    expect(u).toMatchObject({ status: 200, body: { outcome: 'unmatched' } })
  })

  it('unknown merchant / provider / malformed merchant id → 404', async () => {
    const body = rzpEvent('payment.captured', 'order_x', 'captured')
    expect((await postRazorpay(body, { merchant: `mer_${'0'.repeat(32)}` })).status).toBe(404)
    expect((await postRazorpay(body, { merchant: 'not-a-merchant' })).status).toBe(404)
    const res = await fetch(`${server.baseUrl}/webhooks/paypal/${merchantId}`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(404)
  })
})

describe('POST /webhooks/stripe/:merchantId', () => {
  const postStripe = async (event: object, secret = STRIPE_TEST_CREDS.webhook_secret) => {
    const payload = JSON.stringify(event)
    const res = await fetch(`${server.baseUrl}/webhooks/stripe/${merchantId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }) },
      body: payload,
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  it('amount_capturable_updated → authorized; succeeded → captured; bad signature → 400', async () => {
    const p = await newPayment('stripe', `pi_test_${Date.now()}`)
    const intent = (status: string) => ({
      object: 'payment_intent',
      id: p.providerPaymentId,
      status,
      metadata: { payment_id: p.id },
    })
    const ev = (type: string, status: string) => ({ id: `evt_${type}_${Date.now()}`, object: 'event', type, data: { object: intent(status) } })

    expect((await postStripe(ev('payment_intent.amount_capturable_updated', 'requires_capture'), 'whsec_wrong')).status).toBe(400)
    expect((await postStripe(ev('payment_intent.amount_capturable_updated', 'requires_capture'))).body.outcome).toBe('applied')
    expect(await statusOf(p.id)).toBe('authorized')
    expect((await postStripe(ev('payment_intent.succeeded', 'succeeded'))).body.outcome).toBe('applied')
    expect(await statusOf(p.id)).toBe('captured')
  })
})
