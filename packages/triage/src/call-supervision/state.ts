/**
 * Live call supervision: the ONE writer of the five 0125 tables.
 * `ONE_WRITER_RULES` in scripts/__tests__/demo-dial-guard-coverage.test.ts
 * forbids the store's write methods anywhere else.
 *
 * Every function takes the store first and never throws for a lost race: it
 * returns { ok: false, code, current } with the row as it now stands, so a
 * retry can return the committed result. Lifecycle, question and handoff
 * moves are checked against the edge matrices (types.ts) and written as one
 * compare-and-set on the expected state AND version. Exactly one of answer,
 * timeout and cancellation can win a question: all three require state
 * 'pending' (and the deadline decides between answer and timeout, in the
 * statement itself).
 *
 * Nothing here logs, reads the clock or reads the environment: callers pass
 * `now`.
 */
import { HANDOFF_CLOSE_RESOLUTIONS } from '../../../common/src/call-supervision/types';
import { questionDefinition, responseSchemaFor } from './questions';
import type {
  CallSupervisionCallRow,
  CallSupervisionHandoffRow,
  CallSupervisionQuestionRow,
  CallSupervisionStore,
  CallSupervisionTurnRow,
  SupervisionTurnWrite,
  NewCallSupervisionCallRow,
  NewCallSupervisionEventRow,
  NewCallSupervisionHandoffRow,
} from './store';
import {
  EXPECTED_MEDIA_END_REASONS,
  HANDOFF_EDGES,
  canTransitionLifecycle,
  isTerminalLifecycle,
  lifecycleForTwilioStatus,
} from './types';
import type {
  CallLifecycle,
  EvidenceRef,
  HandoffResolution,
  HandoffState,
  ObservedOutcome,
  QuestionCancelReason,
  StateCode,
  StateResult,
  SupervisedWorkflowDefinition,
  UnresolvedItem,
  WorkItemType,
} from './types';

type CallResult = StateResult<CallSupervisionCallRow, CallSupervisionCallRow>;
type QuestionResult = StateResult<CallSupervisionQuestionRow, CallSupervisionQuestionRow>;
type HandoffResult = StateResult<CallSupervisionHandoffRow, CallSupervisionHandoffRow>;

export const CLOSURE_NOTE_MAX = 500;
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,64}$/;

function ok<T, C>(value: T, idempotent = false): StateResult<T, C> {
  return idempotent ? { ok: true, value, idempotent: true } : { ok: true, value };
}

function fail<T, C>(code: StateCode, current?: C | null): StateResult<T, C> {
  return { ok: false, code, current: current ?? null };
}

export function isValidRequestKey(key: unknown): key is string {
  return typeof key === 'string' && REQUEST_KEY.test(key);
}

// ── calls ───────────────────────────────────────────────────────────────────

async function rereadCall(store: CallSupervisionStore, id: string): Promise<CallSupervisionCallRow | null> {
  return store.findSupervisedCallById(id).catch(() => null);
}

/** One compare-and-set on the call's current lifecycle and version. */
async function casCall(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  patch: Partial<NewCallSupervisionCallRow>
): Promise<CallResult> {
  if (patch.lifecycle && patch.lifecycle !== call.lifecycle && !canTransitionLifecycle(call.lifecycle, patch.lifecycle)) {
    return fail('BAD_EDGE', call);
  }
  let row: CallSupervisionCallRow | null;
  try {
    row = await store.updateSupervisedCallCas(call.id, { lifecycles: [call.lifecycle], version: call.version }, patch);
  } catch {
    return fail('STORE_ERROR', await rereadCall(store, call.id));
  }
  if (row) return ok(row);
  const current = await rereadCall(store, call.id);
  return fail(current ? 'CONFLICT' : 'NOT_FOUND', current);
}

/** Retry a call write once on a lost race, against the re-read row. */
async function withRetry(
  call: CallSupervisionCallRow,
  attempt: (row: CallSupervisionCallRow) => Promise<CallResult>
): Promise<CallResult> {
  const first = await attempt(call);
  if (first.ok || first.code !== 'CONFLICT' || !first.current) return first;
  return attempt(first.current);
}

export interface CreateSupervisedCallInput {
  organizationId: string;
  patientId: string;
  workItemType: WorkItemType;
  workItemId: string;
  workflow: SupervisedWorkflowDefinition;
  attemptNumber: number;
  counterpartyLabel: string;
  counterpartyKind: string;
  ownerUserId: string | null;
  now: Date;
}

