import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

const BASE_PORT = 9091;
let portCounter = 0;

function nextPort() {
  return BASE_PORT + portCounter++;
}

function startServer(port, envOverrides = {}) {
  const proc = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      API_KEY: 'k',
      PORT: String(port),
      DATABASE_URL: `./data/test-idem-${port}.db`,
      DB_FAIL_RATE: '0',
      ...envOverrides,
    },
  });
  return proc;
}

async function waitForServer(port, maxMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      const res = await getJson(`http://localhost:${port}/healthz`);
      if (res.ok) return;
    } catch { /* retry */ }
    await wait(100);
  }
  throw new Error(`Server on port ${port} did not start within ${maxMs}ms`);
}

// ──────────────────────────────────────────────────────────────
// Test 1: Same Idempotency-Key returns the same resource
// ──────────────────────────────────────────────────────────────
test('idempotency returns same resource for same key', async () => {
  const port = nextPort();
  const proc = startServer(port);
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;
    const idem = 'same-key-' + Date.now();

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' },
    });

    assert.equal(a.id, b.id, 'should return the same id');
    assert.equal(a.idempotencyKey, b.idempotencyKey);
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 2: Different Idempotency-Keys create different resources
// ──────────────────────────────────────────────────────────────
test('different idempotency keys create different resources', async () => {
  const port = nextPort();
  const proc = startServer(port);
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': 'key-A-' + Date.now() },
      body: { userId: 'u1', type: 'note', payload: 'first' },
    });
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': 'key-B-' + Date.now() },
      body: { userId: 'u1', type: 'note', payload: 'second' },
    });

    assert.notEqual(a.id, b.id, 'different keys must produce different ids');
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 3: Concurrent requests with the same key → only 1 row
// ──────────────────────────────────────────────────────────────
test('concurrent requests with same idempotency key create only one row', async () => {
  const port = nextPort();
  const proc = startServer(port, { RATE_LIMIT_PER_MIN: '100' });
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;
    const idem = 'concurrent-key-' + Date.now();

    // Fire 10 parallel requests with the same idempotency key
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        postJson(`${base}/v1/signals`, {
          headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
          body: { userId: 'u2', type: 'click', payload: 'concurrent' },
        })
      )
    );

    // All must resolve to the same id
    const ids = new Set(results.map((r) => r.id));
    assert.equal(ids.size, 1, `expected 1 unique id, got ${ids.size}: ${[...ids]}`);
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ─────────────── helpers ───────────────

async function postJson(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let chunks = '';
        res.on('data', (d) => (chunks += d));
        res.on('end', () => resolve(JSON.parse(chunks || '{}')));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET' }, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () => resolve(JSON.parse(chunks || '{}')));
    });
    req.on('error', reject);
    req.end();
  });
}
