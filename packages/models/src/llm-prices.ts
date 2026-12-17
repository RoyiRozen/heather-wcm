/**
 * OpenAI list prices, USD per 1M tokens, Standard tier, short context (≤272K).
 *
 * Read from https://developers.openai.com/api/docs/pricing on 2026-09-29.
 * Estimates only: the invoice is the truth. Notes from that page:
 * - gpt-5.6-sol's price is promotional "at least through November 21, 2026".
 * - gpt-5.6-* also bill "cache writes" at their own rate. The usage payload
 *   does not break those out today, so written-to-cache input is priced as
 *   plain input (a slight under-estimate on turns that write the cache).
 * - Batch and flex are half of Standard; nothing in the product uses them yet.
 *
 * Anthropic list prices (claude-*), USD per 1M tokens, from Anthropic's model
 * table as of 2026-11-03. Text tasks on Anthropic send no cache_control, so there
 * are no cache writes to price.
 *
 * A model that is not listed gets a null cost, and the report says so rather
 * than guessing.
 */

export interface TextModelPrice {
  input: number;
  cachedInput: number;
  output: number;
}

export interface RealtimeModelPrice {
  text: TextModelPrice;
  audio: TextModelPrice;
}

export const LLM_PRICES_AS_OF = '2026-09-29';

const TEXT_PRICES: Record<string, TextModelPrice> = {
  'gpt-6-sol': { input: 2.0, cachedInput: 0.2, output: 10.0 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-5.6-sol': { input: 4.0, cachedInput: 0.4, output: 20.0 },
  'gpt-5.6-terra': { input: 2.0, cachedInput: 0.2, output: 12.0 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2 },
  'gpt-5.5': { input: 5.0, cachedInput: 0.5, output: 30.0 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.2': { input: 1.75, cachedInput: 0.175, output: 14.0 },
  'gpt-4.1-mini': { input: 0.4, cachedInput: 0.1, output: 1.6 },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  // Transcription and TTS bill per token too (text in, audio out for TTS).
  'gpt-4o-transcribe': { input: 2.5, cachedInput: 2.5, output: 10.0 },
  'gpt-4o-mini-transcribe': { input: 1.25, cachedInput: 1.25, output: 5.0 },
  // Anthropic (TEXT_LLM_PROVIDER=anthropic).
  'claude-opus-5-5': { input: 4.0, cachedInput: 0.2, output: 20.0 },
  'claude-sonnet-5-5': { input: 2.0, cachedInput: 0.1, output: 10.0 },
  'claude-fable-5-2': { input: 8.0, cachedInput: 0.2, output: 40.0 },
  // Prompts up to 100K tokens ($0.50 / $2.50 beyond). No cache-read price is
  // published in that table, so cached input is priced as plain input (an over-estimate).
  'claude-haiku-5-5': { input: 0.1, cachedInput: 0.1, output: 0.5 },
};

const REALTIME_PRICES: Record<string, RealtimeModelPrice> = {
  'gpt-realtime-2': {
    text: { input: 4.0, cachedInput: 0.4, output: 24.0 },
    audio: { input: 32.0, cachedInput: 0.4, output: 64.0 },
  },
  'gpt-realtime-2.1': {
    text: { input: 4.0, cachedInput: 0.4, output: 24.0 },
    audio: { input: 32.0, cachedInput: 0.4, output: 64.0 },
  },
  'gpt-realtime-mini': {
    text: { input: 0.6, cachedInput: 0.06, output: 2.4 },
    audio: { input: 10.0, cachedInput: 0.3, output: 20.0 },
  },
  'gpt-realtime': {
    text: { input: 4.0, cachedInput: 0.4, output: 16.0 },
    audio: { input: 32.0, cachedInput: 0.4, output: 64.0 },
  },
};

/**
 * Exact id, or a dated snapshot of it (`gpt-5.6-sol-2026-07-01`). Nothing
 * looser: `gpt-5.5-pro` must not price as `gpt-5.5`.
 */
function lookup<T>(table: Record<string, T>, model: string): T | null {
  const id = model.trim().toLowerCase();
  const undated = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return table[id] ?? table[undated] ?? null;
}

export function getTextModelPrice(model: string): TextModelPrice | null {
  return lookup(TEXT_PRICES, model);
}

export function getRealtimeModelPrice(model: string): RealtimeModelPrice | null {
  return lookup(REALTIME_PRICES, model);
}

export interface TokenCounts {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Realtime only: the audio share of each count above. */
  inputAudioTokens?: number;
  cachedAudioTokens?: number;
  outputAudioTokens?: number;
}

const PER_TOKEN = 1 / 1_000_000;

function nonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Estimated USD for one call. Reasoning tokens are already inside
 * `outputTokens` (they bill as output), so they are not added again.
 */
export function estimateLlmCostUsd(model: string, counts: TokenCounts): number | null {
  const input = nonNegative(counts.inputTokens);
  const cached = Math.min(nonNegative(counts.cachedInputTokens), input);
  const output = nonNegative(counts.outputTokens);

  const realtime = getRealtimeModelPrice(model);
  if (realtime) {
    const inputAudio = Math.min(nonNegative(counts.inputAudioTokens), input);
    const cachedAudio = Math.min(nonNegative(counts.cachedAudioTokens), inputAudio, cached);
    const cachedText = cached - cachedAudio;
    const inputText = input - inputAudio;
    const outputAudio = Math.min(nonNegative(counts.outputAudioTokens), output);
    const outputText = output - outputAudio;
    const usd =
      Math.max(0, inputText - cachedText) * realtime.text.input +
      cachedText * realtime.text.cachedInput +
      Math.max(0, inputAudio - cachedAudio) * realtime.audio.input +
      cachedAudio * realtime.audio.cachedInput +
      outputText * realtime.text.output +
      outputAudio * realtime.audio.output;
    return usd * PER_TOKEN;
  }

  const text = getTextModelPrice(model);
  if (!text) return null;
  const usd = (input - cached) * text.input + cached * text.cachedInput + output * text.output;
  return usd * PER_TOKEN;
}
