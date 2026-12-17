/**
 * Tester workflow: placing a tester's call and reading how it ended.
 *
 * The dial is the Clinical Studio dial: `handleOutboundCallRequest` with the
 * tester's number as the explicit target (the synthetic patient's own number
 * is a placeholder). What is added here is the step bookkeeping that makes the
 * call the SAME call a patient on `ed_teachback_7day` gets:
 *
 *   - the step's own call variant and prompt guidance, read from its
 *     scheduled row (exactly what the protocol executor passes);
 *   - the row is staged before the dial (due now, claimed), so the ED prompt
 *     reads it as the running step and the every-minute pass never dials it;
 *   - before the check-in call the in-ED step is marked completed (so Heather
 *     asks "since your ED visit") and the patient's simulated clock is set two
 *     days after the visit (so the visit block says Day 2 and the first call's
 *     notes are dated two days ago, not "earlier today").
 *
 * Every side effect is injected, so the whole flow runs in memory in tests.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type {
  ScheduledProtocolTouchpoint,
  TesterCall,
  TesterCallStep,
  TesterCoachingCorrection,
  TesterSession,
} from '../../../../../packages/storage/src/schema';
import { resolveReviewCallStatus } from '../clinical-studio-review';
import { testerProgramOf } from './catalog';
import { headsUpTemplateFor, testerHeadsUpText } from './heads-up';
import { findStepTouchpoints } from './patient';
import {
  TESTER_CALL_STALE_MS,
  TESTER_DUPLICATE_CALL_WINDOW_MS,
  TESTER_FOLLOW_UP_DAYS,
  TESTER_NOTE_WAIT_MS,
} from './settings';
import {
  TesterStateError,
  canStartCall,
  latestCallForStep,
  openCoachedTesterCall,
  openTesterCall,
  openTesterCallback,
  recordTesterDial,
  resolveTesterCall,
  reviewCallForStep,
} from './state';
import type { TesterStore } from './store';

const logger = createLogger('tester-workflow');

/** A staged step is dated this far back (clock skew between servers must not hide it). */
export const STAGE_BACKDATE_MS = 60 * 1000;

export class TesterCallNotReadyError extends Error {
  constructor(public readonly retryAfterMs: number) {
    super('Heather is still finishing her notes from the first call.');
    this.name = 'TesterCallNotReadyError';
  }
}

export interface TesterCallDeps {
  store: TesterStore;
  listScheduledTouchpoints(patientProtocolId: string): Promise<ScheduledProtocolTouchpoint[]>;
  parkTouchpoint(touchpointId: string): Promise<boolean>;
  stageTouchpoint(touchpointId: string, now: Date): Promise<boolean>;
  /** Mark a step completed (patientProtocolRepository.markTouchpointExecuted). */
  completeTouchpoint(touchpointId: string, result: Record<string, unknown>): Promise<unknown>;
  setSimulatedNow(patientId: string, simulatedNow: Date): Promise<unknown>;
  /** True once the call note for this transcript is stored. */
  callNoteExists(transcriptId: string): Promise<boolean>;
  findStreamingSession(
    id: string
  ): Promise<{ status: string | null; transcriptId?: string | null; endedAt?: Date | string | null; endReason?: string | null } | null>;
  launchCall(input: {
    patientId: string;
    phoneNumber: string;
    initiatedBy: string;
    callVariant?: string;
    callGuidance?: string;
    /** HF runs (Dec 16, 2026): the call runs on the patient's simulated clock (weights dated on its day). */
    useDevPatientClock?: boolean;
  }): Promise<{ sessionId: string | null; callSid: string | null }>;
  gitSha(): string | null;
  rubricVersion(): Promise<number>;
  now?: () => Date;
  /** Dec 1, 2026: hang up a call the tester cancelled (best effort). */
  hangUp?(callSid: string): Promise<void>;
  /** Dec 1, 2026: the call's first words from the other end were a voicemail greeting. */
  transcriptIsVoicemail?(transcriptId: string): Promise<boolean>;
  /**
   * Dec 16, 2026: HF runs text the day's heads-up to the tester before the
   * first try of each call (heads-up.ts sendTesterHeadsUp). Never throws.
   */
  sendHeadsUp?(input: { patientId: string; phone: string; text: string; testerSessionId: string }): Promise<unknown>;
  /** Dec 1, 2026: the first inbound call to this test patient after `since` (the tester calling back). */
  findCallbackSession?(
    patientId: string,
    since: Date
  ): Promise<{ id: string; callSid?: string | null } | null>;
}

