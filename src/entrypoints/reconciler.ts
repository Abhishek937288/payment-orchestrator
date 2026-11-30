// 11.3: the reconciler process (plus the 12.4 TTL cleanup job).
import cron from 'node-cron'
import { db } from '../config/db'
import { redis } from '../config/redis'
import { cleanupOnce } from '../jobs/cleanup.job'
import { logger } from '../shared/logger'
import { reconcileOnce } from '../workers/reconciler.job'

const RECONCILE_CRON = process.env['RECONCILE_CRON'] ?? '*/2 * * * *' // every 2 minutes
const CLEANUP_CRON = process.env['CLEANUP_CRON'] ?? '17 * * * *' // hourly

const run = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    await fn()
  } catch (err) {
    logger.error({ err, job: name }, 'job failed')
  }
}

// noOverlap: a slow run is never started twice in parallel.
const reconcileTask = cron.schedule(RECONCILE_CRON, run('reconcile', () => reconcileOnce()), { noOverlap: true })
const cleanupTask = cron.schedule(CLEANUP_CRON, run('cleanup', () => cleanupOnce()), { noOverlap: true })
logger.info({ reconcile: RECONCILE_CRON, cleanup: CLEANUP_CRON }, 'reconciler started')

if (process.env['RECONCILE_ON_START'] === 'true') void run('reconcile', () => reconcileOnce())()

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await reconcileTask.stop()
  await cleanupTask.stop()
  await db.close()
  if (redis.status === 'ready') await redis.quit()
  logger.info('reconciler stopped')
}
const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'reconciler shutdown failed')
      process.exit(1)
    })
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
