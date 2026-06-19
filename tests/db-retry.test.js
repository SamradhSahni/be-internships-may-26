import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

const BASE_PORT = 9110;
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
      DATABASE_URL: `./data/test-retry-${port}.db`,
      RATE_LIMIT_PER_MIN: '100',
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
// Test 1: With moderate DB_FAIL_RATE, requests still succeed
// ──────────────────────────────────────────────────────────────
test('db retry: requests succeed despite DB_FAIL_RATE=0.3', async () => {
  const port = nextPort();
  const proc = startServer(port, { DB_FAIL_RATE: '0.3' });
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    // Send 5 requests; with 3 retries each and 30% fail rate,
    // the probability of all 4 attempts failing ≈ 0.3^4 ≈ 0.8%
    const results = [];
    for (let i = 0; i < 5; i++) {
      const res = await postJsonFull(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'retry-user', type: 'event', payload: `data-${i}` },
      });
      results.push(res);
    }

    const successes = results.filter((r) => r.status === 200);
    assert.ok(
      successes.length >= 4,
      `expected at least 4 successes out of 5, got ${successes.length}`
    );
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 2: Retry does not create duplicates (idempotency safe)
// ──────────────────────────────────────────────────────────────
test('db retry: no duplicates with idempotency key under failures', async () => {
  const port = nextPort();
  const proc = startServer(port, { DB_FAIL_RATE: '0.2' });
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;
    const idem = 'retry-idem-' + Date.now();

    // Send the same request 5 times with the same idempotency key
    const results = [];
    for (let i = 0; i < 5; i++) {
      try {
        const res = await postJsonFull(`${base}/v1/signals`, {
          headers: {
            'x-api-key': 'k',
            'Idempotency-Key': idem,
          },
          body: { userId: 'retry-user2', type: 'event', payload: 'dedup' },
        });
        results.push(res);
      } catch {
        // Network error — skip
      }
    }

    // Filter to successful responses
    const successful = results.filter((r) => r.status === 200);
    if (successful.length > 1) {
      const ids = new Set(successful.map((r) => r.body.id));
      assert.equal(
        ids.size,
        1,
        `all successful responses should have the same id, got: ${[...ids]}`
      );
    }
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 3: GET endpoint retries on transient failures
// ──────────────────────────────────────────────────────────────
test('db retry: GET /v1/signals retries on transient failures', async () => {
  const port = nextPort();
  const proc = startServer(port, { DB_FAIL_RATE: '0.3' });
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    // First create a signal
    await postJsonFull(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'get-retry-user', type: 'event', payload: 'test' },
    });

    // Now attempt GET — should succeed thanks to retry
    const results = [];
    for (let i = 0; i < 3; i++) {
      try {
        const res = await getJsonFull(
          `${base}/v1/signals?userId=get-retry-user&limit=10`,
          { 'x-api-key': 'k' }
        );
        results.push(res);
      } catch {
        // skip
      }
    }

    const successes = results.filter((r) => r.status === 200);
    assert.ok(
      successes.length >= 1,
      `expected at least 1 successful GET, got ${successes.length}`
    );
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ─────────────── helpers ───────────────

async function postJsonFull(url, { headers, body }) {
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
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            body: JSON.parse(chunks || '{}'),
          })
        );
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

async function getJsonFull(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          body: JSON.parse(chunks || '{}'),
        })
      );
    });
    req.on('error', reject);
    req.end();
  });
}
