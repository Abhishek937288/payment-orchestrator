# Structure and Configuration

Where every file lives, what goes in it, and how each piece is configured.
Read this once before Phase 0, then use it as a reference while building.

---

## 1. The big picture: where logic lives

```
entrypoints/   →   api/ or workers/   →   modules/ (services)   →   *.repo.ts   →   Prisma → Neon
 (start only)       (HTTP / Kafka /        (business rules)         (DB access)
                     cron adapters)              │
                                                 └──►  providers/ (Razorpay, Stripe adapters)
```

| Layer | Contains | Never contains |
|---|---|---|
| `entrypoints/` | Wiring: load env, build app/worker, connect, start, graceful shutdown | Business logic, routes, queries |
| `api/` | Express app, routes, middleware (parse → validate → call service → respond) | Business rules, Prisma calls |
| `workers/` | Kafka consumers, relay loop, cron jobs (receive → call service) | Business rules, Prisma calls |
| `modules/*/service.ts` | Business rules: payment flow, state machine use, retry policy. Opens transactions (`db.transaction(...)`) | HTTP objects (`req`, `res`) |
| `modules/*/repo.ts` | **All Prisma calls.** Small functions that take a `db` (client or transaction) | Business decisions |
| `providers/` | Gateway adapters, status maps | Anything about our DB |
| `shared/` | Pure helpers: crypto, errors, logger, ids | Anything that imports from modules/ |
| `config/` | Env validation, Prisma 8 `db` client, Redis client, Kafka client | Logic |

**Answer to "will logic be written in the entrypoint?" No.** An entrypoint is ~20 lines: it connects things and starts them. A route handler is ~10 lines. The logic lives in `modules/*/service.ts`.

---

## 2. Folder tree

```
payment-orchestrator/
├── agent.md  vision.md  architecture.md  task.md  structure.md
├── docker-compose.yml          # Kafka only
├── package.json                # "type": "module", scripts
├── tsconfig.json
├── prisma.config.ts            # Prisma CLI config (migrations use the DIRECT url)
├── .env  /  .env.example
├── .gitignore                  # node_modules, .env, dist
│
├── prisma/
│   ├── contract.prisma         # the data contract (source of truth)
│   ├── contract.json           # emitted artefact — do not edit
│   ├── contract.d.ts           # emitted types — do not edit
│   ├── db.ts                   # runtime client (imported by the app)
│   └── migrations/             # created by `prisma migration plan`, commit these
│
├── src/
│   ├── config/
│   │   ├── env.ts              # zod-validated env, fails fast
│   │   ├── db.ts               # re-exports the Prisma 8 `db` client and `Db` type
│   │   ├── redis.ts            # ioredis client
│   │   └── kafka.ts            # Kafka client, topic names, producer/consumer factories
│   │
│   ├── entrypoints/            # one file per process
│   │   ├── api.ts   relay.ts   ledger.ts   webhooks.ts   reconciler.ts
│   │
│   ├── api/
│   │   ├── app.ts              # builds the Express app (no listen here)
│   │   ├── middleware/         # auth.ts, idempotency.ts, rateLimit.ts, errorHandler.ts, requestId.ts
│   │   └── routes/             # merchants, providers, payments, webhookEndpoint,
│   │                           # webhookDeliveries, inboundWebhooks (.routes.ts)
│   │
│   ├── modules/
│   │   ├── merchants/          # merchant.service.ts, merchant.repo.ts
│   │   ├── providers/          # providerConfig.service.ts, providerConfig.repo.ts, router.ts
│   │   ├── payments/           # payment.service.ts, payment.repo.ts, stateMachine.ts
│   │   ├── idempotency/        # idempotency.repo.ts
│   │   ├── events/             # outbox.repo.ts, eventTypes.ts
│   │   ├── ledger/             # ledger.repo.ts
│   │   └── webhooks/           # delivery.service.ts, delivery.repo.ts, backoff.ts
│   │
│   ├── providers/              # gateway adapters
│   │   ├── PaymentProvider.ts  # the interface
│   │   ├── registry.ts
│   │   ├── razorpay/           # RazorpayAdapter.ts, statusMap.ts
│   │   └── stripe/             # StripeAdapter.ts, statusMap.ts   (Phase 10)
│   │
│   ├── workers/                # long-running logic started by entrypoints
│   │   ├── outboxRelay.worker.ts
│   │   ├── ledger.consumer.ts
│   │   ├── webhook.consumer.ts
│   │   ├── webhookRetry.worker.ts
│   │   └── reconciler.job.ts
│   │
│   └── shared/                 # crypto.ts, errors.ts, logger.ts, ids.ts
│
├── tests/                      # unit/ and integration/
├── scripts/                    # checkConnections.ts, createTopics.ts, fakeMerchantServer.ts, seed.ts
└── dashboard/                  # Next.js (optional, Phase 12)
```

