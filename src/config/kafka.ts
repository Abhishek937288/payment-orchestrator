import { Kafka, logLevel, type SASLOptions } from 'kafkajs'
import { env } from './env'

const sasl = (): SASLOptions | undefined => {
  if (!env.KAFKA_SASL_MECHANISM) return undefined
  if (!env.KAFKA_SASL_USERNAME || !env.KAFKA_SASL_PASSWORD) {
    throw new Error('KAFKA_SASL_MECHANISM is set but KAFKA_SASL_USERNAME / KAFKA_SASL_PASSWORD are missing')
  }
  const { KAFKA_SASL_USERNAME: username, KAFKA_SASL_PASSWORD: password } = env
  switch (env.KAFKA_SASL_MECHANISM) {
    case 'plain':
      return { mechanism: 'plain', username, password }
    case 'scram-sha-256':
      return { mechanism: 'scram-sha-256', username, password }
    case 'scram-sha-512':
      return { mechanism: 'scram-sha-512', username, password }
  }
}

export const kafka = new Kafka({
  clientId: 'payment-orchestrator',
  brokers: env.KAFKA_BROKERS.split(','),
  ssl: env.KAFKA_SSL === 'true',
  sasl: sasl(),
  logLevel: logLevel.WARN,
})

export const TOPICS = {
  PAYMENT_EVENTS: 'payment-events',
  DLQ: 'payment-events-dlq',
} as const

// Creates the topics if they don't exist yet (no-op otherwise). Run at worker startup in
// hosted deployments, where there is no separate `npm run topics` step.
export const ensureTopics = async () => {
  const admin = kafka.admin()
  await admin.connect()
  try {
    const replicationFactor = env.KAFKA_REPLICATION_FACTOR
    await admin.createTopics({
      topics: [
        { topic: TOPICS.PAYMENT_EVENTS, numPartitions: 6, replicationFactor },
        { topic: TOPICS.DLQ, numPartitions: 1, replicationFactor },
      ],
    })
  } finally {
    await admin.disconnect()
  }
}

// 6.4: idempotent producer (broker dedupes producer retries) with one in-flight request,
// so retries can't reorder messages. Every send uses acks: -1 (all in-sync replicas).
export const createProducer = () =>
  kafka.producer({ idempotent: true, maxInFlightRequests: 1 })

export const PRODUCER_ACKS = -1

export const createConsumer = (groupId: string) => kafka.consumer({ groupId })
