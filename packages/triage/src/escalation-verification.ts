/**
 * Escalation verification loop — the ONE place `escalations.verificationState`
 * is written (Laura's units, Waves 4–5).
 *
 * State machine:
 *
 *   none ──(care team confirms a disposition)──▶ action_window
 *   action_window ──(action window elapses; sweep)──▶ confirmation_due
 *                    └─ schedules ONE verification callback touchpoint
 *   confirmation_due ──(callback tool / care team confirms it happened)──▶ confirmed
 *   confirmation_due ──(unreached after the retry ladder, outcome contradicts
 *                       the plan, or the confirmation times out)──▶ exception
 *                    └─ creates ONE care-team pending item with the attempt log
 *
 * Every transition goes through `transitionVerificationState` (allowed edges +
 * compare-and-set write), so two sweeps racing on the same escalation can't
 * both advance it. Nothing else may call
 * `escalationRepository.setVerificationState`.
 *
 * `confirmed` closes the loop: linked pending items get verifiedAt +
 * verificationMethod, and dispositionOutcome/confirmedAt/confirmedVia are set.
 * Exceptions are the ONLY thing that adds to the care team's queue.
 *
 * The callback is an outbound call like any other: it is a
 * scheduledProtocolTouchpoints row on the patient's active (or ad-hoc)
 * protocol, created through patientProtocolRepository.addTouchpointToProtocol
 * — the single place a touchpoint is created, which enforces the daily call
 * cap — clamped into the patient's calling window, and skipped for opted-out
 * patients. call-retry.ts's ladder handles not-reached outcomes (retries clone
 * the touchpoint, and with it the `verificationEscalationId` tag).
 *
 * FEATURE_VERIFICATION_CALLBACK (default OFF): with the flag off no state ever
 * leaves 'none' — the one-tap confirm still records the disposition, the sweep
 * is not entered, and the confirm tool is not advertised.
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { createLogger } from '../../common/src/logger';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { careSettingRepository } from '../../storage/src/repositories/care-setting-repository';
import {
  patientProtocolRepository,
  DailyCallLimitError,
} from '../../storage/src/repositories/patient-protocol-repository';
import { clampToCallWindow, DEFAULT_CALL_WINDOW } from '../../storage/src/lib/local-time';
import { keepPromiseOnClose } from '../../storage/src/lib/heather-promise-close';
import { isPatientOutreachStopped } from '../../storage/src/lib/patient-outreach-stop';
import { isNotReachedOutcome } from '../../scheduler/src/call-retry';
import type {
  CareSettingType,
  DispositionOutcome,
  Escalation,
  EscalationVerificationState,
} from '../../storage/src/db';
import { verificationActionWindowMinutes, type VerificationSweepSummary } from './escalation-sla';
import type { EscalationLevel } from './escalation-zones';
import { CARE_SETTING_TYPE_LABELS } from './disposition-routing';

const logger = createLogger('escalation-verification');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isVerificationCallbackEnabled(): boolean {
  const raw = process.env.FEATURE_VERIFICATION_CALLBACK;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** Purpose stored on the callback touchpoint (addTouchpointToProtocol prefixes `manual_`). */
export const VERIFICATION_TOUCHPOINT_PURPOSE = 'escalation_verification';
export const VERIFICATION_TOUCHPOINT_CALL_VARIANT = 'escalation_verification';
/** Snapshot tag that links a callback (and its retries) back to the escalation. */
export const VERIFICATION_SNAPSHOT_TAG = 'verificationEscalationId';

