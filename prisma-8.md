# Prisma 8 setup

This project uses **Prisma 8** (`prisma@8.x`). It is contract-first: there is no
generated Prisma Client, no `prisma generate`, and no `prisma migrate dev`.

## Your data contract

The contract is [`prisma/contract.prisma`](prisma/contract.prisma). It declares
the models, enums, relations and constraints, and starts with `// use prisma-8`:

```prisma
model User {
  id    String @id
  email String @unique
}
```

Every model can be queried through the typed runtime client in
[`prisma/db.ts`](prisma/db.ts):

```typescript
import { db } from './prisma/db';

const merchant = await db.orm.public.Merchant
  .where({ email: 'alice@example.com' })  // use your actual field names
  .first();
```

## Emitted artefacts

`npx prisma contract emit` reads the contract and writes two files beside it:

- `prisma/contract.json` — the canonical contract read by the planner and runtime
- `prisma/contract.d.ts` — the TypeScript types used for autocomplete

Commit both. Never edit them by hand; edit `contract.prisma` and re-emit.

## Configuration

[`prisma.config.ts`](prisma.config.ts) wires the CLI to the contract and the
database. `.env` values are loaded by `import 'dotenv/config'`.

```typescript
import 'dotenv/config';
import { definePrismaConfig } from '@prisma/cli-engine';
import { defineConfig as ormConfig } from '@prisma/orm-postgres/config';

export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    db: { connection: process.env['DIRECT_URL']! },
  }),
});
```

`DIRECT_URL` is the direct Neon connection, used by CLI migration commands.
The application's `db.ts` uses the pooled `DATABASE_URL` instead. Both are
documented in `.env.example`.

## Commands

```bash
npx prisma contract emit                 # regenerate contract.json + contract.d.ts (offline)
npx prisma db init                       # first time: create tables on Neon and sign the contract
npx prisma db verify                     # check the live DB against the contract
npx prisma migration plan --name init    # write an on-disk migration package
npx prisma db migrate                    # apply pending migrations
npx prisma db update --dry-run           # preview a quick dev-schema update
```

Removed Prisma 7 commands: `prisma init --output`, `prisma migrate dev`,
`prisma generate`, `prisma studio`. Their Prisma 8 equivalents are above; in
particular, **contract emit replaces generate** — there is no client directory.

## Files

| File | Purpose |
|---|---|
| `prisma/contract.prisma` | Data contract — edit this |
| `prisma/contract.json` | Emitted contract (generated) |
| `prisma/contract.d.ts` | Emitted types (generated) |
| `prisma/db.ts` | Runtime client — import `{ db }` from here |
| `prisma.config.ts` | CLI configuration |
| `migrations/app/` | Migration packages created by `migration plan` |

## Workflow

1. Edit `prisma/contract.prisma`.
2. Run `npx prisma contract emit`.
3. For a dev database: `npx prisma db update --dry-run`, then `npx prisma db update`.
4. For a replayable change: `npx prisma migration plan --name <slug>`, review the
   generated package, then `npx prisma db migrate`.