Create folders only when a task needs them.

### What is new compared to the old plan
- `db/schema.sql` is gone. `prisma/contract.prisma` plus `migrations/app/` replace it.
- `prisma.config.ts` at the project root, `prisma/db.ts` as the runtime client, and emitted `prisma/contract.json` / `prisma/contract.d.ts` — no generated client directory.
- `modules/idempotency/` gets its own repo (the idempotency table is not payment logic).
- `scripts/createTopics.ts` creates Kafka topics from code, so you don't need shell commands inside the container.

---

## 3. Configuration, file by file

### 3.1 `package.json`
```json
{
  "name": "payment-orchestrator",
  "private": true,
  "type": "module",
  "scripts": {
    "api": "tsx watch --env-file=.env src/entrypoints/api.ts",
    "relay": "tsx watch --env-file=.env src/entrypoints/relay.ts",
    "ledger": "tsx watch --env-file=.env src/entrypoints/ledger.ts",
    "webhooks": "tsx watch --env-file=.env src/entrypoints/webhooks.ts",
    "reconciler": "tsx watch --env-file=.env src/entrypoints/reconciler.ts",
    "check": "tsx --env-file=.env scripts/checkConnections.ts",
    "topics": "tsx --env-file=.env scripts/createTopics.ts",
    "fake-merchant": "tsx scripts/fakeMerchantServer.ts",
    "db:emit": "prisma contract emit",
    "db:init": "prisma db init",
    "db:migrate": "prisma db migrate",
    "db:plan": "prisma migration plan",
    "db:update": "prisma db update",
    "db:verify": "prisma db verify",
    "typecheck": "tsc --noEmit",
    "test": "vitest"
  }
}
```
- `"type": "module"`: Prisma 8 and modern tooling expect ESM.
- `tsx` runs TypeScript directly. You never need `tsc` to produce output; `typecheck` only checks types.
- `--env-file=.env` loads env vars for each process. (`prisma.config.ts` loads `.env` itself via `dotenv/config`.)

Install:
```bash
npm i express zod dotenv pino kafkajs ioredis razorpay node-cron @prisma/orm-postgres
npm i -D typescript tsx vitest prisma @prisma/cli-engine @types/node @types/express @types/pg
```
If TypeScript complains about a missing types package (e.g. for `node-cron`), add the matching `@types/...`.

### 3.2 `tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["src", "scripts", "tests", "prisma.config.ts"]
}
```
`Bundler` resolution lets you write imports without `.js` extensions, which works with `tsx` and vitest.

### 3.3 `.env` / `.env.example`
```
PORT=3000
DATABASE_URL=postgres://...-pooler....neon.tech/db?sslmode=require   # pooled: used by the app
DIRECT_URL=postgres://...neon.tech/db?sslmode=require               # direct: used by Prisma migrations
REDIS_URL=redis://localhost:6379
KAFKA_BROKERS=localhost:9092
MASTER_KEY=            # openssl rand -hex 32
```
Commit `.env.example` with empty values. Never commit `.env`.

### 3.4 `src/config/env.ts`
```ts
import 'dotenv/config'
import { z } from 'zod'

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  KAFKA_BROKERS: z.string().default('localhost:9092'),
  MASTER_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex chars (32 bytes)'),
})

