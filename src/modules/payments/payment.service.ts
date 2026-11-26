import { db, type PaymentMetadata } from '../../config/db'
import { paymentRepo } from './payment.repo'

export type CreatePaymentInput = {
  id: string
  merchantId: string
  amount: bigint
  currency: string
  metadata: PaymentMetadata
}

export const paymentService = {
  createPayment: (input: CreatePaymentInput) =>
    db.transaction(async (tx) => {
      const payment = await paymentRepo.insert(tx, { ...input, status: 'created' })

      // TODO Phase 6: insert the payment.created outbox event in this transaction.
      return payment
    }),
}
