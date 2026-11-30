// Demo (12.7): the whole flow against a running API, using Stripe TEST mode.
//   npm run api            (and npm run relay / ledger / webhooks to see events flow)
//   npm run demo
// Needs STRIPE_TEST_SECRET_KEY and STRIPE_TEST_WEBHOOK_SECRET in .env.
import { randomUUID } from 'node:crypto'
import Stripe from 'stripe'

const API = process.env['API_URL'] ?? 'http://localhost:3000'
const STRIPE_KEY = process.env['STRIPE_TEST_SECRET_KEY']
const STRIPE_WHSEC = process.env['STRIPE_TEST_WEBHOOK_SECRET']
if (!STRIPE_KEY || !STRIPE_WHSEC) throw new Error('Set STRIPE_TEST_SECRET_KEY and STRIPE_TEST_WEBHOOK_SECRET in .env')
const stripe = new Stripe(STRIPE_KEY)

const call = async (method: string, path: string, opts: { key?: string; body?: unknown; idem?: boolean } = {}) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.idem ? { 'idempotency-key': randomUUID() } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const json = (await res.json()) as any
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`)
  return json
}
const step = (msg: string) => console.log(`\n▶ ${msg}`)

step('Create a merchant')
const merchant = await call('POST', '/v1/merchants', { body: { name: 'Demo Store' } })
const key: string = merchant.api_key
console.log(`  merchant ${merchant.id}`)

step('Register Stripe (test mode) as its provider')
await call('POST', '/v1/providers', {
  key,
  body: { provider: 'stripe', priority: 1, credentials: { key_id: 'stripe_test', key_secret: STRIPE_KEY, webhook_secret: STRIPE_WHSEC } },
})

const hookUrl = process.env['DEMO_WEBHOOK_URL'] ?? 'http://localhost:4000/webhooks'
step(`Register the merchant webhook endpoint (${hookUrl})`)
try {
  const endpoint = await call('PUT', '/v1/webhook-endpoint', { key, body: { url: hookUrl } })
  console.log(`  signing secret (shown once): ${endpoint.signing_secret}`)
  console.log(`  → run: FAKE_MERCHANT_SECRET=${endpoint.signing_secret} npm run fake-merchant`)
} catch (e) {
  // In production mode (e.g. the Docker stack) only https endpoints are accepted.
  console.log(`  skipped: ${(e as Error).message}`)
}

step('Create a payment (Idempotency-Key)')
const payment = await call('POST', '/v1/payments', { key, idem: true, body: { amount: 4_999, currency: 'USD', metadata: { order: 'demo-1' } } })
console.log(`  ${payment.id} ${payment.status} via ${payment.provider} (${payment.provider_payment_id})`)

step('Customer pays with a test card (Stripe confirms; funds are held)')
await stripe.paymentIntents.confirm(payment.provider_payment_id, { payment_method: 'pm_card_visa' })

step('Stripe notifies us: signed webhook payment_intent.amount_capturable_updated')
const intent = await stripe.paymentIntents.retrieve(payment.provider_payment_id)
const payload = JSON.stringify({ id: `evt_demo_${Date.now()}`, object: 'event', type: 'payment_intent.amount_capturable_updated', data: { object: intent } })
const wh = await fetch(`${API}/webhooks/stripe/${merchant.id}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_WHSEC }) },
  body: payload,
})
console.log(`  webhook → ${wh.status} ${JSON.stringify(await wh.json())}`)
console.log(`  payment is now: ${(await call('GET', `/v1/payments/${payment.id}`, { key })).status}`)

step('Capture')
console.log(`  ${(await call('POST', `/v1/payments/${payment.id}/capture`, { key })).status}`)

step('Partial refund of 1,000 (Idempotency-Key)')
const r = await call('POST', `/v1/payments/${payment.id}/refund`, { key, idem: true, body: { amount: 1_000 } })
console.log(`  ${r.status}, refunded so far ${r.amount_refunded}`)

step('Illegal move: capture again')
try {
  await call('POST', `/v1/payments/${payment.id}/capture`, { key })
} catch (e) {
  console.log(`  ${(e as Error).message}`)
}

step('Event timeline')
for (const e of (await call('GET', `/v1/payments/${payment.id}/events`, { key })).data) {
  console.log(`  ${e.created_at}  ${e.type}  (${e.published ? 'published' : 'waiting for relay'})`)
}

console.log(`\nDashboard: cd dashboard && npm run dev → http://localhost:3100, connect with:\n  ${key}\n`)
