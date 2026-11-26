import { kafka, TOPICS } from '../src/config/kafka'

const admin = kafka.admin()
await admin.connect()
await admin.createTopics({
  topics: [
    { topic: TOPICS.PAYMENT_EVENTS, numPartitions: 6, replicationFactor: 1 },
    { topic: TOPICS.DLQ, numPartitions: 1, replicationFactor: 1 },
  ],
})
await admin.disconnect()