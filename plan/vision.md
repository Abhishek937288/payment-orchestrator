# Vision: Payment Orchestration Platform

## 1. Overview

A backend platform that gives merchants **one unified API** to accept payments through multiple gateways (Razorpay, Stripe, and others later). Merchants register their own gateway credentials, and the platform routes each payment to a provider, tracks it through its lifecycle, publishes events, and delivers reliable webhooks.

**Problem solved:** every gateway has a different API, status model, and webhook format. Merchants who use more than one must build and maintain several integrations, are locked into each vendor, and lose sales when a gateway is down. This platform is **not** a gateway replacement. It is an orchestration layer on top of independent gateways: unify, route, recover, track.

> Scope note: this is a portfolio and learning project running against gateway **test modes**. It demonstrates architecture (event-driven design, idempotency, retries, third-party integration), not a production money-handling system.

---

## 2. Users and use cases

| User | Who they are | What they need to do |
|---|---|---|
| **Merchant developer** (primary) | Engineer integrating payments into a store/app | Register, add gateway credentials, create/capture/refund payments via one API, receive reliable webhooks, inspect payment and webhook history |
| **Merchant operator** (secondary) | Person monitoring payments | View payments, event timeline, failed webhook deliveries, trigger a replay |
| **End customer** (indirect) | Person paying | Pays on the gateway's hosted checkout; never interacts with the platform |
| **Platform developer** (you) | Builds and operates the system | Run the processes locally, observe events, debug failures |

Core use cases:
1. Onboard a merchant and configure one or more gateways.
2. Create a payment with an idempotency key, safely retryable.
3. Capture or refund a payment.
4. Get notified of every state change via signed webhooks, with automatic retries.
5. Survive gateway failure through failover to a backup provider.
6. Self-heal stuck payments through reconciliation.

---

## 3. Features

### Must-have (MVP)
- Merchant registration; API key issued once, stored hashed
- API key authentication on all merchant endpoints
- Per-merchant provider credential storage, **encrypted at rest** (AES-256-GCM, envelope encryption)
- Razorpay adapter (test mode) behind a common `PaymentProvider` interface
- Unified payment API: create, get, capture, refund (full refund)
- Payment state machine with legal transitions only, plus optimistic locking
- Idempotency keys on create and refund
- Transactional outbox, with a relay that publishes to Kafka
- Kafka topic `payment-events`, keyed by `paymentId`
- Ledger consumer, idempotent on `event_id`
- Outbound merchant webhooks: HMAC-signed, retries with exponential backoff and jitter, delivery log, dead-letter state
- Inbound provider webhooks with signature verification and dedupe
- Reconciler job for payments stuck in non-terminal states

### Nice-to-have
- Stripe adapter and multi-provider failover by priority
- Circuit breaker per provider (Redis counters)
- Per-merchant rate limiting (Redis)
- Manual webhook replay endpoint
- Partial refunds
- Next.js dashboard (payments list, event timeline, webhook logs, replay button)
- Smart routing by currency / payment method / success rate / cost
- Dockerized services for a one-command demo
- Request-ID tracing across API, Kafka events, and workers

