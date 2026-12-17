import type { StructuredLogEntry } from '../../../../packages/common/src/logger';
import { createLogger, registerLogSink } from '../../../../packages/common/src/logger';
import { runtimeLogRepository } from '../../../../packages/storage/src/repositories/runtime-log-repository';
import type { NewRuntimeLog } from '../../../../packages/storage/src/schema';

const logger = createLogger('runtime-log-db-sink');

let initialized = false;
let flushTimer: NodeJS.Timeout | undefined;
let cleanupTimer: NodeJS.Timeout | undefined;
let sinkDisposer: (() => void) | undefined;
let cleanupRunning = false;
let sinkUnavailable = false;
let sinkUnavailableReason: string | null = null;

const queue: NewRuntimeLog[] = [];

function isEnabled(): boolean {
  return (
    process.env.DB_LOGS_ENABLED !== 'false' &&
    process.env.NODE_ENV !== 'test' &&
    !sinkUnavailable
  );
}

function retentionHours(): number {
  const parsed = Number.parseInt(process.env.DB_LOG_RETENTION_HOURS || '24', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24;
}

function flushIntervalMs(): number {
  const parsed = Number.parseInt(process.env.DB_LOG_FLUSH_MS || '2000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2000;
}

function batchSize(): number {
  const parsed = Number.parseInt(process.env.DB_LOG_BATCH_SIZE || '50', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
}

function maxQueueSize(): number {
  const parsed = Number.parseInt(process.env.DB_LOG_MAX_QUEUE || '5000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
}

/** Log contexts whose lines are never written to runtime_logs (see initRuntimeLogDbSink). */
export const RUNTIME_LOG_SELF_CONTEXTS: ReadonlySet<string> = new Set(['runtime-log-repository', 'runtime-log-db-sink']);

export function shouldQueueRuntimeLog(entry: Pick<StructuredLogEntry, 'context'>): boolean {
  return !RUNTIME_LOG_SELF_CONTEXTS.has(entry.context);
}

function mapEntry(entry: StructuredLogEntry): NewRuntimeLog {
  return {
    timestamp: new Date(entry.timestamp),
    level: entry.level,
    context: entry.context,
    message: entry.message,
    raw: entry.raw,
    channel: typeof entry.data?.channel === 'string' ? entry.data.channel : null,
    sessionId: typeof entry.data?.sessionId === 'string' ? entry.data.sessionId : null,
    callSid: typeof entry.data?.callSid === 'string' ? entry.data.callSid : null,
    callflowEvent:
      typeof entry.data?.callflowEvent === 'string' ? entry.data.callflowEvent : null,
    data: entry.data ?? null,
  };
}

async function flushQueue() {
  if (queue.length === 0) {
    return;
  }

  const batch = queue.splice(0, batchSize());
  await runtimeLogRepository.safeCreateMany(batch);
}

function markSinkUnavailable(error: unknown) {
  if (sinkUnavailable) {
    return;
  }
  sinkUnavailable = true;
  sinkUnavailableReason = error instanceof Error ? error.message : String(error);
  disposeRuntimeLogDbSink();
  logger.warn('Runtime DB log sink disabled', {
    reason: sinkUnavailableReason,
  });
}

async function cleanupExpiredLogs() {
  if (cleanupRunning) {
    return;
  }
  cleanupRunning = true;
  try {
    const cutoff = new Date(Date.now() - retentionHours() * 60 * 60 * 1000);
    const deleted = await runtimeLogRepository.deleteOlderThan(cutoff);
    if (deleted > 0) {
      logger.info('Runtime log retention cleanup completed', {
        deleted,
        retentionHours: retentionHours(),
      });
    }
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? (error as any).code : null;
    if (code === '42P01') {
      markSinkUnavailable(error);
      return;
    }
    logger.error('Runtime log retention cleanup failed', error as Error);
  } finally {
    cleanupRunning = false;
  }
}

export function initRuntimeLogDbSink() {
  if (initialized || !isEnabled()) {
    return;
  }
  initialized = true;

  sinkDisposer = registerLogSink((entry) => {
    // Never store the sink's own failure lines: when the database is down they
    // would be saved, fail again and grow each round until the process runs out
    // of memory (found Dec 10, 2026, WCM AWS package L, with a wrong DB certificate).
    if (!shouldQueueRuntimeLog(entry)) return;
    queue.push(mapEntry(entry));
    if (queue.length > maxQueueSize()) {
      queue.splice(0, queue.length - maxQueueSize());
    }
  });

  flushTimer = setInterval(() => {
    void flushQueue();
  }, flushIntervalMs());
  flushTimer.unref?.();

  cleanupTimer = setInterval(() => {
    void cleanupExpiredLogs();
  }, 60 * 60 * 1000);
  cleanupTimer.unref?.();

  void cleanupExpiredLogs();

  logger.info('Runtime DB log sink initialized', {
    flushMs: flushIntervalMs(),
    retentionHours: retentionHours(),
    batchSize: batchSize(),
    maxQueueSize: maxQueueSize(),
  });
}

export async function flushRuntimeLogDbSinkNow() {
  while (queue.length > 0) {
    await flushQueue();
  }
}

export function disposeRuntimeLogDbSink() {
  sinkDisposer?.();
  sinkDisposer = undefined;
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = undefined;
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = undefined;
  }
  initialized = false;
}

export async function runRuntimeLogRetentionCleanupNow() {
  await cleanupExpiredLogs();
}
