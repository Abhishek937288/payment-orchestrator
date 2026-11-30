import { db, type Db, type PaymentMetadata, type PaymentStatus } from '../../config/db'
import { buildPaymentEvent } from '../../events/eventTypes'
import { sha256 } from '../../shared/crypto'
import { ProviderError } from '../../providers/errors'
import type { ProviderName, ProviderResult } from '../../providers/PaymentProvider'
import { getProvider } from '../../providers/registry'
import { withTimeout } from '../../providers/withTimeout'
import { httpError } from '../../shared/errors'
import { logger } from '../../shared/logger'
import { currentRequestId } from '../../shared/requestContext'
import { outboxRepo } from '../outbox/outbox.repo'
import { circuitBreaker } from '../providers/circuitBreaker'
import { providerConfigService } from '../providers/providerConfig.service'
import { pickProviders } from '../providers/router'
import { paymentRepo } from './payment.repo'
import { assertTransition, canTransition, pathTo } from './stateMachine'

export type CreatePaymentInput = {
  id: string
  merchantId: string
  amount: bigint
  currency: string
  metadata: PaymentMetadata
}

export type PaymentRow = NonNullable<Awaited<ReturnType<typeof paymentRepo.findByIdAndMerchant>>>

export const toPublicPayment = (p: PaymentRow) => ({
  id: p.id,
  amount: Number(p.amount),
  amount_refunded: Number(p.amountRefunded),
  currency: p.currency,
  status: p.status,
  provider: p.provider,
  provider_payment_id: p.providerPaymentId,
  metadata: p.metadata,
  created_at: p.createdAt.toISOString(),
  updated_at: p.updatedAt.toISOString(),
})

const getPayment = async (merchantId: string, id: string): Promise<PaymentRow> => {
  const payment = await paymentRepo.findByIdAndMerchant(db, id, merchantId)
  // Same 404 whether the id doesn't exist or belongs to another merchant.
  if (!payment) throw httpError(404, 'payment_not_found', 'Payment not found')
  return payment
}

// Internal reload (webhooks, reconciler, lost races): not merchant-scoped.
const reload = async (conn: Db, id: string): Promise<PaymentRow> => {
  const payment = await paymentRepo.findById(conn, id)
  if (!payment) throw httpError(404, 'payment_not_found', 'Payment not found')
  return payment
}

// Run `fn` in the caller's transaction when given one, otherwise in a new one.
const inTx = <T>(tx: Db | undefined, fn: (tx: Db) => Promise<T>): Promise<T> =>
  tx ? fn(tx) : db.transaction(fn)

// ---------------------------------------------------------------------------
// Status transitions (4.3 + 6.3). The ONLY place that changes a payment's status.
// Each change and its outbox event commit in ONE transaction: no status change
// without an event, no event without a status change.
// ---------------------------------------------------------------------------

const MAX_TRANSITION_ATTEMPTS = 3

// strict: caller asked for this move (API capture/refund), so illegal = 409.
// soft:   provider/webhook/reconciler, so illegal = stale or duplicate, log and ignore.
type TransitionMode = 'strict' | 'soft'

type PaymentFields = { provider?: ProviderName; providerPaymentId?: string | null }

type TransitionOptions = {
  mode: TransitionMode
  source: string // who asked, for logs: 'api.capture', 'createPayment', 'webhook.razorpay', ...
  extra?: PaymentFields
  tx?: Db // run inside the caller's transaction (webhooks: dedupe + change + event atomically)
  refundAmount?: bigint // 12.5: amount of the refund that completes the balance (API refunds)
}

export type TransitionResult = {
  applied: boolean // did THIS call change the status?
  payment: PaymentRow // always the current row after the call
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

    // 2. Compare-and-swap + outbox event, atomically.
    const from = current.status
    // Reaching `refunded` means the whole amount is back with the customer. The event
    // carries the amount returned by THIS step (the rest of the balance, unless the API
    // refund flow already reserved it and says how much this last refund was).
    const refundFields =
      to === 'refunded'
        ? {
            amountRefunded: current.amount,
            refundAmount: opts.refundAmount ?? current.amount - current.amountRefunded,
          }
        : null
    const updated = await inTx(opts.tx, async (tx) => {
      const row = await paymentRepo.updateStatus(tx, current.id, current.version, {
        status: to,
        ...opts.extra,
        ...(refundFields ? { amountRefunded: refundFields.amountRefunded } : {}),
      })
      if (row) {
        await outboxRepo.insertOutbox(
          tx,
          buildPaymentEvent(row, currentRequestId(), refundFields ? { refundAmount: refundFields.refundAmount } : {}),
        )
      }
      return row
    })
    if (updated) {
      logger.info(
        { paymentId: current.id, from, to, version: updated.version, source: opts.source },
        'payment status changed',
      )
      return { applied: true, payment: updated }
    }

    // 3. Zero rows: someone else won. Reload and re-evaluate on the fresh status.
    logger.debug(
      { paymentId: current.id, expectedVersion: current.version, attempt, source: opts.source },
      'optimistic lock conflict, reloading',
    )
    current = await reload(opts.tx ?? db, current.id)
  }

  throw httpError(409, 'concurrent_update', 'Payment is being updated concurrently; retry the request', {
    payment_id: payment.id,
  })
}

