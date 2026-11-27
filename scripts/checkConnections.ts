// Phase 0 "Done when" check: confirms the app can reach Neon, Redis and Kafka.
// Prints OK/FAIL per dependency and exits non-zero if any check fails.
import pg from 'pg'
import { env } from '../src/config/env'
import { kafka, TOPICS } from '../src/config/kafka'
import { redis } from '../src/config/redis'

const TIMEOUT_MS = 10_000

const withTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS).unref(),
    ),
  ])

const checkPostgres = async () => {
  const client = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: TIMEOUT_MS })
  try {
    await client.connect()
    const { rows } = await client.query<{ version: string }>('SELECT version()')
    return rows[0]?.version.split(' ').slice(0, 2).join(' ') ?? 'connected'
  } finally {
    await client.end().catch(() => {})
  }
}

const checkRedis = async () => {
  try {
    await redis.connect()
    return await redis.ping()
  } finally {
    redis.disconnect()
  }
}

const checkKafka = async () => {
  const admin = kafka.admin()
  try {
    await admin.connect()
    const topics = await admin.listTopics()
    const missing = Object.values(TOPICS).filter((t) => !topics.includes(t))
    if (missing.length > 0) {
      throw new Error(`missing topics: ${missing.join(', ')} (run \`npm run topics\`)`)
    }
    return `topics ok: ${Object.values(TOPICS).join(', ')}`
  } finally {
    await admin.disconnect().catch(() => {})
  }
}

const checks: [string, () => Promise<string>][] = [
  ['Postgres (Neon)', checkPostgres],
  ['Redis', checkRedis],
  ['Kafka', checkKafka],
]

let failed = false
for (const [name, run] of checks) {
  try {
    const detail = await withTimeout(run(), name)
    console.log(`OK    ${name}: ${detail}`)
  } catch (err) {
    failed = true
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

process.exit(failed ? 1 : 0)
