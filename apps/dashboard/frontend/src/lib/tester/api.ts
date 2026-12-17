/**
 * Tester workflow (/try): the API client. Public endpoints, no dashboard login;
 * after sign-up every request carries the tester's own session token, kept in
 * this browser so a reload or a return visit resumes the same session.
 */
import type { CallThinkingView } from '../../api/call-thinking';
import { getPrimaryApiBaseUrl } from '../runtimeTargets';
import type {
  TesterAnnotation,
  TesterAnswers,
  TesterCallStep,
  TesterCaseOptions,
  TesterRole,
  TesterRunSummary,
  TesterSessionView,
  TesterTranscriptView,
} from './types';
import type { TesterCoachingView, TesterRetriesView, TesterRetry, TesterRetryRequest, TesterRetryVerdict } from './retry';

const TOKEN_KEY = 'medcomm.tester.token';
const PROGRESS_KEY = 'medcomm.tester.progress';
const NOTES_KEY = 'medcomm.tester.notes';

export class TesterApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly field?: string;
  readonly retryAfterMs?: number;
  readonly session?: TesterSessionView;

  constructor(message: string, status: number, code?: string, field?: string, retryAfterMs?: number, session?: TesterSessionView) {
    super(message);
    this.name = 'TesterApiError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.retryAfterMs = retryAfterMs;
    this.session = session;
  }
}

export function readTesterToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function writeTesterToken(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private mode: the session lasts as long as the page.
  }
}

export function readLocalProgress<T>(sessionId: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(`${PROGRESS_KEY}.${sessionId}`);
    return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<T>) } : fallback;
  } catch {
    return fallback;
  }
}

export function writeLocalProgress<T>(sessionId: string, value: T): void {
  try {
    window.localStorage.setItem(`${PROGRESS_KEY}.${sessionId}`, JSON.stringify(value));
  } catch {
    // ignore
  }
}

/**
 * Dec 7, 2026: the notes box for one call. Kept on this device while the call
 * is live (the server takes answers only once the call ends), then sent with
 * that call's answers.
 */
export function readCallNotes(sessionId: string, step: TesterCallStep): string | null {
  try {
    return window.localStorage.getItem(`${NOTES_KEY}.${sessionId}.${step}`);
  } catch {
    return null;
  }
}

export function writeCallNotes(sessionId: string, step: TesterCallStep, text: string): void {
  try {
    window.localStorage.setItem(`${NOTES_KEY}.${sessionId}.${step}`, text);
  } catch {
    // Private mode: the notes last as long as the page.
  }
}

let memoryToken: string | null = null;

function currentToken(): string | null {
  return memoryToken ?? readTesterToken();
}