/** After this long in confirmation_due with no answer either way → exception. */
export function verificationConfirmationTimeoutHours(): number {
  const parsed = Number.parseInt(process.env.VERIFICATION_CONFIRMATION_TIMEOUT_HOURS || '48', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 48;
}

/* --------------------------------------------------------------------------
 * State machine core
 * ----------------------------------------------------------------------- */

/** Allowed edges. Anything not listed is rejected (returns null, logs). */
export const VERIFICATION_TRANSITIONS: Record<EscalationVerificationState, EscalationVerificationState[]> = {
  none: ['action_window'],
  action_window: ['confirmation_due', 'confirmed', 'exception'],
  confirmation_due: ['confirmed', 'exception'],
  confirmed: [],
  exception: [],
};

export function isVerificationTransitionAllowed(
  from: EscalationVerificationState,
  to: EscalationVerificationState
): boolean {
  return VERIFICATION_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface VerificationAttempt {
  at: string;
  kind: 'callback' | 'care_team' | 'sweep' | 'system';
  outcome: string;
  note?: string | null;
}

/**
 * Compare-and-set transition. Returns the updated row, or null when the edge
 * is not allowed / the row is not in `from` anymore (benign race) / the row
 * does not exist. Optionally appends an attempt-log entry first so the log
 * explains the transition.
 */
export async function transitionVerificationState(
  escalationId: string,
  from: EscalationVerificationState,
  to: EscalationVerificationState,
  opts?: { at?: Date; attempt?: VerificationAttempt }
): Promise<Escalation | null> {
  if (!isVerificationTransitionAllowed(from, to)) {
    logger.warn('Rejected verification transition (edge not allowed)', { escalationId, from, to });
    return null;
  }
  if (opts?.attempt) {
    await escalationRepository.appendVerificationAttempt(escalationId, opts.attempt);
  }
  const updated = await escalationRepository.setVerificationState(escalationId, to, {
    expectedFrom: from,
    at: opts?.at,
  });
  if (!updated) {
    logger.info('Verification transition lost CAS race or row missing', { escalationId, from, to });
    return null;
  }
  logger.info('Verification state transition', { escalationId, from, to });
  return updated;
}

/**
 * Wave 4 entry point: the care team confirmed a disposition. Arms the loop
 * (none → action_window) when the flag is on; otherwise leaves the row at
 * 'none' and reports why, so the caller can surface it honestly.
 */
export async function enterActionWindow(
  escalation: Pick<Escalation, 'id' | 'verificationState'>,
  opts?: { at?: Date; userId?: string | null }
): Promise<{ state: EscalationVerificationState; armed: boolean; reason?: string }> {
  if (!isVerificationCallbackEnabled()) {
    return { state: escalation.verificationState, armed: false, reason: 'flag_off' };
  }
  if (escalation.verificationState !== 'none') {
    return { state: escalation.verificationState, armed: false, reason: 'already_armed' };
  }
  const updated = await transitionVerificationState(escalation.id, 'none', 'action_window', {
    at: opts?.at,
    attempt: {
      at: (opts?.at ?? new Date()).toISOString(),
      kind: 'care_team',
      outcome: 'disposition_confirmed',
      note: opts?.userId ? `by user ${opts.userId}` : null,
    },
  });
  if (!updated) return { state: escalation.verificationState, armed: false, reason: 'race' };
  return { state: updated.verificationState, armed: true };
}

/* --------------------------------------------------------------------------
 * Outcome semantics
 * ----------------------------------------------------------------------- */

/** Outcomes that CONTRADICT the plan — the patient did not get the care that was arranged. */
export const CONTRADICTING_OUTCOMES: ReadonlySet<DispositionOutcome> = new Set<DispositionOutcome>(['no_show']);

export function outcomeContradictsPlan(outcome: DispositionOutcome): boolean {
  return CONTRADICTING_OUTCOMES.has(outcome);
}

const OUTCOME_VALUES: DispositionOutcome[] = [
  'seen_same_day',
  'treat_and_release',
  'admitted',
  'no_show',
  'resolved_no_visit',
  'pending',
];

export function isDispositionOutcome(value: unknown): value is DispositionOutcome {
  return typeof value === 'string' && (OUTCOME_VALUES as string[]).includes(value) && value !== 'pending';
}

/**
 * Record what actually happened (from a callback or the care team) and close
 * the loop: → confirmed (linked pending items verified) or → exception when
 * the outcome contradicts the plan (one care-team item raised).
 */
export async function confirmOutcome(
  escalationId: string,
  input: {
    outcome: DispositionOutcome;
    via: 'callback' | 'care_team' | 'record';
    note?: string | null;
    at?: Date;
  }
): Promise<{ status: 'confirmed' | 'exception' | 'ignored'; state: EscalationVerificationState; reason?: string }> {
  const escalation = await escalationRepository.findById(escalationId);
  if (!escalation) return { status: 'ignored', state: 'none', reason: 'not_found' };
  const from = escalation.verificationState;
  if (from !== 'action_window' && from !== 'confirmation_due') {
    return { status: 'ignored', state: from, reason: `not_open:${from}` };
  }
  const at = input.at ?? new Date();

  await escalationRepository.setDispositionOutcome(escalationId, {
    outcome: input.outcome,
    confirmedVia: input.via,
    at,
  });

  if (outcomeContradictsPlan(input.outcome)) {
    const raised = await raiseException(escalation, {
      reason: `outcome_${input.outcome}`,
      via: input.via,
      note: input.note ?? null,
      at,
    });
    return raised ? { status: 'exception', state: 'exception' } : { status: 'ignored', state: from, reason: 'race' };
  }

  const updated = await transitionVerificationState(escalationId, from, 'confirmed', {
    at,
    attempt: {
      at: at.toISOString(),
      kind: input.via === 'callback' ? 'callback' : 'care_team',
      outcome: input.outcome,
      note: input.note ?? null,
    },
  });
  if (!updated) return { status: 'ignored', state: from, reason: 'race' };

  // Close the loop on anything linked to this escalation.
  const method = input.via === 'callback' ? 'callback' : input.via === 'record' ? 'record_reread' : 'care_team_confirm';
  const linked = await pendingItemRepository.findByEscalationId(escalationId).catch(() => []);
  for (const item of linked) {
    await pendingItemRepository.markVerified(item.id, method, at).catch(() => undefined);
    if (item.status !== 'completed') {
      await pendingItemRepository
        .markCompleted(item.id, input.via === 'callback' ? 'agent:heather' : 'care_team')
        .catch(() => undefined);
    }
  }
  // ED transitions (ADD-A2 §3): the outcome is confirmed, so a promise made on
  // a handoff linked to THIS escalation is kept. Strictly post-transition and
  // additive — this module remains the only writer of `verificationState`, and
  // the call below writes only `heather_actions.promise_kept_at`. Flag-gated
  // and swallowed inside the helper; it cannot fail a confirmation.
  await keepPromiseOnClose('escalation', escalationId, at);
  return { status: 'confirmed', state: 'confirmed' };
}

/**
 * → exception, and raise ONE care-team pending item carrying the full attempt
 * log. Idempotent: an existing open exception item for the escalation is
 * reused, never duplicated. Returns false when the CAS transition lost.
 */
export async function raiseException(
  escalation: Pick<Escalation, 'id' | 'patientId' | 'verificationState' | 'level' | 'reason' | 'actualDisposition' | 'verificationAttempts'>,
  input: { reason: string; via: VerificationAttempt['kind'] | 'callback' | 'care_team' | 'record'; note?: string | null; at?: Date }
): Promise<boolean> {
  const at = input.at ?? new Date();
  const from = escalation.verificationState;
  if (from !== 'action_window' && from !== 'confirmation_due') return false;
  const kind: VerificationAttempt['kind'] =
    input.via === 'record' ? 'system' : (input.via as VerificationAttempt['kind']);
  const updated = await transitionVerificationState(escalation.id, from, 'exception', {
    at,
    attempt: { at: at.toISOString(), kind, outcome: `exception:${input.reason}`, note: input.note ?? null },
  });
  if (!updated) return false;

  const existing = await pendingItemRepository.findByEscalationId(escalation.id).catch(() => []);
  const openException = existing.find(
    (i) => i.status !== 'completed' && i.description.startsWith(EXCEPTION_ITEM_PREFIX)
  );
  if (openException) return true;

  const log = Array.isArray(updated.verificationAttempts) ? (updated.verificationAttempts as VerificationAttempt[]) : [];
  const attemptLines = log.map((a) => `- ${a.at} · ${a.kind} · ${a.outcome}${a.note ? ` (${a.note})` : ''}`);
  const destination = escalation.actualDisposition
    ? CARE_SETTING_TYPE_LABELS[escalation.actualDisposition as CareSettingType]
    : 'unspecified destination';
  await pendingItemRepository.create({
    patientId: escalation.patientId,
    itemType: 'follow_up_call',
    description:
      `${EXCEPTION_ITEM_PREFIX} ${humanExceptionReason(input.reason)} — plan was: ${destination}. ` +
      `Original concern: ${escalation.reason}\nAttempt log:\n${attemptLines.join('\n') || '- (none)'}`,
    status: 'pending',
    resolutionOwner: 'care_team',
    requiresPatientAction: true,
    source: 'call',
    escalationId: escalation.id,
    resolutionAttempts: log.map((a) => ({ at: a.at, actor: a.kind, action: 'verification', outcome: a.outcome, note: a.note ?? null })),
  });
  return true;
}

export const EXCEPTION_ITEM_PREFIX = '[Verification exception]';

/**
 * Attempt outcomes starting with this prefix mark a loop that was WITHDRAWN by
 * an admin action, not one that failed. Metrics and reports must not count a
 * withdrawn loop as a real exception (`isVerificationWithdrawn` in
 * apps/api/src/metrics/laura-units.ts reads the same prefix).
 */
export const VERIFICATION_WITHDRAWN_PREFIX = 'withdrawn:';
export const VERIFICATION_WITHDRAWN_JOURNEY_RESTART = `${VERIFICATION_WITHDRAWN_PREFIX}journey_restarted`;

/**
 * Restart patient journey: close an open loop (action_window /
 * confirmation_due) without recording an outcome. The terminal state is
 * `exception` (the only terminal edge that does not claim the plan happened),
 * with a care_team attempt `withdrawn:journey_restarted`. Unlike
 * `raiseException` it raises NO care-team pending item, and unlike
 * `confirmOutcome` it writes no disposition outcome. Returns whether the row
 * was withdrawn (false: not open, missing, or the CAS lost).
 */
export async function withdrawVerificationForRestart(
  escalationId: string,
  opts: { at?: Date; note?: string | null } = {}
): Promise<boolean> {
  const escalation = await escalationRepository.findById(escalationId);
  if (!escalation) return false;
  const from = escalation.verificationState;
  if (from !== 'action_window' && from !== 'confirmation_due') return false;
  const at = opts.at ?? new Date();
  const updated = await transitionVerificationState(escalationId, from, 'exception', {
    at,
    attempt: {
      at: at.toISOString(),
      kind: 'care_team',
      outcome: VERIFICATION_WITHDRAWN_JOURNEY_RESTART,
      note: opts.note ?? null,
    },
  });
  return updated !== null;
}

function humanExceptionReason(reason: string): string {
  switch (reason) {
    case 'unreached':
      return 'Heather could not reach the patient to confirm the plan happened';
    case 'timeout':
      return 'No confirmation either way within the verification window';
    case 'no_consent':
      return 'Verification callback not placed (patient opted out)';
    case 'outreach_stopped':
      return 'Verification callback not placed (an admin stopped all outreach for this patient)';
    case 'no_patient':
      return 'Verification callback not placed (patient record missing)';
    default:
      if (reason.startsWith('outcome_')) {
        return `Patient reports the plan did not happen (${reason.replace('outcome_', '').replace(/_/g, ' ')})`;
      }
      return reason.replace(/_/g, ' ');
  }
}

/* --------------------------------------------------------------------------
 * Callback scheduling
 * ----------------------------------------------------------------------- */

/** The confirmation agenda Heather carries into the callback (promptOverride). */
export function buildVerificationAgenda(input: {
  escalationId: string;
  destinationLabel: string;
  confirmedAt: Date | null;
  reason: string;
}): string {
  const when = input.confirmedAt ? input.confirmedAt.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : 'recently';
  return (
    `VERIFICATION CALLBACK [verificationEscalationId=${input.escalationId}]. ` +
    `On ${when} the care team arranged: ${input.destinationLabel}, because: ${input.reason}. ` +
    `Your only job on this call: warmly ask whether that happened and how it went (seen the same day? treated and sent home? admitted? did it not happen? or did the problem resolve without a visit?). ` +
    `Then call confirm_escalation_outcome with the matching outcome and a one-line note. Do not re-triage unless the patient reports something new; if they do, use the normal escalation tools. Keep it short.`
  );
}

export interface ScheduleCallbackResult {
  status: 'scheduled' | 'deferred' | 'skipped' | 'already_scheduled';
  touchpointId?: string;
  scheduledAt?: Date;
  reason?: string;
}

function lastAttemptOf(escalation: Pick<Escalation, 'verificationAttempts'>, outcome: string): VerificationAttempt | undefined {
  const log = Array.isArray(escalation.verificationAttempts) ? (escalation.verificationAttempts as VerificationAttempt[]) : [];
  return [...log].reverse().find((a) => a.outcome === outcome);
}

/**
 * Schedule ONE verification callback for an escalation now in confirmation_due.
 * Gates (reused, not re-implemented): patient exists and has not opted out;
 * calling window (clampToCallWindow); daily cap (addTouchpointToProtocol
 * throws DailyCallLimitError → we roll to the next window and try once more,
 * else defer to the next sweep). Callee resolution (patient vs care partner)
 * is the protocol executor's existing caregiverMode handling.
 */
export async function scheduleVerificationCallback(
  escalation: Escalation,
  now: Date = new Date()
): Promise<ScheduleCallbackResult> {
  if (lastAttemptOf(escalation, 'callback_scheduled')) {
    return { status: 'already_scheduled' };
  }
  const patient = await patientRepository.findById(escalation.patientId);
  if (!patient) {
    await raiseException(escalation, { reason: 'no_patient', via: 'system', at: now });
    return { status: 'skipped', reason: 'no_patient' };
  }
  if (patient.optOutAt) {
    await raiseException(escalation, { reason: 'no_consent', via: 'system', at: now });
    return { status: 'skipped', reason: 'opted_out' };
  }
  // An admin stopped all outreach for this patient (0123): no callback, and the
  // one care-team item asks a person to confirm the plan instead, as for an opt-out.
  if (await isPatientOutreachStopped(patient.id)) {
    await raiseException(escalation, { reason: 'outreach_stopped', via: 'system', at: now });
    return { status: 'skipped', reason: 'outreach_stopped' };
  }

  const protocol = await patientProtocolRepository.ensureAdHocProtocol(escalation.patientId);
  const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id);
  const window = { ...DEFAULT_CALL_WINDOW, timeZone };

  const destinationLabel = escalation.actualCareSettingId
    ? (await careSettingRepository.findById(escalation.actualCareSettingId).catch(() => undefined))?.label ||
      CARE_SETTING_TYPE_LABELS[(escalation.actualDisposition ?? 'clinic') as CareSettingType]
    : CARE_SETTING_TYPE_LABELS[(escalation.actualDisposition ?? 'clinic') as CareSettingType];

  const agenda = buildVerificationAgenda({
    escalationId: escalation.id,
    destinationLabel,
    confirmedAt: escalation.dispositionSetAt ? new Date(escalation.dispositionSetAt) : null,
    reason: escalation.reason,
  });

  // First slot: now (the window already elapsed), clamped into calling hours.
  let target = clampToCallWindow(now, window).target;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const created = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
        channel: 'call',
        scheduledAt: target,
        purpose: VERIFICATION_TOUCHPOINT_PURPOSE,
        promptOverride: agenda,
        callVariant: VERIFICATION_TOUCHPOINT_CALL_VARIANT,
      });
      await patientProtocolRepository.tagTouchpointSnapshot(created.id, {
        [VERIFICATION_SNAPSHOT_TAG]: escalation.id,
      });
      await escalationRepository.appendVerificationAttempt(escalation.id, {
        at: now.toISOString(),
        kind: 'system',
        outcome: 'callback_scheduled',
        note: `touchpoint ${created.id} at ${target.toISOString()}`,
      });
      logger.info('Verification callback scheduled', {
        escalationId: escalation.id,
        patientId: escalation.patientId,
        touchpointId: created.id,
        scheduledAt: target.toISOString(),
      });
      return { status: 'scheduled', touchpointId: created.id, scheduledAt: target };
    } catch (error) {
      if (error instanceof DailyCallLimitError && attempt === 0) {
        // Day is full — roll to the next calling window's start and try once more.
        const nextDay = new Date(target.getTime() + 24 * 60 * 60 * 1000);
        target = clampToCallWindow(new Date(nextDay.setUTCHours(0, 0, 0, 0)), window).target;
        continue;
      }
      logger.warn('Verification callback deferred', {
        escalationId: escalation.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await escalationRepository.appendVerificationAttempt(escalation.id, {
        at: now.toISOString(),
        kind: 'system',
        outcome: 'callback_deferred',
        note: error instanceof Error ? error.message : String(error),
      });
      return { status: 'deferred', reason: error instanceof Error ? error.message : String(error) };
    }
  }
  return { status: 'deferred', reason: 'daily_call_limit' };
}

