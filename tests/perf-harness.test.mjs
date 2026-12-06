import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluateSloGates, percentile, summarizeLatencies } from '../scripts/analyze-results.mjs';
import { runLocalLoadTest } from '../scripts/local-load-runner.mjs';
import { createMiniShopPerfServer } from '../target-app/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function withServer(options, fn) {
  const server = createMiniShopPerfServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('PERF-01: summarizeLatencies & percentile exact math (proving avg hides p99 tail latency)', () => {
  const linear = [10, 20, 30, 40, 50];
  assert.equal(percentile(linear, 0), 10);
  assert.equal(percentile(linear, 50), 30);
  assert.equal(percentile(linear, 100), 50);

  // 98 fast requests at 10ms + 2 severe tail-latency outliers at 500ms & 600ms
  const skewed = [...Array(98).fill(10), 500, 600];
  const summary = summarizeLatencies(skewed);

  assert.equal(summary.count, 100);
  assert.equal(summary.min, 10);
  assert.equal(summary.p50, 10);
  assert.equal(summary.p95, 10);
  assert.equal(summary.max, 600);
  assert.equal(summary.avg, 20.8);
  assert.ok(summary.avg < 25, `Expected avg (${summary.avg}ms) to look deceptively fast`);
  assert.ok(summary.p99 >= 500, `Expected p99 (${summary.p99}ms) to expose tail latency >= 500ms`);
});

test('PERF-02: evaluateSloGates passes healthy summary and flags p95, p99, and errorRate violations', () => {
  const slo = { maxP95Ms: 150, maxP99Ms: 300, maxErrorRate: 0.01 };

  const healthy = evaluateSloGates({ p95: 42.5, p99: 88.2, errorRate: 0 }, slo);
  assert.equal(healthy.passed, true);
  assert.equal(healthy.violations.length, 0);

  const degraded = evaluateSloGates({ p95: 185, p99: 420, errorRate: 0.08 }, slo);
  assert.equal(degraded.passed, false);
  assert.equal(degraded.violations.length, 3);
  assert.deepEqual(
    degraded.violations.map((v) => v.metric),
    ['p95', 'p99', 'errorRate'],
  );
});

test('PERF-03: baseline mode (BOTTLENECK_MODE=none) passes strict SLO under concurrent load', async () => {
  await withServer({ bottleneckMode: 'none' }, async (baseUrl) => {
    const result = await runLocalLoadTest({
      baseUrl,
      concurrency: 8,
      requestsPerWorker: 10,
    });

    assert.equal(result.totalRequests, 80);
    assert.equal(result.errorRate, 0);
    assert.ok(result.latency.p95 < 100, `Expected baseline p95 < 100ms, got ${result.latency.p95}ms`);

    const gate = evaluateSloGates(
      { ...result.latency, errorRate: result.errorRate },
      { maxP95Ms: 100, maxErrorRate: 0 },
    );
    assert.equal(gate.passed, true);
  });
});

test('PERF-04: slow_db bottleneck mode triggers p95 SLO violation cleanly', async () => {
  await withServer({ bottleneckMode: 'slow_db' }, async (baseUrl) => {
    const result = await runLocalLoadTest({
      baseUrl,
      concurrency: 6,
      requestsPerWorker: 6,
    });

    assert.equal(result.errorRate, 0);
    assert.ok(result.latency.p95 >= 45, `Expected slow_db p95 >= 45ms, got ${result.latency.p95}ms`);

    const gate = evaluateSloGates(
      { ...result.latency, errorRate: result.errorRate },
      { maxP95Ms: 40, maxErrorRate: 0.01 },
    );
    assert.equal(gate.passed, false);
    assert.ok(gate.violations.some((v) => v.metric === 'p95'));
  });
});