### Out of scope (do NOT build)
- Moving real money, holding funds, settlements, or payouts
- Handling raw card data (the provider's hosted checkout does this; no PCI scope)
- Being a payment gateway or talking to banks/card networks directly
- Production KMS/HSM integration (env-based master key is enough)
- Multi-region deployment, Kubernetes, Terraform
- Subscriptions/recurring billing, invoicing, disputes/chargebacks, payment links
- Fraud detection and risk scoring
- Multi-user merchant accounts, roles, teams, OAuth, email verification
- Billing the merchants for using the platform
- Multi-tenant sharding, read replicas
- Exactly-once Kafka transactions (we use at-least-once plus idempotent consumers)
- Mobile apps, SDKs, public API docs site

---

## 4. User flows

### 4.1 Merchant onboarding
`POST /v1/merchants` → receives API key (shown once) → `POST /v1/providers` with Razorpay credentials (encrypted and stored) → `PUT /v1/webhook-endpoint` with their URL (receives signing secret once) → ready to create payments.

### 4.2 Create and complete a payment
1. Merchant server calls `POST /v1/payments` with `Idempotency-Key`.
2. Platform authenticates, claims the idempotency key, validates the body.
3. Creates the `payments` row (`created`) and an outbox event in one transaction.
4. Picks the provider by priority, decrypts credentials in memory, calls the adapter.
5. Updates status and writes the outbox event in one transaction.
6. Responds `201 { id, status, provider_data }`.
7. Customer pays on the provider's hosted checkout.
8. Provider sends a webhook to `/webhooks/razorpay/:merchantId`.
9. Platform verifies the signature, dedupes, applies the transition (`authorized`/`captured`), writes an outbox event.
10. Relay publishes to Kafka → ledger consumer writes the ledger entry → webhook consumer notifies the merchant.

### 4.3 Retry safety (idempotency)
Network drops after the merchant sends `POST /v1/payments` → merchant retries with the same key → platform returns the stored response; no second charge. Same key with a different body returns `422`. A concurrent duplicate returns `409`.

### 4.4 Webhook delivery failure
Event consumed → POST to merchant URL → timeout or non-2xx → attempt logged, `next_retry_at` set (backoff + jitter) → retry worker re-sends → after the final attempt the state becomes `failed` and the delivery goes to the DLQ → merchant (or operator) replays it manually.

### 4.5 Gateway failure and failover (nice-to-have)
Primary provider returns a definite failure → platform tries the next active provider by priority. On a timeout, it checks the first provider's status by reference before trying another, so it never double charges.

### 4.6 Reconciliation
Every few minutes → find payments in `created`/`authorized` older than 10 minutes → query the provider for real status → apply via the state machine → events flow as usual.

### 4.7 Refund
`POST /v1/payments/:id/refund` (with `Idempotency-Key`) → payment must be `captured` → provider refund → status `refunded` → event → webhook.

---

## 5. Tech stack

| Layer | Choice | Reason |
|---|---|---|
| Language | TypeScript (Node.js 20+) | Familiar stack, strong typing for events and adapters |
| HTTP framework | Express | Simple, well known, enough for this scope |
| Validation | zod | Runtime validation plus inferred types |
| Database | PostgreSQL on **Neon** | Transactions, unique constraints, and `FOR UPDATE SKIP LOCKED` are core to idempotency and the outbox |
| DB client | `pg` | Raw SQL keeps transactions and locking explicit |
| Cache / counters | Redis (local) via `ioredis` | Rate limiting and circuit-breaker counters; not the source of truth |
| Event streaming | Kafka (Docker, KRaft single node) via `kafkajs` | Ordered, partitioned, multi-consumer event pipeline |
| Provider SDKs | `razorpay`, `stripe` | Official clients for the adapters |
| Crypto | Node `crypto` (AES-256-GCM, HMAC-SHA256, SHA-256) | No extra dependency, standard primitives |
| Scheduling | `node-cron` | Reconciler and retry polling |
| Testing | vitest | Fast, TypeScript-native |
| Dev runner | `tsx` | Run TS directly with watch mode |
| Logging | `pino` | Structured logs with redaction support |
| Hosting | Local for MVP (Neon cloud DB, Kafka in Docker) | Zero cost; deployable later if desired |
| Dashboard (optional) | Next.js | Matches existing skill set |
| Local tunnel | ngrok or cloudflared | Lets provider webhooks reach a local machine |

---

## 6. Data models

All money is stored as **integers in the smallest currency unit** (paise/cents). All IDs are prefixed strings (`mer_`, `pay_`, `evt_`, `whd_`).

### merchants
| Field | Type | Notes |
|---|---|---|
| id | text PK | `mer_...` |
| name | text | |
| api_key_hash | text UNIQUE | SHA-256 of the API key |
| webhook_url | text null | |
| webhook_secret_enc | text null | encrypted signing secret |
| webhook_data_key_enc | text null | wrapped data key for the above |
| created_at | timestamptz | |

### provider_configs
| Field | Type | Notes |
|---|---|---|
| id | text PK | |
| merchant_id | FK → merchants | |
| provider | text | `razorpay` \| `stripe` |
| credentials_enc | text | AES-GCM blob |
| data_key_enc | text | data key wrapped by master key |
| key_hint | text | last 4 chars, safe to display |
| priority | int | lower = tried first |
| is_active | bool | |
| UNIQUE | (merchant_id, provider) | |

### payments
| Field | Type | Notes |
|---|---|---|
| id | text PK | `pay_...`; also the provider-side reference |
| merchant_id | FK | |
| amount | bigint | smallest unit |
| currency | char(3) | |
| status | text | `created` \| `authorized` \| `captured` \| `failed` \| `refunded` |
| provider | text null | set once a provider is chosen |
| provider_payment_id | text null | |
| metadata | jsonb | merchant's own data (order id, etc.) |
| version | int | optimistic lock |
| created_at, updated_at | timestamptz | |

### idempotency_keys
| Field | Type | Notes |
|---|---|---|
| merchant_id | FK | |
| key | text | |
| request_hash | text | SHA-256 of body |
| status | text | `in_progress` \| `completed` |
| response_code | int null | |
| response_body | jsonb null | |
| created_at | timestamptz | |
| PRIMARY KEY | (merchant_id, key) | the atomic claim |

### outbox
| Field | Type | Notes |
|---|---|---|
| id | bigserial PK | ordering |
| event_id | text UNIQUE | `evt_...` |
| aggregate_id | text | paymentId (Kafka key) |
| event_type | text | `payment.created` etc. |
| payload | jsonb | full event envelope |
| published | bool default false | |
| created_at | timestamptz | |

### ledger_entries
| Field | Type | Notes |
|---|---|---|
| id | bigserial PK | |
| event_id | text UNIQUE | consumer-side dedupe |
| payment_id | FK | |
| merchant_id | FK | |
| type | text | `charge` \| `refund` |
| amount | bigint | |
| currency | char(3) | |
| created_at | timestamptz | |

### webhook_deliveries
| Field | Type | Notes |
|---|---|---|
| id | text PK | `whd_...` |
| event_id | text | |
| merchant_id | FK | |
| payload | jsonb | exact body sent |
| attempt | int | |
| last_status_code | int null | |
| last_error | text null | |
| state | text | `pending` \| `delivered` \| `retrying` \| `failed` |
| next_retry_at | timestamptz null | |
| created_at, updated_at | timestamptz | |
| UNIQUE | (event_id, merchant_id) | dedupe |

### provider_webhook_events
| Field | Type | Notes |
|---|---|---|
| provider | text | |
| provider_event_id | text | |
| payload | jsonb | |
| received_at | timestamptz | |
| PRIMARY KEY | (provider, provider_event_id) | dedupe inbound |

### Relationships
- merchant 1—N provider_configs, payments, webhook_deliveries
- payment 1—N outbox events (via `aggregate_id`), 1—N ledger_entries
- outbox event 1—1 webhook_delivery per merchant

### Event envelope (Kafka message value)
```json
{
  "eventId": "evt_8f2a",
  "type": "payment.captured",
  "paymentId": "pay_123",
  "merchantId": "mer_1",
  "version": 3,
  "ts": "2026-11-26T10:00:00Z",
  "data": { "amount": 100000, "currency": "INR", "status": "captured" }
}
```

---

## 7. API design

Conventions
- Base path `/v1`. JSON in and out. Auth via `Authorization: Bearer <api_key>` unless stated.
- Errors: `{ "error": { "code": "string", "message": "string" } }` with proper HTTP status.
- Mutating payment endpoints require `Idempotency-Key`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/merchants` | none | Register merchant |
| POST | `/v1/providers` | API key | Add provider credentials |
| GET | `/v1/providers` | API key | List providers (masked) |
| PUT | `/v1/webhook-endpoint` | API key | Set webhook URL |
| POST | `/v1/payments` | API key + Idempotency-Key | Create payment |
| GET | `/v1/payments/:id` | API key | Get payment |
| GET | `/v1/payments` | API key | List payments (cursor pagination) |
| POST | `/v1/payments/:id/capture` | API key + Idempotency-Key | Capture |
| POST | `/v1/payments/:id/refund` | API key + Idempotency-Key | Refund |
| GET | `/v1/webhook-deliveries` | API key | Delivery log |
| POST | `/v1/webhook-deliveries/:id/replay` | API key | Re-send a delivery |
| POST | `/webhooks/razorpay/:merchantId` | provider signature | Inbound provider webhook |
| POST | `/webhooks/stripe/:merchantId` | provider signature | Inbound provider webhook |
| GET | `/health` | none | Liveness |

### POST /v1/merchants
Request: `{ "name": "Acme Store" }`
Response `201`: `{ "id": "mer_1", "name": "Acme Store", "api_key": "sk_live_..." }` (key shown once)

### POST /v1/providers
Request:
```json
{ "provider": "razorpay",
  "credentials": { "key_id": "rzp_test_...", "key_secret": "...", "webhook_secret": "..." },
  "priority": 1 }
```
Response `201`: `{ "id": "prv_1", "provider": "razorpay", "priority": 1, "key_hint": "xxxx", "is_active": true }`

### PUT /v1/webhook-endpoint
Request: `{ "url": "https://merchant.com/hooks/payments" }`
Response `200`: `{ "url": "...", "signing_secret": "whsec_..." }` (secret shown only when first generated)

### POST /v1/payments
Headers: `Idempotency-Key: order_9981`
Request:
```json
{ "amount": 100000, "currency": "INR",
  "customer": { "email": "a@b.com" },
  "metadata": { "order_id": "9981" } }
```
Response `201`:
```json
{ "id": "pay_123", "status": "created", "amount": 100000, "currency": "INR",
  "provider": "razorpay", "provider_data": { "order_id": "order_abc" } }
```
Errors: `400` missing key / invalid body, `401`, `409` same key in progress, `422` same key different body, `502` all providers failed.

### GET /v1/payments/:id
Response `200`: payment object (same shape plus `created_at`, `updated_at`). `404` if not found or not owned by merchant.

### POST /v1/payments/:id/capture
Response `200`: updated payment. `409` if the transition is illegal.

### POST /v1/payments/:id/refund
Request (optional): `{ "amount": 100000 }` (MVP: full amount only)
Response `200`: payment with `status: "refunded"`. `409` if not `captured`.

### Outbound webhook (platform → merchant)
```
POST <merchant webhook_url>
Content-Type: application/json
X-Signature: <hex HMAC-SHA256 of raw body using signing secret>
X-Event-Id: evt_8f2a
```
Body: the event envelope. Merchant must return 2xx. Delivery is at-least-once, so merchants dedupe on `X-Event-Id`.

---

## 8. Non-functional requirements

**Performance**
- `POST /v1/payments` p95 under 1 s excluding provider latency; provider calls time out at 10 s.
- Inbound webhook handler responds within 1 s (heavy work goes async via outbox).

**Scale expectations (design target, not a load requirement)**
- Stateless API, horizontally scalable.
- Kafka partitions (6) allow up to 6 parallel consumers per group.
- Document how this would scale to ~10k payments/s (more partitions, DB partitioning/sharding, read replicas) without building it.

**Security**
- Provider credentials: AES-256-GCM with per-merchant data key wrapped by a master key.
- API keys and webhook secrets: only hashes or encrypted values stored; shown once.
- Secrets decrypted only in memory right before use; never logged or returned.
- HMAC signature on all outbound webhooks; signature verification on all inbound ones, using the raw body.
- Constant-time comparison for signatures and hashes.
- Input validated with zod on every endpoint; parameterized SQL only.

**Reliability and correctness**
- No double charges: DB-level idempotency key claim, provider-side reference, state machine, optimistic lock.
- No lost events: transactional outbox.
- At-least-once delivery everywhere, with idempotent consumers (unique `event_id`).
- Ordered events per payment via Kafka key = `paymentId`.
- Timeouts on every outbound HTTP call.

**Error handling**
- Central error handler maps `AppError` to a consistent JSON error shape.
- Distinguish definite failure from unknown outcome (timeout); unknown outcome triggers a status check, never a blind retry.
- Poison messages go to `payment-events-dlq`.

**Logging and observability**
- Structured JSON logs (pino) with a request ID, `paymentId`, and `eventId` in context.
- Redaction of secrets and credentials in logs.
- Every webhook attempt recorded with status code and latency.
- Basic `/health` endpoint.

**Testing**
- Unit: crypto, state machine, backoff.
- Integration: idempotency under concurrency (10 parallel identical requests → 1 payment), full payment flow, webhook retry behavior.

---

## 9. Architecture notes

See `architecture.md` for the full detail. Summary:

- **API service** is the only writer of payment state; every state change writes an outbox row in the same DB transaction.
- **Outbox relay** polls unpublished rows and publishes them to Kafka (`payment-events`, keyed by `paymentId`).
- **Consumers** (ledger, webhook) each run in their own consumer group and are idempotent.
- **Provider adapters** hide gateway differences behind one interface and normalize statuses.
- **Reconciler** is the safety net for lost webhooks and timeouts.

```
Merchant ──► API ──► Postgres (payments + outbox) ──► Relay ──► Kafka
               │                                                  │
               ▼                                       ┌──────────┴──────────┐
        Provider adapters                              ▼                     ▼
      (Razorpay / Stripe)                       Ledger consumer     Webhook consumer ──► Merchant
               ▲                                                              │
               │ inbound webhooks                                      retry worker
          Provider ──► API
                                  Reconciler (cron) ──► Provider ──► API/state machine
```

---

## 10. Milestones

Feed these to the agent one at a time. Each ends with something testable. Detailed tasks are in `task.md`.

1. **Setup and skeleton**: project, config, env validation, DB/Redis/Kafka connectivity, health endpoint, schema
2. **Merchants and auth**: registration, hashed API keys, auth middleware
3. **Encryption and provider config**: crypto helpers with tests, provider credential APIs
4. **Create payment (Razorpay)**: adapter interface, Razorpay adapter, create and get payment
5. **State machine, capture, refund**: legal transitions, optimistic locking, capture and refund endpoints
6. **Idempotency**: middleware plus provider-side reference, concurrency test
7. **Outbox and Kafka producer**: outbox writes in transactions, relay process
8. **Ledger consumer**: idempotent consumer
9. **Outbound merchant webhooks**: signing, delivery log, retries, DLQ, replay
10. **Inbound provider webhooks**: verification, dedupe, state updates
11. **Stripe adapter and failover**: second provider, priority routing, circuit breaker
12. **Reconciler**: stuck payment recovery
13. **Dashboard and polish**: Next.js dashboard, rate limiting, README, optional Dockerized services