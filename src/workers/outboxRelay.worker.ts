import type { Producer } from 'kafkajs'
import { logger } from '../shared/logger'

// Stub for Phase 6. The entrypoint is wired now; the polling loop that reads
// unpublished outbox rows and publishes them to Kafka comes with task 6.5.
export const startOutboxRelay = (_producer: Producer) => {
  logger.warn('outbox relay is not implemented yet (Phase 6); no events will be published')

  return () => {
    logger.debug('outbox relay stopped')
  }
}
