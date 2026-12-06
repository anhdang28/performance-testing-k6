import { check, sleep } from 'k6';
import http from 'k6/http';
import {
  BASE_URL,
  SUMMARY_TREND_STATS,
  authenticatePool,
  buildMarkdownSummary,
  cleanupPerfRun,
  runBrowseStep,
  runCheckoutStep,
  runSearchStep,
} from './lib/helpers.js';

const IS_CI_SMOKE = __ENV.CI_SMOKE === '1';

/**
 * Production-grade Multi-Scenario k6 script combining 3 concurrent traffic profiles:
 * 1) browse_catalog (ramping-vus, ~70% traffic mix): catalog + search browsing
 * 2) checkout_flow (constant-arrival-rate, ~25% open-workload traffic): authenticated
 *    checkout tagged with X-Perf-Run-Id using tokens minted once in setup()
 * 3) health_canary (constant-vus, 1 VU): continuous /health probe under concurrent load
 *
 * Set CI_SMOKE=1 for a fast ~5s execution in GitHub Actions CI.
 */
export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    browse_catalog: {
      executor: 'ramping-vus',
      exec: 'browseScenario',
      startVUs: 0,
      stages: IS_CI_SMOKE
        ? [
            { duration: '2s', target: 3 },
            { duration: '3s', target: 3 },
          ]
        : [
            { duration: '15s', target: 14 },
            { duration: '45s', target: 14 },
            { duration: '10s', target: 0 },
          ],
      gracefulRampDown: IS_CI_SMOKE ? '1s' : '5s',
    },
    checkout_flow: {
      executor: 'constant-arrival-rate',
      exec: 'checkoutScenario',
      rate: IS_CI_SMOKE ? 4 : 8,
      timeUnit: '1s',
      duration: IS_CI_SMOKE ? '5s' : '70s',
      preAllocatedVUs: IS_CI_SMOKE ? 4 : 8,
      maxVUs: IS_CI_SMOKE ? 10 : 25,
    },
    health_canary: {
      executor: 'constant-vus',
      exec: 'healthCanaryScenario',
      vus: 1,
      duration: IS_CI_SMOKE ? '5s' : '70s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{endpoint:catalog}': ['p(95)<120'],
    'http_req_duration{endpoint:search}': ['p(95)<150'],
    'http_req_duration{endpoint:checkout}': ['p(95)<200', 'p(99)<350'],
    'http_req_duration{endpoint:health}': ['p(95)<50'],
    minishop_business_error_rate: ['rate<0.01'],
  },
};

export function setup() {
  const pool = authenticatePool();
  if (!pool.tokens.length) {
    throw new Error('Failed to authenticate synthetic buyer pool in setup()');
  }
  return pool;
}

export function browseScenario() {
  runBrowseStep();
  runSearchStep();
  sleep(IS_CI_SMOKE ? 0.1 : 0.4);
}

export function checkoutScenario(data) {
  const tokens = data?.tokens || [];
  const auth = tokens.length > 0 ? tokens[(__VU + __ITER) % tokens.length] : null;
  runCheckoutStep({
    token: auth?.accessToken || null,
    runId: data?.runId,
  });
}

export function healthCanaryScenario() {
  const res = http.get(`${BASE_URL}/health`, {
    tags: { endpoint: 'health' },
  });

  check(res, {
    'health canary status is 200': (r) => r.status === 200,
    'health canary payload ok': (r) => {
      try {
        return r.json()?.status === 'ok';
      } catch {
        return false;
      }
    },
  });

  sleep(1);
}

export default function () {
  browseScenario();
}

export function teardown(data) {
  if (data?.runId) {
    cleanupPerfRun(data.runId);
  }
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'multi-scenario'),
  };
}
