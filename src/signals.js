import { upsertSignal, listSignals } from './db.js';
import { checkAndConsume } from './rateLimit.js';
import { withRetry } from './retry.js';

function nowMs() {
  return Date.now();
}

export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};
  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  // Rate-limit check (synchronous, no retry needed)
  const { ok, remaining, resetMs } = checkAndConsume(userId, nowMs());
  if (!ok) {
    return reply
      .code(429)
      .send({ error: 'rate_limited', remaining, resetMs });
  }

  // Atomic upsert with retry/back-off for transient DB failures.
  // INSERT OR IGNORE prevents duplicates even on retry.
  try {
    const t = nowMs();
    const row = await withRetry(
      () => upsertSignal(userId, type, payload, idem, t),
      { maxRetries: 3, baseMs: 50, maxMs: 500 }
    );
    return row;
  } catch (e) {
    req.log.error({ err: e, ctx: 'upsertSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });
  const lim = Math.min(Number(limit) || 20, 100);
  try {
    const rows = await withRetry(
      () => listSignals(userId, lim),
      { maxRetries: 3, baseMs: 50, maxMs: 500 }
    );
    return { items: rows };
  } catch (e) {
    req.log.error({ err: e, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}
