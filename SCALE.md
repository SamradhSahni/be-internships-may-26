# Scale Plan — 10 000 RPS

## Data Model / Indexes

| Table     | Column            | Index                                       | Purpose                                   |
|-----------|-------------------|---------------------------------------------|-------------------------------------------|
| signals   | `idempotency_key` | `UNIQUE` constraint                         | O(1) duplicate detection, atomic upsert   |
| signals   | `(user_id, created_at)` | Composite B-tree                     | Fast per-user queries sorted by time      |

At 10k RPS, SQLite becomes the bottleneck (single-writer). **Switch to PostgreSQL** (or CockroachDB) with connection pooling.

---

## Idempotency Across Instances

```
Request → App Instance → Redis SETNX(idem_key, row_id, TTL=24h)
                       ↘ INSERT … ON CONFLICT DO NOTHING (DB)
```

1. **First line of defense:** `Redis SETNX` with the idempotency key. If the key exists, return the cached response immediately — zero DB cost for replays.
2. **Safety net:** The DB `UNIQUE` constraint on `idempotency_key` catches any race that sneaks past Redis (e.g., Redis briefly unavailable). `INSERT … ON CONFLICT DO NOTHING` keeps the operation atomic.
3. **TTL:** Idempotency keys expire after 24 hours in Redis. Old rows remain in the DB but are no longer enforced for dedup.

---

## Rate Limiting Across Instances

Replace the in-memory sliding-window with a **Redis Lua script**:

```lua
-- KEYS[1] = "rate:{userId}", ARGV[1] = now, ARGV[2] = window, ARGV[3] = limit
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1] - ARGV[2])
local count = redis.call('ZCARD', KEYS[1])
if count < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[1], ARGV[1] .. ':' .. math.random())
  redis.call('EXPIRE', KEYS[1], math.ceil(ARGV[2] / 1000))
  return 1  -- allowed
end
return 0    -- rejected
```

The sorted set stores timestamps; `ZREMRANGEBYSCORE` prunes the window. The Lua script runs atomically across all instances.

---

## Observability

| Signal        | Tool                           | Details                                   |
|---------------|--------------------------------|-------------------------------------------|
| Logs          | Pino (built into Fastify)      | Structured JSON, request IDs, correlation |
| Metrics       | Prometheus + `fastify-metrics`  | p99 latency, RPS, 429/503 rate, DB retry count |
| Alerts        | Grafana / PagerDuty            | Spike in 503s → DB health; 429 spike → abuse |
| Tracing       | OpenTelemetry                  | End-to-end request traces across services |
| Health check  | `GET /healthz`                 | Returns DB connectivity status            |

---

## Failure Modes

| Failure              | Detection            | Mitigation                                               |
|----------------------|----------------------|----------------------------------------------------------|
| **DB down**          | Connection error     | Retry with exponential backoff + jitter (3 attempts)     |
| **DB slow**          | Latency > threshold  | Circuit breaker (open after N consecutive failures)      |
| **Redis down**       | Connection error     | Fall back to in-memory rate limit + DB-only idempotency  |
| **Partial outage**   | Mixed success/fail   | Per-request retry; idempotent writes prevent duplicates   |
| **Thundering herd**  | Spike after recovery | Jittered backoff prevents synchronized retries            |

---

## 10k RPS Design Sketch

```
                  ┌─────────────┐
                  │  Cloudflare │  (DDoS, TLS, geo-routing)
                  └──────┬──────┘
                         │
                  ┌──────┴──────┐
                  │   AWS ALB   │  (round-robin, health checks)
                  └──────┬──────┘
            ┌────────────┼────────────┐
            │            │            │
       ┌────┴────┐  ┌────┴────┐  ┌────┴────┐
       │ Fastify │  │ Fastify │  │ Fastify │   × 4–6 instances
       │ Node.js │  │ Node.js │  │ Node.js │   (2 vCPU, 2 GB each)
       └────┬────┘  └────┬────┘  └────┬────┘
            │            │            │
       ┌────┴────────────┴────────────┴────┐
       │          Redis Cluster            │  (rate limit + idempotency cache)
       │    ElastiCache r7g.large          │
       └───────────────┬──────────────────┘
                       │
       ┌───────────────┴──────────────────┐
       │   PostgreSQL (RDS db.r6g.xl)     │  (writer + 1 read replica)
       │   + PgBouncer connection pool    │
       └──────────────────────────────────┘
```

### Capacity math

- **Fastify** can handle ~15k req/s per core on simple JSON handlers.  
  4 instances × 2 cores = ~120k theoretical; with DB I/O, conservatively **10–15k RPS**.
- **PostgreSQL** with PgBouncer: ~5k writes/s per connection pool of 50.  
  With batch inserts or write-behind queue: ~10k writes/s.
- **Redis**: 100k+ ops/s on a single node; rate limit + idempotency checks are <1 ms.

### Estimated monthly cost (AWS, us-east-1)

| Component              | Instance        | Monthly cost |
|------------------------|-----------------|-------------|
| 4 × Fastify (ECS)     | 2 vCPU, 2 GB    | ~$120       |
| PostgreSQL (RDS)       | db.r6g.xlarge   | ~$350       |
| Redis (ElastiCache)    | r7g.large       | ~$150       |
| ALB                    | —               | ~$30        |
| **Total**              |                 | **~$650/mo** |

### Future improvements

- **Write-behind queue:** Kafka / SQS between Fastify and PostgreSQL to absorb write spikes and enable horizontal DB scaling.
- **Read replicas:** Route `GET /v1/signals` to read replicas for zero impact on write throughput.
- **Sharding:** Partition signals by `user_id` hash across multiple PostgreSQL instances for linear write scaling beyond 10k RPS.
- **Edge caching:** Cache `GET /v1/signals` responses at the CDN/ALB layer with short TTLs for hot users.
