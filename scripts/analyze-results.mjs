function round2(value) {
  return Number(value.toFixed(2));
}

/**
 * Compute linear-interpolated percentile (R-7 method, matching Grafana k6)
 * on an already-sorted ascending numeric array.
 */
export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    return 0;
  }
  if (typeof p !== 'number' || Number.isNaN(p) || p < 0 || p > 100) {
    throw new RangeError(`Percentile must be between 0 and 100, received: ${p}`);
  }
  if (sortedValues.length === 1) {
    return sortedValues[0];
  }

  const rank = (p / 100) * (sortedValues.length - 1);
  const lowerIdx = Math.floor(rank);
  const upperIdx = Math.ceil(rank);

  if (lowerIdx === upperIdx) {
    return sortedValues[lowerIdx];
  }

  const weight = rank - lowerIdx;
  return sortedValues[lowerIdx] + weight * (sortedValues[upperIdx] - sortedValues[lowerIdx]);
}

/**
 * Summarize latency samples (in milliseconds) into distribution statistics.
 */
export function summarizeLatencies(samplesMs) {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    return {
      count: 0,
      min: 0,
      avg: 0,
      p50: 0,
      p90: 0,
      p95: 0,
      p99: 0,
      max: 0,
    };
  }

  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);

  return {
    count: sorted.length,
    min: round2(sorted[0]),
    avg: round2(sum / sorted.length),
    p50: round2(percentile(sorted, 50)),
    p90: round2(percentile(sorted, 90)),
    p95: round2(percentile(sorted, 95)),
    p99: round2(percentile(sorted, 99)),
    max: round2(sorted[sorted.length - 1]),
  };
}

/**
 * Evaluate a performance summary against explicit SLO thresholds.
 *
 * Supported slo properties:
 * - maxP95Ms
 * - maxP99Ms
 * - maxAvgMs
 * - maxErrorRate (0..1)
 * - minRps
 */
export function evaluateSloGates(summary, slo = {}) {
  const violations = [];

  if (typeof slo.maxP95Ms === 'number' && summary.p95 > slo.maxP95Ms) {
    violations.push({
      metric: 'p95',
      actual: summary.p95,
      threshold: slo.maxP95Ms,
      message: `p95 latency ${summary.p95}ms exceeded SLO limit ${slo.maxP95Ms}ms`,
    });
  }

  if (typeof slo.maxP99Ms === 'number' && summary.p99 > slo.maxP99Ms) {
    violations.push({
      metric: 'p99',
      actual: summary.p99,
      threshold: slo.maxP99Ms,
      message: `p99 latency ${summary.p99}ms exceeded SLO limit ${slo.maxP99Ms}ms`,
    });
  }

  if (typeof slo.maxAvgMs === 'number' && summary.avg > slo.maxAvgMs) {
    violations.push({
      metric: 'avg',
      actual: summary.avg,
      threshold: slo.maxAvgMs,
      message: `avg latency ${summary.avg}ms exceeded SLO limit ${slo.maxAvgMs}ms`,
    });
  }

  if (
    typeof slo.maxErrorRate === 'number' &&
    typeof summary.errorRate === 'number' &&
    summary.errorRate > slo.maxErrorRate
  ) {
    violations.push({
      metric: 'errorRate',
      actual: summary.errorRate,
      threshold: slo.maxErrorRate,
      message: `errorRate ${(summary.errorRate * 100).toFixed(2)}% exceeded SLO limit ${(slo.maxErrorRate * 100).toFixed(2)}%`,
    });
  }

  if (typeof slo.minRps === 'number' && typeof summary.rps === 'number' && summary.rps < slo.minRps) {
    violations.push({
      metric: 'rps',
      actual: summary.rps,
      threshold: slo.minRps,
      message: `throughput ${summary.rps} req/s dropped below SLO minimum ${slo.minRps} req/s`,
    });
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}