export async function createSupervisedCall(store: CallSupervisionStore, input: CreateSupervisedCallInput): Promise<CallResult> {
  let row: CallSupervisionCallRow | null;
  try {
    row = await store.insertSupervisedCall({
      organizationId: input.organizationId,
      patientId: input.patientId,
      workItemType: input.workItemType,
      workItemId: input.workItemId,
      workflowKey: input.workflow.key,
      workflowVersion: input.workflow.version,
      synthetic: input.workflow.synthetic,
      attemptNumber: input.attemptNumber,
      counterpartyLabel: input.counterpartyLabel.slice(0, 120),
      counterpartyKind: input.counterpartyKind.slice(0, 32),
      ownerUserId: input.ownerUserId,
      lifecycle: 'requested',
      createdAt: input.now,
      updatedAt: input.now,
    });
  } catch {
    return fail('STORE_ERROR');
  }
  if (row) return ok(row);
  const current = await store.findLatestSupervisedCallForWorkItem(input.workItemType, input.workItemId).catch(() => null);
  return fail('CONFLICT', current);
}

/** requested → dialing: the telephony provider accepted the call. */
export async function recordDialed(store: CallSupervisionStore, call: CallSupervisionCallRow, input: { callSid: string; now: Date }): Promise<CallResult> {
  // Checked on every attempt: End Call may have cancelled a never-dialed call
  // meanwhile, and a terminal row is never patched. ALREADY_ENDED tells the
  // dialer to hang up the call it just placed.
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    return casCall(store, row, {
      lifecycle: row.lifecycle === 'requested' ? 'dialing' : row.lifecycle,
      lifecycleSource: 'dialed',
      callSid: input.callSid.slice(0, 64),
      startedAt: row.startedAt ?? input.now,
      updatedAt: input.now,
    });
  });
}

/**
 * A Twilio status callback. Unknown statuses are refused; a status that
 * would move the call backwards (a late 'ringing' after 'in-progress') or
 * that repeats the current one is an idempotent no-op; a terminal call never
 * moves again.
 */
export async function applyTelephonyStatus(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { status: string; now: Date }
): Promise<CallResult> {
  const target = lifecycleForTwilioStatus(input.status);
  if (!target) return fail('INVALID', call);
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    if (target === row.lifecycle || !canTransitionLifecycle(row.lifecycle, target)) return ok(row, true);
    // A late 'in-progress' never revives a call someone is ending (even once the
    // sweep marked that end "not confirmed").
    if (target === 'in_progress' && (row.lifecycle === 'ending' || row.endRequestedAt)) return ok(row, true);
    const patch: Partial<NewCallSupervisionCallRow> = { lifecycle: target, lifecycleSource: 'twilio_status', updatedAt: input.now };
    if (target === 'in_progress') patch.answeredAt = row.answeredAt ?? input.now;
    if (isTerminalLifecycle(target)) {
      patch.endedAt = row.endedAt ?? input.now;
      if (row.mediaState === 'connected') patch.mediaState = 'disconnected';
    }
    return casCall(store, row, patch);
  });
}

/** Our media stream started for this call (authenticated stream). */
export async function recordStreamStarted(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { streamSid: string; callSid: string | null; now: Date }
): Promise<CallResult> {
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    // Checked on every attempt (also the re-read row): the care team may have
    // asked to end the call while this stream was starting.
    if (row.endRequestedAt || row.actionsFrozenAt) return fail('FROZEN', row);
    const moves = row.lifecycle === 'dialing' || row.lifecycle === 'ringing' || row.lifecycle === 'uncertain';
    return casCall(store, row, {
      lifecycle: moves ? 'in_progress' : row.lifecycle,
      lifecycleSource: moves ? 'stream_start' : row.lifecycleSource,
      streamSid: input.streamSid.slice(0, 64),
      callSid: row.callSid ?? (input.callSid ? input.callSid.slice(0, 64) : null),
      mediaState: 'connected',
      // A new stream is open: an earlier stream's end reason no longer applies.
      mediaEndReason: null,
      mediaLastSeenAt: input.now,
      answeredAt: row.answeredAt ?? input.now,
      startedAt: row.startedAt ?? input.now,
      updatedAt: input.now,
    });
  });
}

/** Media is flowing. A touch never bumps version; it also clears a stale-heartbeat "uncertain". */
export async function recordMediaTouch(store: CallSupervisionStore, call: CallSupervisionCallRow, now: Date): Promise<CallResult> {
  // Retried once against the re-read row: the caller's copy may be stale (the
  // sweep marked the call uncertain meanwhile), and media that is flowing must
  // bring it back on THIS touch, not the next one.
  const resumable = (row: CallSupervisionCallRow) => row.lifecycle === 'uncertain' && !row.endRequestedAt && row.mediaState === 'connected';
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    if (resumable(row)) {
      return casCall(store, row, { lifecycle: 'in_progress', lifecycleSource: 'media_resumed', mediaLastSeenAt: now, updatedAt: now });
    }
    let touched: CallSupervisionCallRow | null;
    try {
      touched = await store.touchSupervisedCallMedia(row.id, now);
    } catch {
      return fail('STORE_ERROR', row);
    }
    if (!touched) return fail('CONFLICT', await rereadCall(store, row.id));
    // The touch also lands on a row the sweep marked uncertain while the media
    // link stayed connected. Recover it from the touched row (a touch never
    // bumps the version, so that row is current).
    if (resumable(touched)) {
      return casCall(store, touched, { lifecycle: 'in_progress', lifecycleSource: 'media_resumed', mediaLastSeenAt: now, updatedAt: now });
    }
    return ok(touched);
  });
}

