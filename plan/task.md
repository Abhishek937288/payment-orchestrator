# Tasks

Work top to bottom. Tick a box only when the phase's **Done when** check is verified.
Phases 0-9 are the MVP. Phases 10-12 are nice-to-have.

---

## Phase 0: Setup and skeleton

- [x] 0.1 `npm init`, install deps: `express pg kafkajs ioredis zod dotenv pino razorpay node-cron`; dev: `typescript tsx vitest @types/node @types/express @types/pg`
- [x] 0.2 `tsconfig.json` (strict), `.gitignore` (`node_modules`, `.env`, `dist`), `package.json` scripts (`api`, `relay`, `ledger`, `webhooks`, `reconciler`, `test`, `build`)
- [x] 0.3 `.env.example` with `DATABASE_URL`, `REDIS_URL`, `KAFKA_BROKERS`, `MASTER_KEY`, `PORT`
- [x] 0.4 `src/config/env.ts`: load and validate env with zod; fail fast on missing vars
- [x] 0.5 `src/config/db.ts` (re-export the Prisma 8 `db` client and `Db` type from `prisma/db.ts`), `redis.ts`, `kafka.ts`
- [x] 0.6 `docker-compose.yml` with Kafka only (KRaft single node); create topic `payment-events` (6 partitions) and `payment-events-dlq` (1)
- [x] 0.7 `prisma/contract.prisma` with all models from `vision.md` section 6; `prisma contract emit`, then apply to Neon with `prisma db init` (or `prisma migration plan` + `prisma db migrate`)
- [x] 0.8 `src/shared/` basics: `logger.ts` (pino with secret redaction), `errors.ts` (`AppError`, `httpError`), `ids.ts`
- [x] 0.9 `entrypoints/api.ts` + `api/app.ts` with `GET /health` and the central error handler

**Done when:** `npm run api` starts, `/health` returns 200, and a script confirms connectivity to Neon, Redis, and Kafka.

---

## Phase 1: Merchants and authentication

- [x] 1.1 `merchant.repo.ts`: insert, find by API key hash
- [x] 1.2 `merchant.service.ts`: generate `sk_live_` + 32 random bytes, store SHA-256 hash, return key once
- [x] 1.3 `POST /v1/merchants` with zod validation
- [x] 1.4 `api/middleware/auth.ts`: read Bearer key, hash, look up, set `req.merchant`; `401` otherwise
- [x] 1.5 A protected test route to prove auth works
- [x] 1.6 Unit tests for key generation and hashing

**Done when:** creating a merchant returns a key; the protected route returns 200 with the key and 401 without it; the DB stores only the hash.

---

## Phase 2: Encryption and provider configuration

- [x] 2.1 `shared/crypto.ts`: `encrypt`/`decrypt` (AES-256-GCM, IV + tag + ciphertext, base64), `sha256`, `hmacSha256`, `safeEqual` (timing-safe)
- [x] 2.2 Unit tests: round trip, wrong key throws, tampered ciphertext throws, IVs differ for the same plaintext
- [x] 2.3 `providerConfig.repo.ts` and `providerConfig.service.ts`: per-merchant data key, wrapped with `MASTER_KEY`; `saveCredentials`, `loadDecryptedCredentials` (memory only)
- [x] 2.4 `POST /v1/providers` (provider, credentials, priority)
- [x] 2.5 `GET /v1/providers` returning provider, priority, `key_hint`, `is_active` only
- [x] 2.6 Confirm logs redact credentials

**Done when:** the DB holds only ciphertext, tests pass, and `GET /v1/providers` never exposes a secret.

---

## Phase 3: Create payment with Razorpay

- [x] 3.1 `providers/PaymentProvider.ts` interface and `providers/registry.ts`
- [x] 3.2 `razorpay/RazorpayAdapter.ts`: `createPayment` (Razorpay order in test mode, `receipt = payment.id`), plus `razorpay/statusMap.ts`
- [x] 3.3 `payment.repo.ts`: insert, find by id and merchant, optimistic-lock update
- [x] 3.4 `modules/providers/router.ts`: `pickProviders` (active, ordered by priority)
- [x] 3.5 `payment.service.createPayment`: insert `created` row, pick provider, decrypt creds, call adapter, update status
- [x] 3.6 `POST /v1/payments` (zod: amount int > 0, currency, metadata) and `GET /v1/payments/:id`
- [x] 3.7 Timeout (10 s) on provider calls; `502` when the provider fails

