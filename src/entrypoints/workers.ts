// Hosted deployments: every background worker in one process (e.g. one Render background worker).
import { db } from '../config/db'
import { redis } from '../config/redis'
import { logger } from '../shared/logger'
import { startAllWorkers } from '../workers/startAll'

const stopWorkers = await startAllWorkers()

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await stopWorkers()
  await db.close()
  if (redis.status === 'ready') await redis.quit()
  logger.info('workers stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'workers shutdown failed')
      process.exit(1)
    })
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
