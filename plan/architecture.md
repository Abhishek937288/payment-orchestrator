# Architecture

## 1. System overview

One codebase, several independently started processes. They share **one Postgres (Neon)**, **one Kafka**, and optionally **one Redis**.

```
                         ┌─────────────────────────────────────────┐
                         │               API process               │
 Merchant server ───────►│  auth → idempotency → payment service   │
   (REST, API key)       │        → provider router → adapter ─────┼──► Razorpay / Stripe
                         │                                         │
 Provider webhooks ─────►│  /webhooks/:provider/:merchantId        │◄── provider callbacks
                         └───────────────┬─────────────────────────┘
                                         │ one DB transaction:
                                         │ payments + outbox rows
                                         ▼
                              ┌─────────────────────┐
                              │  Postgres (Neon)    │
                              │ payments, outbox,   │
                              │ idempotency_keys,   │
                              │ ledger, deliveries  │
                              └─────────┬───────────┘
                                        │ poll (FOR UPDATE SKIP LOCKED)
                                        ▼
                              ┌─────────────────────┐
                              │   Outbox relay      │
                              └─────────┬───────────┘
                                        │ publish (key = paymentId)
                                        ▼
                              ┌─────────────────────┐
                              │ Kafka: payment-     │
                              │ events (6 partitions)│
                              └───┬─────────────┬───┘
                 group: ledger    │             │   group: webhook-service
                                  ▼             ▼
                        ┌──────────────┐  ┌────────────────────┐
                        │ Ledger       │  │ Webhook consumer   │──► Merchant webhook URL
                        │ consumer     │  │ + retry worker     │    (HMAC signed)
                        └──────────────┘  └────────────────────┘

                        ┌──────────────┐
                        │ Reconciler   │──► asks provider for status ──► state machine
                        │ (cron)       │
                        └──────────────┘
```

## 2. Processes

| Process | Command | Responsibility |
|---|---|---|
| API | `npm run api` | REST API, inbound provider webhooks, the only writer of payment state |
| Outbox relay | `npm run relay` | Moves outbox rows to Kafka |
| Ledger consumer | `npm run ledger` | Consumes events, writes ledger entries |
| Webhook service | `npm run webhooks` | Consumes events, delivers merchant webhooks, runs retry worker |
| Reconciler | `npm run reconciler` | Cron: fixes stuck payments |
| Kafka | Docker | Event log (single node, KRaft) |

Postgres is on Neon, Redis is local, and all Node processes run directly with `tsx`.

## 3. Layering

```
entrypoints → api / workers → modules (services) → repos (SQL)
                                    │
                                    └──► providers (gateway adapters)
```

- **Routes**: parse, validate (zod), call a service, respond. About 10 lines each.
- **Services**: business rules (payment flow, state machine, retry policy).
- **Repos**: raw parameterized SQL only.
- **Adapters**: talk to a gateway and normalize its responses. Know nothing about our DB.
- **Shared**: pure helpers (crypto, errors, logger, ids).

## 4. Payment lifecycle (state machine)

```
created ──► authorized ──► captured ──► refunded
   │             │
   └──► failed ◄─┘
```

Allowed transitions:

| From | To |
|---|---|
| created | authorized, failed |
| authorized | captured, failed |
| captured | refunded |
| failed | (terminal) |
| refunded | (terminal) |

Updates use optimistic locking:
```sql
UPDATE payments SET status=$new, version=version+1, updated_at=now()
WHERE id=$id AND version=$expected;
```
Zero rows updated means a concurrent change; reload and re-evaluate. Webhook and reconciler updates that would be an illegal transition are ignored and logged (they are usually duplicates or out-of-order).

A provider status that is several legal steps ahead (e.g. `captured` while we still have `created`, because the `authorized` webhook was lost) is walked one legal step at a time (`pathTo` in `stateMachine.ts`), each step with its own outbox event.

**Partial refunds (12.5)**: a partial refund keeps the payment `captured` and increases `amount_refunded`; the refund that brings `amount_refunded` to `amount` moves it to `refunded`. Refunds reserve the amount (version-checked) *before* the provider call and release it on a definite rejection.

## 5. Create-payment sequence

