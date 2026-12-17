/**
 * Latency Metrics
 * Tracks and aggregates latency metrics with percentile calculations
 */

import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('metrics');

interface LatencyBucket {
  values: number[];
  maxSize: number;
}

export class LatencyMetrics {
  private buckets: Map<string, LatencyBucket> = new Map();
  private readonly maxBucketSize: number;
  private summaryInterval: NodeJS.Timeout | null = null;
  private sessionTags: Map<string, Record<string, string | number | boolean | undefined>> =
    new Map();

  constructor(maxBucketSize: number = 100) {
    this.maxBucketSize = maxBucketSize;
  }

  /**
   * Record a latency measurement
   */
  record(metric: string, valueMs: number) {
    if (!this.buckets.has(metric)) {
      this.buckets.set(metric, {
        values: [],
        maxSize: this.maxBucketSize,
      });
    }

    const bucket = this.buckets.get(metric)!;
    bucket.values.push(valueMs);

    // Keep only recent values (rolling window)
    if (bucket.values.length > bucket.maxSize) {
      bucket.values.shift();
    }
  }

  /**
   * Get percentile value for a metric
   */
  getPercentile(metric: string, percentile: number): number | null {
    const bucket = this.buckets.get(metric);
    if (!bucket || bucket.values.length === 0) return null;

    const sorted = [...bucket.values].sort((a, b) => a - b);
    const index = Math.ceil((percentile / 100) * sorted.length) - 1;
    return sorted[Math.max(0, index)];
  }

  /**
   * Get average value for a metric
   */
  getAverage(metric: string): number | null {
    const bucket = this.buckets.get(metric);
    if (!bucket || bucket.values.length === 0) return null;

    const sum = bucket.values.reduce((a, b) => a + b, 0);
    return sum / bucket.values.length;
  }

  /**
   * Get min value for a metric
   */
  getMin(metric: string): number | null {
    const bucket = this.buckets.get(metric);
    if (!bucket || bucket.values.length === 0) return null;

    return Math.min(...bucket.values);
  }

  /**
   * Get max value for a metric
   */
  getMax(metric: string): number | null {
    const bucket = this.buckets.get(metric);
    if (!bucket || bucket.values.length === 0) return null;

    return Math.max(...bucket.values);
  }

  /**
   * Get count of measurements for a metric
   */
  getCount(metric: string): number {
    const bucket = this.buckets.get(metric);
    return bucket?.values.length || 0;
  }

  /**
   * Get all metrics summary
   */
  /**
   * Tag the next metric record with one or more session-level dimensions
   * (e.g. realtime_model, voice_provider). The values are stored on the
   * bucket so the JSON summary can reflect mixed-mode rollouts.
   */
  tagSession(sessionId: string, tags: Record<string, string | number | boolean | undefined>) {
    if (!this.sessionTags.has(sessionId)) {
      this.sessionTags.set(sessionId, {});
    }
    Object.assign(this.sessionTags.get(sessionId)!, tags);
  }

  getSessionTags(sessionId: string): Record<string, string | number | boolean | undefined> {
    return this.sessionTags.get(sessionId) || {};
  }

  clearSessionTags(sessionId: string) {
    this.sessionTags.delete(sessionId);
  }

  getSummary() {
    const metrics = [
      'mic_to_partial',
      'partial_to_final',
      'final_to_first_token',
      'first_token_to_audio',
      'time_to_first_audio',
      'time_to_first_preamble',
      'tool_parallelism_count',
      'barge_in_count',
      'barge_in_reaction',
      'total_turn',
    ];

    const summary: Record<string, any> = {};

    for (const metric of metrics) {
      const count = this.getCount(metric);
      if (count === 0) {
        summary[metric] = null;
        continue;
      }

      summary[metric] = {
        count,
        min: this.getMin(metric),
        max: this.getMax(metric),
        avg: this.getAverage(metric),
        p50: this.getPercentile(metric, 50),
        p90: this.getPercentile(metric, 90),
        p95: this.getPercentile(metric, 95),
        p99: this.getPercentile(metric, 99),
      };
    }

    return summary;
  }

  /**
   * Log summary to console
   */
  logSummary() {
    const summary = this.getSummary();

    // Skip logging if there are no metrics to report
    const hasData = Object.values(summary).some((v) => v !== null);
    if (!hasData) return summary;

    logger.info('📊 Latency Metrics Summary', summary);

    // Check if any metrics exceed targets
    // NOTE: mic_to_partial target is set for batch Whisper via OpenAI Realtime API.
    // A streaming STT provider would target ~250ms; batch Whisper realistically lands 4-10s.
    const targets = {
      mic_to_partial: 10000,
      final_to_first_token: 300,
      first_token_to_audio: 250,
      barge_in_reaction: 150,
    };

    for (const [metric, target] of Object.entries(targets)) {
      const p90 = this.getPercentile(metric, 90);
      if (p90 && p90 > target) {
        logger.warn(`⚠️  ${metric} p90 (${p90}ms) exceeds target (${target}ms)`);
      }
    }

    // Reset after logging so stale data doesn't repeat every cycle
    this.reset();

    return summary;
  }

  /**
   * Reset all metrics
   */
  reset() {
    this.buckets.clear();
  }

  /**
   * Start automatic summary logging
   */
  startAutoLogging(intervalMs: number = 60000) {
    if (this.summaryInterval) {
      clearInterval(this.summaryInterval);
    }

    this.summaryInterval = setInterval(() => {
      this.logSummary();
    }, intervalMs);

    logger.info('Auto-logging started', { intervalMs });
  }

  /**
   * Stop automatic summary logging
   */
  stopAutoLogging() {
    if (this.summaryInterval) {
      clearInterval(this.summaryInterval);
      this.summaryInterval = null;
      logger.info('Auto-logging stopped');
    }
  }

  /**
   * Get health status based on metrics
   */
  getHealthStatus(): {
    status: 'healthy' | 'degraded' | 'unhealthy';
    issues: string[];
  } {
    const issues: string[] = [];
    const targets = {
      mic_to_partial: 10000,
      final_to_first_token: 300,
      first_token_to_audio: 250,
      barge_in_reaction: 150,
    };

    let unhealthyCount = 0;
    let degradedCount = 0;

    for (const [metric, target] of Object.entries(targets)) {
      const p90 = this.getPercentile(metric, 90);
      if (p90) {
        if (p90 > target * 2) {
          issues.push(`${metric} p90 (${p90}ms) is critically high (target: ${target}ms)`);
          unhealthyCount++;
        } else if (p90 > target * 1.5) {
          issues.push(`${metric} p90 (${p90}ms) exceeds target (${target}ms)`);
          degradedCount++;
        }
      }
    }

    let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    if (unhealthyCount > 0) {
      status = 'unhealthy';
    } else if (degradedCount > 0) {
      status = 'degraded';
    }

    return { status, issues };
  }
}

// Global metrics instance
export const globalMetrics = new LatencyMetrics(100);

// Start auto-logging every 60 seconds
globalMetrics.startAutoLogging(60000);

// Graceful shutdown
process.on('SIGTERM', () => {
  globalMetrics.stopAutoLogging();
});

process.on('SIGINT', () => {
  globalMetrics.stopAutoLogging();
});
