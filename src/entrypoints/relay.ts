import { db } from '../config/db'
import { createProducer } from '../config/kafka'
import { logger } from '../shared/logger'
import { DEFAULT_RELAY_OPTIONS, startOutboxRelay } from '../workers/outboxRelay.worker'

const producer = createProducer()
await producer.connect()

const stop = startOutboxRelay(producer, DEFAULT_RELAY_OPTIONS)
logger.info(DEFAULT_RELAY_OPTIONS, 'relay started')

let shuttingDown = false

const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true

  await stop() // finish the in-flight round so its rows are marked published
  await producer.disconnect()
  await db.close()
  logger.info('relay stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'relay shutdown failed')
      process.exit(1)
    })
}

process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