/**
 * Our media link closed. This NEVER claims the call ended: an expected close
 * (Heather's goodbye played, a care-team End Call, Twilio's own stop frame)
 * moves the call to 'ending' to await telephony confirmation; anything else
 * (a dropped socket) moves it to 'uncertain'.
 */
export async function recordStreamEnded(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { reason: string; now: Date }
): Promise<CallResult> {
  return withRetry(call, async (row) => {
    const media = { mediaState: 'disconnected' as const, mediaEndReason: input.reason.slice(0, 32), updatedAt: input.now };
    if (isTerminalLifecycle(row.lifecycle)) return casCall(store, row, media);
    const expected = (EXPECTED_MEDIA_END_REASONS as readonly string[]).includes(input.reason) || Boolean(row.endRequestedAt);
    const next: CallLifecycle = expected ? 'ending' : 'uncertain';
    return casCall(store, row, { ...media, lifecycle: next, lifecycleSource: expected ? 'stream_ended' : 'media_lost' });
  });
}

/**
 * A care-team End Call. Idempotent on the request key; a second request
 * while the call is already ending returns the current row as idempotent. A
 * call that was never dialed is cancelled outright. Freezes further actions.
 */
export async function requestEndCall(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { userId: string; requestKey: string; now: Date }
): Promise<CallResult> {
  if (!isValidRequestKey(input.requestKey)) return fail('INVALID', call);
  return withRetry(call, async (row) => {
    // The same request again after it already ended the call (a never-dialed
    // call it cancelled, or one that completed since) is a retry, not a new
    // request: it gets the committed result.
    if (isTerminalLifecycle(row.lifecycle)) return row.endRequestKey === input.requestKey ? ok(row, true) : fail('ALREADY_ENDED', row);
    if (row.endRequestedAt) return ok(row, true);
    const base = {
      endRequestedAt: input.now,
      endRequestedByUserId: input.userId,
      endRequestKey: input.requestKey,
      endReason: 'care_team' as const,
      actionsFrozenAt: row.actionsFrozenAt ?? input.now,
      updatedAt: input.now,
    };
    if (row.lifecycle === 'requested') {
      return casCall(store, row, { ...base, lifecycle: 'canceled', lifecycleSource: 'end_request', endedAt: input.now });
    }
    return casCall(store, row, { ...base, lifecycle: 'ending', lifecycleSource: 'end_request' });
  });
}

/**
 * Record one hang-up attempt (error code only, never a message). `counted`:
 * the attempt was already counted by claimEndRetry, so only its result is
 * written.
 */
export async function recordEndAttempt(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { errorCode: string | null; now: Date; counted?: boolean }
): Promise<CallResult> {
  return withRetry(call, (row) =>
    casCall(store, row, {
      endAttempts: input.counted ? row.endAttempts : row.endAttempts + 1,
      endLastError: input.errorCode ? input.errorCode.slice(0, 48) : null,
      updatedAt: input.now,
    })
  );
}

/**
 * Claim one more hang-up after a failed one, so concurrent End Call retries
 * cannot exceed the bound: ONE compare-and-set on the version the decision
 * was read from (no retry; the loser does not hang up). It counts the attempt
 * and clears the last error, so a concurrent request sees nothing to retry.
 */
export async function claimEndRetry(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { maxAttempts: number; now: Date }
): Promise<CallResult> {
  if (isTerminalLifecycle(call.lifecycle)) return fail('ALREADY_ENDED', call);
  if (!call.endRequestedAt || call.endLastError === null || call.endAttempts >= input.maxAttempts) return fail('NOT_DUE', call);
  return casCall(store, call, { endAttempts: call.endAttempts + 1, endLastError: null, updatedAt: input.now });
}

/** Heather called end_call: the call is ending (telephony confirms). */
export async function recordHeatherEndCall(store: CallSupervisionStore, call: CallSupervisionCallRow, now: Date): Promise<CallResult> {
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    if (row.lifecycle === 'ending') return ok(row, true);
    return casCall(store, row, { lifecycle: 'ending', lifecycleSource: 'heather_end_call', endReason: row.endReason ?? 'heather', updatedAt: now });
  });
}

/** The sweep (or the bridge) cannot confirm the call: say so, never claim it ended. */
export async function markCallUncertain(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { reason: string; now: Date }
): Promise<CallResult> {
  return withRetry(call, async (row) => {
    if (isTerminalLifecycle(row.lifecycle)) return fail('ALREADY_ENDED', row);
    if (row.lifecycle === 'uncertain') return ok(row, true);
    return casCall(store, row, { lifecycle: 'uncertain', lifecycleSource: input.reason.slice(0, 32), updatedAt: input.now });
  });
}