/* --------------------------------------------------------------------------
 * Sweep (rides on the escalation SLA cron)
 * ----------------------------------------------------------------------- */

export async function sweepVerificationWindows(now: Date = new Date()): Promise<VerificationSweepSummary> {
  const summary: VerificationSweepSummary = {
    scanned: 0,
    windowsElapsed: 0,
    callbacksScheduled: 0,
    callbacksDeferred: 0,
    confirmed: 0,
    exceptions: 0,
    errors: 0,
  };
  if (!isVerificationCallbackEnabled()) return summary;

  // 1. action_window → confirmation_due once the per-severity window elapsed.
  let armed: Escalation[] = [];
  try {
    armed = await escalationRepository.findByVerificationState('action_window');
  } catch (error) {
    logger.error('Verification sweep: failed to load action_window rows', error);
    summary.errors += 1;
  }
  summary.scanned += armed.length;
  for (const escalation of armed) {
    try {
      const since = escalation.verificationStateUpdatedAt ?? escalation.dispositionSetAt ?? escalation.createdAt;
      const dueAt = new Date(new Date(since).getTime() + verificationActionWindowMinutes(escalation.level as EscalationLevel) * 60_000);
      if (dueAt.getTime() > now.getTime()) continue;
      const moved = await transitionVerificationState(escalation.id, 'action_window', 'confirmation_due', {
        at: now,
        attempt: { at: now.toISOString(), kind: 'sweep', outcome: 'action_window_elapsed' },
      });
      if (!moved) continue;
      summary.windowsElapsed += 1;
      const result = await scheduleVerificationCallback(moved, now);
      if (result.status === 'scheduled') summary.callbacksScheduled += 1;
      else if (result.status === 'deferred') summary.callbacksDeferred += 1;
      else if (result.status === 'skipped') summary.exceptions += 1;
    } catch (error) {
      summary.errors += 1;
      logger.error('Verification sweep: error advancing action_window row', { escalationId: escalation.id, error });
    }
  }

  // 2. confirmation_due: retry deferred scheduling; detect ladder exhaustion / timeout.
  let due: Escalation[] = [];
  try {
    due = await escalationRepository.findByVerificationState('confirmation_due');
  } catch (error) {
    logger.error('Verification sweep: failed to load confirmation_due rows', error);
    summary.errors += 1;
  }
  summary.scanned += due.length;
  const timeoutMs = verificationConfirmationTimeoutHours() * 3_600_000;
  for (const escalation of due) {
    try {
      const since = new Date(escalation.verificationStateUpdatedAt ?? escalation.createdAt).getTime();
      if (now.getTime() - since >= timeoutMs) {
        if (await raiseException(escalation, { reason: 'timeout', via: 'sweep', at: now })) summary.exceptions += 1;
        continue;
      }
      if (!lastAttemptOf(escalation, 'callback_scheduled')) {
        const result = await scheduleVerificationCallback(escalation, now);
        if (result.status === 'scheduled') summary.callbacksScheduled += 1;
        else if (result.status === 'deferred') summary.callbacksDeferred += 1;
        else if (result.status === 'skipped') summary.exceptions += 1;
        continue;
      }
      // Callback(s) exist: any still pending → keep waiting; all done and none
      // reached → the ladder is exhausted → exception.
      const touchpoints = await patientProtocolRepository.findTouchpointsBySnapshotTag(
        VERIFICATION_SNAPSHOT_TAG,
        escalation.id
      );
      if (touchpoints.length === 0) continue;
      // A dispatched-but-unfinished call is still 'pending' with executedAt set.
      const anyPending = touchpoints.some((tp) => tp.status === 'pending');
      if (anyPending) continue;
      const anyReached = touchpoints.some((tp) => tp.status === 'completed' && !isNotReachedOutcome(tp.outcome));
      if (anyReached) continue; // reached but no confirm yet — timeout above will decide
      // An admin stopped all outreach after the callback was booked (0123): the
      // stop cancelled it, so Heather never tried. Say that, not "unreached".
      const reason = (await isPatientOutreachStopped(escalation.patientId)) ? 'outreach_stopped' : 'unreached';
      if (await raiseException(escalation, { reason, via: 'sweep', at: now })) summary.exceptions += 1;
    } catch (error) {
      summary.errors += 1;
      logger.error('Verification sweep: error processing confirmation_due row', { escalationId: escalation.id, error });
    }
  }

  if (summary.scanned > 0) logger.info('Verification sweep complete', { ...summary });
  return summary;
}

