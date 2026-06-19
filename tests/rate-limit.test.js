import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

const BASE_PORT = 9100;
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
      DATABASE_URL: `./data/test-rate-${port}.db`,
      RATE_LIMIT_PER_MIN: '5',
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
// Test 1: Allow 5 per minute, 6th is 429
// ──────────────────────────────────────────────────────────────
test('rate limit: allow 5 per minute, 6th is 429', async () => {
  const port = nextPort();
  const proc = startServer(port);
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const code = await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'u1', type: 'note', payload: String(i) },
      });
      statuses.push(code);
    }
    const counts = statuses.reduce(
      (acc, c) => ((acc[c] = (acc[c] || 0) + 1), acc),
      {}
    );
    assert.ok(counts[200] >= 5, `expected >=5 200s, got ${counts[200]}`);
    assert.ok(counts[429] >= 1, `expected >=1 429s, got ${counts[429]}`);
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 2: Different users have independent rate limits
// ──────────────────────────────────────────────────────────────
test('rate limit: different users have independent limits', async () => {
  const port = nextPort();
  const proc = startServer(port);
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    // User A sends 5 requests (all should succeed)
    for (let i = 0; i < 5; i++) {
      const code = await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'userA', type: 'note', payload: String(i) },
      });
      assert.equal(code, 200, `userA request ${i} should succeed`);
    }

    // User B should still be able to send (independent bucket)
    const codeB = await postStatus(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'userB', type: 'note', payload: 'first' },
    });
    assert.equal(codeB, 200, 'userB should not be affected by userA');
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ──────────────────────────────────────────────────────────────
// Test 3: Concurrent burst — exactly RATE succeed
// ──────────────────────────────────────────────────────────────
test('rate limit: concurrent burst respects the limit', async () => {
  const port = nextPort();
  const proc = startServer(port);
  try {
    await waitForServer(port);
    const base = `http://localhost:${port}`;

    // Fire 10 parallel requests from the same user
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        postStatus(`${base}/v1/signals`, {
          headers: { 'x-api-key': 'k' },
          body: { userId: 'burstUser', type: 'note', payload: String(i) },
        })
      )
    );

    const ok = results.filter((c) => c === 200).length;
    const rejected = results.filter((c) => c === 429).length;

    assert.equal(ok, 5, `expected exactly 5 successes, got ${ok}`);
    assert.equal(rejected, 5, `expected exactly 5 rejections, got ${rejected}`);
  } finally {
    proc.kill();
    await wait(200);
  }
});

// ─────────────── helpers ───────────────

async function postStatus(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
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
