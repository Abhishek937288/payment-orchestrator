// 4.6: concurrent updates on one payment, so exactly one wins.
// Runs against the real DB (DATABASE_URL from .env). No provider calls.
import 'dotenv/config'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../../src/config/db'
import { merchantRepo } from '../../src/modules/merchants/merchant.repo'
import { paymentRepo } from '../../src/modules/payments/payment.repo'
import { paymentService } from '../../src/modules/payments/payment.service'
import { AppError } from '../../src/shared/errors'
import { ID_PREFIXES, newId } from '../../src/shared/ids'

// Remote DB: round trips are slow, and test 5 fires 10 writers.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const merchantId = newId(ID_PREFIXES.merchant)
const createdPaymentIds: string[] = []

// A fresh payment per test, so tests never interfere with each other.
const newPayment = async () => {
  const row = await paymentRepo.insert(db, {
    id: newId(ID_PREFIXES.payment),
    merchantId,
    amount: 50_000n,
    currency: 'INR',
    metadata: {},
    status: 'created',
  })
  createdPaymentIds.push(row.id)
  return row
}

const reload = (id: string) => paymentService.getPayment(merchantId, id)

beforeAll(async () => {
  // Payments need a merchant (FK). apiKeyHash is unique, so make it random too.
  await merchantRepo.insert(db, {
    id: merchantId,
    name: 'it-concurrency',
    apiKeyHash: `it_${newId(ID_PREFIXES.merchant)}`,
  })
})

afterAll(async () => {
  for (const id of createdPaymentIds) await db.orm.public.Payment.where({ id }).delete()
  await db.orm.public.Merchant.where({ id: merchantId }).delete()
  await db.close() // otherwise open connections keep vitest from exiting
})

describe('concurrent status updates on one payment', () => {
  it('1. repo: two writers with the same stale version, so exactly one row is updated', async () => {
    const p = await newPayment()

    const results = await Promise.all([
      paymentRepo.updateStatus(db, p.id, p.version, { status: 'authorized' }),
      paymentRepo.updateStatus(db, p.id, p.version, { status: 'failed' }),
    ])

    const winners = results.filter((r) => r !== null)
    expect(winners).toHaveLength(1)

    const final = await reload(p.id)
    expect(final.version).toBe(p.version + 1) // bumped exactly once
    expect(final.status).toBe(winners[0]!.status) // the winner's write, untouched
  })

  it('2. service soft: same move twice, so one applies and the loser reloads and backs off', async () => {
    const p = await newPayment()

    const [a, b] = await Promise.all([
      paymentService.transitionStatus(p, 'authorized', { mode: 'soft', source: 'it.a' }),
      paymentService.transitionStatus(p, 'authorized', { mode: 'soft', source: 'it.b' }),
    ])

    expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1)

    // Both return the CURRENT row. The loser's is the reloaded one (v+1), which proves
    // the "0 rows → reload → re-evaluate" path ran instead of returning stale data.
    for (const r of [a, b]) {
      expect(r.payment.status).toBe('authorized')
      expect(r.payment.version).toBe(p.version + 1)
    }

    const final = await reload(p.id)
    expect(final.status).toBe('authorized')
    expect(final.version).toBe(p.version + 1)
  })

  it('3. service strict: same move twice, so one succeeds and the other gets 409', async () => {
    const p = await newPayment()

    const results = await Promise.allSettled([
      paymentService.transitionStatus(p, 'authorized', { mode: 'strict', source: 'it.a' }),
      paymentService.transitionStatus(p, 'authorized', { mode: 'strict', source: 'it.b' }),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)

    const err = rejected[0]!.reason
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).statusCode).toBe(409)
    expect((err as AppError).code).toBe('invalid_state_transition')

    const final = await reload(p.id)
    expect(final.status).toBe('authorized')
    expect(final.version).toBe(p.version + 1)
  })

  it('4. service strict: conflicting moves (captured vs failed), so exactly one wins and the loser gets 409', async () => {
    const created = await newPayment()
    const { payment: p } = await paymentService.transitionStatus(created, 'authorized', {
      mode: 'strict',
      source: 'it.setup',
    })

    const results = await Promise.allSettled([
      paymentService.transitionStatus(p, 'captured', { mode: 'strict', source: 'it.capture' }),
      paymentService.transitionStatus(p, 'failed', { mode: 'strict', source: 'it.fail' }),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0]!.reason as AppError).statusCode).toBe(409)

    // Whoever won, the row holds exactly that and was bumped once.
    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof paymentService.transitionStatus>>>).value
    const final = await reload(p.id)
    expect(['captured', 'failed']).toContain(final.status)
    expect(final.status).toBe(winner.payment.status)
    expect(final.version).toBe(p.version + 1)
  })

  it('5. stress: 10 writers at once, so exactly one applies and version moves by exactly 1', async () => {
    const p = await newPayment()
    const WRITERS = 10

    const results = await Promise.all(
      Array.from({ length: WRITERS }, (_, i) =>
        paymentService.transitionStatus(p, 'authorized', { mode: 'soft', source: `it.w${i}` }),
      ),
    )

    expect(results.filter((r) => r.applied)).toHaveLength(1)
    expect(results.filter((r) => !r.applied)).toHaveLength(WRITERS - 1)

    const final = await reload(p.id)
    expect(final.status).toBe('authorized')
    expect(final.version).toBe(p.version + 1)
  })
})
