/**
 * Retry wrapper with exponential back-off and jitter.
 *
 * Only retries on transient / retriable errors (SQLITE_BUSY,
 * simulated_db_failure).  Non-retriable errors propagate immediately.
 *
 * @param {() => T} fn          – synchronous or async function to execute
 * @param {object}  [opts]
 * @param {number}  [opts.maxRetries=3]  – max retry attempts (total calls = maxRetries + 1)
 * @param {number}  [opts.baseMs=50]     – initial back-off milliseconds
 * @param {number}  [opts.maxMs=500]     – maximum back-off milliseconds
 * @returns {Promise<T>}
 */
export async function withRetry(fn, { maxRetries = 3, baseMs = 50, maxMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Support both sync and async callables
      const result = fn();
      return result instanceof Promise ? await result : result;
    } catch (err) {
      lastErr = err;

      // Only retry transient / simulated DB errors
      if (!isRetriable(err)) throw err;

      // Don't sleep after the last attempt
      if (attempt < maxRetries) {
        const delay = Math.min(baseMs * 2 ** attempt, maxMs);
        const jitter = Math.random() * delay; // [0, delay)
        await sleep(delay + jitter);
      }
    }
  }
  throw lastErr;
}

/**
 * Determine whether an error is transient and safe to retry.
 */
function isRetriable(err) {
  if (!err) return false;
  if (err.code === 'SQLITE_BUSY') return true;
  if (err.message && err.message.includes('simulated_db_failure')) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
