import {
  SUMMARY_TREND_STATS,
  buildMarkdownSummary,
  runUserJourney,
} from './lib/helpers.js';

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    flash_sale_spike: {
      executor: 'ramping-vus',
      startVUs: 5,
      stages: [
        { duration: '10s', target: 5 },  // Normal baseline
        { duration: '5s', target: 50 },  // Sudden Flash Sale 10x surge
        { duration: '20s', target: 50 }, // Sustained spike window
        { duration: '5s', target: 5 },   // Traffic drop
        { duration: '20s', target: 5 },  // Post-spike recovery verification
        { duration: '5s', target: 0 },   // Cool-down
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<400', 'p(99)<800'],
  },
};

export default function () {
  runUserJourney({ thinkTimeSec: 0.1 });
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'spike'),
  };
}
