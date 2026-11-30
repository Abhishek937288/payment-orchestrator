// 7.1: ledger writes. event_id is UNIQUE, so a replayed event inserts nothing:
// INSERT ... ON CONFLICT (event_id) DO NOTHING.
import type { Db } from '../../config/db'

export type LedgerEntryType = 'charge' | 'refund'

type NewLedgerEntry = {
  eventId: string
  paymentId: string
  merchantId: string
  type: LedgerEntryType
  amount: bigint
  currency: string
}

export const ledgerRepo = {
  // true = a new row; false = this event was already recorded (duplicate delivery).
  insertEntry: async (db: Db, entry: NewLedgerEntry): Promise<boolean> => {
    const inserted = await db.orm.public.LedgerEntry.createAndCount([entry], {
      onConflict: 'skip',
      conflictOn: ['eventId'],
    })
    return inserted === 1
  },

  listByPayment: (db: Db, paymentId: string) =>
    db.orm.public.LedgerEntry.where({ paymentId }).orderBy((l) => l.id.asc()).all(),
}
