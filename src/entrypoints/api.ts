import { db } from '../config/db'
import { env } from '../config/env'
import { buildApp } from '../api/app'
import { logger } from '../shared/logger'

const app = buildApp()
const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'api listening')
})

let shuttingDown = false

const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true

  await new Promise<void>((resolve) => server.close(() => resolve()))
  await db.close()
  logger.info('api stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'api shutdown failed')
      process.exit(1)
    })
}

process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
