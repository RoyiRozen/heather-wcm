/**
 * Live call supervision: the care-team End Call.
 *
 * Order matters and each step is honest about what it did:
 *   1. compare-and-set the call to 'ending' with the request key (a retry with
 *      the same key, or a second request while it is ending, changes nothing);
 *   2. freeze the live session in this process (no further tool actions,
 *      audio cleared) and cancel the call's pending questions in the database
 *      whichever process holds the call (an answer can no longer be taken),
 *      routing each to its owner;
 *   3. hang up through the existing voice client (REST). Only if that fails
 *      and the media link is in this process, close our media link (with a
 *      bare <Connect> Twilio then ends the call). A failed hang-up is retried
 *      by a later request, at most MAX_HANGUP_ATTEMPTS in all; each retry is
 *      claimed first, so concurrent requests cannot exceed the bound;
 *   4. the call reads 'ending' until telephony confirms it ended (or the sweep
 *      marks it 'not confirmed'). Nothing already committed on the call is
 *      undone, and the response never says otherwise.
 */
import { routeQuestionToOwner, type SupervisionRoutingPort } from '../../../../../packages/triage/src/call-supervision/handoff';
import { cancelQuestion, claimEndRetry, recordAudit, recordEndAttempt, requestEndCall } from '../../../../../packages/triage/src/call-supervision/state';
import type { CallSupervisionCallRow, CallSupervisionStore } from '../../../../../packages/triage/src/call-supervision/store';
import { isTerminalLifecycle } from '../../../../../packages/triage/src/call-supervision/types';
import type { CallSupervisionHub } from './hub';
import type { SupervisedBridgeSession } from './live-session';
import type { TelephonyPort } from './telephony';

export const MAX_HANGUP_ATTEMPTS = 3;

export interface EndCallDeps {
  store: CallSupervisionStore;
  hub: CallSupervisionHub;
  telephony: TelephonyPort;
  getSession(callId: string): SupervisedBridgeSession | null;
  now(): Date;
  /** Routes the questions End Call cancels to their owner now; without it the every-minute sweep does. */
  routing?: SupervisionRoutingPort;
}

export type EndCallResult =
  | { status: 'ending'; call: CallSupervisionCallRow; idempotent: boolean; hangup: 'sent' | 'failed' | 'media_closed' | 'not_needed' | 'already_requested' }
  | { status: 'already_ended'; call: CallSupervisionCallRow }
  | { status: 'invalid' }
  | { status: 'conflict'; call: CallSupervisionCallRow | null };

export async function endSupervisedCall(
  input: { call: CallSupervisionCallRow; userId: string; requestKey: string },
  deps: EndCallDeps
): Promise<EndCallResult> {
  const now = deps.now();
  const requested = await requestEndCall(deps.store, input.call, { userId: input.userId, requestKey: input.requestKey, now });
  if (!requested.ok) {
    if (requested.code === 'ALREADY_ENDED' && requested.current) return { status: 'already_ended', call: requested.current };
    if (requested.code === 'INVALID') return { status: 'invalid' };
    return { status: 'conflict', call: requested.current ?? null };
  }
  let call = requested.value;
  const session = deps.getSession(call.id);
  let counted = false;

  if (requested.idempotent) {
    // Retry of the same request, or a second request while ending. Only a
    // failed earlier hang-up is tried again, and only after claiming the attempt.
    if (isTerminalLifecycle(call.lifecycle)) return { status: 'ending', call, idempotent: true, hangup: 'already_requested' };
    // A session that attached in this process since the first request (or that
    // the first request's process could not reach) is frozen now too.
    await session?.freeze();
    const due = call.endLastError !== null && call.endAttempts < MAX_HANGUP_ATTEMPTS && call.callSid !== null;
    if (!due) return { status: 'ending', call, idempotent: true, hangup: 'already_requested' };
    const claimed = await claimEndRetry(deps.store, call, { maxAttempts: MAX_HANGUP_ATTEMPTS, now });
    if (!claimed.ok) return { status: 'ending', call: claimed.current ?? call, idempotent: true, hangup: 'already_requested' };
    call = claimed.value;
    counted = true;
  } else {
    await session?.freeze();
    await recordAudit(deps.store, {
      kind: 'end_requested',
      actorKind: 'human',
      actorUserId: input.userId,
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      detail: { lifecycle: call.lifecycle },
      at: now,
    });
    await cancelPendingQuestions(call, now, deps);
  }

  if (call.lifecycle === 'canceled') {
    // Never dialed: nothing to hang up.
    deps.hub.emitChanged(call.id);
    return { status: 'ending', call, idempotent: Boolean(requested.idempotent), hangup: 'not_needed' };
  }

  let hangup: 'sent' | 'failed' | 'media_closed' = 'failed';
  let errorCode: string | null = null;
  if (call.callSid) {
    const result = await deps.telephony.hangUp(call.callSid);
    if (result.ok) hangup = 'sent';
    else errorCode = result.code;
  } else {
    errorCode = 'no_call_sid';
  }
  if (hangup !== 'sent' && session) {
    session.closeMediaForEnd();
    hangup = 'media_closed';
  }
  const attempt = await recordEndAttempt(deps.store, call, { errorCode: hangup === 'sent' ? null : errorCode, now: deps.now(), counted });
  if (attempt.ok) call = attempt.value;
  await recordAudit(deps.store, {
    kind: 'end_attempted',
    actorKind: 'system',
    actorUserId: input.userId,
    callId: call.id,
    organizationId: call.organizationId,
    patientId: call.patientId,
    detail: { hangup, errorCode },
    at: deps.now(),
  });
  deps.hub.emitChanged(call.id);
  return { status: 'ending', call, idempotent: Boolean(requested.idempotent), hangup };
}

/**
 * Cancel the call's pending questions in the database (reason call_ending) and
 * route each to its owner. The live session's freeze does the same when it is
 * in this process; this covers a session held by another process, so an
 * answer can never be taken for a call the care team is ending. Idempotent.
 */
async function cancelPendingQuestions(call: CallSupervisionCallRow, now: Date, deps: EndCallDeps): Promise<void> {
  const questions = await deps.store.listSupervisionQuestionsForCall(call.id).catch(() => []);
  for (const question of questions) {
    if (question.state !== 'pending') continue;
    const cancelled = await cancelQuestion(deps.store, { question, reason: 'call_ending', now });
    if (!cancelled.ok || cancelled.idempotent) continue;
    await recordAudit(deps.store, {
      kind: 'question_cancelled',
      actorKind: 'system',
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      refId: question.id,
      detail: { reason: 'call_ending' },
      at: now,
    });
    if (deps.routing) {
      await routeQuestionToOwner({ store: deps.store, routing: deps.routing }, cancelled.value, call, now).catch(() => null);
    }
  }
}