async function request<T>(path: string, init: RequestInit = {}, auth = true): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body) headers['Content-Type'] = 'application/json';
  const token = auth ? currentToken() : null;
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${getPrimaryApiBaseUrl()}/api/tester${path}`, { ...init, headers });
  } catch {
    throw new TesterApiError('We could not reach the server. Check your connection and try again.', 0, 'network');
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const fallback =
      response.status === 429
        ? 'Too many tries. Please wait a little and try again.'
        : response.status === 404
          ? 'This page is not available right now.'
          : 'Something went wrong. Please try again.';
    throw new TesterApiError(
      typeof data.error === 'string' ? data.error : fallback,
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
      typeof data.field === 'string' ? data.field : undefined,
      typeof data.retryAfterMs === 'number' ? data.retryAfterMs : undefined,
      (data.session as TesterSessionView | undefined) ?? undefined
    );
  }
  return data as T;
}

export const testerApi = {
  config(code: string) {
    return request<{ open: boolean; codeOk: boolean; cases?: TesterCaseOptions }>(`/config?c=${encodeURIComponent(code)}`, {}, false);
  },

  async signUp(input: {
    code: string;
    firstName: string;
    lastName: string;
    phone: string;
    role: TesterRole;
    caseKey: string;
    website: string;
  }): Promise<TesterSessionView> {
    const result = await request<{ token?: string; session?: TesterSessionView }>(
      '/sessions',
      { method: 'POST', body: JSON.stringify({ ...input, consent: true }) },
      false
    );
    if (!result.token || !result.session) throw new TesterApiError('Something went wrong. Please try again.', 500);
    memoryToken = result.token;
    writeTesterToken(result.token);
    return result.session;
  },

  async session(): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>('/session')).session;
  },

  async startCall(step: TesterCallStep): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>('/session/calls', { method: 'POST', body: JSON.stringify({ step }) })).session;
  },

  async pollCall(callId: string): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>(`/session/calls/${callId}`)).session;
  },

  /** Dec 1, 2026: hang up a call the tester cannot take, and free the retry. */
  async cancelCall(callId: string): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>(`/session/calls/${callId}/cancel`, { method: 'POST' })).session;
  },

  transcript(callId: string) {
    return request<TesterTranscriptView>(`/session/calls/${callId}/transcript`);
  },

  /** Dec 11, 2026: what Heather had in mind on this call (404 when the feature is off). */
  thinking(callId: string) {
    return request<CallThinkingView & { callId: string; live: boolean }>(`/session/calls/${callId}/thinking`);
  },

  /** Dec 14, 2026: "Try a different reply" on a finished call (404 when the feature is off). */
  retries(callId: string) {
    return request<TesterRetriesView>(`/session/calls/${callId}/retries`);
  },

  createRetry(callId: string, body: TesterRetryRequest) {
    return request<{ retry: TesterRetry; remaining: number }>(`/session/calls/${callId}/retries`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async setRetryVerdict(callId: string, retryId: string, verdict: TesterRetryVerdict, reason?: string): Promise<TesterRetry> {
    return (
      await request<{ retry: TesterRetry }>(`/session/calls/${callId}/retries/${retryId}/verdict`, {
        method: 'PUT',
        body: JSON.stringify({ verdict, reason: reason ?? null }),
      })
    ).retry;
  },

  /** Dec 14, 2026: coached re-calls of a finished call (404 when the feature is off). */
  coaching(callId: string) {
    return request<TesterCoachingView>(`/session/calls/${callId}/coaching`);
  },

  /** Heather calls again with the corrections rated "Better". */
  startCoachedCall(callId: string) {
    return request<TesterCoachingView & { callId: string; reused: boolean }>(`/session/calls/${callId}/coaching`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async saveFeedback(callId: string, answers: TesterAnswers, complete: boolean): Promise<TesterSessionView> {
    return (
      await request<{ session: TesterSessionView }>(`/session/calls/${callId}/feedback`, {
        method: 'PUT',
        body: JSON.stringify({ answers, complete }),
      })
    ).session;
  },

  async saveAnnotations(callId: string, annotations: TesterAnnotation[]): Promise<TesterAnnotation[]> {
    return (
      await request<{ annotations: TesterAnnotation[] }>(`/session/calls/${callId}/annotations`, {
        method: 'PUT',
        body: JSON.stringify({ annotations }),
      })
    ).annotations;
  },

  async saveFinal(answers: TesterAnswers, complete: boolean): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>('/session/final', { method: 'PUT', body: JSON.stringify({ answers, complete }) })).session;
  },

  /** Change the number Heather dials (E.164). */
  async changePhone(phone: string): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>('/session/phone', { method: 'PUT', body: JSON.stringify({ phone }) })).session;
  },

  /** Dec 7, 2026: play another case in this run (only before the first call). */
  async changeCase(caseKey: string): Promise<TesterSessionView> {
    return (await request<{ session: TesterSessionView }>('/session/case', { method: 'PUT', body: JSON.stringify({ caseKey }) })).session;
  },

  /**
   * Start a new run: a fresh patient with the same name and number, both calls
   * again. The finished run stays saved. Switches this browser to the new run.
   */
  async restart(caseKey?: string): Promise<TesterSessionView> {
    const result = await request<{ token?: string; session?: TesterSessionView }>('/session/restart', {
      method: 'POST',
      body: JSON.stringify(caseKey ? { caseKey } : {}),
    });
    if (!result.token || !result.session) throw new TesterApiError('Something went wrong. Please try again.', 500);
    memoryToken = result.token;
    writeTesterToken(result.token);
    return result.session;
  },

  /** Dec 7, 2026: this tester's runs, newest first (which cases they already played). */
  async runs(): Promise<TesterRunSummary[]> {
    return (await request<{ runs: TesterRunSummary[] }>('/session/runs')).runs;
  },

  hasToken(): boolean {
    return Boolean(currentToken());
  },

  forget(): void {
    memoryToken = null;
    writeTesterToken(null);
  },
};
