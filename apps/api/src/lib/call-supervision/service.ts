/**
 * Live call supervision: the operations behind the REST routes and the socket.
 * Each one re-loads the rows, checks access server-side (access.ts) and acts
 * through the one writer. Bodies are parsed strictly (unknown keys refused)
 * and every action names the call it is about, so a screen showing another
 * call, or an older one, is refused instead of acting on the wrong call.
 * Out-of-scope reads are 404 (existence is never leaked); a visible call with
 * an action the viewer may not take is 403. Logs carry ids and codes only.
 */
import type { SupervisedCallView, SupervisionQuestionView, SupervisionTranscriptPage } from '../../../../../packages/common/src/call-supervision/types';
import {
  CLOSURE_NOTE_MAX,
  acknowledgeHandoff,
  answerQuestion,
  closeHandoff,
  isValidRequestKey,
  purgeTranscript,
  recordAudit,
} from '../../../../../packages/triage/src/call-supervision/state';
import type { SupervisionRoutingPort } from '../../../../../packages/triage/src/call-supervision/handoff';
import type { CallSupervisionCallRow } from '../../../../../packages/triage/src/call-supervision/store';
import { isTerminalLifecycle, type HandoffResolution } from '../../../../../packages/triage/src/call-supervision/types';
import { HANDOFF_CLOSE_RESOLUTIONS } from '../../../../../packages/common/src/call-supervision/types';
import { canPurgeTranscript, canViewCall, coveragePolicyForCall, isCoveringCareManager, type SupervisionActor } from './access';
import { endSupervisedCall } from './end-call';
import type { CallSupervisionHub } from './hub';
import type { SupervisedBridgeSession } from './live-session';
import type { TelephonyPort } from './telephony';
import { buildCallView, buildTranscriptPage, recordingFor, type ViewDeps } from './view';

export const PURGE_CONFIRM_PHRASE = 'DELETE TRANSCRIPT';
export const TRANSCRIPT_VIEW_AUDIT_EVERY_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ServiceDeps extends ViewDeps {
  hub: CallSupervisionHub;
  telephony: TelephonyPort;
  getSession(callId: string): SupervisedBridgeSession | null;
  now(): Date;
  log(event: string, data: Record<string, string | number | boolean | null>): void;
  /** The route's patient scope check (patientVisibleInScope on the patient row); runs on top of access.ts. */
  patientVisible?(patientId: string): Promise<boolean>;
  /** Routes questions End Call cancels to their owner at once (else the sweep does, within a minute). */
  routing?: SupervisionRoutingPort;
}

export type ServiceResult<T> =
  | { status: 200 | 202; body: T }
  | { status: 400 | 403 | 404 | 409 | 410 | 503; body: { error: string; code: string; [key: string]: unknown } };

const notFound = () => ({ status: 404 as const, body: { error: 'Not found', code: 'not_found' } });
const forbidden = (error: string) => ({ status: 403 as const, body: { error, code: 'forbidden' } });
const badRequest = (code: string) => ({ status: 400 as const, body: { error: 'Invalid request', code } });

type Spec = Record<string, (value: unknown) => boolean>;

/** A JSON object whose keys are all in the spec, and whose required keys are present and valid. */
function strictBody(body: unknown, spec: Spec, required: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!Object.prototype.hasOwnProperty.call(spec, key)) return null;
  for (const key of required) if (obj[key] === undefined) return null;
  for (const [key, value] of Object.entries(obj)) if (!spec[key](value)) return null;
  return obj;
}

const isUuid = (v: unknown) => typeof v === 'string' && UUID.test(v);
const isKey = (v: unknown) => isValidRequestKey(v);
const isVersion = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isShortKey = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,46}$/.test(v);