/** Heather's validated report_call_outcome (latest wins; labelled hers, not proof). */
export async function recordReportedOutcome(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { outcome: Record<string, unknown>; position: number; now: Date }
): Promise<CallResult> {
  return withRetry(call, async (row) => {
    // The handoff and evidence were built from the facts at finalization: a
    // report arriving after that would contradict them, so it is refused.
    if (row.observedOutcome) return fail('FROZEN', row);
    return casCall(store, row, { reportedOutcome: input.outcome, reportedOutcomeAt: input.now, reportedOutcomePosition: input.position, updatedAt: input.now });
  });
}

/**
 * Persist one final (or revised final) transcript turn, revision-gated. The
 * value is the stored row, or null when the store already holds this or a
 * newer revision (a duplicate or stale write is not applied).
 */
export async function persistTurn(
  store: CallSupervisionStore,
  input: SupervisionTurnWrite
): Promise<StateResult<CallSupervisionTurnRow | null, never>> {
  if (!isValidTurnWrite(input)) return fail('INVALID');
  // A deleted transcript stays deleted: a late final (a line still being
  // flushed when the call ended) must not land in it, where nothing could
  // reach or expire it. A failed read does not block the write.
  const call = await store.findSupervisedCallById(input.callId).catch(() => null);
  if (call && call.transcriptState === 'purged') return fail('FROZEN');
  try {
    return ok(await store.upsertSupervisionTurn(input));
  } catch {
    return fail('STORE_ERROR');
  }
}

function isValidTurnWrite(input: SupervisionTurnWrite): boolean {
  return (
    typeof input.turnKey === 'string' &&
    input.turnKey.length > 0 &&
    input.turnKey.length <= 128 &&
    Number.isInteger(input.cursor) &&
    input.cursor > 0 &&
    Number.isInteger(input.revision) &&
    input.revision > 0 &&
    (input.speaker === 'heather' || input.speaker === 'other_party') &&
    typeof input.text === 'string'
  );
}

/** A final transcript turn could not be saved: the transcript is incomplete. */
export async function markTranscriptIncomplete(store: CallSupervisionStore, call: CallSupervisionCallRow, now: Date): Promise<CallResult> {
  // From 'live' or 'complete' (a line still being saved when the call ended can
  // fail after it was marked complete); never from 'purged' or 'incomplete'.
  const markable = (row: CallSupervisionCallRow) => row.transcriptState === 'live' || row.transcriptState === 'complete';
  if (!markable(call)) return ok(call, true);
  return withRetry(call, (row) => (markable(row) ? casCall(store, row, { transcriptState: 'incomplete', updatedAt: now }) : Promise.resolve(ok(row, true))));
}

/**
 * Set the observed outcome and evidence once the call is terminal (or was
 * finalized as unconfirmed by the sweep). Never touches the lifecycle.
 */
export async function finalizeObservedOutcome(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  input: { observedOutcome: ObservedOutcome; evidence: EvidenceRef[]; now: Date }
): Promise<CallResult> {
  return withRetry(call, async (row) => {
    if (row.observedOutcome) return ok(row, true);
    if (!isTerminalLifecycle(row.lifecycle) && input.observedOutcome !== 'uncertain') return fail('NOT_LIVE', row);
    return casCall(store, row, {
      observedOutcome: input.observedOutcome,
      observedOutcomeAt: input.now,
      outcomeEvidence: input.evidence,
      transcriptState: row.transcriptState === 'live' ? 'complete' : row.transcriptState,
      updatedAt: input.now,
    });
  });
}

/** Delete the transcript text (retention or an admin request). */
export async function purgeTranscript(
  store: CallSupervisionStore,
  call: CallSupervisionCallRow,
  now: Date
): Promise<StateResult<{ call: CallSupervisionCallRow; turnsDeleted: number }, CallSupervisionCallRow>> {
  if (call.transcriptState === 'purged') return { ok: true, value: { call, turnsDeleted: 0 }, idempotent: true };
  try {
    const result = await store.purgeSupervisionTranscriptCas(call.id, now);
    if (result) return { ok: true, value: result };
    const current = await rereadCall(store, call.id);
    return current?.transcriptState === 'purged' ? { ok: true, value: { call: current, turnsDeleted: 0 }, idempotent: true } : fail('CONFLICT', current);
  } catch {
    return fail('STORE_ERROR', call);
  }
}

// ── questions ───────────────────────────────────────────────────────────────

async function rereadQuestion(store: CallSupervisionStore, id: string): Promise<CallSupervisionQuestionRow | null> {
  return store.findSupervisionQuestionById(id).catch(() => null);
}

export interface AskQuestionInput {
  call: CallSupervisionCallRow;
  workflow: SupervisedWorkflowDefinition;
  questionType: string;
  waitSeconds: number;
  now: Date;
}

/**
 * Open a question. Refused when the call is not live, actions are frozen, the
 * type is not in the catalog, there is no named owner, a question is already
 * pending (one at a time), the type was already asked on this call (no loops)
 * or the per-call limit is reached.
 */
