import { db, type PaymentMetadata } from '../../config/db'
import { ProviderError } from '../../providers/errors'
import type { ProviderResult } from '../../providers/PaymentProvider'
import { getProvider } from '../../providers/registry'
import { httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'
import { providerConfigService } from '../providers/providerConfig.service'
import { pickProviders } from '../providers/router'
import { paymentRepo } from './payment.repo'
import { withTimeout } from '../../providers/withTimeout'


export type CreatePaymentInput = {
  id: string
  merchantId: string
  amount: bigint
  currency: string
  metadata: PaymentMetadata
}

export const toPublicPayment = (p: PaymentRow) => ({
  id: p.id,
  amount: Number(p.amount),
  currency: p.currency,
  status: p.status,
  provider: p.provider,
  provider_payment_id: p.providerPaymentId,
  metadata: p.metadata,
  created_at: p.createdAt.toISOString(),
  updated_at: p.updatedAt.toISOString(),
})

type PaymentRow = NonNullable<Awaited<ReturnType<typeof paymentRepo.findByIdAndMerchant>>>

const getPayment = async (merchantId: string, id: string): Promise<PaymentRow> => {
  const payment = await paymentRepo.findByIdAndMerchant(db, id, merchantId)
  // Same 404 whether the id doesn't exist or belongs to another merchant.
  if (!payment) throw httpError(404, 'payment_not_found', 'Payment not found')
  return payment
}

export const paymentService = {
  createPayment: async (input: CreatePaymentInput): Promise<PaymentRow> => {
    // 1. Decide and validate before writing anything (no orphan rows on misconfiguration).
    const [providerName] = await pickProviders(input.merchantId) // throws 422 when none
    const adapter = getProvider(providerName)
    const creds = await providerConfigService.loadDecryptedCredentials(input.merchantId, providerName)

    // 2. Record intent. Provider is stored now so the reconciler knows whom to ask
    //    if we crash after the provider call but before step 4.
    const payment = await db.transaction(async (tx) => {
      const row = await paymentRepo.insert(tx, { ...input, status: 'created', provider: providerName })
      // TODO Phase 6: insert the payment.created outbox event in this transaction.
      return row
    })

       // 3. Call the provider OUTSIDE any transaction, capped at 10 s.
    let result: ProviderResult
    try {
      result = await withTimeout(
        providerName,
        adapter.createPayment(
          {
            paymentId: payment.id,
            amount: Number(payment.amount),
            currency: payment.currency,
            metadata: input.metadata as Record<string, unknown>,
          },
          creds,
        ),
      )
    } catch (err) {
      // Not a provider error = a bug on our side: leave `created`, let the central handler 500 it.
      if (!(err instanceof ProviderError)) throw err

      logger.warn(
        { paymentId: payment.id, provider: providerName, kind: err.kind, code: err.providerCode },
        'provider createPayment failed',
      )

      if (err.kind === 'rejected') {
        // Definite refusal: nothing exists at the provider, so `failed` is the truth.
        try {
          await paymentRepo.updateStatus(db, payment.id, payment.version, { status: 'failed' })
        } catch (dbErr) {
          // Don't mask the provider error; the reconciler can still settle this row.
          logger.error({ paymentId: payment.id, err: dbErr }, 'could not mark payment failed')
        }
        throw httpError(502, 'provider_error', `Payment provider rejected the request: ${err.message}`, {
          payment_id: payment.id,
          status: 'failed',
        })
      }

      // Timeout / network / 5xx: the order MAY exist. Never mark failed (double-charge risk).
      throw httpError(502, 'provider_unavailable', 'Payment provider did not give a definite answer; payment is pending', {
        payment_id: payment.id,
        status: 'created',
      })
    }

    // 4. Store the provider's answer with the optimistic lock.
    // TODO Phase 4: route through assertTransition(); Phase 6: outbox event in the same tx.
    const updated = await paymentRepo.updateStatus(db, payment.id, payment.version, {
      status: result.status,
      providerPaymentId: result.providerPaymentId,
    })
    if (updated) return updated

    // Lost the race (e.g. a webhook moved it first): return the current truth, don't overwrite.
    return getPayment(input.merchantId, payment.id)
  },

  getPayment,
}