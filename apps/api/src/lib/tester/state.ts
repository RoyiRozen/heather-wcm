/**
 * Tester workflow: the ONE writer of tester_sessions and tester_calls.
 *
 * Every change to either table goes through this file (grep-enforced in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts). Stage moves follow the
 * edge table below; every update is a compare-and-set on `version`, retried
 * from a fresh read, so two presses or two polls never undo each other.
 *
 *   case ──start call 1──▶ call1 ──call ends with a transcript──▶ feedback1
 *   feedback1 ──answers sent──▶ call2 ──call ends with a transcript──▶ feedback2
 *   feedback2 ──answers sent──▶ wrapup ──final answers sent──▶ done
 *
 * A call that was missed or dropped leaves the stage where it is (the tester
 * retries). A redo of a finished call is allowed until its answers are sent.
 *
 * Dec 14, 2026: a coached re-call (coached_from_call_id set) is an EXTRA call
 * with the tester's corrections. It never moves the stage, never uses a try,
 * takes no answers, and the step helpers below (latest, review, tries) skip it.
 */
import type {
  TesterAnswerValue,
  TesterCall,
  TesterCoachingCorrection,
  TesterCallStep,
  TesterRole,
  TesterSession,
  TesterStage,
  TurnAnnotation,
} from '../../../../../packages/storage/src/schema';
import { MAX_COACHED_CALLS_PER_CALL, coachedCallsUsed, type CoachedStartRefusal } from './coaching-model';
import type { SanitizedCallFeedback } from './questions';
import { TESTER_CONSENT_VERSION, TESTER_MAX_ATTEMPTS_PER_STEP } from './settings';
import type { TesterStore } from './store';

export type TesterStateErrorCode =
  | 'not_found'
  | 'wrong_stage'
  | 'attempts_used'
  | 'call_not_ready'
  | 'call_in_flight'
  | 'answers_missing'
  | 'conflict';

export class TesterStateError extends Error {
  constructor(
    public readonly code: TesterStateErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'TesterStateError';
  }
}

/** The stages a call for this step may be started from. */
export const CALL_START_STAGES: Record<TesterCallStep, readonly TesterStage[]> = {
  teach_back: ['case', 'call1', 'feedback1'],
  follow_up: ['call2', 'feedback2'],
};

const STAGE_WHILE_CALLING: Record<TesterCallStep, TesterStage> = { teach_back: 'call1', follow_up: 'call2' };
const STAGE_AFTER_CALL: Record<TesterCallStep, TesterStage> = { teach_back: 'feedback1', follow_up: 'feedback2' };
const STAGE_AFTER_FEEDBACK: Record<TesterCallStep, TesterStage> = { teach_back: 'call2', follow_up: 'wrapup' };

const CAS_TRIES = 4;

async function casSession(
  store: TesterStore,
  id: string,
  change: (current: TesterSession) => Parameters<TesterStore['updateTesterSessionCas']>[2] | null
): Promise<TesterSession> {
  for (let attempt = 0; attempt < CAS_TRIES; attempt += 1) {
    const current = await store.getSession(id);
    if (!current) throw new TesterStateError('not_found', 'Session not found');
    const patch = change(current);
    if (!patch) return current;
    const updated = await store.updateTesterSessionCas(id, current.version, patch);
    if (updated) return updated;
  }
  throw new TesterStateError('conflict', 'The session changed while it was being saved');
}