export const env = schema.parse(process.env)   // throws at startup if anything is missing
```
Every other file imports `env` from here, never `process.env` directly.

### 3.5 Prisma 8: three pieces

**(a) `prisma/contract.prisma`**: the data contract — the source of truth for models, enums and constraints. There is no generator block and no `url` in the source. `prisma contract emit` writes `prisma/contract.json` and `prisma/contract.d.ts` next to it; commit both emitted files and never edit them by hand.

**(b) `prisma.config.ts`** (project root): tells the Prisma **CLI** where the contract and DB are. Use the **direct** Neon URL here, because migrations don't work reliably through the pooler.
```ts
import 'dotenv/config'
import { definePrismaConfig } from '@prisma/cli-engine'
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config'

export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    db: { connection: process.env['DIRECT_URL']! },
  }),
})
```
Commands (Prisma 8 has no `init --output`, `migrate dev` or `generate`):
```bash
npx prisma contract emit                    # regenerates contract.json + contract.d.ts (no client generation)
npx prisma db init                          # first time: create tables on Neon and sign the contract
npx prisma migration plan --name init       # or: write a reviewable on-disk migration
npx prisma db migrate                       # apply pending migrations to Neon
```
Every contract edit: `npx prisma contract emit`, then `npx prisma db update` for quick dev iterations, or `npx prisma migration plan` + `npx prisma db migrate` for a change that must be replayable.

**(c) `prisma/db.ts`**: the **runtime** client for the app. It uses the **pooled** `DATABASE_URL`; no Prisma Client generation step is involved.
```ts
import 'dotenv/config'
import postgres from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import type { Contract } from './contract.d.js'
import contractJson from './contract.json' with { type: 'json' }

export const contract = contractFromJson<Contract>(contractJson)
export const db = postgres({ contract, url: process.env['DATABASE_URL']! })

// A repo function accepts either the normal client or a transaction client
export type Db = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]
```
`src/config/db.ts` re-exports `db` and `Db` so app code keeps its existing import path.

### 3.6 `src/config/redis.ts`
```ts
import Redis from 'ioredis'
import { env } from './env'

export const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 })
```
Redis is **not needed until Phase 10 (circuit breaker) and Phase 12 (rate limiting)**. Create this file in Phase 0 only so `npm run check` can confirm it connects. The MVP does not depend on it.

### 3.7 `src/config/kafka.ts`
```ts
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
```
Producers and consumers are **created by the process that uses them**. The relay creates a producer, the ledger worker creates a consumer with `groupId: 'ledger-service'`, and so on.

### 3.8 `scripts/createTopics.ts`
```ts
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
```
Run once after Kafka starts: `npm run topics`. It is safe to re-run.

### 3.9 `docker-compose.yml` (Kafka only)
```yaml
services:
  kafka:
    image: apache/kafka:3.7.0
    ports: ["9092:9092"]
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://:9092,CONTROLLER://:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://localhost:9092
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
```

### 3.10 `.gitignore`
```
node_modules
.env
dist
generated
```

---

## 4. Entrypoint pattern

An entrypoint **wires and starts**. Nothing else.

```ts
// src/entrypoints/api.ts
import { env } from '../config/env'
import { prisma } from '../config/db'
import { logger } from '../shared/logger'
import { buildApp } from '../api/app'

const app = buildApp()
const server = app.listen(env.PORT, () => logger.info(`api listening on ${env.PORT}`))

