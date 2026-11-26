# agent.md

Instructions for the coding agent working on this repo.

## Read first
1. `vision.md`: what we're building, scope, data models, API shapes
2. `architecture.md`: how components fit together and the layering rules
3. `task.md`: the ordered task list

## How to work
- Do **one task at a time**, in the order listed in `task.md`. Do not start a later task early.
- Before coding, state in 2-3 lines what you will change. After coding, run the tests and tell me what passed.
- Tick the task's checkbox in `task.md` only when its "Done when" condition is verified.
- If something is ambiguous or conflicts between files, **ask**. Don't guess.
- Keep changes small. Don't refactor unrelated code.

## Scope
- Build only what is in the **Must-have** and **Nice-to-have** lists in `vision.md`.
- Anything under **Out of scope** is off limits, even if it seems useful.
- Don't add libraries beyond the stack in `vision.md` without asking.

## Rules
- TypeScript strict mode. No `any` unless commented why.
- Layering: routes → services → repos. **No business logic in route handlers. No SQL outside `*.repo.ts`.**
- Money is an integer in the smallest unit. Never use floats.
- Never log, return, or commit secrets (provider credentials, API keys, master key, webhook secrets). Use `.env`; keep `.env.example` updated.
- Every status change goes through the state machine and writes an outbox row **in the same DB transaction**.
- Every Kafka consumer must be idempotent (dedupe on `eventId`).
- Every outbound HTTP call has a timeout.
- SQL is parameterized. Inputs are validated with zod.
- Test mode keys only. Never real money.

## Definition of done
- Code compiles (`npm run build`) with no type errors.
- Tests for the task pass (`npm test`).
- The task's "Done when" check works when run manually.
- No secrets in code or logs.
- Short summary of what changed and how to run it.

## Run commands
- `npm run api`, `npm run relay`, `npm run ledger`, `npm run webhooks`, `npm run reconciler`
- Kafka only: `docker compose up -d`
- Postgres: Neon via `DATABASE_URL`. Redis: local via `REDIS_URL`.