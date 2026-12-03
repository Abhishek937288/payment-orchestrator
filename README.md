# Payment Orchestrator

One API in front of several payment gateways (Razorpay, Stripe), with the hard parts done properly: idempotent requests, a strict payment state machine, a transactional outbox to Kafka, an idempotent ledger, signed and retried merchant webhooks, provider failover with a circuit breaker, and a reconciler for lost webhooks.

> Portfolio / learning project running against gateway **test modes**. It demonstrates architecture, not a production money-handling system.

## Architecture

```
 Merchant server ──REST + API key──► API (Express)
                                      │ auth → rate limit → idempotency → payment service
                                      │                       │
                                      │      state machine + version check (optimistic lock)
                                      │                       │
                                      │     ONE transaction: payment row + outbox row
                                      ▼                       ▼
 Razorpay / Stripe ◄── adapters ── provider router      Postgres (Neon)
   (failover, circuit breaker in Redis)                   payments, outbox, ledger,
        │                                                  idempotency_keys, deliveries
        └──signed webhooks──► /webhooks/:provider/:merchant ─┘   │
                                                                  │ relay: FOR UPDATE SKIP LOCKED
                                                                  ▼
                                                    Kafka  payment-events (keyed by payment id)
                                                     │                       │
                                          ledger-service             webhook-service ──signed POST──► merchant
                                          (charge / refund rows,      (1m,5m,30m,2h,6h ±20%,
                                           dedupe on event id)         then failed + DLQ; replay)
                                                     │
                                            payment-events-dlq  ◄── poison messages

 reconciler (cron): payments stuck in created/authorized → ask the provider → state machine
```

Processes (each is `src/entrypoints/*.ts`): **api**, **relay**, **ledger**, **webhooks**, **reconciler**. More detail: [plan/architecture.md](plan/architecture.md).

### Payment lifecycle

```
created ──► authorized ──► captured ──► refunded
   │             │             └─ partial refunds stay `captured` (amount_refunded grows)
   └──► failed ◄─┘
```

Every status change goes through one function: rule check → `UPDATE … WHERE version = ?` → outbox event, in one transaction. Illegal moves from the API are `409`; from webhooks/reconciler they're ignored and logged. A provider that reports a status several steps ahead (e.g. `captured` when its `authorized` webhook was lost) is walked through every legal step, one event each.

## Setup (≈10 minutes)

