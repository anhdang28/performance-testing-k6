import { check } from 'k6';
import http from 'k6/http';
import {
  BASE_URL,
  SUMMARY_TREND_STATS,
  buildMarkdownSummary,
  runUserJourney,
} from './lib/helpers.js';

/**
 * Endurance / Soak Test using an open-workload arrival rate model
 * ("constant-arrival-rate") to prevent Coordinated Omission:
 * new iterations start at a fixed arrival rate regardless of backend slowdown.
 */
export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    endurance_soak: {
      executor: 'constant-arrival-rate',
      rate: 15,
      timeUnit: '1s',
      duration: __ENV.SOAK_DURATION || '5m',
      preAllocatedVUs: 10,
      maxVUs: 40,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<200', 'p(99)<400'],
    minishop_business_error_rate: ['rate<0.01'],
  },
};

export default function () {
  runUserJourney({ thinkTimeSec: 0 });

  // Periodically sample /metrics to observe memory stability & retained leak entries
  if (__ITER % 20 === 0) {
    const metricsRes = http.get(`${BASE_URL}/metrics`, {
      tags: { endpoint: 'metrics' },
    });
    check(metricsRes, {
      'metrics endpoint healthy': (r) => r.status === 200,
    });
  }
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'soak'),
  };
}
