/**
 * TypeSafe "System One" client (Jev).
 *
 * Jev does not generate text. It reads a `state` and answers typed questions
 * (`noul` yes/no, `choice` pick-one, `score` ladder) with probabilities. This
 * is a hand-written fetch client (Node 20 built-in fetch), in `common` so the
 * CommonJS backend and the ESM eval tooling can both import it.
 *
 * Privacy: the `state` is patient text. It is never logged here and never
 * copied into a thrown error.
 */

export type SystemOneQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  | { type: 'score'; instructions: string; criteria: string[] };

export type SystemOneAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | {
      type: 'score';
      score: number;
      legend: Record<string, string>;
      probabilities: Record<string, number>;
      confidence: number;
    };

export interface SystemOneResponse {
  model: string;
  answers: Record<string, SystemOneAnswer>;
  usage: { input_tokens: number; output_tokens: number };
  latencyMs: number;
}

export interface SystemOneEvaluateInput {
  state: string | object;
  questions: Record<string, SystemOneQuestion>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SystemOneClient {
  evaluate(input: SystemOneEvaluateInput): Promise<SystemOneResponse>;
}

export const TYPESAFE_DEFAULT_BASE_URL = 'https://api.typesafe.ai/v1';
export const TYPESAFE_DEFAULT_TIMEOUT_MS = 1500;
/** $ per million input tokens; output is free (docs.typesafe.ai, 2026-09-19). */
export const TYPESAFE_INPUT_USD_PER_MILLION_TOKENS = 0.042;

const RETRYABLE_STATUSES = new Set([429, 529]);
const MAX_RETRY_DELAY_MS = 2000;
const DEFAULT_RETRY_DELAY_MS = 250;

export class SystemOneHttpError extends Error {
  readonly status: number;
  readonly field?: string;
  constructor(status: number, message: string, field?: string) {
    super(message);
    this.name = 'SystemOneHttpError';
    this.status = status;
    this.field = field;
  }
}

export class SystemOneTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`System One request timed out after ${timeoutMs}ms`);
    this.name = 'SystemOneTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class SystemOneShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SystemOneShapeError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function assertProbabilityMap(key: string, value: unknown): Record<string, number> {
  if (!isRecord(value)) {
    throw new SystemOneShapeError(`Answer "${key}" is missing a probabilities object`);
  }
  for (const [option, probability] of Object.entries(value)) {
    if (typeof probability !== 'number' || !Number.isFinite(probability)) {
      throw new SystemOneShapeError(`Answer "${key}" has a non-finite probability for "${option}"`);
    }
  }
  return value as Record<string, number>;
}

/**
 * Validate that every requested key came back with the matching type and sane
 * numbers. Exported so the fake client and tests share one definition of
 * "well-formed".
 */
export function validateSystemOneAnswers(
  questions: Record<string, SystemOneQuestion>,
  rawAnswers: unknown
): Record<string, SystemOneAnswer> {
  if (!isRecord(rawAnswers)) {
    throw new SystemOneShapeError('Response is missing the answers object');
  }
  const answers: Record<string, SystemOneAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    const answer = rawAnswers[key];
    if (!isRecord(answer)) {
      throw new SystemOneShapeError(`Response is missing an answer for "${key}"`);
    }
    if (answer.type !== question.type) {
      throw new SystemOneShapeError(
        `Answer "${key}" has type "${String(answer.type)}", expected "${question.type}"`
      );
    }
    if (question.type === 'noul') {
      if (!isProbability(answer.noul)) {
        throw new SystemOneShapeError(`Answer "${key}" noul is not a number in [0,1]`);
      }
      answers[key] = { type: 'noul', noul: answer.noul };
      continue;
    }
    const probabilities = assertProbabilityMap(key, answer.probabilities);
    if (typeof answer.confidence !== 'number' || !Number.isFinite(answer.confidence)) {
      throw new SystemOneShapeError(`Answer "${key}" confidence is not a finite number`);
    }
    if (question.type === 'choice') {
      if (typeof answer.choice !== 'string' || !(answer.choice in question.criteria)) {
        throw new SystemOneShapeError(`Answer "${key}" chose an option that was not offered`);
      }
      answers[key] = {
        type: 'choice',
        choice: answer.choice,
        probabilities,
        confidence: answer.confidence,
      };
      continue;
    }
    if (typeof answer.score !== 'number' || !Number.isFinite(answer.score)) {
      throw new SystemOneShapeError(`Answer "${key}" score is not a finite number`);
    }
    answers[key] = {
      type: 'score',
      score: answer.score,
      legend: isRecord(answer.legend) ? (answer.legend as Record<string, string>) : {},
      probabilities,
      confidence: answer.confidence,
    };
  }
  return answers;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return DEFAULT_RETRY_DELAY_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_DELAY_MS);
  }
  return DEFAULT_RETRY_DELAY_MS;
}

