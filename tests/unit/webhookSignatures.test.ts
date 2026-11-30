// 9.7: inbound provider webhook signature verification, plus our outbound signature.
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import { WebhookSignatureError } from '../../src/providers/PaymentProvider'
import { razorpayAdapter } from '../../src/providers/razorpay/RazorpayAdapter'
import { stripeAdapter } from '../../src/providers/stripe/StripeAdapter'
import { hmacSha256 } from '../../src/shared/crypto'
import { signPayload, verifySignature } from '../../src/webhooks/signature'

const creds = { key_id: 'k', key_secret: 'sk_test_dummy', webhook_secret: 'secret_A' }

describe('Razorpay verifyAndParseWebhook', () => {
  const body = Buffer.from(
    JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_rzp1', order_id: 'order_123', status: 'captured' } } },
    }),
  )
  const sign = (b: Buffer, secret = creds.webhook_secret) => hmacSha256(secret, b)

  it('valid signature → normalized event', () => {
    const e = razorpayAdapter.verifyAndParseWebhook(
      body,
      { 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': 'evt_1' },
      creds,
    )
    expect(e).toMatchObject({ providerEventId: 'evt_1', type: 'payment.captured', status: 'captured', providerPaymentId: 'order_123' })
  })

  it('tampered body → rejected', () => {
    const tampered = Buffer.from(body.toString().replace('captured', 'refunded'))
    expect(() => razorpayAdapter.verifyAndParseWebhook(tampered, { 'x-razorpay-signature': sign(body) }, creds)).toThrow(
      WebhookSignatureError,
    )
  })

  it('wrong secret → rejected', () => {
    expect(() =>
      razorpayAdapter.verifyAndParseWebhook(body, { 'x-razorpay-signature': sign(body, 'secret_B') }, creds),
    ).toThrow(WebhookSignatureError)
  })

  it('missing signature → rejected', () => {
    expect(() => razorpayAdapter.verifyAndParseWebhook(body, {}, creds)).toThrow(WebhookSignatureError)
  })

  it('payment.failed proves nothing (customer may retry the order)', () => {
    const b = Buffer.from(JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { order_id: 'order_1' } } } }))
    expect(razorpayAdapter.verifyAndParseWebhook(b, { 'x-razorpay-signature': sign(b) }, creds).status).toBeNull()
  })

  it('order.paid carries our id as the receipt', () => {
    const b = Buffer.from(
      JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: 'order_9', receipt: 'pay_ours' } } } }),
    )
    expect(razorpayAdapter.verifyAndParseWebhook(b, { 'x-razorpay-signature': sign(b) }, creds)).toMatchObject({
      status: 'captured',
      providerPaymentId: 'order_9',
      paymentId: 'pay_ours',
    })
  })
})

describe('Stripe verifyAndParseWebhook', () => {
  const stripe = new Stripe('sk_test_dummy')
  const payload = JSON.stringify({
    id: 'evt_stripe_1',
    object: 'event',
    type: 'payment_intent.amount_capturable_updated',
    data: { object: { object: 'payment_intent', id: 'pi_1', status: 'requires_capture', metadata: { payment_id: 'pay_ours' } } },
  })
  const header = (secret = creds.webhook_secret, p = payload) => stripe.webhooks.generateTestHeaderString({ payload: p, secret })

  it('valid signature → normalized event', () => {
    const e = stripeAdapter.verifyAndParseWebhook(Buffer.from(payload), { 'stripe-signature': header() }, creds)
    expect(e).toMatchObject({ providerEventId: 'evt_stripe_1', status: 'authorized', providerPaymentId: 'pi_1', paymentId: 'pay_ours' })
  })

  it('tampered body → rejected', () => {
    const tampered = payload.replace('requires_capture', 'succeeded')
    expect(() =>
      stripeAdapter.verifyAndParseWebhook(Buffer.from(tampered), { 'stripe-signature': header() }, creds),
    ).toThrow(WebhookSignatureError)
  })

  it('wrong secret → rejected', () => {
    expect(() =>
      stripeAdapter.verifyAndParseWebhook(Buffer.from(payload), { 'stripe-signature': header('whsec_other') }, creds),
    ).toThrow(WebhookSignatureError)
  })

  it('missing signature → rejected', () => {
    expect(() => stripeAdapter.verifyAndParseWebhook(Buffer.from(payload), {}, creds)).toThrow(WebhookSignatureError)
  })

  it('charge.refunded maps to refunded only when fully refunded', () => {
    const mk = (refunded: boolean) =>
      JSON.stringify({
        id: `evt_r_${refunded}`,
        object: 'event',
        type: 'charge.refunded',
        data: { object: { object: 'charge', id: 'ch_1', payment_intent: 'pi_1', refunded, metadata: {} } },
      })
    for (const full of [true, false]) {
      const p = mk(full)
      const e = stripeAdapter.verifyAndParseWebhook(Buffer.from(p), { 'stripe-signature': header(creds.webhook_secret, p) }, creds)
      expect(e.status).toBe(full ? 'refunded' : null)
      expect(e.providerPaymentId).toBe('pi_1')
    }
  })
})

describe('outbound signature (8.4)', () => {
  const body = JSON.stringify({ eventId: 'evt_1' })

  it('round-trips', () => {
    expect(verifySignature('s', body, signPayload('s', body))).toBe(true)
  })

  it('rejects a tampered body, a wrong secret, a missing header and an old timestamp', () => {
    expect(verifySignature('s', body + ' ', signPayload('s', body))).toBe(false)
    expect(verifySignature('other', body, signPayload('s', body))).toBe(false)
    expect(verifySignature('s', body, undefined)).toBe(false)
    const old = Math.floor(Date.now() / 1000) - 3600
    expect(verifySignature('s', body, signPayload('s', body, old))).toBe(false)
  })
})
