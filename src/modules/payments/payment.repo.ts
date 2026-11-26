import type { Db, PaymentMetadata, PaymentStatus } from '../../config/db'

type NewPayment = {
  id: string
  merchantId: string
  amount: bigint
  currency: string
  metadata: PaymentMetadata
  status: PaymentStatus
}

type PaymentStatusUpdate = {
  status: PaymentStatus
  provider?: 'razorpay' | 'stripe'
  providerPaymentId?: string | null
}

export const paymentRepo = {
  insert: (db: Db, data: NewPayment) =>
    db.orm.public.Payment.create(data),

  // Optimistic lock: resolve to 0 when another writer changed the row first.
  updateStatus: (db: Db, id: string, expectedVersion: number, data: PaymentStatusUpdate) =>
    db.orm.public.Payment
      .where({ id, version: expectedVersion })
      .updateAndCount({ ...data, version: expectedVersion + 1 }),
}