export async function askQuestion(store: CallSupervisionStore, input: AskQuestionInput): Promise<QuestionResult> {
  const { call, workflow } = input;
  if (call.lifecycle !== 'in_progress') return fail('NOT_LIVE');
  if (call.actionsFrozenAt) return fail('FROZEN');
  const question = questionDefinition(workflow, input.questionType);
  if (!question) return fail('UNKNOWN_TYPE');
  if (!call.ownerUserId) return fail('NO_OWNER');
  let existing: CallSupervisionQuestionRow[];
  try {
    existing = await store.listSupervisionQuestionsForCall(call.id);
  } catch {
    return fail('STORE_ERROR');
  }
  const pending = existing.find((q) => q.state === 'pending');
  if (pending) return fail('PENDING_EXISTS', pending);
  const sameType = existing.find((q) => q.questionType === input.questionType);
  if (sameType) return fail('ALREADY_ASKED', sameType);
  if (existing.length >= workflow.wait.maxQuestionsPerCall) return fail('LIMIT_REACHED');
  let row: CallSupervisionQuestionRow | null;
  try {
    row = await store.insertSupervisionQuestion({
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      workItemType: call.workItemType,
      workItemId: call.workItemId,
      sequence: existing.length + 1,
      questionType: input.questionType,
      workflowKey: workflow.key,
      workflowVersion: workflow.version,
      responseSchema: responseSchemaFor(question),
      ownerUserId: call.ownerUserId,
      coveragePolicy: workflow.coverage.policy,
      state: 'pending',
      deadlineAt: new Date(input.now.getTime() + input.waitSeconds * 1000),
      askedAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    });
  } catch {
    return fail('STORE_ERROR');
  }
  if (row) {
    // End Call (or the end of the call) may have committed between the caller's
    // read and this insert: re-check, and never leave a question open on a
    // frozen or ended call (the cancelled question is still routed by the sweep).
    const latest = await rereadCall(store, call.id);
    if (!latest || latest.lifecycle !== 'in_progress' || latest.actionsFrozenAt) {
      const cancelled = await cancelQuestion(store, { question: row, reason: latest?.actionsFrozenAt ? 'call_ending' : 'call_ended', now: input.now });
      return fail(latest?.actionsFrozenAt ? 'FROZEN' : 'NOT_LIVE', cancelled.ok ? cancelled.value : cancelled.current ?? row);
    }
    return ok(row);
  }
  // A concurrent ask won the one-pending slot (or the sequence).
  const after = await store.listSupervisionQuestionsForCall(call.id).catch(() => [] as CallSupervisionQuestionRow[]);
  return fail('PENDING_EXISTS', after.find((q) => q.state === 'pending') ?? null);
}

/**
 * Persist a question Heather could not put to anyone (outside coverage, the
 * recovery sweep not running): it is recorded as cancelled with the reason so
 * it is still routed to the owner. Subject to the same type and limit rules.
 */
export async function recordUnavailableQuestion(
  store: CallSupervisionStore,
  input: AskQuestionInput & { reason: QuestionCancelReason }
): Promise<QuestionResult> {
  const { call, workflow } = input;
  const question = questionDefinition(workflow, input.questionType);
  if (!question) return fail('UNKNOWN_TYPE');
  let existing: CallSupervisionQuestionRow[];
  try {
    existing = await store.listSupervisionQuestionsForCall(call.id);
  } catch {
    return fail('STORE_ERROR');
  }
  const sameType = existing.find((q) => q.questionType === input.questionType);
  if (sameType) return fail('ALREADY_ASKED', sameType);
  if (existing.length >= workflow.wait.maxQuestionsPerCall) return fail('LIMIT_REACHED');
  try {
    const row = await store.insertSupervisionQuestion({
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      workItemType: call.workItemType,
      workItemId: call.workItemId,
      sequence: existing.length + 1,
      questionType: input.questionType,
      workflowKey: workflow.key,
      workflowVersion: workflow.version,
      responseSchema: responseSchemaFor(question),
      ownerUserId: call.ownerUserId,
      coveragePolicy: workflow.coverage.policy,
      state: 'cancelled',
      deadlineAt: input.now,
      askedAt: input.now,
      cancelledAt: input.now,
      cancelReason: input.reason,
      createdAt: input.now,
      updatedAt: input.now,
    });
    return row ? ok(row) : fail('CONFLICT');
  } catch {
    return fail('STORE_ERROR');
  }
}

export interface AnswerQuestionInput {
  question: CallSupervisionQuestionRow;
  userId: string;
  submissionKey: string;
  choice: string;
  now: Date;
  /** The version the human saw; a different version is a stale screen. */
  expectedVersion?: number;
}

/**
 * A human answer. The same submission key retried returns the committed
 * answer (idempotent). A late answer is refused (and finalizes the expiry), a
 * different answer after one was committed is NOT_PENDING with the committed
 * row, and a stale screen is CONFLICT.
 */
