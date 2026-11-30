// 8.3: outbound webhook deliveries. One row per (event, merchant): UNIQUE(event_id, merchant_id)
// means a redelivered Kafka event can never create a second delivery.
import type { Db, PaymentMetadata } from '../../config/db'

export type DeliveryState = 'pending' | 'delivered' | 'retrying' | 'failed'

type NewDelivery = {
  id: string
  eventId: string
  merchantId: string
  payload: PaymentMetadata // the event envelope (jsonb)
  nextRetryAt: Date // safety net: if the first attempt never happens, the retry worker sends it
}

type AttemptResult = {
  attempt: number
  state: DeliveryState
  lastStatusCode: number | null
  lastError: string | null
  nextRetryAt: Date | null
}

export const deliveryRepo = {
  // true = created now (caller should send); false = this event was already delivered/queued.
  createIfAbsent: async (db: Db, d: NewDelivery): Promise<boolean> => {
    const inserted = await db.orm.public.WebhookDelivery.createAndCount(
      [{ ...d, attempt: 0, state: 'pending' }],
      { onConflict: 'skip', conflictOn: ['eventId', 'merchantId'] },
    )
    return inserted === 1
  },

  findById: (db: Db, id: string) => db.orm.public.WebhookDelivery.where({ id }).first(),

  findByIdAndMerchant: (db: Db, id: string, merchantId: string) =>
    db.orm.public.WebhookDelivery.where({ id, merchantId }).first(),

  findByEvent: (db: Db, eventId: string, merchantId: string) =>
    db.orm.public.WebhookDelivery.where({ eventId, merchantId }).first(),

  // Write the outcome of attempt N. Guarded by the previous attempt number, so two
  // senders racing on one row can't both record "attempt 3".
  recordAttempt: (db: Db, id: string, previousAttempt: number, r: AttemptResult) =>
    db.orm.public.WebhookDelivery.where({ id, attempt: previousAttempt }).update(r),

  // 8.6: due rows, locked so parallel retry workers never send the same delivery twice.
  lockDue: (tx: Db, now: Date, limit: number) =>
    tx.orm.public.WebhookDelivery
      .where((d) => d.state.in(['pending', 'retrying']))
      .where((d) => d.nextRetryAt.lte(now))
      .orderBy((d) => d.nextRetryAt.asc())
      .limit(limit)
      .forUpdate({ skipLocked: true })
      .all(),

  // 8.7: newest first, keyset pagination on (createdAt, id); optional state filter.
  listByMerchant: (db: Db, merchantId: string, limit: number, state?: DeliveryState, cursor?: { createdAt: Date; id: string }) => {
    const filtered = db.orm.public.WebhookDelivery.where(state ? { merchantId, state } : { merchantId })
    const ordered = filtered.orderBy([(d) => d.createdAt.desc(), (d) => d.id.desc()])
    return (cursor ? ordered.cursor({ createdAt: cursor.createdAt, id: cursor.id }) : ordered).limit(limit).all()
  },
}
