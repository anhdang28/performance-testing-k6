import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { createMiniShopPerfServer } from '../target-app/server.mjs';
import { evaluateSloGates, summarizeLatencies } from './analyze-results.mjs';

const SAMPLE_SKUS = ['SKU-001', 'SKU-002', 'SKU-003', 'SKU-004', 'SKU-005'];

function round2(value) {
  return Number(value.toFixed(2));
}

async function timedFetch(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    await response.text();
    const durationMs = performance.now() - startedAt;
    return {
      ok: response.status >= 200 && response.status < 400,
      status: response.status,
      durationMs,
    };
  } catch {
    const durationMs = performance.now() - startedAt;
    return {
      ok: false,
      status: 0,
      durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute concurrent mixed HTTP traffic against a running MiniShop instance
 * and compute exact latency percentiles, RPS, error rate, and server /metrics.
 */
export async function runLocalLoadTest({
  baseUrl,
  concurrency = 8,
  requestsPerWorker = 15,
  timeoutMs = 5000,
}) {
  if (!baseUrl) {
    throw new Error('runLocalLoadTest requires a baseUrl');
  }

  const samplesMs = [];
  const endpointSamples = {
    catalog: [],
    search: [],
    checkout: [],
  };
  const statusCounts = {};
  let errorCount = 0;

  const startedAt = performance.now();

  const workers = Array.from({ length: concurrency }, async (_, workerIndex) => {
    for (let step = 0; step < requestsPerWorker; step += 1) {
      const routeSlot = (workerIndex + step) % 3;
      let endpointName;
      let result;

      if (routeSlot === 0) {
        endpointName = 'catalog';
        result = await timedFetch(`${baseUrl}/api/products`, { method: 'GET' }, timeoutMs);
      } else if (routeSlot === 1) {
        endpointName = 'search';
        result = await timedFetch(`${baseUrl}/api/search?q=ao`, { method: 'GET' }, timeoutMs);
      } else {
        endpointName = 'checkout';
        const sku = SAMPLE_SKUS[(workerIndex + step) % SAMPLE_SKUS.length];
        result = await timedFetch(
          `${baseUrl}/api/orders`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sku, quantity: 1 }),
          },
          timeoutMs,
        );
      }

      samplesMs.push(result.durationMs);
      endpointSamples[endpointName].push(result.durationMs);

      const statusKey = String(result.status);
      statusCounts[statusKey] = (statusCounts[statusKey] || 0) + 1;
      if (!result.ok) {
        errorCount += 1;
      }
    }
  });

  await Promise.all(workers);

  const totalDurationMs = Math.max(performance.now() - startedAt, 1);
  const totalRequests = samplesMs.length;
  const errorRate = totalRequests > 0 ? Number((errorCount / totalRequests).toFixed(4)) : 0;
  const rps = round2((totalRequests / totalDurationMs) * 1000);

  let serverMetrics = null;
  try {
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    if (metricsRes.ok) {
      serverMetrics = await metricsRes.json();
    }
  } catch {
    serverMetrics = null;
  }

  return {
    baseUrl,
    concurrency,
    requestsPerWorker,
    totalRequests,
    errorCount,
    errorRate,
    totalDurationMs: round2(totalDurationMs),
    rps,
    statusCounts,
    latency: summarizeLatencies(samplesMs),
    byEndpoint: {
      catalog: summarizeLatencies(endpointSamples.catalog),
      search: summarizeLatencies(endpointSamples.search),
      checkout: summarizeLatencies(endpointSamples.checkout),
    },
    serverMetrics,
  };
}

async function runScenarioAgainstEphemeralServer({ label, bottleneckMode, maxDbConnections = 4, slo }) {
  const server = createMiniShopPerfServer({ bottleneckMode, maxDbConnections });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const result = await runLocalLoadTest({
      baseUrl,
      concurrency: 10,
      requestsPerWorker: 12,
    });

    const gate = evaluateSloGates(
      {
        ...result.latency,
        errorRate: result.errorRate,
        rps: result.rps,
      },
      slo,
    );

    return { label, bottleneckMode, result, gate };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function formatComparisonTable(rows) {
  const lines = [
    '',
    'MiniShop Local HTTP Load Runner — Bottleneck Comparison Report',
    '==============================================================',
    '| Scenario | Mode | Reqs | RPS | avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Error % | 503 Pool | SLO Gate |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |',
  ];

  for (const row of rows) {
    const { label, bottleneckMode, result, gate } = row;
    const poolCount = result.serverMetrics?.poolExhaustedCount ?? 0;
    const errPct = `${(result.errorRate * 100).toFixed(2)}%`;
    const status = gate.passed ? 'PASS' : `FAIL (${gate.violations.map((v) => v.metric).join(', ')})`;

    lines.push(
      `| ${label} | ${bottleneckMode} | ${result.totalRequests} | ${result.rps} | ${result.latency.avg} | ${result.latency.p50} | ${result.latency.p95} | ${result.latency.p99} | ${errPct} | ${poolCount} | ${status} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

const isDirectExecution =
  Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  const defaultSlo = {
    maxP95Ms: 40,
    maxP99Ms: 120,
    maxErrorRate: 0.01,
  };

  if (process.env.BASE_URL) {
    const result = await runLocalLoadTest({
      baseUrl: process.env.BASE_URL,
      concurrency: Number(process.env.CONCURRENCY || 8),
      requestsPerWorker: Number(process.env.REQUESTS_PER_WORKER || 15),
    });
    const gate = evaluateSloGates(
      { ...result.latency, errorRate: result.errorRate, rps: result.rps },
      defaultSlo,
    );
    console.log(
      formatComparisonTable([
        {
          label: 'External Target',
          bottleneckMode: result.serverMetrics?.mode || 'unknown',
          result,
          gate,
        },
      ]),
    );
  } else {
    const scenarios = [
      { label: 'Baseline', bottleneckMode: 'none', maxDbConnections: 4, slo: defaultSlo },
      { label: 'Slow DB', bottleneckMode: 'slow_db', maxDbConnections: 4, slo: defaultSlo },
      { label: 'Pool Exhaust', bottleneckMode: 'pool_exhaust', maxDbConnections: 2, slo: defaultSlo },
    ];

    const rows = [];
    for (const scenario of scenarios) {
      rows.push(await runScenarioAgainstEphemeralServer(scenario));
    }
    console.log(formatComparisonTable(rows));
  }
}
