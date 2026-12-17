/**
 * Regional defaults for demo latency (US East).
 * Override any value via env when a vendor does not support the default.
 */

export const DEFAULT_AWS_REGION = 'us-east-1';

/**
 * Global OpenAI API host + `/v1` prefix required by the Node SDK.
 * Use `https://us.api.openai.com/v1` only when your OpenAI project has US data residency enabled.
 */
export const DEFAULT_OPENAI_API_BASE_URL = 'https://api.openai.com/v1';

/**
 * Cartesia exposes a single global API host (no US-East-specific endpoint).
 * @see https://docs.cartesia.ai/use-the-api/api-conventions
 */
export const DEFAULT_CARTESIA_API_BASE_URL = 'https://api.cartesia.ai';

/** Railway US East (Virginia) region identifier. */
export const RAILWAY_US_EAST_REGION_ID = 'us-east4-eqdc4a';

function trimEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function normalizeHttpBaseUrl(raw: string): string {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, '');
}

/** Node OpenAI SDK expects baseURL to end with `/v1` (it appends paths like `/chat/completions`). */
function normalizeOpenAiSdkBaseUrl(raw: string): string {
  const base = normalizeHttpBaseUrl(raw);
  try {
    return `${new URL(base).origin}/v1`;
  } catch {
    return `${base}/v1`;
  }
}

export function getAwsRegion(): string {
  return (
    trimEnv(process.env.AWS_REGION) ||
    trimEnv(process.env.BEDROCK_REGION) ||
    DEFAULT_AWS_REGION
  );
}

export function getOpenAiApiBaseUrl(): string {
  return normalizeOpenAiSdkBaseUrl(
    trimEnv(process.env.OPENAI_API_BASE_URL) || DEFAULT_OPENAI_API_BASE_URL
  );
}

export function getOpenAiRealtimeWebSocketUrl(model: string): string {
  const host = new URL(getOpenAiApiBaseUrl()).host;
  return `wss://${host}/v1/realtime?model=${encodeURIComponent(model)}`;
}

/**
 * Which OpenAI project a call bills to (LLM cost plan, Phase 0.2).
 * `primary` = OPENAI_API_KEY. `backoffice` = OPENAI_API_KEY_BACKOFFICE when it
 * is set, else OPENAI_API_KEY, so nothing changes until the env var exists.
 */
export type OpenAiKeyRole = 'primary' | 'backoffice';

export function getOpenAiBackofficeApiKey(): string | undefined {
  return trimEnv(process.env.OPENAI_API_KEY_BACKOFFICE);
}

export function getOpenAiSdkOptions(
  apiKey: string,
  keyRole: OpenAiKeyRole = 'primary'
): {
  apiKey: string;
  baseURL: string;
  project: null;
  organization: null;
} {
  const backofficeKey = keyRole === 'backoffice' ? getOpenAiBackofficeApiKey() : undefined;
  return {
    apiKey: backofficeKey ?? apiKey,
    baseURL: getOpenAiApiBaseUrl(),
    // The OpenAI SDK silently injects OPENAI_PROJECT_ID / OPENAI_ORG_ID from the
    // environment as OpenAI-Project / OpenAI-Organization headers on EVERY
    // request. Those env vars exist for the voice-lab SIP webhook config, and
    // when they don't match the API key's own project the API rejects every
    // call with `401 No such project` — which took down discharge OCR autofill,
    // the escalation listener, post-call scoring, and RAG in production
    // (July 2026) while local dev (no env var) kept working. API keys are
    // already project-scoped; never send ambient scope headers from here.
    project: null,
    organization: null,
  };
}

export function getCartesiaApiBaseUrl(): string {
  return normalizeHttpBaseUrl(
    trimEnv(process.env.CARTESIA_API_BASE_URL) || DEFAULT_CARTESIA_API_BASE_URL
  );
}

export function getCartesiaTtsBytesUrl(): string {
  return `${getCartesiaApiBaseUrl()}/tts/bytes`;
}

/**
 * Sync OPENAI_BASE_URL for SDKs that read it implicitly (e.g. @openai/agents realtime).
 */
export function applyRegionalEnvironmentDefaults(): void {
  const openAiBase = getOpenAiApiBaseUrl();
  if (!trimEnv(process.env.OPENAI_BASE_URL)) {
    process.env.OPENAI_BASE_URL = openAiBase;
  }
  if (!trimEnv(process.env.AWS_REGION)) {
    process.env.AWS_REGION = getAwsRegion();
  }
  if (!trimEnv(process.env.BEDROCK_REGION)) {
    process.env.BEDROCK_REGION = getAwsRegion();
  }
}

export function getRegionalConfigSummary(): Record<string, string> {
  return {
    awsRegion: getAwsRegion(),
    openAiApiBaseUrl: getOpenAiApiBaseUrl(),
    cartesiaApiBaseUrl: getCartesiaApiBaseUrl(),
    cartesiaRegionalEndpoint: 'not available (global api.cartesia.ai only)',
    railwayTargetRegion: RAILWAY_US_EAST_REGION_ID,
  };
}
