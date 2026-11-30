import type { Db, PaymentMetadata, PaymentStatus } from '../../config/db'
import type { ProviderName } from '../../providers/PaymentProvider'

type NewPayment = {
  id: string
  merchantId: string
  amount: bigint
  currency: string
  metadata: PaymentMetadata
  status: PaymentStatus
  provider?: ProviderName
}

type PaymentStatusUpdate = {
  status: PaymentStatus
  provider?: ProviderName
  providerPaymentId?: string | null
  amountRefunded?: bigint
}

export const paymentRepo = {
  insert: (db: Db, data: NewPayment) =>
    db.orm.public.Payment.create(data),

  // Always scoped by merchant: one merchant can never read another's payment.
  // Returns null when missing; the service maps that to 404.
  findByIdAndMerchant: (db: Db, id: string, merchantId: string) =>
    db.orm.public.Payment.where({ id, merchantId }).first(),

  // Unscoped: for internal callers only (provider webhooks, reconciler), never for API reads.
  findById: (db: Db, id: string) =>
    db.orm.public.Payment.where({ id }).first(),

  // Inbound webhooks: find our payment by the provider's id, within the merchant the URL names.
  findByProviderPaymentId: (db: Db, merchantId: string, provider: ProviderName, providerPaymentId: string) =>
    db.orm.public.Payment.where({ merchantId, provider, providerPaymentId }).first(),

  // Optimistic lock: the updated row, or null when another writer changed it first.
  updateStatus: (db: Db, id: string, expectedVersion: number, data: PaymentStatusUpdate) =>
    db.orm.public.Payment
      .where({ id, version: expectedVersion })
      .update({ ...data, version: expectedVersion + 1 }),

  // 11.2: payments stuck in a non-final state for a while (their webhook may be lost).
  findStale: (db: Db, statuses: PaymentStatus[], olderThan: Date, limit: number, merchantId?: string) => {
    const stale = db.orm.public.Payment
      .where((p) => p.status.in(statuses))
      .where((p) => p.updatedAt.lt(olderThan))
    return (merchantId ? stale.where({ merchantId }) : stale)
      .orderBy((p) => p.updatedAt.asc())
      .limit(limit)
      .all()
  },

  // 12.2: newest first, keyset pagination on (createdAt, id).
  listByMerchant: (db: Db, merchantId: string, limit: number, cursor?: { createdAt: Date; id: string }) => {
    const base = db.orm.public.Payment
      .where({ merchantId })
      .orderBy([(p) => p.createdAt.desc(), (p) => p.id.desc()])
    return (cursor ? base.cursor({ createdAt: cursor.createdAt, id: cursor.id }) : base).limit(limit).all()
  },
}