test('PERF-05: pool_exhaust mode returns 503 DB_POOL_EXHAUSTED and increments /metrics poolExhaustedCount', async () => {
  await withServer({ bottleneckMode: 'pool_exhaust', maxDbConnections: 2 }, async (baseUrl) => {
    const requests = Array.from({ length: 10 }, () =>
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'SKU-001', quantity: 1 }),
      }).then(async (res) => ({ status: res.status, body: await res.json() })),
    );

    const responses = await Promise.all(requests);
    const exhaustedResponses = responses.filter((r) => r.status === 503);

    assert.ok(exhaustedResponses.length > 0, 'Expected at least one HTTP 503 DB_POOL_EXHAUSTED response');
    assert.equal(exhaustedResponses[0].body.error, 'DB_POOL_EXHAUSTED');

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metrics = await metricsRes.json();
    assert.equal(metrics.mode, 'pool_exhaust');
    assert.equal(metrics.poolExhaustedCount, exhaustedResponses.length);
    assert.ok(metrics.error5xxCount >= exhaustedResponses.length);
  });
});

test('PERF-06: memory_leak mode increments retainedLeakEntries predictably on /metrics', async () => {
  await withServer({ bottleneckMode: 'memory_leak' }, async (baseUrl) => {
    const orderCount = 6;
    for (let i = 0; i < orderCount; i += 1) {
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'SKU-002', quantity: 1 }),
      });
      assert.equal(res.status, 201);
    }

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metrics = await metricsRes.json();
    assert.equal(metrics.mode, 'memory_leak');
    assert.equal(metrics.retainedLeakEntries, orderCount);
  });
});

test('PERF-07: all 5 official k6 scripts declare options, thresholds, http_req_duration, and http_req_failed', () => {
  const scripts = ['smoke.js', 'load.js', 'stress.js', 'spike.js', 'soak.js'];

  for (const filename of scripts) {
    const fullPath = path.join(REPO_ROOT, 'k6', filename);
    assert.ok(fs.existsSync(fullPath), `Missing k6 script: k6/${filename}`);

    const source = fs.readFileSync(fullPath, 'utf8');
    assert.match(source, /export\s+const\s+options\s*=/, `${filename} missing export const options`);
    assert.match(source, /thresholds\s*:/, `${filename} missing thresholds`);
    assert.match(source, /http_req_duration/, `${filename} missing http_req_duration`);
    assert.match(source, /http_req_failed/, `${filename} missing http_req_failed`);
  }
});

