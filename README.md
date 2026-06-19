> **Submitted by:** Samradh Sahni
> **Email:** samradhsahni.23cse@bmu.edu.in
> **Enrollment Number:** 230654

---

# Signals Challenge (Node.js + Fastify)

Build a minimal production-leaning service that can **handle load**, **rate limit**, and **avoid duplicates** via idempotency.

## Endpoints (to keep)
- `POST /v1/signals`
  - body: `{ "userId": "string", "type": "string", "payload": "string" }`
  - headers: `X-API-Key`, `Idempotency-Key` (optional)
  - behaviors:
    - **Rate limit** per `userId`: `RATE_LIMIT_PER_MIN` per minute (default 5).
    - **Idempotency**: same `Idempotency-Key` should not create duplicates.
- `GET /v1/signals?userId=...&limit=...`
- `GET /healthz`

---

## Setup & Run

```bash
# Install dependencies
npm install

# Create .env from template
cp .env.example .env

# Start the server
npm run dev          # → http://localhost:8080

# Run all tests
npm test
```

### Environment Variables

| Variable             | Default           | Description                              |
|----------------------|-------------------|------------------------------------------|
| `API_KEY`            | `change-me`       | Required header `X-API-Key` value        |
| `PORT`               | `8080`            | Server listen port                       |
| `DATABASE_URL`       | `./data/signals.db` | SQLite database file path              |
| `RATE_LIMIT_PER_MIN` | `5`               | Max requests per user per minute         |
| `DB_FAIL_RATE`       | `0`               | Simulated DB failure probability (0–1)   |

---

## Architecture Decisions

### 1. Rate Limiter (`src/rateLimit.js`)

**Sliding-window log** — stores an array of request timestamps per user instead of a single counter.

- **Why not a fixed-window counter?** A fixed window resets abruptly, allowing 2× burst at window boundaries. The sliding window gives precise per-minute enforcement.
- **Concurrency safety:** The `checkAndConsume()` function is fully synchronous. Since Node.js executes JS on a single event-loop thread, the prune → check → push sequence cannot be interleaved by another request.
- **Multi-instance:** For horizontal scaling, replace with a Redis sorted-set + Lua script (see [SCALE.md](./SCALE.md)).

### 2. Atomic Idempotency (`src/db.js`)

**INSERT OR IGNORE** with a `UNIQUE` constraint on `idempotency_key`.

- **Why not check-then-insert?** Two concurrent requests can both read "not found" and both insert, creating a duplicate or a constraint violation.
- **How it works:** `INSERT OR IGNORE` atomically attempts the insert. If `changes === 0`, the key already existed → we fetch and return the existing row. No race window.
- **Multi-instance:** The DB constraint is the final safety net. For performance, add a Redis `SETNX` cache layer in front (see [SCALE.md](./SCALE.md)).

### 3. DB Failure Retry (`src/retry.js`)

**Exponential backoff with jitter** — retries transient errors (`SQLITE_BUSY`, `simulated_db_failure`) up to 3 times.

- **Backoff formula:** `min(50ms × 2^attempt, 500ms) + random_jitter`
- **No duplicates on retry:** Since `INSERT OR IGNORE` is idempotent, retrying the same insert is always safe.
- **Non-retriable errors:** Propagate immediately (e.g., validation errors, auth failures).

### 4. Scale Plan

See [SCALE.md](./SCALE.md) for a detailed 10k RPS design covering:
- PostgreSQL migration, connection pooling, indexes
- Redis-backed rate limiting and idempotency cache
- Observability stack
- Failure modes and cost estimates

---

## Project Structure

```
├── src/
│   ├── server.js      # Fastify app, routes, auth hook
│   ├── signals.js     # POST/GET handlers with retry
│   ├── db.js          # SQLite schema, atomic upsert, queries
│   ├── rateLimit.js   # Sliding-window rate limiter
│   └── retry.js       # Exponential backoff utility
├── tests/
│   ├── idempotency.test.js   # Idempotency + concurrency tests
│   ├── rate-limit.test.js    # Rate limit + burst tests
│   └── db-retry.test.js      # Retry under DB failures
├── data/              # SQLite database files
├── SCALE.md           # 10k RPS design document
├── .env.example       # Environment template
└── package.json
```

---

## Your Tasks
1. ✅ **Implement a robust rate limiter** in `src/rateLimit.js`.
2. ✅ **Make idempotency safe across scale** in `src/signals.js`.
3. ✅ **Handle DB failure** gracefully with retry/backoff.
4. ✅ **Think for 10k RPS.** Add a `SCALE.md`.
5. ✅ **Finish the tests** in `tests/*.test.js`.

## Deliverables
- Working service, passing tests, updated README, SCALE.md.
- Optional deploy link.
---

## Extra Production Constraints (must pass)

- **Atomic Idempotency:** Survive concurrent requests and restarts. Avoid check-then-insert races; use a DB-level unique constraint or atomic upsert pattern. Return the same resource for identical `Idempotency-Key`.
- **Concurrency-Safe Rate Limit:** Must behave correctly under burst and parallel calls. Naive in-memory counters that race will fail hidden checks. Explain how this becomes multi-instance safe.
- **Transient DB Failures:** Implement retry/backoff (with jitter) or circuit breaker when DB errors occur (we simulate via `DB_FAIL_RATE`). No duplicates on retry.
- **Scale Plan (10k RPS):** Fill `SCALE.md` with a clear, concise approach (indexes, pooling, caching, queues, horizontal scale, idempotency store).

> We will run additional **hidden concurrency/multi-instance tests** during evaluation.
