/**
 * /try tester: "try a different reply" (FEATURE_TESTER_REPLY_RETRY). The ONE
 * writer of tester_reply_retries (grep-enforced in ONE_WRITER_RULES).
 *
 * A try is made only for a FINISHED call, on one of Heather's lines. "Write it
 * myself" stores the tester's words (no model call). A chip or direction asks
 * the model for one new line, starting from exactly what Heather had at that
 * line (reply-retry-model.ts). Nothing is sent or spoken to anyone; the row is
 * feedback (original vs new, chips, the tester's verdict). Logs carry ids and
 * codes only, never words.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { OpenAIClient } from '../../../../../packages/models/src/openai-client';
import { resolveLlmModel } from '../../../../../packages/models/src/model-roles';
import type {
  NewTesterReplyRetryRow,
  TesterCall,
  TesterReplyRetryRow,
  TesterRetryVerdict,
} from '../../../../../packages/storage/src/schema';
import { TESTER_RETRY_VERDICTS } from '../../../../../packages/storage/src/schema';
import type { CallThinkingView, TranscriptTurnLike } from '../call-thinking/model';
import {
  MAX_RETRIES_PER_CALL,
  SAFETY_FLAG_TEXT,
  VERDICT_REASON_MAX_CHARS,
  buildRetryMessages,
  cleanModelLine,
  lineKindsFor,
  parseRetryInput,
  promptAtLine,
  retrySafetyFlags,
  type RetryMessage,
} from './reply-retry-model';

const logger = createLogger('tester-reply-retry');

const MODEL_TIMEOUT_MS = 45_000;

export interface ReplyRetryPorts {
  countForCall(testerCallId: string): Promise<number>;
  insertRow(row: NewTesterReplyRetryRow): Promise<TesterReplyRetryRow>;
  findForCall(testerCallId: string, id: string): Promise<TesterReplyRetryRow | undefined>;
  saveVerdict(id: string, verdict: TesterRetryVerdict, reason: string | null): Promise<TesterReplyRetryRow | undefined>;
  /** One model call; null = no model configured. */
  callModel: ((messages: RetryMessage[]) => Promise<{ text: string; model: string }>) | null;
}

export function realReplyRetryPorts(): ReplyRetryPorts {
  // Loaded lazily so the pure tests never open a database.
  const repo = () =>
    import('../../../../../packages/storage/src/repositories/tester-reply-retry-repository').then(
      (module) => module.testerReplyRetryRepository
    );
  const resolved = resolveLlmModel('tester_reply_retry');
  return {
    countForCall: async (id) => (await repo()).countForCall(id),
    insertRow: async (row) => (await repo()).insertTesterReplyRetry(row),
    findForCall: async (callId, id) => (await repo()).findForCall(callId, id),
    saveVerdict: async (id, verdict, reason) => (await repo()).setTesterReplyRetryVerdict(id, verdict, reason),
    callModel: process.env.OPENAI_API_KEY
      ? async (messages) => {
          const client = new OpenAIClient(process.env.OPENAI_API_KEY as string, resolved.model);
          const response = await client.chat({
            feature: 'tester_reply_retry',
            usageContext: {},
            messages,
            maxTokens: 400,
            reasoningEffort: resolved.reasoningEffort,
          });
          return { text: response.message.content ?? '', model: response.model ?? resolved.model };
        }
      : null,
  };
}

export interface RetryView {
  id: string;
  turnIdx: number;
  lineKind: string;
  mode: string;
  chips: string[];
  direction: string | null;
  originalText: string;
  newText: string;
  safetyFlags: string[];
  safetyNotes: string[];
  verdict: string | null;
  verdictReason: string | null;
  createdAt: string;
}