async function loadVisibleCall(callId: string, actor: SupervisionActor | null, deps: ServiceDeps): Promise<CallSupervisionCallRow | null> {
  if (!isUuid(callId)) return null;
  const call = await deps.store.findSupervisedCallById(callId);
  if (!call || !canViewCall(actor, call)) return null;
  if (deps.patientVisible && !(await deps.patientVisible(call.patientId).catch(() => false))) return null;
  return call;
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function listCallsForPatient(
  patientId: string,
  actor: SupervisionActor | null,
  deps: ServiceDeps
): Promise<ServiceResult<{ calls: SupervisedCallView[]; serverNow: string }>> {
  if (!isUuid(patientId)) return notFound();
  if (deps.patientVisible && !(await deps.patientVisible(patientId).catch(() => false))) return notFound();
  // The newest five, plus every call still in progress or whose handoff is not
  // closed, among the patient's PATIENT_CALLS_READ_LIMIT newest supervised calls
  // (an older open handoff keeps its follow-up item and bell notification).
  const rows = await deps.store.listSupervisedCallsForPatient(patientId, PATIENT_CALLS_READ_LIMIT);
  const visible = rows.filter((call) => canViewCall(actor, call));
  const keep: typeof visible = [];
  for (const [index, call] of visible.entries()) {
    // Newest first: the newest five, and any call not finalized yet (in progress or about to be).
    if (index < PATIENT_CALLS_SHOWN || call.observedOutcome === null) {
      keep.push(call);
      continue;
    }
    // An older, finalized call: only while its handoff is still open.
    const handoff = await deps.store.findSupervisionHandoffByCallId(call.id);
    if (handoff && handoff.state !== 'closed') keep.push(call);
  }
  const calls = await Promise.all(keep.map((call) => buildCallView(call, actor, deps)));
  return { status: 200, body: { calls, serverNow: deps.now().toISOString() } };
}

/** How many of a patient's newest supervised calls the list always returns. */
export const PATIENT_CALLS_SHOWN = 5;
/** How far back the list looks for calls still open (in progress, or a handoff not closed). */
export const PATIENT_CALLS_READ_LIMIT = 50;

export async function getCallView(callId: string, actor: SupervisionActor | null, deps: ServiceDeps): Promise<ServiceResult<{ call: SupervisedCallView }>> {
  const call = await loadVisibleCall(callId, actor, deps);
  if (!call) return notFound();
  return { status: 200, body: { call: await buildCallView(call, actor, deps) } };
}

const lastTranscriptAudit = new Map<string, number>();

/** Audit a transcript view (deduplicated per viewer and call, TRANSCRIPT_VIEW_AUDIT_EVERY_MS). */
export async function auditTranscriptView(call: CallSupervisionCallRow, actor: SupervisionActor, via: 'rest' | 'socket', deps: Pick<ServiceDeps, 'store' | 'now'>): Promise<void> {
  const key = `${actor.userId}:${call.id}`;
  const now = deps.now().getTime();
  const last = lastTranscriptAudit.get(key);
  if (last !== undefined && now - last < TRANSCRIPT_VIEW_AUDIT_EVERY_MS) return;
  lastTranscriptAudit.set(key, now);
  if (lastTranscriptAudit.size > 5000) lastTranscriptAudit.clear();
  await recordAudit(deps.store, {
    kind: 'transcript_viewed',
    actorKind: 'human',
    actorUserId: actor.userId,
    callId: call.id,
    organizationId: call.organizationId,
    patientId: call.patientId,
    detail: { via, role: actor.role },
    at: deps.now(),
  });
}

export function resetTranscriptAuditDedupe(): void {
  lastTranscriptAudit.clear();
}

export async function getTranscript(
  callId: string,
  actor: SupervisionActor | null,
  query: { afterCursor?: unknown; limit?: unknown },
  deps: ServiceDeps
): Promise<ServiceResult<SupervisionTranscriptPage>> {
  const call = await loadVisibleCall(callId, actor, deps);
  if (!call || !actor) return notFound();
  if (call.transcriptState === 'purged') return { status: 410, body: { error: 'Transcript deleted', code: 'purged' } };
  const after = Number(query.afterCursor ?? 0);
  const limit = Number(query.limit ?? 200);
  if (!Number.isFinite(after) || after < 0 || !Number.isFinite(limit)) return badRequest('bad_cursor');
  await auditTranscriptView(call, actor, 'rest', deps);
  return { status: 200, body: await buildTranscriptPage(call.id, after, limit, deps) };
}

export async function getRecording(callId: string, actor: SupervisionActor | null, deps: ServiceDeps): Promise<ServiceResult<{ recording: { status: string; label: string } }>> {
  const call = await loadVisibleCall(callId, actor, deps);
  if (!call) return notFound();
  return { status: 200, body: { recording: recordingFor(call) } };
}

// ── actions ─────────────────────────────────────────────────────────────────

export async function endCall(callId: string, actor: SupervisionActor | null, body: unknown, deps: ServiceDeps): Promise<ServiceResult<{ call: SupervisedCallView; idempotent: boolean; hangup: string }>> {
  const call = await loadVisibleCall(callId, actor, deps);
  if (!call || !actor) return notFound();
  if (!(actor.role === 'admin' || actor.role === 'case_manager')) return forbidden('Only a care manager or an admin can end a call.');
  const parsed = strictBody(body, { requestKey: isKey, callId: isUuid }, ['requestKey', 'callId']);
  if (!parsed) return badRequest('bad_body');
  if (parsed.callId !== call.id) return { status: 409, body: { error: 'This screen is showing a different call.', code: 'wrong_call' } };
  const result = await endSupervisedCall({ call, userId: actor.userId, requestKey: parsed.requestKey as string }, deps);
  deps.log('call_supervision.end_call', { callId: call.id, status: result.status, hangup: result.status === 'ending' ? result.hangup : null });
  if (result.status === 'invalid') return badRequest('bad_request_key');
  if (result.status === 'already_ended') {
    return { status: 409, body: { error: 'The call has already ended.', code: 'already_ended', call: await buildCallView(result.call, actor, deps) } };
  }
  if (result.status === 'conflict') return { status: 409, body: { error: 'The call changed. Reload and try again.', code: 'conflict' } };
  return { status: 202, body: { call: await buildCallView(result.call, actor, deps), idempotent: result.idempotent, hangup: result.hangup } };
}

export async function answer(
  questionId: string,
  actor: SupervisionActor | null,
  body: unknown,
  deps: ServiceDeps
): Promise<ServiceResult<{ question: SupervisionQuestionView; idempotent: boolean }>> {
  if (!isUuid(questionId) || !actor) return notFound();
  const question = await deps.store.findSupervisionQuestionById(questionId);
  if (!question) return notFound();
  const call = await loadVisibleCall(question.callId, actor, deps);
  if (!call) return notFound();
  const view = async () => (await buildCallView(call, actor, deps)).questions.find((q) => q.id === question.id) as SupervisionQuestionView;
  if (!isCoveringCareManager(actor, call, question.ownerUserId, question.coveragePolicy)) {
    return forbidden('Only the care manager who owns this question, or a covering care manager, can answer it.');
  }
  const parsed = strictBody(
    body,
    { submissionKey: isKey, choice: isShortKey, expectedVersion: isVersion, callId: isUuid },
    ['submissionKey', 'choice', 'callId']
  );
  if (!parsed) return badRequest('bad_body');
  if (parsed.callId !== call.id) return { status: 409, body: { error: 'This screen is showing a different call.', code: 'wrong_call' } };
  if (question.state === 'pending' && (call.actionsFrozenAt || isTerminalLifecycle(call.lifecycle))) {
    // The care team is ending the call (perhaps from another process), or it
    // ended: an answer could never reach Heather. A retry of an answer that was
    // committed earlier still gets its committed result (the question is not pending).
    deps.log('call_supervision.answer_rejected', { callId: call.id, questionId: question.id, code: 'CALL_ENDING' });
    return { status: 409, body: { error: 'The call is ending, so Heather cannot use an answer now.', code: 'call_ending', question: await view() } };
  }
  const now = deps.now();
  const result = await answerQuestion(deps.store, {
    question,
    userId: actor.userId,
    submissionKey: parsed.submissionKey as string,
    choice: parsed.choice as string,
    expectedVersion: parsed.expectedVersion as number | undefined,
    now,
  });
  if (!result.ok) {
    await recordAudit(deps.store, {
      kind: 'question_answer_rejected',
      actorKind: 'human',
      actorUserId: actor.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: question.id,
      detail: { code: result.code },
      at: now,
    });
    deps.log('call_supervision.answer_rejected', { callId: call.id, questionId: question.id, code: result.code });
    if (result.code === 'INVALID' || result.code === 'INVALID_ANSWER') return badRequest(result.code.toLowerCase());
    if (result.code === 'STORE_ERROR') return { status: 503, body: { error: 'Could not save the answer. Try again.', code: 'store_error' } };
    if (result.code === 'FROZEN') return { status: 409, body: { error: 'The call is ending, so Heather cannot use an answer now.', code: 'call_ending', question: await view() } };
    if (result.code === 'NOT_FOUND') return notFound();
    const code = result.code === 'EXPIRED' ? 'expired' : result.code === 'CONFLICT' ? 'stale' : 'already_decided';
    // Say only what happened: the fallback is mentioned only when it was handed to the call.
    const committed = result.current ?? (await deps.store.findSupervisionQuestionById(question.id).catch(() => null));
    const message =
      code === 'expired'
        ? committed?.deliveryKind === 'fallback'
          ? 'Too late: the time to answer has passed. Heather was given the fallback line, and the question goes to the owner as a follow-up item.'
          : 'Too late: the time to answer has passed. The question goes to the owner as a follow-up item.'
        : code === 'stale'
          ? 'This question changed since you opened it. Reload to see its current state.'
          : 'This question was already answered or closed.';
    return { status: 409, body: { error: message, code, question: await view() } };
  }
  if (!result.idempotent) {
    await recordAudit(deps.store, {
      kind: 'question_answered',
      actorKind: 'human',
      actorUserId: actor.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: question.id,
      detail: { choice: result.value.answer?.choice ?? null, version: result.value.version },
      at: now,
    });
    deps.log('call_supervision.question_answered', { callId: call.id, questionId: question.id });
  }
  const session = deps.getSession(call.id);
  if (session) void session.onQuestionChanged(question.id).catch(() => undefined);
  deps.hub.emitChanged(call.id);
  return { status: 200, body: { question: await view(), idempotent: Boolean(result.idempotent) } };
}

async function loadHandoffForActor(handoffId: string, actor: SupervisionActor | null, deps: ServiceDeps) {
  if (!isUuid(handoffId) || !actor) return null;
  const handoff = await deps.store.findSupervisionHandoffById(handoffId);
  if (!handoff) return null;
  const call = await loadVisibleCall(handoff.callId, actor, deps);
  return call ? { handoff, call } : null;
}

export async function acknowledge(handoffId: string, actor: SupervisionActor | null, body: unknown, deps: ServiceDeps): Promise<ServiceResult<{ call: SupervisedCallView; idempotent: boolean }>> {
  const loaded = await loadHandoffForActor(handoffId, actor, deps);
  if (!loaded || !actor) return notFound();
  const { handoff, call } = loaded;
  if (!isCoveringCareManager(actor, call, handoff.nextOwnerUserId, coveragePolicyForCall(call))) {
    return forbidden('Only the next owner, or a covering care manager, can acknowledge this handoff.');
  }
  const parsed = strictBody(body, { callId: isUuid }, ['callId']);
  if (!parsed) return badRequest('bad_body');
  if (parsed.callId !== call.id) return { status: 409, body: { error: 'This screen is showing a different call.', code: 'wrong_call' } };
  if (handoff.state === 'closed') return { status: 409, body: { error: 'This handoff is already closed.', code: 'already_closed', call: await buildCallView(call, actor, deps) } };
  const now = deps.now();
  const result = await acknowledgeHandoff(deps.store, { handoff, userId: actor.userId, now });
  if (!result.ok) return { status: 409, body: { error: 'The handoff changed. Reload and try again.', code: 'conflict' } };
  if (!result.idempotent) {
    await recordAudit(deps.store, {
      kind: 'handoff_acknowledged',
      actorKind: 'human',
      actorUserId: actor.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: handoff.id,
      at: now,
    });
  }
  deps.hub.emitChanged(call.id);
  return { status: 200, body: { call: await buildCallView(call, actor, deps), idempotent: Boolean(result.idempotent) } };
}

export async function close(handoffId: string, actor: SupervisionActor | null, body: unknown, deps: ServiceDeps): Promise<ServiceResult<{ call: SupervisedCallView; idempotent: boolean }>> {
  const loaded = await loadHandoffForActor(handoffId, actor, deps);
  if (!loaded || !actor) return notFound();
  const { handoff, call } = loaded;
  if (!isCoveringCareManager(actor, call, handoff.nextOwnerUserId, coveragePolicyForCall(call))) {
    return forbidden('Only the next owner, or a covering care manager, can close this handoff.');
  }
  const parsed = strictBody(
    body,
    {
      callId: isUuid,
      resolution: (v) => typeof v === 'string' && (HANDOFF_CLOSE_RESOLUTIONS as readonly string[]).includes(v),
      note: (v) => v === null || (typeof v === 'string' && v.length <= CLOSURE_NOTE_MAX),
      expectedVersion: isVersion,
    },
    ['callId', 'resolution', 'expectedVersion']
  );
  if (!parsed) return badRequest('bad_body');
  if (parsed.callId !== call.id) return { status: 409, body: { error: 'This screen is showing a different call.', code: 'wrong_call' } };
  const now = deps.now();
  const result = await closeHandoff(deps.store, {
    handoff,
    userId: actor.userId,
    resolution: parsed.resolution as HandoffResolution,
    note: (parsed.note as string | null | undefined) ?? null,
    expectedVersion: parsed.expectedVersion as number,
    now,
  });
  if (!result.ok) {
    const code = result.code === 'NOT_ACKNOWLEDGED' ? 'not_acknowledged' : result.code === 'CONFLICT' ? 'stale' : result.code === 'INVALID' ? 'invalid' : 'conflict';
    if (code === 'invalid') return badRequest('invalid');
    return {
      status: 409,
      body: {
        error: code === 'not_acknowledged' ? 'Acknowledge the handoff before closing it.' : 'The handoff changed. Review it again before closing.',
        code,
        call: await buildCallView(call, actor, deps),
      },
    };
  }
  if (!result.idempotent) {
    await recordAudit(deps.store, {
      kind: 'handoff_closed',
      actorKind: 'human',
      actorUserId: actor.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: handoff.id,
      detail: { resolution: result.value.resolution },
      at: now,
    });
  }
  deps.hub.emitChanged(call.id);
  return { status: 200, body: { call: await buildCallView(call, actor, deps), idempotent: Boolean(result.idempotent) } };
}

export async function purge(callId: string, actor: SupervisionActor | null, body: unknown, deps: ServiceDeps): Promise<ServiceResult<{ call: SupervisedCallView; turnsDeleted: number }>> {
  const call = await loadVisibleCall(callId, actor, deps);
  if (!call || !actor) return notFound();
  if (!canPurgeTranscript(actor)) return forbidden('Only an admin can delete a transcript.');
  const parsed = strictBody(body, { confirm: (v) => v === PURGE_CONFIRM_PHRASE }, ['confirm']);
  if (!parsed) return badRequest('confirm_phrase_required');
  // Only once the call is over (ended, or finalized after its end was never
  // confirmed): the rule the retention sweep uses. Live in another process, or
  // still dialing, is not over, and words saved later could never be reached.
  const over = isTerminalLifecycle(call.lifecycle) || call.observedOutcome !== null;
  if (deps.hub.isLive(call.id) || !over) return { status: 409, body: { error: 'The call is not over yet. Delete the transcript after it ends.', code: 'call_live' } };
  const now = deps.now();
  const result = await purgeTranscript(deps.store, call, now);
  if (!result.ok) return { status: 409, body: { error: 'The call changed. Reload and try again.', code: 'conflict' } };
  if (!result.idempotent) {
    await recordAudit(deps.store, {
      kind: 'transcript_purged',
      actorKind: 'human',
      actorUserId: actor.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      detail: { reason: 'admin_request', turnsDeleted: result.value.turnsDeleted },
      at: now,
    });
  }
  deps.hub.emitChanged(call.id);
  return { status: 200, body: { call: await buildCallView(result.value.call, actor, deps), turnsDeleted: result.value.turnsDeleted } };
}