export async function answerQuestion(store: CallSupervisionStore, input: AnswerQuestionInput): Promise<QuestionResult> {
  const { question } = input;
  if (!isValidRequestKey(input.submissionKey)) return fail('INVALID', question);
  if (!question.responseSchema.options.some((o) => o.key === input.choice)) return fail('INVALID_ANSWER', question);
  const settle = (row: CallSupervisionQuestionRow | null): QuestionResult => {
    if (!row) return fail('NOT_FOUND');
    if (row.state === 'answered') {
      return row.answerSubmissionKey === input.submissionKey ? ok(row, true) : fail('NOT_PENDING', row);
    }
    if (row.state === 'expired') return fail('EXPIRED', row);
    if (row.state === 'cancelled') return fail('NOT_PENDING', row);
    return fail('CONFLICT', row);
  };
  if (question.state !== 'pending') return settle(question);
  if (input.expectedVersion !== undefined && input.expectedVersion !== question.version) return fail('CONFLICT', question);
  if (question.deadlineAt.getTime() <= input.now.getTime()) {
    const expired = await expireQuestion(store, { question, now: input.now });
    if (expired.ok) return fail('EXPIRED', expired.value);
    // The row in hand was stale: settle against what was actually committed
    // (this same submission retried is the committed answer, not "too late").
    const current = expired.current ?? (await rereadQuestion(store, question.id));
    return current && current.state !== 'pending' ? settle(current) : fail('EXPIRED', current);
  }
  let row: CallSupervisionQuestionRow | null;
  try {
    row = await store.answerSupervisionQuestionCas(
      question.id,
      { version: question.version, now: input.now },
      {
        state: 'answered',
        answer: { choice: input.choice },
        answeredByUserId: input.userId,
        answeredAt: input.now,
        answerSubmissionKey: input.submissionKey,
        updatedAt: input.now,
      }
    );
  } catch {
    return fail('STORE_ERROR', question);
  }
  if (row) return ok(row);
  const current = await rereadQuestion(store, question.id);
  if (current && current.state === 'pending' && current.version === question.version) {
    // Still pending at the same version: the write was refused because the
    // care team is ending the call (the answer write checks the call too).
    const callRow = await store.findSupervisedCallById(question.callId).catch(() => null);
    if (callRow?.actionsFrozenAt) return fail('FROZEN', current);
  }
  return settle(current);
}

/** The deadline passed: pending → expired (the statement re-checks the deadline). */
export async function expireQuestion(store: CallSupervisionStore, input: { question: CallSupervisionQuestionRow; now: Date }): Promise<QuestionResult> {
  const { question } = input;
  if (question.state !== 'pending') return question.state === 'expired' ? ok(question, true) : fail('NOT_PENDING', question);
  if (question.deadlineAt.getTime() > input.now.getTime()) return fail('NOT_DUE', question);
  let row: CallSupervisionQuestionRow | null;
  try {
    row = await store.expireSupervisionQuestionCas(question.id, input.now);
  } catch {
    return fail('STORE_ERROR', question);
  }
  if (row) return ok(row);
  const current = await rereadQuestion(store, question.id);
  if (current?.state === 'expired') return ok(current, true);
  return fail(current ? 'NOT_PENDING' : 'NOT_FOUND', current);
}

/** pending → cancelled (the call ended, End Call, ...). */
export async function cancelQuestion(
  store: CallSupervisionStore,
  input: { question: CallSupervisionQuestionRow; reason: QuestionCancelReason; now: Date }
): Promise<QuestionResult> {
  const { question } = input;
  if (question.state !== 'pending') return question.state === 'cancelled' ? ok(question, true) : fail('NOT_PENDING', question);
  let row: CallSupervisionQuestionRow | null;
  try {
    row = await store.updateSupervisionQuestionCas(
      question.id,
      { states: ['pending'], version: question.version },
      { state: 'cancelled', cancelledAt: input.now, cancelReason: input.reason, updatedAt: input.now }
    );
  } catch {
    return fail('STORE_ERROR', question);
  }
  if (row) return ok(row);
  const current = await rereadQuestion(store, question.id);
  if (current?.state === 'cancelled') return ok(current, true);
  return fail(current ? 'NOT_PENDING' : 'NOT_FOUND', current);
}

/** Hand the answer (or fallback) to the live call exactly once. */
export async function claimQuestionDelivery(
  store: CallSupervisionStore,
  input: { question: CallSupervisionQuestionRow; kind: 'answer' | 'fallback'; now: Date }
): Promise<QuestionResult> {
  try {
    const row = await store.claimSupervisionQuestionDeliveryCas(input.question.id, input.now, input.kind);
    return row ? ok(row) : fail('ALREADY_CLAIMED', await rereadQuestion(store, input.question.id));
  } catch {
    return fail('STORE_ERROR', input.question);
  }
}

