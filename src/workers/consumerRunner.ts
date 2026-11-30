// Shared Kafka consumer loop for payment-events consumers (ledger, webhooks).
// - Parses the event envelope.
// - Calls the handler; handlers must be idempotent (at-least-once delivery).
// - 7.3: a message that can't be processed (malformed, or the handler throws) goes to
//   `payment-events-dlq` with the reason, and the consumer moves on. A poison message
//   never blocks the partition. Only if the DLQ write itself fails do we throw, so
//   Kafka redelivers instead of losing the message.
import type { Consumer, KafkaMessage, Producer } from 'kafkajs'
import { createConsumer, PRODUCER_ACKS, TOPICS } from '../config/kafka'
import { parsePaymentEvent, type PaymentEvent } from '../events/eventTypes'
import { logger } from '../shared/logger'

export type EventHandler = (event: PaymentEvent) => Promise<void>

export const sendToDlq = async (
  producer: Producer,
  source: string,
  message: KafkaMessage,
  partition: number,
  reason: string,
) => {
  await producer.send({
    topic: TOPICS.DLQ,
    acks: PRODUCER_ACKS,
    messages: [
      {
        key: message.key,
        value: message.value,
        headers: {
          'dlq-source': source,
          'dlq-reason': reason.slice(0, 500),
          'original-topic': TOPICS.PAYMENT_EVENTS,
          'original-partition': String(partition),
          'original-offset': message.offset,
        },
      },
    ],
  })
}

// Exposed for tests: process one raw message exactly as the consumer would.
export const processMessage = async (
  groupId: string,
  handler: EventHandler,
  producer: Producer,
  message: KafkaMessage,
  partition: number,
) => {
  let event: PaymentEvent
  try {
    event = parsePaymentEvent(message.value?.toString() ?? '')
  } catch (err) {
    logger.warn({ groupId, partition, offset: message.offset }, 'malformed event, sending to DLQ')
    await sendToDlq(producer, groupId, message, partition, `malformed: ${(err as Error).message}`)
    return
  }

  try {
    await handler(event)
  } catch (err) {
    logger.error({ err, groupId, eventId: event.eventId, type: event.type }, 'event processing failed, sending to DLQ')
    await sendToDlq(producer, groupId, message, partition, (err as Error).message ?? 'processing error')
  }
}

export const startConsumer = async (
  groupId: string,
  handler: EventHandler,
  producer: Producer,
): Promise<Consumer> => {
  const consumer = createConsumer(groupId)
  await consumer.connect()
  await consumer.subscribe({ topic: TOPICS.PAYMENT_EVENTS, fromBeginning: true })
  await consumer.run({
    eachMessage: async ({ message, partition }) => processMessage(groupId, handler, producer, message, partition),
  })
  return consumer
}
