// 6.2: the transactional outbox. Rows are written in the SAME transaction as the
// payment change, then published to Kafka by the relay (6.5).
import type { Db, PaymentMetadata } from '../../config/db'
import type { PaymentEvent } from '../../events/eventTypes'

export const outboxRepo = {
  insertOutbox: (tx: Db, event: PaymentEvent) =>
    tx.orm.public.Outbox.create({
      eventId: event.eventId,
      aggregateId: event.paymentId,
      eventType: event.type,
      payload: event as unknown as PaymentMetadata, // jsonb
    }),

  // Oldest unpublished rows, locked FOR UPDATE SKIP LOCKED: several relays can run
  // at once without picking the same rows. Must be called inside a transaction.
  lockUnpublishedBatch: (tx: Db, limit: number) =>
    tx.orm.public.Outbox
      .where({ published: false })
      .orderBy((o) => o.id.asc())
      .limit(limit)
      .forUpdate({ skipLocked: true })
      .all(),

  markPublished: (tx: Db, ids: bigint[]) =>
    tx.orm.public.Outbox
      .where((o) => o.id.in(ids))
      .updateAndCount({ published: true }),

  findByAggregate: (db: Db, paymentId: string) =>
    db.orm.public.Outbox.where({ aggregateId: paymentId }).orderBy((o) => o.id.asc()).all(),

  // 12.4: TTL cleanup of published rows.
  deletePublishedBefore: (db: Db, cutoff: Date) =>
    db.orm.public.Outbox
      .where({ published: true })
      .where((o) => o.createdAt.lt(cutoff))
      .deleteAndCount(),
}