/** Pull the offending field name out of a 422 body without echoing any input value. */
function extractValidationField(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const candidates: unknown[] = [body.field, body.param];
  const error = body.error;
  if (isRecord(error)) candidates.push(error.field, error.param);
  const detail = body.detail;
  if (Array.isArray(detail) && isRecord(detail[0])) {
    const loc = detail[0].loc;
    if (Array.isArray(loc)) candidates.push(loc.join('.'));
    candidates.push(detail[0].field);
  }
  const found = candidates.find((value) => typeof value === 'string' && value.length > 0);
  return typeof found === 'string' ? found.slice(0, 120) : undefined;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createTypeSafeClient(options: {
  apiKey: string;
  /** Caller passes the pinned id (e.g. jev-1.13.0). */
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): SystemOneClient {
  const baseUrl = (options.baseUrl || TYPESAFE_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async evaluate(input: SystemOneEvaluateInput): Promise<SystemOneResponse> {
      const timeoutMs = input.timeoutMs ?? TYPESAFE_DEFAULT_TIMEOUT_MS;
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onCallerAbort = () => controller.abort();
      if (input.signal) {
        if (input.signal.aborted) controller.abort();
        else input.signal.addEventListener('abort', onCallerAbort, { once: true });
      }

      const body = JSON.stringify({
        state: input.state,
        model: options.model,
        questions: input.questions,
      });
      const startedAt = Date.now();

      try {
        for (let attempt = 0; ; attempt += 1) {
          const response = await fetchImpl(`${baseUrl}/systemone`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json',
            },
            body,
            signal: controller.signal,
          });

          if (RETRYABLE_STATUSES.has(response.status) && attempt === 0) {
            await sleep(parseRetryAfterMs(response.headers.get('retry-after')), controller.signal);
            continue;
          }

          if (!response.ok) {
            let field: string | undefined;
            if (response.status === 422) {
              field = extractValidationField(await response.json().catch(() => undefined));
            }
            throw new SystemOneHttpError(
              response.status,
              field
                ? `System One request rejected (422): invalid field "${field}"`
                : `System One request failed with status ${response.status}`,
              field
            );
          }

          const json: unknown = await response.json().catch(() => undefined);
          if (!isRecord(json)) {
            throw new SystemOneShapeError('Response body is not a JSON object');
          }
          if (typeof json.model !== 'string' || !json.model) {
            throw new SystemOneShapeError('Response is missing the model string');
          }
          const answers = validateSystemOneAnswers(input.questions, json.answers);
          const usage = isRecord(json.usage) ? json.usage : {};
          return {
            model: json.model,
            answers,
            usage: {
              input_tokens: Number.isFinite(usage.input_tokens) ? Number(usage.input_tokens) : 0,
              output_tokens: Number.isFinite(usage.output_tokens) ? Number(usage.output_tokens) : 0,
            },
            latencyMs: Date.now() - startedAt,
          };
        }
      } catch (error) {
        if (timedOut) throw new SystemOneTimeoutError(timeoutMs);
        if (error instanceof SystemOneHttpError || error instanceof SystemOneShapeError) throw error;
        // Network-layer errors can carry the request in `cause`; keep only the name.
        const name = error instanceof Error ? error.name : 'Error';
        throw new Error(`System One request failed (${name})`);
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

/**
 * Scripted client for tests, the sim, and `--dry-run` evals. The script's
 * answers go through the same shape validation as the real API's.
 */
export function createFakeSystemOneClient(
  script: (input: SystemOneEvaluateInput) => Record<string, SystemOneAnswer> | Promise<Record<string, SystemOneAnswer>>,
  options: { model?: string; latencyMs?: number } = {}
): SystemOneClient {
  return {
    async evaluate(input: SystemOneEvaluateInput): Promise<SystemOneResponse> {
      const answers = validateSystemOneAnswers(input.questions, await script(input));
      // Same rough ratio the docs use for English: ~4 characters per token.
      const characters = JSON.stringify(input.state).length + JSON.stringify(input.questions).length;
      return {
        model: options.model ?? 'fake-system-one',
        answers,
        usage: { input_tokens: Math.ceil(characters / 4), output_tokens: 0 },
        latencyMs: options.latencyMs ?? 0,
      };
    },
  };
}