/** What the tester sees for a call that reached their voicemail. */
export const VOICEMAIL_PROBLEM = 'The call went to your voicemail, so Heather did not reach you.';
/** What the tester sees for a call they cancelled from the page. */
export const CANCELLED_PROBLEM = 'You cancelled the call.';

interface StepDefinition {
  touchpointId: string;
  callVariant?: string;
  callGuidance: string;
}

/** The step's variant and guidance, read the way the protocol executor reads them. */
export function stepDefinitionFromRow(row: Pick<ScheduledProtocolTouchpoint, 'id' | 'definitionSnapshot'>): StepDefinition {
  const snapshot = (row.definitionSnapshot ?? {}) as { purpose?: unknown; promptOverride?: unknown; callVariant?: unknown };
  const purpose = typeof snapshot.purpose === 'string' ? snapshot.purpose : '';
  const promptOverride = typeof snapshot.promptOverride === 'string' ? snapshot.promptOverride.trim() : '';
  const callVariant = typeof snapshot.callVariant === 'string' ? snapshot.callVariant.trim() : '';
  return {
    touchpointId: row.id,
    ...(callVariant && callVariant !== 'base' ? { callVariant } : {}),
    callGuidance: promptOverride || `Purpose: ${purpose.replace(/_/g, ' ')}`,
  };
}

export interface StartTesterCallResult {
  call: TesterCall;
  session: TesterSession;
  reused: boolean;
}