async function casCall(
  store: TesterStore,
  id: string,
  change: (current: TesterCall) => Parameters<TesterStore['updateTesterCallCas']>[2] | null
): Promise<TesterCall> {
  for (let attempt = 0; attempt < CAS_TRIES; attempt += 1) {
    const current = await store.getCall(id);
    if (!current) throw new TesterStateError('not_found', 'Call not found');
    const patch = change(current);
    if (!patch) return current;
    const updated = await store.updateTesterCallCas(id, current.version, patch);
    if (updated) return updated;
  }
  throw new TesterStateError('conflict', 'The call changed while it was being saved');
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface CreateTesterSessionInput {
  firstName: string;
  lastName: string | null;
  phone: string;
  role: TesterRole;
  inviteCode: string | null;
  caseKey: string;
  visitorHash: string | null;
  now: Date;
}

export async function createTesterSession(store: TesterStore, input: CreateTesterSessionInput): Promise<TesterSession> {
  return store.insertTesterSession({
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone,
    role: input.role,
    inviteCode: input.inviteCode,
    caseKey: input.caseKey,
    stage: 'case',
    consentVersion: TESTER_CONSENT_VERSION,
    consentedAt: input.now,
    visitorHash: input.visitorHash,
  });
}

/** Link the synthetic patient once it exists. A session that already has one keeps it. */
export async function attachTesterPatient(
  store: TesterStore,
  sessionId: string,
  link: { patientId: string; patientProtocolId: string | null }
): Promise<TesterSession> {
  return casSession(store, sessionId, (current) =>
    current.patientId ? null : { patientId: link.patientId, patientProtocolId: link.patientProtocolId }
  );
}

/**
 * Change the number Heather dials for this tester (they mistyped it, or want
 * the call on another phone). Not while a call is ringing or live, and not
 * once the session is finished. Only the dial target changes: the synthetic
 * patient never carries the tester's number.
 */
export async function changeTesterPhone(store: TesterStore, sessionId: string, phone: string): Promise<TesterSession> {
  const calls = await store.listCallsForSession(sessionId);
  if (calls.some((call) => call.status === 'in_progress')) {
    throw new TesterStateError('call_in_flight', 'A call is in progress. Change the number once it ends.');
  }
  return casSession(store, sessionId, (current) => {
    if (current.stage === 'done') throw new TesterStateError('wrong_stage', 'This session is finished.');
    return current.phone === phone ? null : { phone };
  });
}

/**
 * Dec 7, 2026: play another case in this same run, before the first call. The
 * caller builds a fresh synthetic patient for the new case first; this swaps
 * the session onto it. Only on the case screen with no call ever placed, so a
 * run's calls and answers always belong to one case. The old patient is left
 * as it was (its held steps never dial).
 */
export async function changeTesterCase(
  store: TesterStore,
  sessionId: string,
  change: { caseKey: string; patientId: string; patientProtocolId: string | null }
): Promise<TesterSession> {
  const calls = await store.listCallsForSession(sessionId);
  if (calls.length > 0) throw new TesterStateError('wrong_stage', 'The case can only be changed before the first call.');
  return casSession(store, sessionId, (current) => {
    if (current.stage !== 'case') throw new TesterStateError('wrong_stage', 'The case can only be changed before the first call.');
    return { caseKey: change.caseKey, patientId: change.patientId, patientProtocolId: change.patientProtocolId };
  });
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/** A coached re-call: an extra call with the tester's corrections, outside the run. */
export function isCoachedCall(call: Pick<TesterCall, 'coachedFromCallId'>): boolean {
  return Boolean(call.coachedFromCallId);
}

/** The newest call of a step (the one the tester is on), or null. */
export function latestCallForStep(calls: TesterCall[], step: TesterCallStep): TesterCall | null {
  const forStep = calls.filter((call) => call.step === step && !isCoachedCall(call));
  return forStep.length > 0 ? forStep[forStep.length - 1] : null;
}

/** The call a step's answers belong to: the newest one that produced a transcript. */
export function reviewCallForStep(calls: TesterCall[], step: TesterCallStep): TesterCall | null {
  const ready = calls.filter((call) => call.step === step && call.status === 'ready' && !isCoachedCall(call));
  return ready.length > 0 ? ready[ready.length - 1] : null;
}

/**
 * Tries used for a step: calls that were actually dialed (or are being dialed
 * right now). A call that could not be placed at all (outreach on hold, the
 * phone provider down) does not cost the tester a try.
 */
export function attemptsUsed(calls: TesterCall[], step: TesterCallStep): number {
  return calls.filter(
    (call) => call.step === step && !isCoachedCall(call) && (call.streamingSessionId !== null || call.status === 'in_progress')
  ).length;
}

export function canStartCall(
  session: Pick<TesterSession, 'stage'>,
  calls: TesterCall[],
  step: TesterCallStep
): { ok: true } | { ok: false; code: TesterStateErrorCode; message: string } {
  if (!CALL_START_STAGES[step].includes(session.stage)) {
    return {
      ok: false,
      code: 'wrong_stage',
      message:
        step === 'follow_up'
          ? 'Finish the first call and its questions before the check-in call.'
          : 'This call is already behind you.',
    };
  }
  if (attemptsUsed(calls, step) >= TESTER_MAX_ATTEMPTS_PER_STEP) {
    return { ok: false, code: 'attempts_used', message: 'You have used all the tries for this call.' };
  }
  return { ok: true };
}

/** Open a call row for a Start press and move the session into the calling stage. */
export async function openTesterCall(
  store: TesterStore,
  sessionId: string,
  input: {
    step: TesterCallStep;
    patientId: string;
    scheduledTouchpointId: string | null;
    gitSha: string | null;
    rubricVersion: number;
  }
): Promise<{ session: TesterSession; call: TesterCall }> {
  const session = await store.getSession(sessionId);
  if (!session) throw new TesterStateError('not_found', 'Session not found');
  const calls = await store.listCallsForSession(sessionId);
  const allowed = canStartCall(session, calls, input.step);
  if (!allowed.ok) throw new TesterStateError(allowed.code, allowed.message);

  const call = await store.insertTesterCall({
    testerSessionId: sessionId,
    step: input.step,
    attempt: calls.filter((call) => call.step === input.step && !isCoachedCall(call)).length + 1,
    patientId: input.patientId,
    scheduledTouchpointId: input.scheduledTouchpointId,
    gitSha: input.gitSha,
    rubricVersion: input.rubricVersion,
    status: 'in_progress',
  });
  const moved = await casSession(store, sessionId, (current) =>
    current.stage === STAGE_WHILE_CALLING[input.step] ? null : { stage: STAGE_WHILE_CALLING[input.step] }
  );
  return { session: moved, call };
}

/**
 * Dec 1, 2026 (tester feedback): the tester missed Heather's call and called
 * her back. That inbound call becomes this step's call (it is the conversation
 * the tester had), so it shows in the test log and its questions follow. It
 * is taken even when every try is used (the tester placed it). Only while the
 * step is being called and its newest call did not reach them.
 */
export async function openTesterCallback(
  store: TesterStore,
  sessionId: string,
  input: {
    step: TesterCallStep;
    patientId: string;
    scheduledTouchpointId: string | null;
    streamingSessionId: string;
    callSid: string | null;
    gitSha: string | null;
    rubricVersion: number;
  }
): Promise<TesterCall | null> {
  const session = await store.getSession(sessionId);
  if (!session || session.stage !== STAGE_WHILE_CALLING[input.step]) return null;
  const calls = await store.listCallsForSession(sessionId);
  if (calls.some((call) => call.streamingSessionId === input.streamingSessionId)) return null;
  const latest = latestCallForStep(calls, input.step);
  if (!latest || latest.status !== 'failed') return null;
  return store.insertTesterCall({
    testerSessionId: sessionId,
    step: input.step,
    attempt: calls.filter((call) => call.step === input.step && !isCoachedCall(call)).length + 1,
    patientId: input.patientId,
    scheduledTouchpointId: input.scheduledTouchpointId,
    gitSha: input.gitSha,
    rubricVersion: input.rubricVersion,
    status: 'in_progress',
    streamingSessionId: input.streamingSessionId,
    callSid: input.callSid,
  });
}

/**
 * May Heather call again with the tester's corrections for this call? Only
 * for a finished original call, while its questions are open (the stage right
 * after it), with no call in flight, under 3 coached re-calls, and with at
 * least one correction.
 */
export function canStartCoachedCall(
  session: Pick<TesterSession, 'stage'>,
  calls: TesterCall[],
  root: TesterCall,
  correctionCount: number
): { ok: true } | { ok: false; code: CoachedStartRefusal } {
  if (isCoachedCall(root)) return { ok: false, code: 'is_coached' };
  if (root.status !== 'ready') return { ok: false, code: 'not_finished' };
  if (session.stage !== STAGE_AFTER_CALL[root.step]) return { ok: false, code: 'wrong_stage' };
  if (calls.some((call) => call.status === 'in_progress')) return { ok: false, code: 'call_in_flight' };
  if (coachedCallsUsed(calls, root.id) >= MAX_COACHED_CALLS_PER_CALL) return { ok: false, code: 'limit_reached' };
  if (correctionCount <= 0) return { ok: false, code: 'no_corrections' };
  return { ok: true };
}

export class TesterCoachedCallRefused extends Error {
  constructor(public readonly code: CoachedStartRefusal) {
    super(code);
    this.name = 'TesterCoachedCallRefused';
  }
}

/** Open a coached re-call row. The stage does not move. */
export async function openCoachedTesterCall(
  store: TesterStore,
  sessionId: string,
  input: {
    rootCallId: string;
    coaching: TesterCoachingCorrection[];
    gitSha: string | null;
    rubricVersion: number;
  }
): Promise<TesterCall> {
  const session = await store.getSession(sessionId);
  if (!session) throw new TesterStateError('not_found', 'Session not found');
  const calls = await store.listCallsForSession(sessionId);
  const root = calls.find((call) => call.id === input.rootCallId);
  if (!root) throw new TesterStateError('not_found', 'Call not found');
  const allowed = canStartCoachedCall(session, calls, root, input.coaching.length);
  if (!allowed.ok) throw new TesterCoachedCallRefused(allowed.code);
  return store.insertTesterCall({
    testerSessionId: sessionId,
    step: root.step,
    attempt: calls.filter((call) => call.coachedFromCallId === root.id).length + 1,
    patientId: root.patientId,
    scheduledTouchpointId: root.scheduledTouchpointId,
    gitSha: input.gitSha,
    rubricVersion: input.rubricVersion,
    status: 'in_progress',
    coachedFromCallId: root.id,
    coaching: input.coaching,
  });
}

export async function recordTesterDial(
  store: TesterStore,
  callId: string,
  dial: { streamingSessionId: string | null; callSid: string | null }
): Promise<TesterCall> {
  return casCall(store, callId, () => ({ streamingSessionId: dial.streamingSessionId, callSid: dial.callSid }));
}

export type TesterCallResolution = { status: 'ready'; transcriptId: string } | { status: 'failed'; error: string };

/**
 * Record how a call ended. Only an 'in_progress' call changes; a second
 * resolution of the same call is a no-op, so polls can call this freely.
 * A call that ended with a transcript moves the session to that call's
 * questions (unless the tester has already moved further).
 */
export async function resolveTesterCall(
  store: TesterStore,
  callId: string,
  resolution: TesterCallResolution
): Promise<{ call: TesterCall; changed: boolean }> {
  let changed = false;
  const call = await casCall(store, callId, (current) => {
    if (current.status !== 'in_progress') {
      changed = false;
      return null;
    }
    changed = true;
    return resolution.status === 'ready'
      ? { status: 'ready', transcriptId: resolution.transcriptId, error: null }
      : { status: 'failed', error: resolution.error.slice(0, 500) };
  });
  if (changed && call.status === 'ready' && !isCoachedCall(call)) {
    await casSession(store, call.testerSessionId, (current) =>
      current.stage === STAGE_WHILE_CALLING[call.step] ? { stage: STAGE_AFTER_CALL[call.step] } : null
    );
  }
  return { call, changed };
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

/** Save answers for a finished call. `complete` also moves the session on. */
export async function saveTesterCallFeedback(
  store: TesterStore,
  callId: string,
  feedback: SanitizedCallFeedback,
  options: { complete: boolean; missing: string[]; now: Date }
): Promise<{ call: TesterCall; session: TesterSession }> {
  const existing = await store.getCall(callId);
  if (!existing) throw new TesterStateError('not_found', 'Call not found');
  if (existing.status !== 'ready') throw new TesterStateError('call_not_ready', 'This call has no transcript to answer about.');
  if (isCoachedCall(existing)) throw new TesterStateError('wrong_stage', 'A coached call has no questions.');
  if (options.complete && options.missing.length > 0) {
    throw new TesterStateError('answers_missing', `Still to answer: ${options.missing.join(', ')}`);
  }

  const call = await casCall(store, callId, (current) => ({
    answers: feedback.answers,
    verdicts: feedback.verdicts,
    overall: feedback.overall,
    wouldHaveSaidText: feedback.wouldHaveSaidText,
    feedbackStatus: options.complete || current.feedbackStatus === 'complete' ? 'complete' : 'draft',
    feedbackCompletedAt: options.complete ? (current.feedbackCompletedAt ?? options.now) : current.feedbackCompletedAt,
  }));

  let session = await store.getSession(call.testerSessionId);
  if (!session) throw new TesterStateError('not_found', 'Session not found');
  if (options.complete) {
    session = await casSession(store, call.testerSessionId, (current) =>
      current.stage === STAGE_AFTER_CALL[call.step] ? { stage: STAGE_AFTER_FEEDBACK[call.step] } : null
    );
  }
  return { call, session };
}

/** Replace the line grades for a finished call. */
export async function saveTesterAnnotations(
  store: TesterStore,
  callId: string,
  annotations: TurnAnnotation[]
): Promise<TesterCall> {
  const existing = await store.getCall(callId);
  if (!existing) throw new TesterStateError('not_found', 'Call not found');
  if (existing.status !== 'ready') throw new TesterStateError('call_not_ready', 'This call has no transcript to grade.');
  if (isCoachedCall(existing)) throw new TesterStateError('wrong_stage', 'A coached call is not graded here.');
  return casCall(store, callId, () => ({ turnAnnotations: annotations }));
}

/** The closing answers. `complete` finishes the session. */
export async function saveTesterFinalFeedback(
  store: TesterStore,
  sessionId: string,
  answers: Record<string, TesterAnswerValue>,
  options: { complete: boolean; missing: string[]; now: Date }
): Promise<TesterSession> {
  if (options.complete && options.missing.length > 0) {
    throw new TesterStateError('answers_missing', `Still to answer: ${options.missing.join(', ')}`);
  }
  return casSession(store, sessionId, (current) => {
    if (current.stage !== 'wrapup' && current.stage !== 'done') {
      throw new TesterStateError('wrong_stage', 'The closing questions come after both calls.');
    }
    const email = typeof answers.email === 'string' ? answers.email.slice(0, 200) : current.email;
    return {
      finalFeedback: answers,
      email,
      ...(options.complete ? { stage: 'done' as const, completedAt: current.completedAt ?? options.now } : {}),
    };
  });
}
