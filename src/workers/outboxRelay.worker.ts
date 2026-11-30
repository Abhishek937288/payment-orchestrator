// 6.5: publishes outbox rows to Kafka.
//
// Each round, in ONE transaction:
//   1. lock the oldest unpublished rows (FOR UPDATE SKIP LOCKED: parallel relays never
//      pick the same rows),
//   2. publish them to `payment-events`, keyed by paymentId (one payment's events land
//      in one partition, in order), acks: -1,
//   3. mark them published, commit.
// A crash between 2 and 3 rolls back the "published" flag, so the rows are sent again:
// at-least-once delivery. Consumers dedupe on eventId.
import type { Producer } from 'kafkajs'
import { db } from '../config/db'
import { PRODUCER_ACKS, TOPICS } from '../config/kafka'
import { outboxRepo } from '../modules/outbox/outbox.repo'
import { logger } from '../shared/logger'

export type RelayOptions = {
  batchSize: number
  pollIntervalMs: number // sleep when there was nothing (or less than a full batch) to send
}

export const DEFAULT_RELAY_OPTIONS: RelayOptions = {
  batchSize: Number(process.env['RELAY_BATCH_SIZE'] ?? 100),
  pollIntervalMs: Number(process.env['RELAY_POLL_MS'] ?? 500),
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// One round. Returns how many events were published.
export const publishBatch = (producer: Producer, batchSize: number): Promise<number> =>
  db.transaction(async (tx) => {
    const rows = await outboxRepo.lockUnpublishedBatch(tx, batchSize)
    if (rows.length === 0) return 0

    await producer.send({
      topic: TOPICS.PAYMENT_EVENTS,
      acks: PRODUCER_ACKS,
      messages: rows.map((r) => ({
        key: r.aggregateId,
        value: JSON.stringify(r.payload),
        headers: { 'event-id': r.eventId, 'event-type': r.eventType },
      })),
    })

    await outboxRepo.markPublished(tx, rows.map((r) => r.id))
    logger.debug({ count: rows.length }, 'outbox batch published')
    return rows.length
  })

// Starts the polling loop; returns an async stop() that waits for the current round.
export const startOutboxRelay = (producer: Producer, options: RelayOptions = DEFAULT_RELAY_OPTIONS) => {
  let stopped = false

  const loop = async () => {
    while (!stopped) {
      try {
        const published = await publishBatch(producer, options.batchSize)
        // A full batch means there may be more waiting: go again immediately.
        if (published < options.batchSize) await sleep(options.pollIntervalMs)
      } catch (err) {
        // DB or Kafka hiccup: nothing was marked published, so nothing is lost. Back off.
        logger.error({ err }, 'outbox relay round failed')
        await sleep(1_000)
      }
    }
  }

  const running = loop()
  return async () => {
    stopped = true
    await running
  }
}