/* --------------------------------------------------------------------------
 * Voice tool: confirm_escalation_outcome
 * ----------------------------------------------------------------------- */

export function getConfirmEscalationOutcomeTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'confirm_escalation_outcome',
      description:
        'VERIFICATION CALLBACK ONLY. When the call agenda says the care team arranged a destination for an earlier concern (same-day PCP, house visit, clinic, ED, 911) and the patient or care partner has just told you whether it happened, record it. outcome: seen_same_day (they were seen the same day), treat_and_release (seen and sent home), admitted (kept in hospital), no_show (it did not happen), resolved_no_visit (problem resolved and no visit was needed). Call once, then continue warmly. Do not use this on a normal check-in unless the patient volunteers that an arranged visit happened.',
      parameters: {
        type: 'object',
        properties: {
          escalationId: {
            type: 'string',
            description: 'The verificationEscalationId from the call agenda, if present. Omit if unknown.',
          },
          outcome: {
            type: 'string',
            enum: ['seen_same_day', 'treat_and_release', 'admitted', 'no_show', 'resolved_no_visit'],
            description: 'What actually happened.',
          },
          note: {
            type: 'string',
            description: "One short line in the patient's words about how it went (optional).",
          },
        },
        required: ['outcome'],
      },
    },
  };
}

