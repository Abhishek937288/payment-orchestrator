// Runs relay + ledger consumer + webhook service + reconciler in ONE process.
// Used by hosted deployments where one process per worker would cost one paid service each.
// Locally you can still run them separately (npm run relay / ledger / webhooks / reconciler).
import cron from 'node-cron'
import { createProducer, ensureTopics } from '../config/kafka'
import { cleanupOnce } from '../jobs/cleanup.job'
import { logger } from '../shared/logger'
import { startConsumer } from './consumerRunner'
import { handleLedgerEvent, LEDGER_GROUP_ID } from './ledger.consumer'
import { DEFAULT_RELAY_OPTIONS, startOutboxRelay } from './outboxRelay.worker'
import { reconcileOnce } from './reconciler.job'
import { makeWebhookHandler, WEBHOOK_GROUP_ID } from './webhook.consumer'
import { startWebhookRetryWorker } from './webhookRetry.worker'

const RECONCILE_CRON = process.env['RECONCILE_CRON'] ?? '*/2 * * * *'
const CLEANUP_CRON = process.env['CLEANUP_CRON'] ?? '17 * * * *'

const job = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    await fn()
  } catch (err) {
    logger.error({ err, job: name }, 'job failed')
  }
}

export const startAllWorkers = async (): Promise<() => Promise<void>> => {
  await ensureTopics()

  // One producer is enough: relay publishes, consumers/retry worker use it for the DLQ.
  const producer = createProducer()
  await producer.connect()

  const stopRelay = startOutboxRelay(producer, DEFAULT_RELAY_OPTIONS)
  const ledger = await startConsumer(LEDGER_GROUP_ID, handleLedgerEvent, producer)
  const webhooks = await startConsumer(WEBHOOK_GROUP_ID, makeWebhookHandler(producer), producer)
  const stopRetries = startWebhookRetryWorker(producer)
  const reconcileTask = cron.schedule(RECONCILE_CRON, job('reconcile', () => reconcileOnce()), { noOverlap: true })
  const cleanupTask = cron.schedule(CLEANUP_CRON, job('cleanup', () => cleanupOnce()), { noOverlap: true })

  logger.info({ reconcile: RECONCILE_CRON, cleanup: CLEANUP_CRON }, 'all workers started')

  return async () => {
    await reconcileTask.stop()
    await cleanupTask.stop()
    await ledger.disconnect()
    await webhooks.disconnect()
    await stopRetries()
    await stopRelay() // finish the in-flight round so its rows are marked published
    await producer.disconnect()
  }
}