/** One Start press: stage the step, open the call row, dial the tester. */
export async function startTesterCall(
  input: { session: TesterSession; step: TesterCallStep },
  deps: TesterCallDeps
): Promise<StartTesterCallResult> {
  const { step } = input;
  const store = deps.store;
  const now = (deps.now ?? (() => new Date()))();
  const session = (await store.getSession(input.session.id)) ?? input.session;
  if (!session.patientId || !session.patientProtocolId) {
    throw new TesterStateError('not_found', 'This session has no patient yet.');
  }

  const calls = await store.listCallsForSession(session.id);

  // A second press while the phone is still ringing returns the call in flight.
  const latest = latestCallForStep(calls, step);
  if (
    latest &&
    latest.status === 'in_progress' &&
    now.getTime() - new Date(latest.createdAt).getTime() < TESTER_DUPLICATE_CALL_WINDOW_MS
  ) {
    return { call: latest, session, reused: true };
  }

  const allowed = canStartCall(session, calls, step);
  if (!allowed.ok) throw new TesterStateError(allowed.code, allowed.message);

  const rows = await deps.listScheduledTouchpoints(session.patientProtocolId);
  const steps = findStepTouchpoints(rows);
  const row = rows.find((candidate) => candidate.id === steps[step]);
  if (!row) throw new TesterStateError('not_found', 'This call is not set up for the session.');
  const definition = stepDefinitionFromRow(row);

  if (step === 'follow_up') {
    const firstCall = reviewCallForStep(calls, 'teach_back');
    if (!firstCall?.transcriptId) {
      throw new TesterStateError('wrong_stage', 'Finish the first call before the check-in call.');
    }
    // Heather's note from call 1 is written after the call. Wait for it (or
    // for the grace period) so the check-in starts with the first call in mind.
    const sinceFirstCall = now.getTime() - new Date(firstCall.updatedAt).getTime();
    if (sinceFirstCall < TESTER_NOTE_WAIT_MS) {
      const noteReady = await deps.callNoteExists(firstCall.transcriptId).catch(() => false);
      if (!noteReady) throw new TesterCallNotReadyError(Math.max(1000, TESTER_NOTE_WAIT_MS - sinceFirstCall));
    }
    // The in-ED step is behind the patient now.
    const teachBackRow = rows.find((candidate) => candidate.id === steps.teach_back);
    if (teachBackRow && teachBackRow.status === 'pending') {
      await deps.completeTouchpoint(teachBackRow.id, {
        executedAt: now.toISOString(),
        channel: 'call',
        source: 'tester_workflow',
      });
    }
    await deps.setSimulatedNow(session.patientId, new Date(now.getTime() + TESTER_FOLLOW_UP_DAYS * 24 * 60 * 60 * 1000));
  }

  // Hold, then stage: a row left claimed by an earlier attempt is reset first.
  // Staged a minute in the past, so the server that runs the call reads the
  // step as due even when its clock is a little behind this one.
  await deps.parkTouchpoint(definition.touchpointId);
  const staged = await deps.stageTouchpoint(definition.touchpointId, new Date(now.getTime() - STAGE_BACKDATE_MS));
  if (!staged) {
    logger.warn('Tester step could not be staged; the call runs without its running step', {
      callflowEvent: 'tester.step_not_staged',
      testerSessionId: session.id,
      step,
    });
  }

  const opened = await openTesterCall(store, session.id, {
    step,
    patientId: session.patientId,
    scheduledTouchpointId: definition.touchpointId,
    gitSha: deps.gitSha(),
    rubricVersion: await deps.rubricVersion().catch(() => 0),
  });

  // HF: the day's heads-up text, then the call (first try of the step only;
  // the protocol never re-texts for a retry).
  const isHf = testerProgramOf(session.caseKey) === 'hf';
  const headsUpTemplate = isHf && opened.call.attempt === 1 && deps.sendHeadsUp ? headsUpTemplateFor(rows, row) : null;
  if (headsUpTemplate && deps.sendHeadsUp) {
    await deps
      .sendHeadsUp({
        patientId: session.patientId,
        phone: session.phone,
        text: testerHeadsUpText(headsUpTemplate, session.firstName),
        testerSessionId: session.id,
      })
      .catch(() => undefined);
  }

  try {
    const launched = await deps.launchCall({
      patientId: session.patientId,
      phoneNumber: session.phone,
      initiatedBy: `tester:${session.id.slice(0, 8)}`,
      callGuidance: definition.callGuidance,
      ...(definition.callVariant ? { callVariant: definition.callVariant } : {}),
      ...(isHf ? { useDevPatientClock: true } : {}),
    });
    const call = await recordTesterDial(store, opened.call.id, {
      streamingSessionId: launched.sessionId,
      callSid: launched.callSid,
    });
    logger.info('Tester call placed', {
      callflowEvent: 'tester.call_placed',
      testerSessionId: session.id,
      testerCallId: call.id,
      step,
      attempt: call.attempt,
      streamingSessionId: launched.sessionId,
    });
    return { call, session: opened.session, reused: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await resolveTesterCall(store, opened.call.id, { status: 'failed', error: message }).catch(() => undefined);
    await deps.parkTouchpoint(definition.touchpointId).catch(() => undefined);
    logger.warn('Tester call could not be placed', {
      callflowEvent: 'tester.call_failed_to_place',
      testerSessionId: session.id,
      step,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    throw error;
  }
}

/**
 * Dec 14, 2026: a coached re-call. Heather calls the tester again for the same
 * step, on the same patient, with the tester's corrections added to her
 * instructions (read by the voice session from the call row, coaching.ts). An
 * extra call: the stage does not move and no try is used. The step is staged
 * exactly as for a normal call, and held again when the call ends.
 */
export async function startCoachedTesterCall(
  input: { session: TesterSession; rootCallId: string; coaching: TesterCoachingCorrection[] },
  deps: TesterCallDeps
): Promise<{ call: TesterCall; reused: boolean }> {
  const store = deps.store;
  const now = (deps.now ?? (() => new Date()))();
  const session = (await store.getSession(input.session.id)) ?? input.session;
  if (!session.patientId || !session.patientProtocolId) {
    throw new TesterStateError('not_found', 'This session has no patient yet.');
  }
  const calls = await store.listCallsForSession(session.id);
  // A second press while the phone is still ringing returns the call in flight.
  const inFlight = calls.find(
    (call) =>
      call.status === 'in_progress' &&
      call.coachedFromCallId === input.rootCallId &&
      now.getTime() - new Date(call.createdAt).getTime() < TESTER_DUPLICATE_CALL_WINDOW_MS
  );
  if (inFlight) return { call: inFlight, reused: true };

  const root = calls.find((call) => call.id === input.rootCallId);
  if (!root) throw new TesterStateError('not_found', 'Call not found');
  const rows = await deps.listScheduledTouchpoints(session.patientProtocolId);
  const steps = findStepTouchpoints(rows);
  const row = rows.find((candidate) => candidate.id === steps[root.step]);
  if (!row) throw new TesterStateError('not_found', 'This call is not set up for the session.');
  const definition = stepDefinitionFromRow(row);

  // Checked again inside (stage, tries, nothing in flight, corrections).
  const opened = await openCoachedTesterCall(store, session.id, {
    rootCallId: root.id,
    coaching: input.coaching,
    gitSha: deps.gitSha(),
    rubricVersion: await deps.rubricVersion().catch(() => 0),
  });

  await deps.parkTouchpoint(definition.touchpointId).catch(() => undefined);
  const staged = await deps
    .stageTouchpoint(definition.touchpointId, new Date(now.getTime() - STAGE_BACKDATE_MS))
    .catch(() => false);
  if (!staged) {
    logger.warn('Tester step could not be staged for a coached call', {
      callflowEvent: 'tester.step_not_staged',
      testerSessionId: session.id,
      step: root.step,
    });
  }

  try {
    const launched = await deps.launchCall({
      patientId: session.patientId,
      phoneNumber: session.phone,
      initiatedBy: `tester:${session.id.slice(0, 8)}`,
      callGuidance: definition.callGuidance,
      ...(definition.callVariant ? { callVariant: definition.callVariant } : {}),
      ...(testerProgramOf(session.caseKey) === 'hf' ? { useDevPatientClock: true } : {}),
    });
    const call = await recordTesterDial(store, opened.id, {
      streamingSessionId: launched.sessionId,
      callSid: launched.callSid,
    });
    logger.info('Tester coached call placed', {
      callflowEvent: 'tester.coached_call_placed',
      testerSessionId: session.id,
      testerCallId: call.id,
      coachedFromCallId: root.id,
      step: root.step,
      corrections: input.coaching.length,
      streamingSessionId: launched.sessionId,
    });
    return { call, reused: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await resolveTesterCall(store, opened.id, { status: 'failed', error: message }).catch(() => undefined);
    await deps.parkTouchpoint(definition.touchpointId).catch(() => undefined);
    logger.warn('Tester coached call could not be placed', {
      callflowEvent: 'tester.coached_call_failed_to_place',
      testerSessionId: session.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    throw error;
  }
}

/**
 * Bring an in-flight call up to date from its streaming session. Safe to call
 * on every poll: only the read that sees the call end changes anything.
 */
export async function refreshTesterCall(call: TesterCall, deps: TesterCallDeps): Promise<TesterCall> {
  if (call.status !== 'in_progress') return call;
  const now = (deps.now ?? (() => new Date()))();
  const streaming = call.streamingSessionId ? await deps.findStreamingSession(call.streamingSessionId) : null;
  let resolution = streaming ? resolveReviewCallStatus(streaming) : null;
  // Dec 1, 2026 (Jessica, Nov 30): she declined, her voicemail answered, and
  // Heather talked to it. That call has a transcript but never reached her.
  if (resolution?.status === 'ready' && deps.transcriptIsVoicemail) {
    const voicemail = await deps.transcriptIsVoicemail(resolution.transcriptId).catch(() => false);
    if (voicemail) resolution = { status: 'failed', error: VOICEMAIL_PROBLEM };
  }
  if (!resolution && now.getTime() - new Date(call.createdAt).getTime() > TESTER_CALL_STALE_MS) {
    resolution = { status: 'failed', error: 'The call did not finish.' };
  }
  if (!resolution) return call;

  const { call: resolved, changed } = await resolveTesterCall(deps.store, call.id, resolution);
  if (changed && resolved.scheduledTouchpointId) {
    // Hold the step again so a redo can stage it. It is marked completed when
    // the tester moves on (see completeTesterStep).
    await deps.parkTouchpoint(resolved.scheduledTouchpointId).catch(() => undefined);
  }
  return resolved;
}

/** The tester sent this step's answers: the step is behind the patient. */
export async function completeTesterStep(call: TesterCall, deps: TesterCallDeps): Promise<void> {
  if (!call.scheduledTouchpointId) return;
  const now = (deps.now ?? (() => new Date()))();
  await deps
    .completeTouchpoint(call.scheduledTouchpointId, {
      executedAt: now.toISOString(),
      channel: 'call',
      source: 'tester_workflow',
    })
    .catch((error: unknown) => {
      logger.warn('Tester step could not be marked completed', {
        callflowEvent: 'tester.step_not_completed',
        testerCallId: call.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
}

/**
 * Dec 1, 2026 (tester feedback): the tester declined the call and the page
 * stayed on "Heather is calling you" with no way out. Cancel hangs up the call
 * (best effort), records it as not reached, and frees the step for a retry.
 */
export async function cancelTesterCall(call: TesterCall, deps: TesterCallDeps): Promise<TesterCall> {
  if (call.status !== 'in_progress') return call;
  if (call.callSid && deps.hangUp) {
    await deps.hangUp(call.callSid).catch((error: unknown) => {
      logger.warn('Tester call could not be hung up (cancel still recorded)', {
        callflowEvent: 'tester.cancel_hangup_failed',
        testerCallId: call.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
  }
  const { call: resolved, changed } = await resolveTesterCall(deps.store, call.id, { status: 'failed', error: CANCELLED_PROBLEM });
  if (changed && resolved.scheduledTouchpointId) {
    await deps.parkTouchpoint(resolved.scheduledTouchpointId).catch(() => undefined);
  }
  logger.info('Tester cancelled a call', { callflowEvent: 'tester.call_cancelled', testerCallId: call.id, step: call.step });
  return resolved;
}

/**
 * Dec 1, 2026 (tester feedback): after a missed call the tester called Heather
 * back, and the callback did not appear in the test log. When the step's newest
 * call did not reach them and an inbound call to their test patient started
 * after it, that call becomes the step's call (state.ts openTesterCallback);
 * the usual refresh then moves the page on when it ends. Safe on every poll.
 */
export async function adoptTesterCallback(session: TesterSession, deps: TesterCallDeps): Promise<TesterCall | null> {
  if (!deps.findCallbackSession || !session.patientId) return null;
  const step: TesterCallStep | null = session.stage === 'call1' ? 'teach_back' : session.stage === 'call2' ? 'follow_up' : null;
  if (!step) return null;
  const calls = await deps.store.listCallsForSession(session.id);
  const latest = latestCallForStep(calls, step);
  if (!latest || latest.status !== 'failed') return null;
  const inbound = await deps.findCallbackSession(session.patientId, new Date(latest.createdAt)).catch(() => null);
  if (!inbound) return null;
  const adopted = await openTesterCallback(deps.store, session.id, {
    step,
    patientId: session.patientId,
    scheduledTouchpointId: latest.scheduledTouchpointId,
    streamingSessionId: inbound.id,
    callSid: inbound.callSid ?? null,
    gitSha: deps.gitSha(),
    rubricVersion: await deps.rubricVersion().catch(() => 0),
  });
  if (adopted) {
    logger.info('Tester callback taken as the step call', {
      callflowEvent: 'tester.callback_adopted',
      testerSessionId: session.id,
      testerCallId: adopted.id,
      step,
    });
    return refreshTesterCall(adopted, deps);
  }
  return null;
}