const shutdown = async () => {
  server.close()
  await prisma.$disconnect()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
```

```ts
// src/entrypoints/relay.ts
import { createProducer } from '../config/kafka'
import { prisma } from '../config/db'
import { startOutboxRelay } from '../workers/outboxRelay.worker'

const producer = createProducer()
await producer.connect()
const stop = startOutboxRelay(producer)       // the loop lives in the worker file

const shutdown = async () => { stop(); await producer.disconnect(); await prisma.$disconnect(); process.exit(0) }
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
```
`api/app.ts` builds and returns the Express app **without** calling `listen`, so tests can import it directly.

All five entrypoints follow the same shape: create clients, start the thing, handle shutdown.

---

## 5. Prisma patterns used in this project

### 5.1 Repos take a `Db`, services own transactions
```ts
// modules/payments/payment.repo.ts
import type { Db } from '../../config/db'

export const paymentRepo = {
  insert: (db: Db, data: { id: string; merchantId: string; amount: number; currency: string; metadata?: object }) =>
    db.payment.create({ data }),

  // optimistic lock: returns { count: 0 } if someone else changed the row
  updateStatus: (db: Db, id: string, expectedVersion: number,
                 data: { status: PaymentStatus; provider?: string; providerPaymentId?: string }) =>
    db.payment.updateMany({
      where: { id, version: expectedVersion },
      data: { ...data, version: { increment: 1 } },
    }),
}
```
```ts
// modules/payments/payment.service.ts
await db.transaction(async (tx) => {
  const payment = await paymentRepo.insert(tx, {...})
  await outboxRepo.insert(tx, buildEvent('payment.created', payment))   // same transaction
})
```
Use `updateAndCount` (not `update`) for the optimistic lock, because `update` throws when no row matches, while `updateAndCount` returns `count: 0`. Filter on both `id` and the expected `version`, and write `version: version + 1`.

### 5.2 Idempotency claim (replaces `INSERT ... ON CONFLICT DO NOTHING`)
```ts
import { db } from '../../prisma/db'

try {
  await db.orm.public.IdempotencyKey.create({
    merchantId, key, requestHash, status: 'in_progress',
  })
  // we own the key → run the handler
} catch (e) {
  // A unique-constraint violation is a driver error with sqlState '23505'
  // (check e.sqlState if it is a SqlQueryError), not a Prisma P2002 code.
  if ((e as { sqlState?: string }).sqlState === '23505') {
    // key exists → load it, compare hash, replay / 409 / 422
  } else throw e
}
```
Do **not** do "find, then create": two parallel requests can both pass the find. The composite primary key `(merchantId, key)` plus catching `P2002` is what makes the claim atomic. The claim must be committed **outside** the payment transaction so concurrent requests see it immediately.

### 5.3 Outbox relay (the one place raw SQL is allowed)
Prisma has no `FOR UPDATE SKIP LOCKED`, so the relay uses `$queryRaw` inside a transaction. Table and column names are the `@@map` / `@map` names from the schema.
```ts
await prisma.$transaction(async (tx) => {
  const rows = await tx.$queryRaw<{ id: number; eventId: string; aggregateId: string; payload: unknown }[]>`
    SELECT id, event_id AS "eventId", aggregate_id AS "aggregateId", payload
    FROM outbox WHERE published = false
    ORDER BY id LIMIT 100
    FOR UPDATE SKIP LOCKED`
  if (rows.length === 0) return
  await producer.send({ topic: TOPICS.PAYMENT_EVENTS, acks: -1,
    messages: rows.map(r => ({ key: r.aggregateId, value: JSON.stringify(r.payload) })) })
  await tx.outbox.updateMany({ where: { id: { in: rows.map(r => r.id) } }, data: { published: true } })
}, { timeout: 15_000 })     // default interactive-transaction timeout is 5 s
```

### 5.4 Other patterns
- **Ledger dedupe**: `try { create } catch P2002 → ignore`, or `createMany({ data, skipDuplicates: true })`.
- **Inbound webhook dedupe**: `providerWebhookEvent.create` and treat `P2002` as "duplicate, return 200".
- **Money** is `Int` in the smallest unit. Never use floats.
- **Never** import `prisma` directly in routes or workers. Only repos (and services opening `$transaction`) touch it.

---

## 6. "Where does X go?" cheat sheet

| I am writing... | It goes in |
|---|---|
| A new endpoint | `api/routes/<thing>.routes.ts`, then register it in `api/app.ts` |
| Request validation | A zod schema at the top of the route file |
| A business rule or multi-step flow | `modules/<thing>/<thing>.service.ts` |
| A database query | `modules/<thing>/<thing>.repo.ts` |
| A new transaction | The service (`db.transaction`), passing `tx` to repos |
| Talking to Razorpay/Stripe | `providers/<name>/<Name>Adapter.ts` |
| A Kafka consumer's handler | `workers/<name>.consumer.ts`, calling a service |
| Starting a process | `entrypoints/<name>.ts` |
| Encryption, hashing, HMAC | `shared/crypto.ts` |
| A new env var | `.env.example` and the zod schema in `config/env.ts` |
| A new table or column | `prisma/contract.prisma`, then `npm run db:emit` and `npm run db:migrate` |