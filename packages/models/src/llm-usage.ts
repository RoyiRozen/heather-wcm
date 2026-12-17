/**
 * One record per model call, counts and ids only (LLM cost plan, Phase 0.3).
 *
 * `recordLlmUsage` never throws and never awaits: it prices the call, then
 * hands the record to whatever sinks are registered. The API server registers
 * the `llm_usage_events` DB sink at boot (apps/api/src/lib/llm-usage-db-sink.ts);
 * scripts and tests register nothing, so recording there is a no-op.
 *
 * Never put text in a record: no prompt, no completion, no transcript.
 */

import { getLlmFeatureRole, type LlmFeature, type LlmRole } from './llm-features';
import { estimateLlmCostUsd } from './llm-prices';

export interface LlmUsageContext {
  sessionId?: string | null;
  transcriptId?: string | null;
  patientId?: string | null;
}

export interface LlmTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  inputAudioTokens?: number;
  cachedAudioTokens?: number;
  outputAudioTokens?: number;
}

export type LlmUsageStatus = 'ok' | 'error' | 'cancelled' | 'incomplete';

export interface LlmUsageInput extends LlmUsageContext {
  feature: LlmFeature;
  model: string;
  reasoningEffort?: string | null;
  usage?: LlmTokenUsage | null;
  finishReason?: string | null;
  /** True when the call returned no visible text and no tool call. */
  emptyOutput?: boolean;
  status?: LlmUsageStatus;
  latencyMs?: number | null;
  /** Set true when the call billed to OPENAI_API_KEY_BACKOFFICE. */
  backofficeKey?: boolean;
}

export interface LlmUsageRecord extends LlmTokenUsage {
  feature: LlmFeature;
  role: LlmRole;
  model: string;
  reasoningEffort: string | null;
  keyRole: 'primary' | 'backoffice';
  finishReason: string | null;
  emptyOutput: boolean;
  status: LlmUsageStatus;
  latencyMs: number | null;
  estimatedCostUsd: number | null;
  sessionId: string | null;
  transcriptId: string | null;
  patientId: string | null;
  createdAt: Date;
}

export type LlmUsageSink = (record: LlmUsageRecord) => void;

const sinks = new Set<LlmUsageSink>();

export function registerLlmUsageSink(sink: LlmUsageSink): () => void {
  sinks.add(sink);
  return () => {
    sinks.delete(sink);
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only real uuids reach the uuid columns; anything else would fail the batch insert. */
function uuidOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function shortOrNull(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.slice(0, max);
}

export function buildLlmUsageRecord(input: LlmUsageInput, now: Date = new Date()): LlmUsageRecord {
  const usage = input.usage;
  const tokens: LlmTokenUsage = {
    inputTokens: count(usage?.inputTokens),
    cachedInputTokens: count(usage?.cachedInputTokens),
    outputTokens: count(usage?.outputTokens),
    reasoningTokens: count(usage?.reasoningTokens),
    inputAudioTokens: count(usage?.inputAudioTokens),
    cachedAudioTokens: count(usage?.cachedAudioTokens),
    outputAudioTokens: count(usage?.outputAudioTokens),
  };
  return {
    ...tokens,
    feature: input.feature,
    role: getLlmFeatureRole(input.feature),
    model: shortOrNull(input.model, 80) ?? 'unknown',
    reasoningEffort: shortOrNull(input.reasoningEffort ?? null, 20),
    keyRole: input.backofficeKey ? 'backoffice' : 'primary',
    finishReason: shortOrNull(input.finishReason ?? null, 40),
    emptyOutput: input.emptyOutput === true,
    status: input.status ?? 'ok',
    latencyMs:
      typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs)
        ? Math.max(0, Math.round(input.latencyMs))
        : null,
    estimatedCostUsd: usage ? estimateLlmCostUsd(input.model, tokens) : null,
    sessionId: shortOrNull(input.sessionId ?? null, 120),
    transcriptId: uuidOrNull(input.transcriptId),
    patientId: uuidOrNull(input.patientId),
    createdAt: now,
  };
}

/** Fire-and-forget. Never throws, never blocks the model call it describes. */
export function recordLlmUsage(input: LlmUsageInput): void {
  if (sinks.size === 0) return;
  let record: LlmUsageRecord;
  try {
    record = buildLlmUsageRecord(input);
  } catch {
    return;
  }
  for (const sink of sinks) {
    try {
      sink(record);
    } catch {
      // A broken sink must never surface to the caller.
    }
  }
}

// ── Usage payload adapters ────────────────────────────────────────────────

type Loose = Record<string, unknown> | null | undefined;

function field(obj: Loose, ...keys: string[]): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (key in obj) return (obj as Record<string, unknown>)[key];
  }
  return undefined;
}