// Move a payment forward to a status a PROVIDER reports (webhook, reconciler, provider
// answer), walking every legal intermediate step: `created` + provider says `captured`
// → created → authorized → captured, one event per step. A target that is behind or
// unreachable (duplicate / out-of-order report) is ignored and logged.
const advanceTo = async (
  payment: PaymentRow,
  target: PaymentStatus,
  opts: { source: string; extra?: PaymentFields; tx?: Db },
): Promise<TransitionResult> => {
  let current = payment
  let applied = false

  for (let step = 0; step < 5; step++) {
    const path = pathTo(current.status, target)
    if (path === null) {
      logger.info(
        { paymentId: current.id, from: current.status, to: target, source: opts.source },
        'ignored out-of-order provider status',
      )
      return { applied, payment: current }
    }
    if (path.length === 0) return { applied, payment: current }

    const result = await transitionStatus(current, path[0]!, {
      mode: 'soft',
      source: opts.source,
      extra: step === 0 ? opts.extra : undefined,
      tx: opts.tx,
    })
    applied ||= result.applied
    current = result.payment
  }
  return { applied, payment: current }
}

// Update non-status fields (provider, provider id) with the version check; no event.
const setFields = async (payment: PaymentRow, fields: PaymentFields): Promise<PaymentRow> => {
  let current = payment
  for (let attempt = 1; attempt <= MAX_TRANSITION_ATTEMPTS; attempt++) {
    const updated = await paymentRepo.updateStatus(db, current.id, current.version, {
      status: current.status,
      ...fields,
    })
    if (updated) return updated
    current = await reload(db, current.id)
  }
  return current
}

// Store a provider's answer about a payment: attach its id, and move the status
// forward if the provider reports progress.
const recordProviderAnswer = async (payment: PaymentRow, result: ProviderResult, source: string) => {
  const extra = { providerPaymentId: result.providerPaymentId }
  if (result.status === payment.status) return setFields(payment, extra)
  const { payment: current } = await advanceTo(payment, result.status, { source, extra })
  return current
}

// Providers to try: merchant's priority order, minus providers whose circuit is open
// (unless every provider's circuit is open: then try them all rather than fail outright).
const providersToTry = async (merchantId: string): Promise<ProviderName[]> => {
  const all = await pickProviders(merchantId) // throws 422 when none configured
  const healthy: ProviderName[] = []
  for (const p of all) {
    if (await circuitBreaker.isOpen(p)) logger.warn({ provider: p }, 'circuit open, skipping provider')
    else healthy.push(p)
  }
  return healthy.length > 0 ? healthy : all
}

// ---------------------------------------------------------------------------
// Capture / refund (4.5). Same flow for both; only the target status differs.
// ---------------------------------------------------------------------------

type ProviderAction = 'capture'

