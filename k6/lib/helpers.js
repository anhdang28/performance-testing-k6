import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';

export const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
export const PERF_RUN_ID = __ENV.PERF_RUN_ID || 'k6-local-run';

export const SUMMARY_TREND_STATS = ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'];

export const checkoutLatency = new Trend('minishop_checkout_latency_ms', true);
export const catalogLatency = new Trend('minishop_catalog_latency_ms', true);
export const businessErrorRate = new Rate('minishop_business_error_rate');
export const poolExhaustedErrors = new Counter('minishop_pool_exhausted_errors');

// SharedArray allocates the parsed JSON once in memory and shares it read-only
// across all Virtual Users (VUs), preventing per-VU RAM duplication at high load.
export const USERS = new SharedArray('minishop_users', () =>
  JSON.parse(open('../data/users.json')),
);

export const SKUS = new SharedArray('minishop_skus', () =>
  JSON.parse(open('../data/skus.json')),
);

function safeJson(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

/**
 * Authenticate a single synthetic buyer via POST /api/auth/login.
 */
export function authenticateUser(user) {
  const payload = JSON.stringify({
    email: user.email,
    password: user.password,
  });

  const res = http.post(`${BASE_URL}/api/auth/login`, payload, {
    headers: { 'Content-Type': 'application/json' },
    tags: { endpoint: 'auth' },
  });

  const body = safeJson(res);
  check(res, {
    'auth login status is 200': (r) => r.status === 200,
    'auth login returns accessToken': () => Boolean(body && body.accessToken),
  });

  if (res.status !== 200 || !body?.accessToken) {
    return null;
  }

  return {
    buyerId: body.buyerId,
    email: user.email,
    accessToken: body.accessToken,
    expiresInSec: body.expiresInSec,
  };
}

/**
 * Authenticate the synthetic buyer pool once in k6 setup() to avoid
 * hammering /api/auth/login on every iteration during checkout tests.
 */
export function authenticatePool(limit = USERS.length) {
  const maxCount = Math.min(limit, USERS.length);
  const tokens = [];

  for (let i = 0; i < maxCount; i += 1) {
    const auth = authenticateUser(USERS[i]);
    if (auth) {
      tokens.push(auth);
    }
  }

  return {
    runId: PERF_RUN_ID,
    tokens,
  };
}

/**
 * Safely delete all synthetic orders tagged with a specific X-Perf-Run-Id
 * in k6 teardown() so staging/target state stays clean after load runs.
 */
export function cleanupPerfRun(runId = PERF_RUN_ID) {
  const res = http.post(
    `${BASE_URL}/qa/perf-cleanup`,
    JSON.stringify({ perfRunId: runId }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: { endpoint: 'cleanup' },
    },
  );

  const body = safeJson(res);
  check(res, {
    'perf cleanup status is 200': (r) => r.status === 200,
    'perf cleanup matches runId': () => Boolean(body && body.perfRunId === runId),
  });

  return body;
}

/**
 * Step 1: Browse product catalog (GET /api/products).
 */
export function runBrowseStep() {
  const catalogRes = http.get(`${BASE_URL}/api/products`, {
    tags: { endpoint: 'catalog' },
  });
  catalogLatency.add(catalogRes.timings.duration);

  const catalogBody = safeJson(catalogRes);
  check(catalogRes, {
    'catalog status is 200': (r) => r.status === 200,
    'catalog returns seeded items': () =>
      Boolean(catalogBody && Array.isArray(catalogBody.items) && catalogBody.items.length > 0),
  });

  return catalogRes;
}

/**
 * Step 2: Search products by keyword (GET /api/search?q=...).
 */
export function runSearchStep() {
  const item = SKUS[(__VU + __ITER) % SKUS.length];
  const term = item.searchTerm || 'ao';

  const searchRes = http.get(`${BASE_URL}/api/search?q=${encodeURIComponent(term)}`, {
    tags: { endpoint: 'search' },
  });
  check(searchRes, {
    'search status is 200': (r) => r.status === 200,
  });

  return searchRes;
}

/**
 * Step 3: Submit a synthetic order (POST /api/orders) tagged with X-Perf-Run-Id
 * and optional Bearer access token.
 */
export function runCheckoutStep({ token = null, runId = PERF_RUN_ID } = {}) {
  const item = SKUS[(__VU + __ITER) % SKUS.length];
  const quantity = ((__VU + __ITER) % 3) + 1;
  const orderPayload = JSON.stringify({ sku: item.sku, quantity });

  const headers = {
    'Content-Type': 'application/json',
    'X-Perf-Run-Id': runId,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const orderRes = http.post(`${BASE_URL}/api/orders`, orderPayload, {
    headers,
    tags: { endpoint: 'checkout' },
  });
  checkoutLatency.add(orderRes.timings.duration);

  if (orderRes.status === 503) {
    poolExhaustedErrors.add(1);
  }

  const orderBody = safeJson(orderRes);
  const orderOk = orderRes.status === 201 && Boolean(orderBody && orderBody.orderId);
  businessErrorRate.add(!orderOk);

  check(orderRes, {
    'order status is 201': (r) => r.status === 201,
    'order returns orderId': () => Boolean(orderBody && orderBody.orderId),
  });

  return orderRes;
}

/**
 * Execute one realistic MiniShop buyer journey:
 * 1) Browse catalog (GET /api/products)
 * 2) Search keyword (GET /api/search?q=...)
 * 3) Submit order (POST /api/orders)
 */
export function runUserJourney({ thinkTimeSec = 0.2, token = null, runId = PERF_RUN_ID } = {}) {
  runBrowseStep();
  runSearchStep();
  runCheckoutStep({ token, runId });

  if (thinkTimeSec > 0) {
    sleep(thinkTimeSec);
  }
}

function fmt(value, suffix = '') {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return 'N/A';
  }
  return `${value.toFixed(2)}${suffix}`;
}

/**
 * Build a crisp Markdown summary table for k6 handleSummary().
 */
export function buildMarkdownSummary(data, testType = 'performance') {
  const metrics = data?.metrics || {};
  const duration = metrics.http_req_duration?.values || {};
  const failed = metrics.http_req_failed?.values || {};
  const reqs = metrics.http_reqs?.values || {};
  const checkout = metrics.minishop_checkout_latency_ms?.values || {};
  const poolErr = metrics.minishop_pool_exhausted_errors?.values || {};

  const failedPct = typeof failed.rate === 'number' ? `${(failed.rate * 100).toFixed(2)}%` : '0.00%';

  const lines = [
    '',
    `### MiniShop k6 Summary (${testType.toUpperCase()})`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Total HTTP Requests | ${reqs.count ?? 0} (${fmt(reqs.rate, ' req/s')}) |`,
    `| HTTP Failed Rate | ${failedPct} |`,
    `| HTTP Duration avg | ${fmt(duration.avg, ' ms')} |`,
    `| HTTP Duration p50 (med) | ${fmt(duration.med, ' ms')} |`,
    `| HTTP Duration p90 | ${fmt(duration['p(90)'], ' ms')} |`,
    `| HTTP Duration p95 | ${fmt(duration['p(95)'], ' ms')} |`,
    `| HTTP Duration p99 | ${fmt(duration['p(99)'], ' ms')} |`,
    `| HTTP Duration max | ${fmt(duration.max, ' ms')} |`,
    `| Checkout Latency p95 | ${fmt(checkout['p(95)'], ' ms')} |`,
    `| DB Pool Exhausted (503) | ${poolErr.count ?? 0} |`,
  ];

  const endpointTags = [
    ['catalog', 'Endpoint `catalog` p95'],
    ['search', 'Endpoint `search` p95'],
    ['checkout', 'Endpoint `checkout` p95 / p99'],
    ['health', 'Endpoint `health` p95'],
  ];

  for (const [tag, label] of endpointTags) {
    const tagged = metrics[`http_req_duration{endpoint:${tag}}`]?.values;
    if (!tagged) {
      continue;
    }
    if (tag === 'checkout') {
      lines.push(`| ${label} | ${fmt(tagged['p(95)'], ' ms')} / ${fmt(tagged['p(99)'], ' ms')} |`);
    } else {
      lines.push(`| ${label} | ${fmt(tagged['p(95)'], ' ms')} |`);
    }
  }

  lines.push('');
  return lines.join('\n');
}
