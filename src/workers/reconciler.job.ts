// 11.2: the reconciler. Webhooks get lost (endpoint down, misconfigured, provider outage).
// Every few minutes, find payments stuck in `created`/`authorized` for longer than
// STALE_AFTER, ask their provider for the truth, and apply it through the state machine
// (advanceTo: legal steps only, one outbox event per step, so ledger and merchant
// webhooks follow automatically).
import { db, type PaymentStatus } from '../config/db'
import { paymentRepo } from '../modules/payments/payment.repo'
import { paymentService } from '../modules/payments/payment.service'
import { providerConfigService } from '../modules/providers/providerConfig.service'
import { ProviderError } from '../providers/errors'
import { getProvider } from '../providers/registry'
import { withTimeout } from '../providers/withTimeout'
import { logger } from '../shared/logger'

export type ReconcileOptions = {
  staleAfterMs: number // only payments untouched for this long (give webhooks a chance first)
  abandonAfterMs: number // `created` with no payment attempt for this long → failed
  batchSize: number
  merchantId?: string // restrict to one merchant (tests, manual runs)
}

export const DEFAULT_RECONCILE_OPTIONS: ReconcileOptions = {
  staleAfterMs: Number(process.env['RECONCILE_STALE_AFTER_MS'] ?? 10 * 60_000),
  abandonAfterMs: Number(process.env['RECONCILE_ABANDON_AFTER_MS'] ?? 24 * 3_600_000),
  batchSize: Number(process.env['RECONCILE_BATCH_SIZE'] ?? 50),
}

export type ReconcileSummary = { checked: number; advanced: number; failed: number; unchanged: number; errors: number }

export const reconcileOnce = async (opts: ReconcileOptions = DEFAULT_RECONCILE_OPTIONS): Promise<ReconcileSummary> => {
  const summary: ReconcileSummary = { checked: 0, advanced: 0, failed: 0, unchanged: 0, errors: 0 }
  const stale = await paymentRepo.findStale(
    db,
    ['created', 'authorized'],
    new Date(Date.now() - opts.staleAfterMs),
    opts.batchSize,
    opts.merchantId,
  )

  for (const payment of stale) {
    summary.checked++
    const log = { paymentId: payment.id, provider: payment.provider, status: payment.status }
    try {
      if (!payment.provider) continue
      const creds = await providerConfigService.loadDecryptedCredentials(payment.merchantId, payment.provider)
      const adapter = getProvider(payment.provider)
      const age = Date.now() - payment.createdAt.getTime()
      let found: Awaited<ReturnType<typeof adapter.getStatus>>
      try {
        found = await withTimeout(
          payment.provider,
          adapter.getStatus(
            { paymentId: payment.id, providerPaymentId: payment.providerPaymentId, createdAt: payment.createdAt },
            creds,
          ),
        )
      } catch (err) {
        // A payment we never got a provider reference for can't be paid by anyone (the
        // merchant never received an order/intent id). Past the abandon window: failed.
        if (err instanceof ProviderError && !payment.providerPaymentId && age > opts.abandonAfterMs) {
          found = null
        } else {
          throw err
        }
      }

      let target: PaymentStatus | null
      if (found === null) {
        // The provider has no record at all (our create never landed there): nothing can
        // ever be paid, so `failed` is the truth. Safe: we only get here after staleAfterMs.
        target = 'failed'
      } else if (found.status === 'created') {
        // Exists, but nobody has paid yet: keep waiting, until it counts as abandoned.
        target = age > opts.abandonAfterMs ? 'failed' : null
      } else {
        target = found.status
      }

      if (!target || target === payment.status) {
        summary.unchanged++
        continue
      }

      const result = await paymentService.advanceTo(payment, target, {
        source: 'reconciler',
        extra: !payment.providerPaymentId && found ? { providerPaymentId: found.providerPaymentId } : undefined,
      })
      if (result.applied) {
        if (result.payment.status === 'failed') summary.failed++
        else summary.advanced++
        logger.info({ ...log, to: result.payment.status }, 'reconciler fixed payment status')
      } else {
        summary.unchanged++
      }
    } catch (err) {
      summary.errors++
      // One bad payment (provider down, bad creds) must not stop the rest of the batch.
      logger.warn({ ...log, err: err instanceof ProviderError ? err.message : err }, 'reconcile failed for payment')
    }
  }

  if (summary.checked > 0) logger.info(summary, 'reconcile run finished')
  return summary
}
