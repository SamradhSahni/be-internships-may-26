/**
 * Sliding-window rate limiter.
 *
 * Each userId gets an array of request timestamps. On every call we:
 *   1. Prune timestamps older than the window.
 *   2. Check if the count is below the limit.
 *   3. If allowed, record the new timestamp.
 *
 * Because Node.js runs JS on a single thread, concurrent async handlers
 * interleave only at `await` boundaries — but this function is fully
 * synchronous, so the prune → check → push sequence is atomic within a
 * single process.
 *
 * For multi-instance safety, replace this in-memory store with a Redis
 * sliding-window counter (see SCALE.md).
 */

const RATE = Number(process.env.RATE_LIMIT_PER_MIN || 5);
const WINDOW_MS = 60_000;

// Map<userId, number[]>  — sorted arrays of request timestamps
const buckets = new Map();

/**
 * Check whether `userId` is within the rate limit and, if so, consume
 * one token from their budget.
 *
 * @param {string} userId
 * @param {number} nowMs – current timestamp (injectable for tests)
 * @returns {{ ok: boolean, remaining: number, resetMs: number }}
 */
export function checkAndConsume(userId, nowMs = Date.now()) {
  const windowStart = nowMs - WINDOW_MS;

  // Get or create the timestamp list for this user
  let timestamps = buckets.get(userId);
  if (!timestamps) {
    timestamps = [];
    buckets.set(userId, timestamps);
  }

  // Prune timestamps outside the current window (oldest first)
  while (timestamps.length > 0 && timestamps[0] <= windowStart) {
    timestamps.shift();
  }

  const currentCount = timestamps.length;
  const ok = currentCount < RATE;

  if (ok) {
    timestamps.push(nowMs);
  }

  // Remaining tokens (after this request if accepted)
  const remaining = ok ? Math.max(RATE - currentCount - 1, 0) : 0;

  // Reset time: when the oldest request in the window will expire
  const resetMs =
    timestamps.length > 0
      ? timestamps[0] + WINDOW_MS
      : nowMs + WINDOW_MS;

  return { ok, remaining, resetMs };
}

/**
 * Clear all rate limit state. Useful in tests.
 */
export function resetBuckets() {
  buckets.clear();
}
