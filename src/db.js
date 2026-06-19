import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// Enable WAL mode for better concurrent read/write performance
db.pragma('journal_mode = WAL');

// schema
db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at);
`);

// failure simulation
function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

/**
 * Internal fetch — skips maybeFail() to avoid double failure simulation
 * when called from within upsertSignal (which already called maybeFail).
 */
function _getByIdemKeyDirect(idemKey) {
  const stmt = db.prepare(
    'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
  );
  return stmt.get(idemKey);
}

/**
 * Atomic upsert for idempotent signal creation.
 *
 * Uses INSERT OR IGNORE so the DB-level UNIQUE constraint on
 * `idempotency_key` prevents duplicates in a single atomic step.
 *   - If the insert succeeds (changes === 1) → return the new row.
 *   - If the key already exists (changes === 0) → fetch and return the
 *     existing row.
 *
 * This eliminates the check-then-insert race window entirely.
 *
 * Only one maybeFail() call per invocation — the internal fetch-back
 * uses _getByIdemKeyDirect() to avoid double failure simulation.
 *
 * @returns {{ id, userId, type, payload, idempotencyKey, createdAt }}
 */
export function upsertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();

  if (idemKey) {
    const insertStmt = db.prepare(
      'INSERT OR IGNORE INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
    );
    const info = insertStmt.run(userId, type, String(payload), idemKey, nowMs);

    if (info.changes === 0) {
      // Key already existed — fetch without additional failure simulation
      return _getByIdemKeyDirect(idemKey);
    }

    return {
      id: info.lastInsertRowid,
      userId,
      type,
      payload: String(payload),
      idempotencyKey: idemKey,
      createdAt: nowMs,
    };
  }

  // No idempotency key — plain insert
  const stmt = db.prepare(
    'INSERT INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
  );
  const info = stmt.run(userId, type, String(payload), null, nowMs);
  return {
    id: info.lastInsertRowid,
    userId,
    type,
    payload: String(payload),
    idempotencyKey: null,
    createdAt: nowMs,
  };
}

export function insertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();
  const stmt = db.prepare(
    'INSERT INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
  );
  return stmt.run(userId, type, String(payload), idemKey || null, nowMs);
}

export function getByIdemKey(idemKey) {
  maybeFail();
  const stmt = db.prepare(
    'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
  );
  return stmt.get(idemKey);
}

export function listSignals(userId, limit) {
  maybeFail();
  const stmt = db.prepare(
    'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'
  );
  return stmt.all(userId, limit);
}

/**
 * Close the database connection. Useful for test cleanup.
 */
export function closeDb() {
  db.close();
}

/**
 * Delete all rows from the signals table. Useful for test isolation.
 */
export function clearSignals() {
  db.exec('DELETE FROM signals');
}