```
Merchant        API                    Postgres              Adapter/Provider
   │ POST /payments │                       │                       │
   │ Idempotency-Key│                       │                       │
   │───────────────►│ auth (hash lookup)    │                       │
   │                │ claim key (INSERT ON CONFLICT DO NOTHING)────►│
   │                │ BEGIN                 │                       │
   │                │ insert payment(created) + outbox(created)     │
   │                │ COMMIT                │                       │
   │                │ pick provider, decrypt creds (memory only)    │
   │                │ createPayment(ref = payment.id) ─────────────►│
   │                │◄──────────────────────────────── result ──────│
   │                │ BEGIN                 │                       │
   │                │ update status (version check) + outbox(event) │
   │                │ COMMIT                │                       │
   │                │ store idempotent response (completed)         │
   │◄───────────────│ 201                   │                       │
```

If the process crashes after the provider call but before the status update, the reconciler finds the payment still in `created`, asks the provider (by `payment.id` reference), and repairs the state.

## 6. Idempotency: four layers

| Layer | Mechanism |
|---|---|
| Merchant → API | `idempotency_keys` table, PK `(merchant_id, key)`; atomic `INSERT ... ON CONFLICT DO NOTHING`; stores request hash and final response |
| API → provider | Our `payment.id` sent as the provider reference (`receipt` / Stripe `Idempotency-Key`) |
| Inbound provider webhooks | `provider_webhook_events` PK `(provider, provider_event_id)`; duplicates acknowledged and ignored |
| Kafka consumers | Unique `event_id` on `ledger_entries` and `(event_id, merchant_id)` on `webhook_deliveries` |

Behavior for an incoming key: new → process; same key + same hash + completed → replay stored response; same key + different hash → `422`; same key still `in_progress` → `409`. Stale `in_progress` rows (older than a threshold, e.g. 5 minutes) may be recovered.

Postgres is the source of truth for idempotency, not Redis, so a Redis flush can never cause a double charge.

## 7. Events and Kafka

**Topics**

| Topic | Partitions | Key | Purpose |
|---|---|---|---|
| `payment-events` | 6 | `paymentId` | Every payment state change |
| `payment-events-dlq` | 1 | none | Poison messages |

Keying by `paymentId` sends all events of one payment to one partition, preserving order.

**Producer**: `idempotent: true`, `acks: -1`, `maxInFlightRequests: 1`.

**Consumer groups** are independent (`ledger-service`, `webhook-service`), so each receives every event. Scaling a group means starting more instances. Kafka splits partitions among them.

**Event types**: `payment.created`, `payment.authorized`, `payment.captured`, `payment.failed`, `payment.refunded`, `payment.partially_refunded` (12.5). Refund events carry `data.refundAmount` (the amount of that refund) and `data.amountRefunded` (running total). Events also carry `version` (the payment row version) and, when caused by an API request, `requestId`.

**Delivery guarantee**: at-least-once. Exactly-once is not attempted; consumers are idempotent instead.

## 8. Transactional outbox

Problem: writing to the DB and then publishing to Kafka can half-fail.
Solution: the outbox row is inserted in the **same transaction** as the status change. The relay publishes later.

```
relay loop (every ~500 ms):
  BEGIN
  SELECT * FROM outbox WHERE published=false ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED
  publish each to Kafka (key = aggregate_id)
  UPDATE outbox SET published=true WHERE id IN (...)
  COMMIT
```

A crash between publish and update causes a re-publish, which is safe because consumers dedupe on `eventId`. `SKIP LOCKED` lets multiple relay instances run without double-picking.

## 9. Provider adapters

```ts
interface PaymentProvider {
  name: string;
  createPayment(req: CreatePaymentReq, creds: ProviderCreds): Promise<ProviderResult>;
  capture(req: CaptureReq, creds: ProviderCreds): Promise<ProviderResult>;
  refund(req: RefundReq, creds: ProviderCreds): Promise<ProviderResult>; // full or partial
  getStatus(ref: ProviderLookup, creds: ProviderCreds): Promise<ProviderResult | null>; // null = definitely absent
  verifyAndParseWebhook(rawBody: Buffer, headers: WebhookHeaders, creds: ProviderCreds): ProviderWebhookEvent;
}

type CaptureReq     = { providerPaymentId: string; amount: number; currency: string };
type RefundReq      = { providerPaymentId: string; amount: number; paymentId: string; refundKey: string };
type ProviderLookup = { paymentId: string; providerPaymentId?: string | null; createdAt?: Date };
```

