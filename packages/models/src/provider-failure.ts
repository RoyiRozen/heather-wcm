/**
 * Provider failure signals (Nov 17, 2026, architecture review: "a page when a
 * sweep or cron stops"; OpenAI ran out of credits twice in November and it was
 * only noticed by reading logs after calls and texts had already failed).
 *
 * The models package cannot reach storage, so this is a listener registry, the
 * same shape as registerLlmUsageSink: apps/api registers a listener at startup
 * (lib/ops-watchdog.ts) that records the signal for the watchdog to alert on.
 * Listeners never throw into the caller.
 */

export type ProviderFailureKind = 'openai_quota_exhausted' | 'anthropic_credits_exhausted';

export type ProviderFailureListener = (kind: ProviderFailureKind, context: { feature?: string; model?: string }) => void;

const listeners = new Set<ProviderFailureListener>();

export function registerProviderFailureListener(listener: ProviderFailureListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Is this OpenAI error "out of credits / quota" (as opposed to an ordinary
 * rate limit, which retries fine)? OpenAI answers 429 for both; only the
 * quota one carries code `insufficient_quota` or says so in its message.
 */
export function classifyOpenAIFailure(error: unknown): ProviderFailureKind | null {
  if (!error || typeof error !== 'object') return null;
  const e = error as { status?: unknown; code?: unknown; message?: unknown; error?: { code?: unknown } };
  const code = typeof e.code === 'string' ? e.code : typeof e.error?.code === 'string' ? e.error.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (code === 'insufficient_quota') return 'openai_quota_exhausted';
  if (/no credits remaining|credit_balance_exhausted|insufficient_quota|exceeded your current quota/i.test(message)) {
    return 'openai_quota_exhausted';
  }
  return null;
}

/**
 * Is this Anthropic error "credit balance too low"? Anthropic answers 400
 * invalid_request_error for it (not 429), so only the message tells it apart
 * from an ordinary bad request.
 */
export function classifyAnthropicFailure(error: unknown): ProviderFailureKind | null {
  if (!error || typeof error !== 'object') return null;
  const e = error as { status?: unknown; message?: unknown; apiMessage?: unknown };
  const message = [e.apiMessage, e.message].filter((m): m is string => typeof m === 'string').join(' ');
  if ((e.status === 400 || e.status === 402) && /credit balance is too low|insufficient credits/i.test(message)) {
    return 'anthropic_credits_exhausted';
  }
  return null;
}

/** Tell every listener; never throws. */
export function notifyProviderFailure(error: unknown, context: { feature?: string; model?: string } = {}): void {
  const kind = classifyOpenAIFailure(error) ?? classifyAnthropicFailure(error);
  if (!kind) return;
  for (const listener of listeners) {
    try {
      listener(kind, context);
    } catch {
      // A listener must never break the caller.
    }
  }
}