export type ConfirmEscalationOutcomeToolResult = {
  status: 'confirmed' | 'exception' | 'no_open_loop' | 'error';
  escalationId?: string;
  message: string;
};

/**
 * Tool handler. Resolves the escalation from the argument, else the patient's
 * most recent open loop (action_window / confirmation_due). Never throws.
 */
export async function processConfirmEscalationOutcomeToolCall(
  patientId: string,
  functionArgs: string | object,
  opts?: { transcriptId?: string | null }
): Promise<ConfirmEscalationOutcomeToolResult> {
  try {
    const args = (typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs) as {
      escalationId?: string;
      outcome?: unknown;
      note?: string;
    };
    if (!isDispositionOutcome(args.outcome)) {
      return { status: 'error', message: 'outcome must be one of seen_same_day, treat_and_release, admitted, no_show, resolved_no_visit.' };
    }
    let target: Escalation | undefined;
    if (args.escalationId) {
      const byId = await escalationRepository.findById(args.escalationId);
      if (byId && byId.patientId === patientId) target = byId;
    }
    if (!target) {
      const open = (await escalationRepository.findByPatientId(patientId)).filter(
        (e) => e.verificationState === 'confirmation_due' || e.verificationState === 'action_window'
      );
      target = open[0];
    }
    if (!target) {
      return { status: 'no_open_loop', message: 'No arranged visit is awaiting confirmation for this patient. Thank them and continue.' };
    }
    const result = await confirmOutcome(target.id, {
      outcome: args.outcome,
      via: 'callback',
      note: [args.note?.trim(), opts?.transcriptId ? `transcript ${opts.transcriptId}` : null].filter(Boolean).join(' · ') || null,
    });
    if (result.status === 'confirmed') {
      return { status: 'confirmed', escalationId: target.id, message: 'Recorded. Thank them, and let them know the care team will see this.' };
    }
    if (result.status === 'exception') {
      return {
        status: 'exception',
        escalationId: target.id,
        message: 'Recorded that the arranged visit did not happen; the care team has been flagged. Reassure the patient someone will follow up, and ask if anything is worse now.',
      };
    }
    return { status: 'no_open_loop', escalationId: target.id, message: 'This was already recorded. Thank them and continue.' };
  } catch (error) {
    logger.error('confirm_escalation_outcome failed', error, { patientId });
    return { status: 'error', message: 'Could not record the outcome; continue the call and the care team will follow up.' };
  }
}
