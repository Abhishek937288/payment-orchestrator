// 8.6: re-sends due deliveries (state pending/retrying with next_retry_at <= now).
// Rows are locked FOR UPDATE SKIP LOCKED for the duration of the send, so several
// workers never send the same delivery twice. After the last attempt the delivery is
// marked `failed` and published to the DLQ (inside attemptDelivery).
import type { Producer } from 'kafkajs'
import { db } from '../config/db'
import { deliveryRepo } from '../modules/webhooks/delivery.repo'
import { attemptDelivery } from '../modules/webhooks/delivery.service'
import { logger } from '../shared/logger'

const BATCH = 10
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const retryDueDeliveries = (producer?: Producer): Promise<number> =>
  db.transaction(async (tx) => {
    const due = await deliveryRepo.lockDue(tx, new Date(), BATCH)
    for (const delivery of due) {
      await attemptDelivery(delivery, { mode: 'scheduled', producer, conn: tx })
    }
    return due.length
  })

export const startWebhookRetryWorker = (producer?: Producer, pollMs = Number(process.env['WEBHOOK_RETRY_POLL_MS'] ?? 1_000)) => {
  let stopped = false
  const loop = async () => {
    while (!stopped) {
      try {
        const n = await retryDueDeliveries(producer)
        if (n < BATCH) await sleep(pollMs)
      } catch (err) {
        logger.error({ err }, 'webhook retry round failed')
        await sleep(2_000)
      }
    }
  }
  const running = loop()
  return async () => {
    stopped = true
    await running
  }
}
