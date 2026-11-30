
// Every status change in the system must pass through here.

import type { PaymentStatus } from '../../config/db'
import { httpError } from '../../shared/errors'

// Record<PaymentStatus, ...> forces every status to have an entry:
// adding a status to the enum without a row here is a compile error.
export const ALLOWED: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = Object.freeze({
  created: ['authorized', 'failed'],
  authorized: ['captured', 'failed'],
  captured: ['refunded'],
  failed: [], // terminal
  refunded: [], // terminal
})

// Soft check: for webhooks / reconciler, where an illegal transition is usually
// a duplicate or out-of-order event and should be ignored + logged, not thrown.
export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED[from].includes(to)
}

// Hard check: for API actions (capture, refund). Throws 409 so the route
// returns a clear conflict to the merchant.
export function assertTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransition(from, to)) {
    throw httpError(409, 'invalid_state_transition', `Cannot move payment from '${from}' to '${to}'`, {
      from,
      to,
    })
  }
}

export function isTerminal(status: PaymentStatus): boolean {
  return ALLOWED[status].length === 0
}
// Shortest chain of LEGAL moves from `from` to `to` (excluding `from`).
// [] when already there, null when `to` is unreachable (backwards or out of a terminal state).
// Used by webhooks / reconciler: a provider reporting `captured` for a payment we still
// have as `created` (its `authorized` webhook was lost) walks created → authorized → captured,
// so every step is a legal transition with its own event, instead of being rejected.
export function pathTo(from: PaymentStatus, to: PaymentStatus): PaymentStatus[] | null {
  if (from === to) return []
  const queue: PaymentStatus[][] = [[from]]
  const seen = new Set<PaymentStatus>([from])
  while (queue.length > 0) {
    const path = queue.shift()!
    for (const next of ALLOWED[path[path.length - 1]!]) {
      if (seen.has(next)) continue
      const extended = [...path, next]
      if (next === to) return extended.slice(1)
      seen.add(next)
      queue.push(extended)
    }
  }
  return null
}