Prerequisites: Node 24, Docker, a Postgres ≥ 15 database (the project uses [Neon](https://neon.tech)), Razorpay and/or Stripe **test** keys.

```bash
git clone <repo> && cd payment-orchestrator
npm install
cp .env.example .env            # fill in DATABASE_URL, DIRECT_URL, MASTER_KEY, test keys
docker compose up -d            # Kafka (Redis: use a local one, or the compose `app` profile)
npx prisma db migrate           # create / update the tables
npm run topics                  # payment-events + payment-events-dlq
npm run check                   # OK for Postgres, Redis, Kafka
```

`MASTER_KEY` encrypts provider credentials and webhook secrets (envelope encryption): `openssl rand -hex 32`.

### Run it

```bash
npm run api          # :3000
npm run relay        # outbox → Kafka
npm run ledger       # Kafka → ledger_entries
npm run webhooks     # Kafka → merchant webhooks (+ retries)
npm run reconciler   # fixes payments whose provider webhook was lost
```

Or everything in containers: `docker compose --profile app up -d --build` (API on :3001).

`npm run all` runs the API and every worker in one process (what the hosted deploy uses); `npm run workers` runs just the four workers in one process.

## Deploy (Render + Vercel)

| Part | Where | How |
|---|---|---|
| Postgres | Neon (already) | run `npx prisma db migrate` locally against it before deploying |
| Kafka | managed (Redpanda Cloud / Confluent / Aiven) | SASL over TLS: `KAFKA_SSL`, `KAFKA_SASL_*`; topics are created at startup |
| API + workers, Redis | Render, [render.yaml](render.yaml) | New → Blueprint → this repo; fill in the secret env vars |
| Dashboard | Vercel | Root directory `dashboard`, env `ORCHESTRATOR_API_URL=https://<render service>.onrender.com` |

On Render's free plan the API and workers share one web service (`src/entrypoints/all.ts`) that sleeps when idle; events wait in the outbox and go out on wake. For always-on workers, switch to `api.ts` + the commented `workers.ts` background worker in `render.yaml`. Provider webhooks then point at `https://<render service>.onrender.com/webhooks/<provider>/<merchant id>` — no ngrok needed.

### Demo

```bash
npm run demo                                   # full flow on Stripe test mode, prints a merchant API key
FAKE_MERCHANT_SECRET=whsec_… npm run fake-merchant   # receives our webhooks, checks signatures, fails ~50%
cd dashboard && npm install && npm run dev     # http://localhost:3100 — paste the API key
```

The demo creates a merchant, registers Stripe, creates a payment, has the "customer" pay with a test card, delivers Stripe's signed webhook (→ `authorized`), captures, refunds part of it, shows that a second capture is a `409`, and prints the event timeline. The dashboard shows payments, each payment's event timeline, webhook deliveries with a replay button, and capture/refund actions. A new merchant can also onboard there without curl: **Register** (API key shown once), then **Settings** to add Razorpay/Stripe credentials (with priorities) and the webhook endpoint (signing secret shown once).

## API

All `/v1` routes take `Authorization: Bearer <api key>`. Errors are `{ "error": { "code", "message", … } }`.

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/merchants` | `{ name }` → API key, shown once |
| POST | `/v1/providers` | `{ provider, credentials: { key_id, key_secret, webhook_secret }, priority }` (encrypted at rest) |
| POST | `/v1/payments` | **`Idempotency-Key` required.** `{ amount, currency, metadata? }`, amount in the smallest unit |
| GET | `/v1/payments` | newest first, `?limit=&cursor=` |
| GET | `/v1/payments/:id` | |
| GET | `/v1/payments/:id/events` | event timeline |
| POST | `/v1/payments/:id/capture` | no body; `409` unless `authorized` |
| POST | `/v1/payments/:id/refund` | **`Idempotency-Key` required.** `{ amount? }`, default = everything left |
| PUT / GET | `/v1/webhook-endpoint` | `{ url }` (https) → signing secret, shown once |
| GET | `/v1/webhook-deliveries` | `?state=&limit=&cursor=` |
| POST | `/v1/webhook-deliveries/:id/replay` | |
| POST | `/webhooks/{razorpay,stripe}/:merchantId` | provider → us; raw-body signature check |

Idempotency: same key + same request → the stored response is replayed (`Idempotent-Replayed: true`); same key + different body → `422`; while the first is still running → `409`.

Merchant webhooks carry `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, `X-Event-Id`, `X-Event-Type`. Verify with `verifySignature` in [src/webhooks/signature.ts](src/webhooks/signature.ts); reject timestamps older than 5 minutes.

## Tests

```bash
npm run test:unit           # fast, no network
npm run test:integration    # real Postgres, Kafka, Redis, Razorpay + Stripe test mode
```

Highlights: 10 parallel identical requests → one payment (run 20× in a row); concurrent status updates → exactly one wins; relay `SIGKILL`ed mid-run → no event lost; duplicate Kafka delivery → one ledger row; poison messages → DLQ; webhook retries on schedule, exhaustion → `failed` + DLQ, replay; signed provider webhooks (valid / tampered / wrong secret / duplicate / out of order); failover on a bad key; timeouts never cause a second payment at another provider; full lifecycle and partial refunds against real Stripe.

## Design decisions and trade-offs

- **Postgres is the source of truth for idempotency**, not Redis: a Redis flush can't cause a double charge. Claims are `INSERT … ON CONFLICT DO NOTHING`. Responses are stored before they are sent, so a retry after a dropped connection always replays. A `502` is stored too (the body carries `payment_id`): replaying it is safer than letting a retry create a second payment. Other `5xx` release the key; a key stuck `in_progress` after a crash can be taken over after 60 s.
- **Optimistic locking (`version`) instead of row locks**: no lock is ever held across a provider call (up to 10 s of network).
- **Transactional outbox, at-least-once.** Kafka exactly-once isn't attempted; consumers dedupe on `event_id` (ledger `UNIQUE(event_id)`, deliveries `UNIQUE(event_id, merchant_id)`). Events are keyed by payment id, so one payment's events are ordered. With several relays running, `SKIP LOCKED` keeps them from double-sending but can interleave one payment's events across relays; run one relay per ordering domain if that matters.
- **Timeouts never fail over blindly.** After a timeout we ask the same provider for the payment by our reference. Razorpay's order list and Stripe's search are eventually consistent (orders didn't show up for minutes in testing), so "not found" right after creation is treated as *inconclusive*: `502 provider_unavailable`, no failover, the reconciler settles it. A payment we never got a provider reference for can't be paid by anyone, so it can't be double-charged.
- **Circuit breaker counts only unknown outcomes** (timeouts, 5xx). A merchant's bad key is that merchant's problem, not the provider's health. Redis being down fails open.
- **Refunds reserve, then execute.** `amount_refunded` is increased with the version check before the provider call, so concurrent refunds can't both spend the same balance. The provider call carries a refund key unique to that reservation (Stripe idempotency key / Razorpay receipt). A definite rejection releases the reservation.
- **Inbound webhooks answer 200 after a valid signature**, even for unknown payments, so providers don't retry for days. Dedupe row, status change and outbox row commit together; a failure rolls all three back and the provider's retry is processed again.
- **Envelope encryption** for provider credentials and webhook secrets: a per-record data key encrypted by `MASTER_KEY`.

## Known limitations

- **Provider webhook registration is manual** (task 9.6): expose `/webhooks/razorpay/<merchant id>` (e.g. `ngrok http 3000`) and register it in the Razorpay / Stripe test dashboards with the merchant's webhook secret. The tests and the demo sign webhooks themselves.
- A refund whose outcome is unknown (provider timeout) keeps its reservation; nothing yet reconciles `amount_refunded` against the provider's refunded total. Partial refunds made outside the API (in a provider dashboard) aren't tracked either.
- Razorpay `payment.failed` doesn't fail the payment (the customer can retry on the same order); the reconciler marks unpaid payments `failed` after 24 h.
- No client secret / checkout session is returned to the merchant; the demo confirms the Stripe intent server-side with a test card.
- On this development machine, the first provider calls in a fresh process were sometimes slow (15–25 s). The integration tests warm the provider connections up first; the app handles it by design (timeout → `provider_unavailable`).
