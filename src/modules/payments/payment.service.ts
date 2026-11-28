import { db, type PaymentMetadata, type PaymentStatus } from '../../config/db'
import { ProviderError } from '../../providers/errors'
import type { ProviderResult } from '../../providers/PaymentProvider'
import { getProvider } from '../../providers/registry'
import { httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'
import { providerConfigService } from '../providers/providerConfig.service'
import { pickProviders } from '../providers/router'
import { paymentRepo } from './payment.repo'
import { withTimeout } from '../../providers/withTimeout'
import { assertTransition, canTransition } from './stateMachine'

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

// ---------------------------------------------------------------------------
// Status transitions (4.3). The ONLY place that changes a payment's status.
// ---------------------------------------------------------------------------

const MAX_TRANSITION_ATTEMPTS = 3

// strict: caller asked for this move (API capture/refund), so illegal = 409.
// soft:   provider/webhook/reconciler, so illegal = stale or duplicate, log and ignore.
type TransitionMode = 'strict' | 'soft'

type TransitionOptions = {
  mode: TransitionMode
  source: string // who asked, for logs: 'api.capture', 'createPayment', 'webhook', ...
  extra?: { providerPaymentId?: string | null }
}

export type TransitionResult = {
  applied: boolean // did THIS call change the status?
  payment: PaymentRow // always the current row after the call
}

type ProviderAction = 'capture' | 'refund'

const ACTION_TARGET: Record<ProviderAction, PaymentStatus> = {
  capture: 'captured',
  refund: 'refunded',
}


const transitionStatus = async (
  payment: PaymentRow,
  to: PaymentStatus,
  opts: TransitionOptions,
): Promise<TransitionResult> => {
  let current = payment

  for (let attempt = 1; attempt <= MAX_TRANSITION_ATTEMPTS; attempt++) {
    // 1. Rule check, against the status we CURRENTLY believe is true.
    if (!canTransition(current.status, to)) {
      if (opts.mode === 'strict') assertTransition(current.status, to) // throws 409
      logger.info(
        { paymentId: current.id, from: current.status, to, source: opts.source },
        'ignored illegal status transition',
      )
      return { applied: false, payment: current }
    }

    // 2. Compare-and-swap: only succeeds if nobody changed the row since we read it.
    const updated = await paymentRepo.updateStatus(db, current.id, current.version, {
      status: to,
      ...opts.extra,
    })
    if (updated) {
      logger.info(
        { paymentId: current.id, from: current.status, to, version: updated.version, source: opts.source },
        'payment status changed',
      )
      return { applied: true, payment: updated }
    }

    // 3. Zero rows: someone else won. Reload and re-evaluate on the fresh status.
    logger.debug(
      { paymentId: current.id, expectedVersion: current.version, attempt, source: opts.source },
      'optimistic lock conflict, reloading',
    )
    current = await getPayment(current.merchantId, current.id)
  }

  throw httpError(409, 'concurrent_update', 'Payment is being updated concurrently; retry the request', {
    payment_id: payment.id,
  })
}


const runProviderAction = async (merchantId: string, id: string, action: ProviderAction): Promise<PaymentRow> => {
  const target = ACTION_TARGET[action]

  // 1. Load (404 if missing or not yours).
  const payment = await getPayment(merchantId, id)

  // 2. Fail fast: an illegal request never reaches the provider.
  assertTransition(payment.status, target) // throws 409 invalid_state_transition

  // 3. Need a provider reference to act on.
  if (!payment.provider || !payment.providerPaymentId) {
    throw httpError(409, 'payment_not_ready', 'Payment has no provider reference yet', {
      payment_id: payment.id,
      status: payment.status,
    })
  }
  const providerName = payment.provider
  const providerPaymentId = payment.providerPaymentId
  const adapter = getProvider(providerName)
  const creds = await providerConfigService.loadDecryptedCredentials(merchantId, providerName)

  // 4. Provider call OUTSIDE any transaction, capped at 10 s.
  let result: ProviderResult
  try {
    const amount = Number(payment.amount) // safe: validated <= MAX_SAFE_INTEGER at creation
    const call =
      action === 'capture'
        ? adapter.capture({ providerPaymentId, amount, currency: payment.currency }, creds)
        : adapter.refund({ providerPaymentId, amount, paymentId: payment.id }, creds)
    result = await withTimeout(providerName, call)
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err

    logger.warn(
      { paymentId: payment.id, provider: providerName, action, kind: err.kind, code: err.providerCode },
      `provider ${action} failed`,
    )

    if (err.kind === 'rejected') {
      // Provider said no: nothing changed there, so nothing changes here. NOT 'failed'.
      throw httpError(502, 'provider_error', `Payment provider rejected the ${action}: ${err.message}`, {
        payment_id: payment.id,
        status: payment.status,
      })
    }

    // Timeout / network / 5xx: it MAY have happened upstream. Leave status as is.
    // Retrying is safe: the adapter checks the provider's state before acting (4.4).
    throw httpError(502, 'provider_unavailable', `Payment provider did not confirm the ${action}; safe to retry`, {
      payment_id: payment.id,
      status: payment.status,
    })
  }

  // 5. Record the provider's answer. Soft: the request was already validated in step 2,
  //    and a webhook may have recorded the same fact meanwhile.
  const { payment: current } = await transitionStatus(payment, result.status, {
    mode: 'soft',
    source: `api.${action}`,
  })

  // 6. Success = the payment ends in the target state, whoever wrote it.
  if (current.status !== target) {
    // Money moved at the provider but our row says otherwise: loud log, reconciler settles it.
    logger.error(
      { paymentId: current.id, action, providerStatus: result.status, dbStatus: current.status },
      `provider ${action} succeeded but payment ended in a different state`,
    )
    throw httpError(409, 'invalid_state_transition', `Payment is '${current.status}'; ${action} could not be recorded`, {
      payment_id: current.id,
      status: current.status,
    })
  }

  return current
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
          await transitionStatus(payment, 'failed', { mode: 'soft', source: 'createPayment.rejected' })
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

    // 4. Store the provider's answer.
    const extra = { providerPaymentId: result.providerPaymentId }

    if (result.status === payment.status) {
      // Usual Razorpay case: order is 'created' and we're 'created'. Not a transition,
      // just attach the provider id (still version-checked).
      const updated = await paymentRepo.updateStatus(db, payment.id, payment.version, {
        status: payment.status,
        ...extra,
      })
      // Lost the race (e.g. a webhook moved it first): return the current truth.
      return updated ?? getPayment(input.merchantId, payment.id)
    }

    // A real status change: goes through the state machine. Soft, because the
    // provider is reporting a fact, not the merchant making a request.
    const { payment: current } = await transitionStatus(payment, result.status, {
      mode: 'soft',
      source: 'createPayment',
      extra,
    })
    return current
  },

  capturePayment: (merchantId: string, id: string) => runProviderAction(merchantId, id, 'capture'),
  refundPayment: (merchantId: string, id: string) => runProviderAction(merchantId, id, 'refund'), // full refund only

  getPayment,
  transitionStatus,
}