**Done when:** a payment created through the API appears in the Razorpay test dashboard, and `GET` returns it. (No idempotency or Kafka yet.)

---

## Phase 4: State machine, capture, refund

- [x] 4.1 `stateMachine.ts`: `ALLOWED` map and `assertTransition(from, to)`
- [x] 4.2 Unit tests: all legal transitions pass, illegal ones (e.g. `refunded → captured`) throw
- [x] 4.3 Route all status updates through the state machine with `version` check; on zero rows updated, reload and re-evaluate
- [x] 4.4 Adapter `capture` and `refund` (full refund)
- [x] 4.5 `POST /v1/payments/:id/capture` and `POST /v1/payments/:id/refund`; `409` on illegal transition
- [x] 4.6 Integration test: two concurrent updates on one payment, so exactly one wins

**Done when:** the full lifecycle works end to end and illegal moves return `409`.

---

## Phase 5: Idempotency

- [x] 5.1 `idempotency.repo.ts`: atomic claim (`INSERT ... ON CONFLICT DO NOTHING`), fetch, complete
- [x] 5.2 `middleware/idempotency.ts` (`withIdempotency`): hash body; replay completed; `422` on hash mismatch; `409` when in progress
- [x] 5.3 Apply to `POST /v1/payments` and refund; `400` when the `Idempotency-Key` header is missing
- [x] 5.4 Pass `payment.id` as the provider-side reference
- [x] 5.5 Handle handler failure: release or mark the key so a later retry is possible
- [x] 5.6 Integration test: 10 parallel identical requests produce one payment row and consistent responses
- [x] 5.7 Test: same key with a different body returns `422`

**Done when:** the parallel test passes consistently (run it 20 times).

---

## Phase 6: Outbox and Kafka producer

- [x] 6.1 `events/eventTypes.ts`: event envelope type and builder (`eventId`, `type`, `paymentId`, `merchantId`, `version`, `ts`, `data`)
- [x] 6.2 `outbox.repo.ts`: `insertOutbox(tx, event)`
- [x] 6.3 Update payment create/transition code so status change and outbox insert happen **in one transaction**
- [x] 6.4 `config/kafka.ts` producer: idempotent, `acks: -1`
- [x] 6.5 `workers/outboxRelay.worker.ts` and `entrypoints/relay.ts`: poll with `FOR UPDATE SKIP LOCKED`, publish keyed by `paymentId`, mark published
- [x] 6.6 Test: kill the relay mid-run, restart, and verify no event lost (duplicates acceptable)

**Done when:** creating and capturing a payment shows ordered events in `payment-events` (verify with `kafka-console-consumer`).

---

## Phase 7: Ledger consumer

- [x] 7.1 `ledger.repo.ts`: `INSERT ... ON CONFLICT (event_id) DO NOTHING`
- [x] 7.2 `workers/ledger.consumer.ts` (`groupId: ledger-service`): write a `charge` entry on `payment.captured` and a `refund` entry on `payment.refunded`; ignore other types
- [x] 7.3 On processing error, send the message to `payment-events-dlq` and continue
- [x] 7.4 `entrypoints/ledger.ts`
- [x] 7.5 Test: deliver the same event twice and get exactly one ledger row

**Done when:** capture and refund produce the correct ledger rows, and replays create no duplicates.

---

## Phase 8: Outbound merchant webhooks