test('PERF-08: soak.js uses open-workload constant-arrival-rate executor to avoid Coordinated Omission', () => {
  const soakPath = path.join(REPO_ROOT, 'k6', 'soak.js');
  const source = fs.readFileSync(soakPath, 'utf8');

  assert.match(source, /executor\s*:\s*['"]constant-arrival-rate['"]/);
  assert.match(source, /preAllocatedVUs\s*:/);
  assert.match(source, /maxVUs\s*:/);
});

test('PERF-09: auth login, authenticated X-Perf-Run-Id order tagging, /metrics syntheticOrderCount, and scoped /qa/perf-cleanup', async () => {
  await withServer({ bottleneckMode: 'none' }, async (baseUrl) => {
    // 1. Invalid credentials should fail with 401
    const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'buyer-01@minishop.test', password: 'WrongPassword!' }),
    });
    assert.equal(badLoginRes.status, 401);

    // 2. Valid seeded buyer login returns accessToken & buyerId
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'buyer-01@minishop.test', password: 'PerfPass!2026' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.ok(loginBody.accessToken && loginBody.accessToken.startsWith('tok_'));
    assert.equal(loginBody.buyerId, 'BUYER-01');
    assert.equal(loginBody.expiresInSec, 300);

    // 3. Authenticated checkout tagged with X-Perf-Run-Id
    const runA = 'perf-run-alpha-01';
    const orderARes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginBody.accessToken}`,
        'X-Perf-Run-Id': runA,
      },
      body: JSON.stringify({ sku: 'SKU-001', quantity: 2 }),
    });
    assert.equal(orderARes.status, 201);
    const orderABody = await orderARes.json();
    assert.equal(orderABody.buyerId, 'BUYER-01');
    assert.equal(orderABody.perfRunId, runA);
    assert.equal(orderABody.quantity, 2);

    // 4. Create a second synthetic order under a separate run ID to verify scoped cleanup
    const runB = 'perf-run-beta-02';
    const orderBRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Perf-Run-Id': runB,
      },
      body: JSON.stringify({ sku: 'SKU-003', quantity: 1 }),
    });
    assert.equal(orderBRes.status, 201);
    const orderBBody = await orderBRes.json();
    assert.equal(orderBBody.buyerId, 'guest');
    assert.equal(orderBBody.perfRunId, runB);

    // 5. Verify /metrics exposes syntheticOrderCount === 2
    const metricsBefore = await (await fetch(`${baseUrl}/metrics`)).json();
    assert.equal(metricsBefore.syntheticOrderCount, 2);

    // 6. Scoped cleanup for runA via JSON body leaves runB untouched
    const cleanupARes = await fetch(`${baseUrl}/qa/perf-cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ perfRunId: runA }),
    });
    assert.equal(cleanupARes.status, 200);
    const cleanupABody = await cleanupARes.json();
    assert.deepEqual(cleanupABody, {
      perfRunId: runA,
      deletedOrders: 1,
      remainingOrders: 1,
    });

    // 7. Scoped cleanup for runB via ?runId= query param removes final order
    const cleanupBRes = await fetch(`${baseUrl}/qa/perf-cleanup?runId=${encodeURIComponent(runB)}`, {
      method: 'POST',
    });
    assert.equal(cleanupBRes.status, 200);
    const cleanupBBody = await cleanupBRes.json();
    assert.deepEqual(cleanupBBody, {
      perfRunId: runB,
      deletedOrders: 1,
      remainingOrders: 0,
    });

    // 8. Verify zero leftover synthetic orders on /metrics
    const metricsAfter = await (await fetch(`${baseUrl}/metrics`)).json();
    assert.equal(metricsAfter.syntheticOrderCount, 0);
  });
});

test('PERF-10: multi-scenario.js declares parallel scenarios, SharedArray via helpers, setup/teardown, and per-endpoint SLO thresholds', () => {
  const multiPath = path.join(REPO_ROOT, 'k6', 'multi-scenario.js');
  const helpersPath = path.join(REPO_ROOT, 'k6', 'lib', 'helpers.js');

  assert.ok(fs.existsSync(multiPath), 'Missing k6/multi-scenario.js');
  assert.ok(fs.existsSync(helpersPath), 'Missing k6/lib/helpers.js');

  const multiSource = fs.readFileSync(multiPath, 'utf8');
  const helpersSource = fs.readFileSync(helpersPath, 'utf8');

  // Verify SharedArray integration in helpers + JSON data files
  assert.match(helpersSource, /import\s*\{\s*SharedArray\s*\}\s*from\s*['"]k6\/data['"]/);
  assert.match(helpersSource, /new\s+SharedArray\s*\(/);
  assert.match(helpersSource, /\.\.\/data\/users\.json/);
  assert.match(helpersSource, /\.\.\/data\/skus\.json/);

  // Verify parallel scenarios & lifecycle hooks in multi-scenario.js
  assert.match(multiSource, /scenarios\s*:/);
  assert.match(multiSource, /browse_catalog\s*:/);
  assert.match(multiSource, /checkout_flow\s*:/);
  assert.match(multiSource, /health_canary\s*:/);
  assert.match(multiSource, /export\s+function\s+setup\s*\(/);
  assert.match(multiSource, /export\s+function\s+teardown\s*\(/);
  assert.match(multiSource, /export\s+function\s+handleSummary\s*\(/);
  assert.match(multiSource, /CI_SMOKE/);

  // Verify strict per-endpoint tagged thresholds
  assert.match(multiSource, /http_req_duration\{endpoint:catalog\}/);
  assert.match(multiSource, /http_req_duration\{endpoint:search\}/);
  assert.match(multiSource, /http_req_duration\{endpoint:checkout\}/);
  assert.match(multiSource, /http_req_duration\{endpoint:health\}/);
});
