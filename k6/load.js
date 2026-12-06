import {
  SUMMARY_TREND_STATS,
  buildMarkdownSummary,
  runUserJourney,
} from './lib/helpers.js';

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    steady_load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '15s', target: 10 }, // Warm-up ramp
        { duration: '45s', target: 10 }, // Steady production-like target
        { duration: '15s', target: 0 },  // Graceful cool-down
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<200', 'p(99)<400'],
    minishop_checkout_latency_ms: ['p(95)<250'],
    minishop_business_error_rate: ['rate<0.01'],
  },
};

export default function () {
  runUserJourney({ thinkTimeSec: 0.5 });
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'load'),
  };
}