/** The Heather turn that relayed the answer (evidence reference). */
/** Evidence that Heather said the answer: the transcript position of her line (first match wins). */
export async function recordQuestionRelay(store: CallSupervisionStore, input: { question: CallSupervisionQuestionRow; position: number }): Promise<QuestionResult> {
  if (!Number.isInteger(input.position) || input.position < 1) return fail('INVALID', input.question);
  try {
    const row = await store.setSupervisionQuestionRelayCas(input.question.id, input.position);
    return row ? ok(row) : fail('ALREADY_CLAIMED', await rereadQuestion(store, input.question.id));
  } catch {
    return fail('STORE_ERROR', input.question);
  }
}

export async function claimQuestionRouting(
  store: CallSupervisionStore,
  input: { question: CallSupervisionQuestionRow; now: Date; staleBefore: Date }
): Promise<QuestionResult> {
  try {
    const row = await store.claimSupervisionQuestionRoutingCas(input.question.id, input.now, input.staleBefore);
    return row ? ok(row) : fail('ALREADY_CLAIMED', await rereadQuestion(store, input.question.id));
  } catch {
    return fail('STORE_ERROR', input.question);
  }
}

export async function completeQuestionRouting(
  store: CallSupervisionStore,
  input: { question: CallSupervisionQuestionRow; pendingItemId: string; now: Date }
): Promise<QuestionResult> {
  try {
    const row = await store.completeSupervisionQuestionRoutingCas(input.question.id, input.pendingItemId, input.now);
    return row ? ok(row) : fail('ALREADY_CLAIMED', await rereadQuestion(store, input.question.id));
  } catch {
    return fail('STORE_ERROR', input.question);
  }
}

// ── handoffs ────────────────────────────────────────────────────────────────

async function rereadHandoff(store: CallSupervisionStore, id: string): Promise<CallSupervisionHandoffRow | null> {
  return store.findSupervisionHandoffById(id).catch(() => null);
}

async function casHandoff(
  store: CallSupervisionStore,
  handoff: CallSupervisionHandoffRow,
  to: HandoffState | null,
  patch: Partial<NewCallSupervisionHandoffRow>
): Promise<HandoffResult> {
  if (to && to !== handoff.state && !(HANDOFF_EDGES[handoff.state] as readonly string[]).includes(to)) return fail('BAD_EDGE', handoff);
  let row: CallSupervisionHandoffRow | null;
  try {
    row = await store.updateSupervisionHandoffCas(handoff.id, { states: [handoff.state], version: handoff.version }, { ...patch, ...(to ? { state: to } : {}) });
  } catch {
    return fail('STORE_ERROR', handoff);
  }
  if (row) return ok(row);
  const current = await rereadHandoff(store, handoff.id);
  return fail(current ? 'CONFLICT' : 'NOT_FOUND', current);
}

/** Open the call's handoff (one per call; a second open returns the first). */
export async function openHandoff(
  store: CallSupervisionStore,
  input: { call: CallSupervisionCallRow; nextOwnerUserId: string | null; unresolved: UnresolvedItem[]; now: Date }
): Promise<HandoffResult> {
  const { call } = input;
  let row: CallSupervisionHandoffRow | null;
  try {
    row = await store.insertSupervisionHandoff({
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      workItemType: call.workItemType,
      workItemId: call.workItemId,
      nextOwnerUserId: input.nextOwnerUserId,
      state: 'awaiting_acknowledgement',
      resolution: 'unresolved',
      unresolved: input.unresolved,
      createdAt: input.now,
      updatedAt: input.now,
    } satisfies NewCallSupervisionHandoffRow);
  } catch {
    return fail('STORE_ERROR');
  }
  if (row) return ok(row);
  const existing = await store.findSupervisionHandoffByCallId(call.id).catch(() => null);
  return existing ? ok(existing, true) : fail('CONFLICT');
}

/**
 * Update what is unresolved (routing results), never once closed. The
 * follow-up item is NOT written here: completeHandoffFollowUp is its only,
 * set-once writer.
 */
export async function updateHandoffUnresolved(
  store: CallSupervisionStore,
  input: { handoff: CallSupervisionHandoffRow; unresolved: UnresolvedItem[]; now: Date }
): Promise<HandoffResult> {
  let handoff = input.handoff;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (handoff.state === 'closed') return fail('BAD_EDGE', handoff);
    const result = await casHandoff(store, handoff, null, { unresolved: input.unresolved, updatedAt: input.now });
    if (result.ok || result.code !== 'CONFLICT' || !result.current) return result;
    handoff = result.current;
  }
  return fail('CONFLICT', handoff);
}

async function handoffClaim(
  store: CallSupervisionStore,
  handoff: CallSupervisionHandoffRow,
  write: () => Promise<CallSupervisionHandoffRow | null>
): Promise<HandoffResult> {
  try {
    const row = await write();
    return row ? ok(row) : fail('ALREADY_CLAIMED', await rereadHandoff(store, handoff.id));
  } catch {
    return fail('STORE_ERROR', handoff);
  }
}

