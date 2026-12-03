// Hosted deployments on a single (free) web service: the API and every worker in one process.
// Trade-off: if the host sleeps the service when idle, workers pause too; the outbox and the
// reconciler catch up when it wakes, so nothing is lost, only delayed.
import { db } from '../config/db'
import { env } from '../config/env'
import { redis } from '../config/redis'
import { buildApp } from '../api/app'
import { logger } from '../shared/logger'
import { startAllWorkers } from '../workers/startAll'

const server = buildApp().listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'api listening')
})
// RUN_WORKERS=false: API only (e.g. before a Kafka cluster is configured). Status changes
// still write outbox rows; they are published once workers run.
const workersEnabled = process.env['RUN_WORKERS'] !== 'false'
const stopWorkers = workersEnabled ? await startAllWorkers() : async () => {}
if (!workersEnabled) logger.warn('RUN_WORKERS=false: workers not started, events wait in the outbox')

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await stopWorkers()
  await db.close()
  if (redis.status === 'ready') await redis.quit()
  logger.info('api + workers stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'shutdown failed')
      process.exit(1)
    })
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
