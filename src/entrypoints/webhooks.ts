// 8.9: the outbound-webhooks process: Kafka consumer (first attempts) + retry worker.
import { db } from '../config/db'
import { createProducer } from '../config/kafka'
import { logger } from '../shared/logger'
import { startConsumer } from '../workers/consumerRunner'
import { makeWebhookHandler, WEBHOOK_GROUP_ID } from '../workers/webhook.consumer'
import { startWebhookRetryWorker } from '../workers/webhookRetry.worker'

const producer = createProducer() // DLQ: poison events and exhausted deliveries
await producer.connect()
const consumer = await startConsumer(WEBHOOK_GROUP_ID, makeWebhookHandler(producer), producer)
const stopRetries = startWebhookRetryWorker(producer)
logger.info({ groupId: WEBHOOK_GROUP_ID }, 'webhook service started')

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await consumer.disconnect()
  await stopRetries()
  await producer.disconnect()
  await db.close()
  logger.info('webhook service stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'webhook service shutdown failed')
      process.exit(1)
    })
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