/** Claim creating the handoff's one follow-up item (stale claims may be re-taken after a crash). */
export async function claimHandoffFollowUp(
  store: CallSupervisionStore,
  input: { handoff: CallSupervisionHandoffRow; now: Date; staleBefore: Date }
): Promise<HandoffResult> {
  return handoffClaim(store, input.handoff, () => store.claimSupervisionHandoffFollowUpCas(input.handoff.id, input.now, input.staleBefore));
}

/** Record the follow-up item once; a second worker's item can never replace it. */
export async function completeHandoffFollowUp(
  store: CallSupervisionStore,
  input: { handoff: CallSupervisionHandoffRow; pendingItemId: string; now: Date }
): Promise<HandoffResult> {
  return handoffClaim(store, input.handoff, () => store.completeSupervisionHandoffFollowUpCas(input.handoff.id, input.pendingItemId, input.now));
}

/** Claim notifying the owner (stale claims may be re-taken, so a failed bell is retried). */
export async function claimHandoffNotify(
  store: CallSupervisionStore,
  input: { handoff: CallSupervisionHandoffRow; now: Date; staleBefore: Date }
): Promise<HandoffResult> {
  return handoffClaim(store, input.handoff, () => store.claimSupervisionHandoffNotifyCas(input.handoff.id, input.now, input.staleBefore));
}

/** The bell was saved: the handoff is notified. */
export async function completeHandoffNotify(store: CallSupervisionStore, input: { handoff: CallSupervisionHandoffRow; now: Date }): Promise<HandoffResult> {
  return handoffClaim(store, input.handoff, () => store.completeSupervisionHandoffNotifyCas(input.handoff.id, input.now));
}

/** The next owner (or a covering care manager) acknowledges. A retry returns the committed row. */
export async function acknowledgeHandoff(
  store: CallSupervisionStore,
  input: { handoff: CallSupervisionHandoffRow; userId: string; now: Date }
): Promise<HandoffResult> {
  let handoff = input.handoff;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (handoff.state !== 'awaiting_acknowledgement') return ok(handoff, true);
    const result = await casHandoff(store, handoff, 'acknowledged', {
      acknowledgedAt: input.now,
      acknowledgedByUserId: input.userId,
      updatedAt: input.now,
    });
    if (result.ok || result.code !== 'CONFLICT' || !result.current) return result;
    handoff = result.current;
  }
  return fail('CONFLICT', handoff);
}

/**
 * Human closure, the ONLY way a handoff's resolution leaves 'unresolved'.
 * Needs an acknowledged handoff and the version the closer saw.
 */
export async function closeHandoff(
  store: CallSupervisionStore,
  input: {
    handoff: CallSupervisionHandoffRow;
    userId: string;
    resolution: HandoffResolution;
    note: string | null;
    expectedVersion: number;
    now: Date;
  }
): Promise<HandoffResult> {
  const { handoff } = input;
  if (!(HANDOFF_CLOSE_RESOLUTIONS as readonly string[]).includes(input.resolution)) return fail('INVALID', handoff);
  if (input.note !== null && (typeof input.note !== 'string' || input.note.length > CLOSURE_NOTE_MAX)) return fail('INVALID', handoff);
  if (handoff.state === 'closed') {
    return handoff.closedByUserId === input.userId && handoff.resolution === input.resolution ? ok(handoff, true) : fail('BAD_EDGE', handoff);
  }
  if (handoff.state !== 'acknowledged') return fail('NOT_ACKNOWLEDGED', handoff);
  if (handoff.version !== input.expectedVersion) return fail('CONFLICT', handoff);
  return casHandoff(store, handoff, 'closed', {
    resolution: input.resolution,
    closedAt: input.now,
    closedByUserId: input.userId,
    closureNote: input.note && input.note.trim().length > 0 ? input.note.trim() : null,
    updatedAt: input.now,
  });
}

// ── audit ───────────────────────────────────────────────────────────────────

export type AuditKind =
  | 'call_created'
  | 'stream_authenticated'
  | 'stream_rejected'
  | 'transcript_viewed'
  | 'end_requested'
  | 'end_attempted'
  | 'question_asked'
  | 'question_unavailable'
  | 'question_answered'
  | 'question_answer_rejected'
  | 'question_expired'
  | 'question_cancelled'
  | 'question_delivered'
  | 'question_routed'
  | 'tool_rejected'
  | 'outcome_reported'
  | 'outcome_finalized'
  | 'telephony_status'
  | 'handoff_opened'
  | 'handoff_acknowledged'
  | 'handoff_closed'
  | 'transcript_purged'
  | 'subscription_denied';

/** Write one audit row (ids and codes only). Never throws; returns false when it could not be saved. */
export async function recordAudit(
  store: CallSupervisionStore,
  event: Omit<NewCallSupervisionEventRow, 'kind'> & { kind: AuditKind }
): Promise<boolean> {
  try {
    await store.insertSupervisionEvent(event);
    return true;
  } catch {
    return false;
  }
}
