// 7.4: the ledger process.
import { db } from '../config/db'
import { createProducer } from '../config/kafka'
import { logger } from '../shared/logger'
import { startConsumer } from '../workers/consumerRunner'
import { handleLedgerEvent, LEDGER_GROUP_ID } from '../workers/ledger.consumer'

const dlqProducer = createProducer()
await dlqProducer.connect()
const consumer = await startConsumer(LEDGER_GROUP_ID, handleLedgerEvent, dlqProducer)
logger.info({ groupId: LEDGER_GROUP_ID }, 'ledger consumer started')

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await consumer.disconnect() // commits processed offsets
  await dlqProducer.disconnect()
  await db.close()
  logger.info('ledger consumer stopped')
}

const onSignal = () => {
  void shutdown()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      logger.error({ err }, 'ledger shutdown failed')
      process.exit(1)
    })
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)
