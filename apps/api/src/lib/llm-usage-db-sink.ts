/**
 * Persists every recorded model call to llm_usage_events (LLM cost plan 0.3).
 *
 * Same shape as runtime-log-db-sink: recordLlmUsage() pushes onto an in-memory
 * queue synchronously; a timer flushes batches. Nothing here is awaited by a
 * model call, and a failed write drops that batch instead of retrying. If the
 * table is missing (migration 0115 not applied yet) the sink stands down.
 *
 * LLM_USAGE_DB_ENABLED=false turns it off.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import {
  registerLlmUsageSink,
  type LlmUsageRecord,
} from '../../../../packages/models/src/llm-usage';
import { llmUsageRepository } from '../../../../packages/storage/src/repositories/llm-usage-repository';
import type { NewLlmUsageEvent } from '../../../../packages/storage/src/schema';

const logger = createLogger('llm-usage-db-sink');

const FLUSH_MS = 2000;
const BATCH_SIZE = 100;
const MAX_QUEUE = 5000;

let initialized = false;
let standDown = false;
let flushTimer: NodeJS.Timeout | undefined;
let sinkDisposer: (() => void) | undefined;
let inFlight: Promise<void> | null = null;

const queue: NewLlmUsageEvent[] = [];

function isEnabled(): boolean {
  return process.env.LLM_USAGE_DB_ENABLED !== 'false' && process.env.NODE_ENV !== 'test' && !standDown;
}

export function mapLlmUsageRecord(record: LlmUsageRecord): NewLlmUsageEvent {
  return {
    createdAt: record.createdAt,
    feature: record.feature,
    role: record.role,
    model: record.model,
    reasoningEffort: record.reasoningEffort,
    keyRole: record.keyRole,
    status: record.status,
    inputTokens: record.inputTokens,
    cachedInputTokens: record.cachedInputTokens,
    outputTokens: record.outputTokens,
    reasoningTokens: record.reasoningTokens,
    inputAudioTokens: record.inputAudioTokens ?? 0,
    cachedAudioTokens: record.cachedAudioTokens ?? 0,
    outputAudioTokens: record.outputAudioTokens ?? 0,
    finishReason: record.finishReason,
    emptyOutput: record.emptyOutput,
    latencyMs: record.latencyMs,
    estimatedCostUsd:
      record.estimatedCostUsd === null ? null : record.estimatedCostUsd.toFixed(6),
    sessionId: record.sessionId,
    transcriptId: record.transcriptId,
    patientId: record.patientId,
  };
}

function flushOnce(): Promise<void> {
  if (inFlight) return inFlight;
  if (queue.length === 0) return Promise.resolve();
  inFlight = writeBatch().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function writeBatch(): Promise<void> {
  const batch = queue.splice(0, BATCH_SIZE);
  const error = await llmUsageRepository.safeCreateMany(batch);
  const code =
    error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : null;
  if (code === '42P01') {
    standDown = true;
    disposeLlmUsageDbSink();
    queue.length = 0;
    logger.warn('LLM usage sink disabled: llm_usage_events table missing (apply migration 0115)');
  }
}

export function initLlmUsageDbSink(): void {
  if (initialized || !isEnabled()) return;
  initialized = true;

  sinkDisposer = registerLlmUsageSink((record) => {
    queue.push(mapLlmUsageRecord(record));
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  });

  flushTimer = setInterval(() => {
    void flushOnce();
  }, FLUSH_MS);
  flushTimer.unref?.();

  logger.info('LLM usage DB sink initialized', { flushMs: FLUSH_MS, batchSize: BATCH_SIZE });
}

export async function flushLlmUsageDbSinkNow(): Promise<void> {
  while (queue.length > 0 && !standDown) {
    await flushOnce();
  }
}

export function disposeLlmUsageDbSink(): void {
  sinkDisposer?.();
  sinkDisposer = undefined;
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = undefined;
  }
  initialized = false;
}
