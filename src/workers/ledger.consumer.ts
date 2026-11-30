// 7.2: ledger consumer (groupId `ledger-service`). Money in on capture, money out on refund.
// Idempotent on eventId (7.1), so redeliveries and relay re-sends never double-book.
import { db } from '../config/db'
import type { PaymentEvent } from '../events/eventTypes'
import { ledgerRepo, type LedgerEntryType } from '../modules/ledger/ledger.repo'
import { logger } from '../shared/logger'

export const LEDGER_GROUP_ID = 'ledger-service'

const ENTRY_FOR_EVENT: Partial<Record<PaymentEvent['type'], LedgerEntryType>> = {
  'payment.captured': 'charge',
  'payment.refunded': 'refund',
  'payment.partially_refunded': 'refund', // 12.5
}

export const handleLedgerEvent = async (event: PaymentEvent): Promise<void> => {
  const type = ENTRY_FOR_EVENT[event.type]
  if (!type) return // created / authorized / failed move no money

  const inserted = await ledgerRepo.insertEntry(db, {
    eventId: event.eventId,
    paymentId: event.paymentId,
    merchantId: event.merchantId,
    type,
    // Refund events carry the amount of THAT refund (partial refunds add up to the total).
    amount: BigInt(type === 'refund' ? (event.data.refundAmount ?? event.data.amount) : event.data.amount),
    currency: event.data.currency,
  })

  logger.info(
    { eventId: event.eventId, paymentId: event.paymentId, type, duplicate: !inserted },
    inserted ? 'ledger entry written' : 'ledger entry already recorded (duplicate event)',
  )
}