const ACTION_TARGET: Record<ProviderAction, PaymentStatus> = {
  capture: 'captured',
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

  // 4. Provider call OUTSIDE any transaction, capped by the provider timeout.
  let result: ProviderResult
  try {
    const amount = Number(payment.amount) // safe: validated <= MAX_SAFE_INTEGER at creation
    result = await withTimeout(
      providerName,
      adapter.capture({ providerPaymentId, amount, currency: payment.currency.trim() }, creds),
    )
    void circuitBreaker.recordSuccess(providerName)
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

    void circuitBreaker.recordFailure(providerName)
    // Timeout / network / 5xx: it MAY have happened upstream. Leave status as is.
    // Retrying is safe: the adapter checks the provider's state before acting (4.4).
    throw httpError(502, 'provider_unavailable', `Payment provider did not confirm the ${action}; safe to retry`, {
      payment_id: payment.id,
      status: payment.status,
    })
  }

  // 5. Record the provider's answer (status change + outbox event in one transaction).
  //    Soft: the request was validated in step 2, and a webhook may have recorded it meanwhile.
  const { payment: current } = await transitionStatus(payment, result.status, {
    mode: 'soft',
    source: `api.${action}`,
  })

  // 6. Success = the payment ends in the target state, whoever wrote it.
  if (current.status !== target) {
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


// ---------------------------------------------------------------------------
// Refunds (4.5 + 12.5): full or partial. "Reserve, then execute":
//   1. reserve the amount on the row (amount_refunded += x, version-checked), so two
//      concurrent refunds can never both spend the same balance;
//   2. call the provider with a refund key unique to this reservation (provider-side
//      idempotency: a retried call never refunds twice);
//   3. definite rejection → release the reservation; success → event
//      (`payment.partially_refunded`, or the `refunded` transition when the balance hits 0).
// An unknown outcome (timeout) keeps the reservation: the refund may have happened, so
// that money must not be offered for refund again.
// ---------------------------------------------------------------------------

// Change amount_refunded by `delta` with the version check, re-validating on conflict.
const adjustRefunded = async (
  payment: PaymentRow,
  delta: bigint,
  validate: (current: PaymentRow) => void,
): Promise<{ before: PaymentRow; after: PaymentRow }> => {
  let current = payment
  for (let attempt = 1; attempt <= MAX_TRANSITION_ATTEMPTS; attempt++) {
    validate(current)
    const after = await paymentRepo.updateStatus(db, current.id, current.version, {
      status: current.status,
      amountRefunded: current.amountRefunded + delta,
    })
    if (after) return { before: current, after }
    current = await reload(db, current.id)
  }
  throw httpError(409, 'concurrent_update', 'Payment is being updated concurrently; retry the request', {
    payment_id: payment.id,
  })
}

const refundPayment = async (merchantId: string, id: string, requested?: bigint): Promise<PaymentRow> => {
  const payment = await getPayment(merchantId, id)

  const checkRefundable = (p: PaymentRow, amount: bigint) => {
    // Only a captured payment can be refunded (refunded / failed / not yet captured → 409).
    if (p.status !== 'captured') assertTransition(p.status, 'refunded')
    const remaining = p.amount - p.amountRefunded
    if (amount <= 0n || amount > remaining) {
      throw httpError(422, 'refund_exceeds_balance', `Refund amount must be between 1 and ${remaining}`, {
        payment_id: p.id,
        amount_refunded: Number(p.amountRefunded),
        refundable: Number(remaining),
      })
    }
  }

  const amount = requested ?? payment.amount - payment.amountRefunded // default: everything left
  checkRefundable(payment, amount)
  if (!payment.provider || !payment.providerPaymentId) {
    throw httpError(409, 'payment_not_ready', 'Payment has no provider reference yet', { payment_id: payment.id, status: payment.status })
  }
  const providerName = payment.provider
  const providerPaymentId = payment.providerPaymentId
  const adapter = getProvider(providerName)
  const creds = await providerConfigService.loadDecryptedCredentials(merchantId, providerName)

  // 1. Reserve.
  const { before, after: reserved } = await adjustRefunded(payment, amount, (p) => checkRefundable(p, amount))
  // Unique per reservation slot: same payment + same starting balance = same refund.
  const refundKey = `rf_${sha256(`${payment.id}:${before.amountRefunded}`).slice(0, 32)}`

  // 2. Provider call, outside any transaction.
  try {
    await withTimeout(
      providerName,
      adapter.refund({ providerPaymentId, amount: Number(amount), paymentId: payment.id, refundKey }, creds),
    )
    void circuitBreaker.recordSuccess(providerName)
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err
    logger.warn(
      { paymentId: payment.id, provider: providerName, kind: err.kind, code: err.providerCode, amount: Number(amount) },
      'provider refund failed',
    )
    if (err.kind === 'rejected') {
      // Nothing happened at the provider: give the reservation back.
      await adjustRefunded(reserved, -amount, () => {}).catch((dbErr: unknown) =>
        logger.error({ paymentId: payment.id, err: dbErr }, 'could not release refund reservation'),
      )
      throw httpError(502, 'provider_error', `Payment provider rejected the refund: ${err.message}`, {
        payment_id: payment.id,
        status: payment.status,
      })
    }
    void circuitBreaker.recordFailure(providerName)
    logger.error({ paymentId: payment.id, amount: Number(amount) }, 'refund outcome unknown: amount stays reserved')
    throw httpError(502, 'provider_unavailable', 'Payment provider did not confirm the refund; the amount stays reserved', {
      payment_id: payment.id,
      status: payment.status,
    })
  }

  // 3. Record. Balance used up → the `refunded` transition; otherwise a partial-refund event.
  if (reserved.amountRefunded === reserved.amount) {
    const { payment: current } = await transitionStatus(reserved, 'refunded', {
      mode: 'soft',
      source: 'api.refund',
      refundAmount: amount,
    })
    return current
  }

  let current = reserved
  for (let attempt = 1; attempt <= MAX_TRANSITION_ATTEMPTS; attempt++) {
    const row = await db.transaction(async (tx) => {
      // Bump the version (no field change) so the event has its own version number.
      const r = await paymentRepo.updateStatus(tx, current.id, current.version, { status: current.status })
      if (r) {
        await outboxRepo.insertOutbox(
          tx,
          buildPaymentEvent(r, currentRequestId(), { type: 'payment.partially_refunded', refundAmount: amount }),
        )
      }
      return r
    })
    if (row) {
      logger.info({ paymentId: row.id, refundAmount: Number(amount), amountRefunded: Number(row.amountRefunded) }, 'partial refund recorded')
      return row
    }
    current = await reload(db, current.id)
  }
  return current
}

export const paymentService = {
  createPayment: async (input: CreatePaymentInput): Promise<PaymentRow> => {
    // 1. Decide before writing anything (no orphan rows on misconfiguration).
    const providers = await providersToTry(input.merchantId)

    // 2. Record intent + payment.created event in one transaction. The provider is stored
    //    now so the reconciler knows whom to ask if we crash after the provider call.
    let payment = await db.transaction(async (tx) => {
      const row = await paymentRepo.insert(tx, { ...input, status: 'created', provider: providers[0]! })
      await outboxRepo.insertOutbox(tx, buildPaymentEvent(row, currentRequestId()))
      return row
    })

    let lastRejection: ProviderError | undefined

    // 3. Try providers in order (10.3 failover).
    for (const providerName of providers) {
      if (payment.provider !== providerName) {
        payment = await setFields(payment, { provider: providerName, providerPaymentId: null })
        logger.warn({ paymentId: payment.id, provider: providerName }, 'failing over to next provider')
      }
      const adapter = getProvider(providerName)
      const creds = await providerConfigService.loadDecryptedCredentials(input.merchantId, providerName)

      try {
        // Provider call OUTSIDE any transaction, capped by the provider timeout.
        const result = await withTimeout(
          providerName,
          adapter.createPayment(
            {
              paymentId: payment.id, // 5.4: our id is the provider-side reference
              amount: Number(payment.amount),
              currency: payment.currency.trim(),
              metadata: input.metadata as Record<string, unknown>,
            },
            creds,
          ),
        )
        void circuitBreaker.recordSuccess(providerName)
        return await recordProviderAnswer(payment, result, 'createPayment')
      } catch (err) {
        // Not a provider error = a bug on our side: leave `created`, let the central handler 500 it.
        if (!(err instanceof ProviderError)) throw err

        logger.warn(
          { paymentId: payment.id, provider: providerName, kind: err.kind, code: err.providerCode },
          'provider createPayment failed',
        )

        if (err.kind === 'rejected') {
          // Definite refusal: nothing exists at this provider. Try the next one.
          lastRejection = err
          continue
        }

        // Timeout / network / 5xx: the order MAY exist. 10.4: ask THIS provider by our
        // reference before trying anyone else, or the customer could end up with two.
        void circuitBreaker.recordFailure(providerName)
        let found: ProviderResult | null
        try {
          found = await withTimeout(
            providerName,
            adapter.getStatus({ paymentId: payment.id, createdAt: payment.createdAt }, creds),
          )
        } catch (lookupErr) {
          if (!(lookupErr instanceof ProviderError)) throw lookupErr
          // No definite answer (lookup timed out, or the provider can't confirm absence yet):
          // stop here, never fail over. Without a provider reference nobody can pay this
          // payment anyway; the reconciler settles it later.
          throw httpError(502, 'provider_unavailable', 'Payment provider did not give a definite answer; payment is pending', {
            payment_id: payment.id,
            status: payment.status,
          })
        }

        if (found) {
          logger.info({ paymentId: payment.id, provider: providerName }, 'provider had created the payment despite the timeout')
          return await recordProviderAnswer(payment, found, 'createPayment.lookup')
        }
        // Provider confirms it has nothing: safe to try the next provider.
      }
    }

    // 4. Every provider refused (or confirmed it has nothing): `failed` is the truth.
    try {
      payment = (await advanceTo(payment, 'failed', { source: 'createPayment.exhausted' })).payment
    } catch (dbErr) {
      // Don't mask the provider error; the reconciler can still settle this row.
      logger.error({ paymentId: payment.id, err: dbErr }, 'could not mark payment failed')
    }
    throw httpError(
      502,
      'provider_error',
      `Payment provider rejected the request: ${lastRejection?.message ?? 'no provider could create the payment'}`,
      { payment_id: payment.id, status: 'failed' },
    )
  },

  capturePayment: (merchantId: string, id: string) => runProviderAction(merchantId, id, 'capture'),
  refundPayment, // full or partial (12.5)

  // 12.2: newest first, keyset cursor.
  listPayments: (merchantId: string, limit: number, cursor?: { createdAt: Date; id: string }) =>
    paymentRepo.listByMerchant(db, merchantId, limit, cursor),

  getPayment,
  findById: (id: string, conn: Db = db) => paymentRepo.findById(conn, id),
  transitionStatus,
  advanceTo,
}