export function retryView(row: TesterReplyRetryRow): RetryView {
  const flags = Array.isArray(row.safetyFlags) ? row.safetyFlags : [];
  return {
    id: row.id,
    turnIdx: row.turnIdx,
    lineKind: row.lineKind,
    mode: row.mode,
    chips: Array.isArray(row.chips) ? row.chips : [],
    direction: row.direction ?? null,
    originalText: row.originalText,
    newText: row.newText,
    safetyFlags: flags,
    safetyNotes: flags.map((flag) => SAFETY_FLAG_TEXT[flag] ?? flag),
    verdict: row.verdict ?? null,
    verdictReason: row.verdictReason ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export type CreateRetryCode =
  | 'call_not_finished'
  | 'not_heather_line'
  | 'limit_reached'
  | 'not_recorded'
  | 'no_model'
  | 'model_failed'
  | 'empty_reply'
  | 'bad_mode'
  | 'nothing_asked'
  | 'bad_chip'
  | 'too_many_chips'
  | 'no_text';

export type CreateRetryResult = { ok: true; retry: RetryView; remaining: number } | { ok: false; code: CreateRetryCode };

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createReplyRetry(
  input: {
    call: Pick<TesterCall, 'id' | 'testerSessionId' | 'status'>;
    turns: readonly TranscriptTurnLike[];
    view: CallThinkingView | null;
    turnIdx: unknown;
    body: unknown;
  },
  ports: ReplyRetryPorts
): Promise<CreateRetryResult> {
  const { call, turns, view } = input;
  if (call.status !== 'ready') return { ok: false, code: 'call_not_finished' };
  const turnIdx = typeof input.turnIdx === 'number' && Number.isInteger(input.turnIdx) ? input.turnIdx : -1;
  const turn = turns[turnIdx];
  if (!turn || turn.role !== 'assistant') return { ok: false, code: 'not_heather_line' };

  const kind = lineKindsFor(turns, view)[turnIdx] ?? 'teaching';
  const parsed = parseRetryInput(input.body, kind);
  if ('error' in parsed) return { ok: false, code: parsed.error };

  const used = await ports.countForCall(call.id);
  if (used >= MAX_RETRIES_PER_CALL) return { ok: false, code: 'limit_reached' };

  let newText: string;
  let model: string | null = null;
  let promptSha: string | null = null;
  if (parsed.mode === 'own') {
    newText = parsed.ownText as string;
  } else {
    const prompt = promptAtLine(view, turnIdx);
    if (!prompt) return { ok: false, code: 'not_recorded' };
    if (!ports.callModel) return { ok: false, code: 'no_model' };
    promptSha = prompt.sha;
    const messages = buildRetryMessages({
      prompt: prompt.text,
      turns,
      view,
      turnIdx,
      chips: parsed.chips,
      direction: parsed.direction,
    });
    try {
      const answer = await withTimeout(ports.callModel(messages), MODEL_TIMEOUT_MS);
      newText = cleanModelLine(answer.text);
      model = answer.model.slice(0, 80);
    } catch (error) {
      logger.warn('Tester reply retry model call failed', {
        testerCallId: call.id,
        errorName: error instanceof Error ? error.name : typeof error,
        timeout: error instanceof Error && error.message === 'timeout',
      });
      return { ok: false, code: 'model_failed' };
    }
    if (!newText) return { ok: false, code: 'empty_reply' };
  }

  const row = await ports.insertRow({
    testerSessionId: call.testerSessionId,
    testerCallId: call.id,
    turnIdx,
    lineKind: kind,
    mode: parsed.mode,
    chips: parsed.chips,
    direction: parsed.direction,
    originalText: turn.content,
    newText,
    safetyFlags: retrySafetyFlags(turn.content, newText),
    model,
    promptSha,
  });
  logger.info('Tester reply retry saved', {
    testerCallId: call.id,
    retryId: row.id,
    turnIdx,
    lineKind: kind,
    mode: parsed.mode,
    chipCount: parsed.chips.length,
    flagCount: Array.isArray(row.safetyFlags) ? row.safetyFlags.length : 0,
  });
  return { ok: true, retry: retryView(row), remaining: Math.max(0, MAX_RETRIES_PER_CALL - used - 1) };
}

export type VerdictCode = 'not_found' | 'bad_verdict' | 'reason_required';

export async function setReplyRetryVerdict(
  input: { callId: string; retryId: string; body: unknown },
  ports: ReplyRetryPorts
): Promise<{ ok: true; retry: RetryView } | { ok: false; code: VerdictCode }> {
  const body = (input.body && typeof input.body === 'object' ? input.body : {}) as Record<string, unknown>;
  const verdict = body.verdict;
  if (typeof verdict !== 'string' || !(TESTER_RETRY_VERDICTS as readonly string[]).includes(verdict)) {
    return { ok: false, code: 'bad_verdict' };
  }
  const existing = await ports.findForCall(input.callId, input.retryId);
  if (!existing) return { ok: false, code: 'not_found' };
  const reason =
    typeof body.reason === 'string' ? body.reason.replace(/\s+/g, ' ').trim().slice(0, VERDICT_REASON_MAX_CHARS) || null : null;
  const flags = Array.isArray(existing.safetyFlags) ? existing.safetyFlags : [];
  if (verdict === 'better' && flags.length > 0 && !reason) return { ok: false, code: 'reason_required' };
  const saved = await ports.saveVerdict(existing.id, verdict as TesterRetryVerdict, reason);
  if (!saved) return { ok: false, code: 'not_found' };
  return { ok: true, retry: retryView(saved) };
}