function asObject(value: unknown): Loose {
  if (Array.isArray(value)) return (value[0] as Loose) ?? null;
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** Chat Completions `usage` (prompt_tokens / completion_tokens + details). */
export function usageFromChatCompletion(usage: unknown): LlmTokenUsage | null {
  const u = asObject(usage);
  if (!u) return null;
  const promptDetails = asObject(field(u, 'prompt_tokens_details'));
  const completionDetails = asObject(field(u, 'completion_tokens_details'));
  return {
    inputTokens: count(field(u, 'prompt_tokens')),
    cachedInputTokens: count(field(promptDetails, 'cached_tokens')),
    outputTokens: count(field(u, 'completion_tokens')),
    reasoningTokens: count(field(completionDetails, 'reasoning_tokens')),
  };
}

/** Responses API `usage` (input_tokens / output_tokens + details). */
export function usageFromResponses(usage: unknown): LlmTokenUsage | null {
  const u = asObject(usage);
  if (!u) return null;
  const inputDetails = asObject(field(u, 'input_tokens_details'));
  const outputDetails = asObject(field(u, 'output_tokens_details'));
  return {
    inputTokens: count(field(u, 'input_tokens')),
    cachedInputTokens: count(field(inputDetails, 'cached_tokens')),
    outputTokens: count(field(u, 'output_tokens')),
    reasoningTokens: count(field(outputDetails, 'reasoning_tokens')),
  };
}

/**
 * Anthropic Messages `usage`. Its input_tokens leaves out cache reads and
 * writes; this record's inputTokens includes them (as OpenAI's does), with
 * cache reads also in cachedInputTokens. Thinking tokens are part of
 * output_tokens and are reported again as reasoningTokens.
 */
export function usageFromAnthropic(usage: unknown): LlmTokenUsage | null {
  const u = asObject(usage);
  if (!u) return null;
  const cacheRead = count(field(u, 'cache_read_input_tokens'));
  const cacheWrite = count(field(u, 'cache_creation_input_tokens'));
  const outputDetails = asObject(field(u, 'output_tokens_details'));
  return {
    inputTokens: count(field(u, 'input_tokens')) + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    outputTokens: count(field(u, 'output_tokens')),
    reasoningTokens: count(field(outputDetails, 'thinking_tokens')),
  };
}

/**
 * Realtime `response.done` usage. Tolerates both the raw event shape
 * (`input_token_details.cached_tokens_details.audio_tokens`) and the agents
 * SDK's flattened/camelCase details.
 */
export function usageFromRealtime(usage: unknown): LlmTokenUsage | null {
  const u = asObject(usage);
  if (!u) return null;
  const inputDetails = asObject(field(u, 'input_token_details', 'inputTokensDetails'));
  const outputDetails = asObject(field(u, 'output_token_details', 'outputTokensDetails'));
  const cachedDetails = asObject(field(inputDetails, 'cached_tokens_details', 'cachedTokensDetails'));
  return {
    inputTokens: count(field(u, 'input_tokens', 'inputTokens')),
    cachedInputTokens: count(field(inputDetails, 'cached_tokens', 'cachedTokens')),
    outputTokens: count(field(u, 'output_tokens', 'outputTokens')),
    reasoningTokens: count(field(outputDetails, 'reasoning_tokens', 'reasoningTokens')),
    inputAudioTokens: count(field(inputDetails, 'audio_tokens', 'audioTokens')),
    cachedAudioTokens: count(field(cachedDetails, 'audio_tokens', 'audioTokens')),
    outputAudioTokens: count(field(outputDetails, 'audio_tokens', 'audioTokens')),
  };
}

/**
 * For call sites that use the SDK directly instead of OpenAIClient: record a
 * Chat Completions response. Never throws.
 */
export function recordChatCompletionUsage(params: {
  feature: LlmFeature;
  model: string;
  response: unknown;
  startedAt?: number;
  reasoningEffort?: string | null;
  backofficeKey?: boolean;
  context?: LlmUsageContext;
}): void {
  try {
    const response = params.response as {
      usage?: unknown;
      choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown; tool_calls?: unknown[] } }>;
    } | null;
    const choice = response?.choices?.[0];
    recordLlmUsage({
      feature: params.feature,
      model: params.model,
      reasoningEffort: params.reasoningEffort ?? null,
      usage: usageFromChatCompletion(response?.usage),
      finishReason: choice?.finish_reason ?? null,
      emptyOutput: !choice?.message?.content && !choice?.message?.tool_calls?.length,
      latencyMs: params.startedAt ? Date.now() - params.startedAt : null,
      backofficeKey: params.backofficeKey,
      ...params.context,
    });
  } catch {
    // Recording must never affect the call it describes.
  }
}

/** Realtime `response.done` status → usage status. */
export function realtimeUsageStatus(status: unknown): LlmUsageStatus {
  if (status === 'cancelled') return 'cancelled';
  if (status === 'incomplete') return 'incomplete';
  if (status === 'failed') return 'error';
  return 'ok';
}