- `capture` and `refund` must be safe to retry: if the provider already shows the action done, they return success instead of repeating it.
- Razorpay: we store the order id (`order_...`), but capture and refund need the payment id (`pay_...`), so the adapter looks up the payments under the order first.

- A `registry` maps provider name → adapter instance.
- Each adapter has a `statusMap` normalizing provider statuses (Razorpay `captured` and Stripe `succeeded` both become `captured`).
- Adding a provider = one new folder and one line in the registry.
- Pattern: Adapter (translating APIs) plus Strategy (choosing an implementation at runtime).

**Provider selection**: active providers for the merchant ordered by `priority`. On a **definite failure**, try the next. On a **timeout/unknown**, call `getStatus` with our reference first. Only if the provider confirms no payment exists may we try another. A circuit breaker (Redis counters) skips a provider after N failures within a window.

**Lookups by our reference are eventually consistent.** Razorpay's order list (and its `receipt` filter) and Stripe's search API lag behind writes (Razorpay: minutes, observed in testing). So `getStatus` returns `null` ("definitely not there") only once the payment is older than that provider's index lag; before that it throws `LOOKUP_INCONCLUSIVE`, the create answers `502 provider_unavailable`, and there is **no failover**. That is safe: without a provider reference the merchant never received an order/intent id, so nobody can pay it twice.

## 10. Credential encryption (envelope)

```
creds JSON ──AES-256-GCM(dataKey)──► credentials_enc
dataKey    ──AES-256-GCM(MASTER_KEY)──► data_key_enc
```

- Per-merchant random 32-byte data key; random 12-byte IV per encryption; auth tag stored with the ciphertext.
- `MASTER_KEY` comes from the environment locally (a KMS would replace this in production).
- Decryption happens in memory immediately before an adapter call.
- API keys: random, shown once, stored as SHA-256 hash (high-entropy, so no slow hash needed).
- Display only `key_hint` (last 4 characters).

## 11. Webhooks

### Inbound (provider → platform)
1. Route `/webhooks/:provider/:merchantId` uses `express.raw` so the **raw body** is available.
2. Load and decrypt that merchant's provider webhook secret.
3. Adapter verifies the HMAC signature; reject with `400` if invalid.
4. Insert into `provider_webhook_events`; on conflict, return `200` (duplicate).
5. Map to an internal status, apply through the state machine, write outbox row, commit.
6. Return `200` fast.

### Outbound (platform → merchant)
1. Webhook consumer receives an event, loads the merchant's URL and secret.
2. Creates a `webhook_deliveries` row (unique per event and merchant).
3. POSTs the raw JSON body with a 5 s timeout and headers `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, `X-Event-Id` and `X-Event-Type`. The timestamp is signed too, so a captured request can't be replayed later (merchants reject `t` older than 5 minutes).
4. 2xx → `delivered`. Otherwise record the status/error, set `retrying` and `next_retry_at`.
5. **Retry worker** polls for due rows and re-sends.

Retry schedule: attempts at ~1 min, 5 min, 30 min, 2 h, 6 h, each with random jitter (±20%). After the last attempt: `failed` and a message to the DLQ. A replay (`POST /v1/webhook-deliveries/:id/replay`) makes one immediate extra attempt: success → `delivered`; a failed replay of a `failed` delivery leaves it `failed` (no new automatic retries).

Merchants must treat delivery as at-least-once and dedupe on `X-Event-Id`.

## 12. Reconciler

Runs every few minutes:

```
SELECT payments WHERE status IN ('created','authorized') AND updated_at < now() - interval '10 minutes'
for each: adapter.getStatus({ paymentId, providerPaymentId, createdAt })
  → provider status ahead of ours: walk the legal steps (writes outbox)
  → provider has no record at all: failed
  → exists but nobody paid for 24 h: failed (abandoned)