- [x] 8.1 `PUT /v1/webhook-endpoint`: validate URL (https), generate signing secret, store encrypted, return secret once
- [x] 8.2 `webhooks/backoff.ts`: schedule `[1m, 5m, 30m, 2h, 6h]` with ±20% jitter; unit test it
- [x] 8.3 `delivery.repo.ts`: create (unique on `event_id` + `merchant_id`), record attempt, set next retry, mark delivered/failed
- [x] 8.4 `delivery.service.ts`: sign the raw body (HMAC-SHA256), POST with 5 s timeout and `X-Signature` / `X-Event-Id` headers
- [x] 8.5 `workers/webhook.consumer.ts` (`groupId: webhook-service`): create delivery and attempt first send
- [x] 8.6 `workers/webhookRetry.worker.ts`: poll due `retrying` rows, re-send; after the last attempt mark `failed` and publish to DLQ
- [x] 8.7 `GET /v1/webhook-deliveries` and `POST /v1/webhook-deliveries/:id/replay`
- [x] 8.8 `scripts/fakeMerchantServer.ts`: verifies the signature and fails about 50% of requests
- [x] 8.9 `entrypoints/webhooks.ts`

**Done when:** events reach the fake merchant with a valid signature, failures retry on schedule, exhausted retries end as `failed`, and replay works.

---

## Phase 9: Inbound provider webhooks (Razorpay)

- [x] 9.1 Adapter `verifyAndParseWebhook` (HMAC on raw body with the merchant's webhook secret)
- [x] 9.2 `POST /webhooks/razorpay/:merchantId` using `express.raw`; reject invalid signatures with `400`
- [x] 9.3 Dedupe via `provider_webhook_events`; duplicates return `200`
- [x] 9.4 Map the provider event to an internal status, apply through the state machine, write an outbox row, all in one transaction
- [x] 9.5 Ignore and log illegal or out-of-order transitions
- [ ] 9.6 Set up ngrok/cloudflared and register the webhook URL in the Razorpay test dashboard — **manual** (needs your dashboard login; steps in README "Known limitations"). Signature handling, routing and dedupe are covered by tests with self-signed webhooks.
- [x] 9.7 Tests for signature verification (valid, tampered, wrong secret) and duplicate handling

**Done when:** completing a test payment on Razorpay moves your payment to `authorized`/`captured` automatically and triggers the merchant webhook.

**MVP complete here.**

---

## Phase 10: Stripe adapter and failover (nice-to-have)

- [x] 10.1 `stripe/StripeAdapter.ts` and `statusMap.ts` (`requires_capture → authorized`, `succeeded → captured`, `canceled → failed`), including `getStatus` and webhook verification
- [x] 10.2 Register in `registry.ts`; add `POST /webhooks/stripe/:merchantId`
- [x] 10.3 Router failover loop: on a definite failure, try the next provider by priority
- [x] 10.4 On timeout, call `getStatus` by reference before trying another provider
- [x] 10.5 Circuit breaker with Redis counters (skip a provider after N failures in a window)
- [x] 10.6 Tests: force Razorpay to fail (bad key) and the payment succeeds on Stripe; timeout case does not double charge

**Done when:** failover works in both the definite-failure and timeout scenarios.

---

## Phase 11: Reconciler (nice-to-have)

- [x] 11.1 Add `getStatus` to Razorpay adapter if missing
- [x] 11.2 `workers/reconciler.job.ts` (`node-cron`, every few minutes): select `created`/`authorized` payments older than 10 minutes, fetch the provider status, apply via the state machine
- [x] 11.3 `entrypoints/reconciler.ts`
- [x] 11.4 Test: disable inbound webhooks, make a payment, and verify the reconciler fixes its status and emits events

**Done when:** a payment whose webhook was lost reaches the correct final state without manual action.

---

## Phase 12: Polish (nice-to-have)

- [x] 12.1 Rate limiting per merchant (Redis)
- [x] 12.2 `GET /v1/payments` with cursor pagination
- [x] 12.3 Request-ID middleware; carry the request ID into events and logs
- [x] 12.4 TTL cleanup job for old `idempotency_keys` and published `outbox` rows
- [x] 12.5 Partial refunds
- [x] 12.6 Next.js dashboard (`dashboard/`, port 3100): payments list, payment detail with event timeline, webhook delivery log, replay button
- [x] 12.7 README: architecture diagram, setup steps, demo script, and a "design decisions and trade-offs" section
- [x] 12.8 Optional: Dockerfiles for each process and add them to compose for a one-command demo

**Done when:** a fresh clone can be set up from the README and the full flow demonstrated in under 15 minutes.