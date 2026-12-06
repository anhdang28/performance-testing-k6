import {
  SUMMARY_TREND_STATS,
  buildMarkdownSummary,
  runUserJourney,
} from './lib/helpers.js';

export const options = {
  vus: 2,
  duration: '5s',
  summaryTrendStats: SUMMARY_TREND_STATS,
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<150', 'p(99)<300'],
    minishop_business_error_rate: ['rate<0.01'],
  },
};

export default function () {
  runUserJourney({ thinkTimeSec: 0.2 });
}

export function handleSummary(data) {
  return {
    stdout: buildMarkdownSummary(data, 'smoke'),
  };
}
