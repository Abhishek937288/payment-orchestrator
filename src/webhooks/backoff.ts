// 8.2: retry schedule for outbound merchant webhooks.
// After the 1st failed attempt wait ~1 min, then ~5 min, ~30 min, ~2 h, ~6 h; then give up.
// ±20% jitter spreads retries so a merchant outage doesn't end in a synchronized burst.

export const BACKOFF_SCHEDULE_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000] as const
export const JITTER = 0.2

// 1 first attempt + one retry per schedule entry.
export const MAX_ATTEMPTS = BACKOFF_SCHEDULE_MS.length + 1

// Demo/test knob: WEBHOOK_BACKOFF_SCALE=0.001 turns minutes into milliseconds.
const scale = () => Number(process.env['WEBHOOK_BACKOFF_SCALE'] ?? 1)

// Delay before the next attempt, given how many attempts have been made so far
// (1 = the first attempt just failed). null = no attempts left.
export const nextRetryDelayMs = (attemptsMade: number, random: () => number = Math.random): number | null => {
  const base = BACKOFF_SCHEDULE_MS[attemptsMade - 1]
  if (base === undefined) return null
  const factor = 1 - JITTER + random() * 2 * JITTER // uniform in [0.8, 1.2)
  return Math.round(base * factor * scale())
}
