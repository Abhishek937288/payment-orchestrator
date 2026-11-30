// 12.4: TTL cleanup. Completed idempotency keys stop being replayable after the TTL,
// and published outbox rows are only kept for debugging/replay for a while.
import { db } from '../config/db'
import { idempotencyRepo } from '../modules/idempotency/idempotency.repo'
import { outboxRepo } from '../modules/outbox/outbox.repo'
import { logger } from '../shared/logger'

export const IDEMPOTENCY_TTL_MS = Number(process.env['IDEMPOTENCY_TTL_MS'] ?? 48 * 3_600_000)
export const OUTBOX_TTL_MS = Number(process.env['OUTBOX_TTL_MS'] ?? 7 * 24 * 3_600_000)

export const cleanupOnce = async (now = Date.now()) => {
  const keys = await idempotencyRepo.deleteCompletedBefore(db, new Date(now - IDEMPOTENCY_TTL_MS))
  const outbox = await outboxRepo.deletePublishedBefore(db, new Date(now - OUTBOX_TTL_MS))
  logger.info({ idempotencyKeys: keys, outboxRows: outbox }, 'cleanup finished')
  return { idempotencyKeys: keys, outboxRows: outbox }
}
