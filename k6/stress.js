import {
  SUMMARY_TREND_STATS,
  buildMarkdownSummary,
  runUserJourney,
} from './lib/helpers.js';

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    step_stress: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 10 }, // Baseline step
        { duration: '20s', target: 25 }, // Elevated concurrency
        { duration: '20s', target: 50 }, // Near-saturation push
        { duration: '20s', target: 80 }, // Overload to expose saturation knee & DB pool exhaustion
        { duration: '15s', target: 0 },  // Recovery cool-down
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<500', 'p(99)<1000'],
    minishop_checkout_latency_ms: ['p(95)<600'],
  },
};

export default function () {
  runUserJourney({ thinkTimeSec: 0.1 });
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'stress'),
  };
}