```

Covers lost provider webhooks, crashes between provider call and DB update, and provider timeouts.

## 13. Failure matrix

| Failure | Handling |
|---|---|
| Duplicate merchant request | Idempotency key replay |
| Concurrent identical requests | PK conflict: one proceeds, others get `409` or the replay |
| Provider timeout on create | Query status by reference before any retry; reconciler as backstop |
| Provider definite failure | Mark `failed` or fail over to the next provider |
| Provider down repeatedly | Circuit breaker, then skip provider temporarily |
| Crash after DB commit, before Kafka publish | Outbox relay publishes later |
| Crash after Kafka publish, before `published=true` | Duplicate publish; consumers dedupe |
| Consumer processes a message twice | Unique `event_id` constraint |
| Consumer throws on a bad message | Send to `payment-events-dlq`, continue |
| Merchant endpoint down | Backoff retries, then DLQ plus manual replay |
| Lost provider webhook | Reconciler |
| Out-of-order or duplicate state update | State machine rejects illegal transition; optimistic lock |
| Redis down | Rate limiting and circuit breaker degrade open; correctness is unaffected (Postgres is the source of truth) |

## 14. Security boundaries

- Only the API process holds the ability to decrypt provider credentials, plus the webhook service for the merchant signing secret.
- No endpoint ever returns secrets. Logs redact `credentials`, `authorization`, `key_secret`, `signing_secret`.
- All signatures compared with `crypto.timingSafeEqual`.
- Merchant isolation: every query includes `merchant_id` from the authenticated context, never from the request body.

## 15. Folder structure

```
payment-orchestrator/
├── docker-compose.yml            # Kafka only
├── .env / .env.example
├── agent.md  vision.md  architecture.md  task.md
├── db/
│   ├── schema.sql
│   └── migrations/
├── src/
│   ├── config/        env.ts, db.ts, redis.ts, kafka.ts
│   ├── entrypoints/   api.ts, relay.ts, ledger.ts, webhooks.ts, reconciler.ts
│   ├── api/
│   │   ├── app.ts
│   │   ├── middleware/   auth.ts, idempotency.ts, rateLimit.ts, errorHandler.ts
│   │   └── routes/       merchants, providers, payments, webhookEndpoint,
│   │                     webhookDeliveries, inboundWebhooks
│   ├── modules/
│   │   ├── merchants/    service, repo
│   │   ├── providers/    providerConfig.service/repo, router.ts
│   │   ├── payments/     payment.service/repo, stateMachine.ts
│   │   ├── events/       outbox.repo.ts, eventTypes.ts
│   │   ├── ledger/       ledger.repo.ts
│   │   └── webhooks/     delivery.service/repo, backoff.ts
│   ├── providers/     PaymentProvider.ts, registry.ts, razorpay/, stripe/
│   ├── workers/       outboxRelay, ledger.consumer, webhook.consumer,
│   │                  webhookRetry.worker, reconciler.job
│   └── shared/        crypto.ts, errors.ts, logger.ts, ids.ts
├── tests/             unit/, integration/
├── scripts/           fakeMerchantServer.ts, seed.ts
└── dashboard/         Next.js app (separate package, optional)
```

Folders are created as each task needs them, not all upfront.

## 16. Local environment

| Component | Where it runs |
|---|---|
| Postgres | Neon (pooled connection string in `DATABASE_URL`) |
| Redis | Local install (`REDIS_URL`) |
| Kafka | Docker, single node KRaft, `localhost:9092` |
| Node processes | Local, `tsx watch` |
| Provider webhooks | Reach local machine through ngrok/cloudflared tunnel |

## 17. Scaling notes (for discussion, not to build)

- API is stateless: add instances behind a load balancer.
- Kafka: more partitions and consumer instances raise throughput; per-payment ordering is preserved by the key.
- Postgres: indexes on `(merchant_id, created_at)`, partition large tables by time, add read replicas for dashboards, shard by `merchant_id` at very large scale.
- Outbox: multiple relays with `SKIP LOCKED`; later swap polling for CDC (e.g. Debezium).
- Idempotency table: TTL cleanup of old keys (e.g. 24-48 h).