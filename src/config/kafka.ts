import { Kafka, logLevel } from 'kafkajs'
import { env } from './env'

export const kafka = new Kafka({
  clientId: 'payment-orchestrator',
  brokers: env.KAFKA_BROKERS.split(','),
  logLevel: logLevel.WARN,
})

export const TOPICS = {
  PAYMENT_EVENTS: 'payment-events',
  DLQ: 'payment-events-dlq',
} as const

export const createProducer = () =>
  kafka.producer({ idempotent: true, maxInFlightRequests: 1 })

export const createConsumer = (groupId: string) => kafka.consumer({ groupId })