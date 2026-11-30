import type { Db, IdempotencyResponseBody } from '../../config/db'

// One row per (merchant, Idempotency-Key). Primary key (merchant_id, key).
// Pure data access: the decisions (replay / 409 / 422) live in the middleware (5.2).

type ClaimInput = {
  merchantId: string
  key: string
  requestHash: string // SHA-256 of method + path + body, computed by the middleware
}

export const idempotencyRepo = {
  // Atomic claim: INSERT ... ON CONFLICT (merchant_id, key) DO NOTHING.
  // true  = we inserted the row and own the key: run the handler.
  // false = the key already exists: the caller loads it with find().
  // Of N parallel identical requests, Postgres lets exactly one get `true`.
  claim: async (db: Db, input: ClaimInput): Promise<boolean> => {
    const inserted = await db.orm.public.IdempotencyKey.createAndCount(
      [{ ...input, status: 'in_progress' }],
      { onConflict: 'skip', conflictOn: ['merchantId', 'key'] },
    )
    return inserted === 1
  },

  // Load an existing key (to compare the hash, check status, or replay).
  // Always scoped by merchant: keys of different merchants never mix.
  find: (db: Db, merchantId: string, key: string) =>
    db.orm.public.IdempotencyKey.where({ merchantId, key }).first(),

  // Store the final response. Only an in_progress row can complete, so a
  // completed response is never overwritten. Returns null if nothing matched.
  complete: (
    db: Db,
    merchantId: string,
    key: string,
    responseCode: number,
    responseBody: IdempotencyResponseBody,
  ) =>
    db.orm.public.IdempotencyKey
      .where({ merchantId, key, status: 'in_progress' })
      .update({ status: 'completed', responseCode, responseBody }),

  // Give the key back so a retry can run fresh (5.5: handler failed before
  // anything happened). Never deletes a completed key: that would let a
  // retry repeat a finished operation.
  release: (db: Db, merchantId: string, key: string) =>
    db.orm.public.IdempotencyKey
      .where({ merchantId, key, status: 'in_progress' })
      .delete(),

  // 5.5: a process crashed mid-request and left the key in_progress. Re-claim it
  // only if it is older than `staleBefore`; refreshing created_at in the same
  // UPDATE means only one concurrent retry can win the takeover.
  takeOverStale: async (db: Db, merchantId: string, key: string, staleBefore: Date): Promise<boolean> => {
    const updated = await db.orm.public.IdempotencyKey
      .where({ merchantId, key, status: 'in_progress' })
      .where((k) => k.createdAt.lt(staleBefore))
      .updateAndCount({ createdAt: new Date() })
    return updated === 1
  },

  // 12.4: TTL cleanup. Completed keys older than the cutoff are no longer replayable.
  deleteCompletedBefore: (db: Db, cutoff: Date) =>
    db.orm.public.IdempotencyKey
      .where({ status: 'completed' })
      .where((k) => k.createdAt.lt(cutoff))
      .deleteAndCount(),
}