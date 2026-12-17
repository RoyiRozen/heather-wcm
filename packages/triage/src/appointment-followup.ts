/**
 * Appointment follow-up loop (FEATURE_APPOINTMENT_FOLLOWUP, off by default).
 *
 * Booking an appointment is not the outcome — the patient showing up is. For
 * every appointment on the care team's calendar this module runs one loop:
 *
 *   booked ──► confirmation text ──► day-before reminder ──► morning-of reminder
 *          ──► "how did it go?" ──► attended | missed | unconfirmed
 *
 * and tells the care team how it ended.
 *
 * THE ONE WRITER. `appointment_followups.state` is written only here, through
 * `transitionFollowupState` (allowed-edge matrix + compare-and-set). Nothing
 * else may call `appointmentFollowupRepository.setState`.
 *
 *   upcoming ──► attendance_due ──► attended
 *      │               │       ├──► missed
 *      │               │       └──► unconfirmed ──► attended | missed   (answered late)
 *      ├──► attended | missed   (the patient told Heather before the sweep advanced)
 *      └──► cancelled  ◄── attendance_due
 *
 * HOW LOOPS ARE ARMED. The sweep reconciles against the calendar
 * (`scheduled_appointments` approved/confirmed + `appointments`
 * scheduled/confirmed) instead of hooking every place an appointment can be
 * created, so no entry point can be missed. It also picks up reschedules
 * (reminders re-arm for the new time), cancellations, and the dashboard's
 * existing Complete / No-show buttons (which close the loop as care-team
 * confirmed). The coordinator-booking path arms the loop itself, because it has
 * already sent the confirmation text.
 *
 * DELIVERY. Reminder texts are sent here, inside the patient-local send window,
 * each behind a per-step claim so the Vercel cron and the in-process scheduler
 * can never double-text. They respect opt-out and the global outreach hold, are
 * written to `messages`, and the exact words are kept on the loop so a reply is
 * answered with context (`buildFollowupConversationContext`). The one CALL in
 * the loop — asking about attendance when the text went unanswered and no
 * check-in call is coming up — is an ordinary touchpoint
 * (`addTouchpointToProtocol`: daily cap enforced, clamped into the calling
 * window, retried by call-retry.ts).
 *
 * CARE TEAM. A loop adds at most ONE pending item to their queue (patient says
 * they may not make it / missed it / nobody could confirm). Dashboard
 * notifications fire on the moments that matter — at risk, attended, missed,
 * unconfirmed — not on every reminder; the reminders are on the loop's timeline.
 *
 * The sweep rides the existing every-minute pass. Do not add a second cron.
 */
import { createLogger } from '../../common/src/logger';
import { assertAutomatedContactAllowed } from '../../storage/src/lib/outbound-dial-target';
import {
  APPOINTMENT_FOLLOWUP_OPEN_STATES,
  appointmentFollowupRepository,
  type AppointmentFollowupEvent,
  type AppointmentFollowupSourceType,
  type AppointmentFollowupState,
  type AppointmentFollowupStep,
} from '../../storage/src/repositories/appointment-followup-repository';
import { appointmentRepository } from '../../storage/src/repositories/appointment-repository';
import { scheduledAppointmentRepository } from '../../storage/src/repositories/scheduled-appointment-repository';
import { callRubricRepository } from '../../storage/src/repositories/call-rubric-repository';
import { dashboardNotificationRepository } from '../../storage/src/repositories/dashboard-notification-repository';
import { messageRepository } from '../../storage/src/repositories/message-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../storage/src/repositories/pending-item-repository';
import { followupRequirementRepository } from '../../storage/src/repositories/followup-requirement-repository';
import {
  DailyCallLimitError,
  patientProtocolRepository,
} from '../../storage/src/repositories/patient-protocol-repository';
import { isOutreachOnHold } from '../../storage/src/lib/outreach-hold';
import { isPatientOutreachStopped } from '../../storage/src/lib/patient-outreach-stop';
import {
  clampToCallWindow,
  DEFAULT_CALL_WINDOW,
  DEFAULT_PATIENT_TIMEZONE,
} from '../../storage/src/lib/local-time';
import type { AppointmentFollowup, Patient } from '../../storage/src/schema';
import { isFeatureEnabled } from '../../../apps/api/src/lib/feature-flags';
import {
  buildAttendanceCallAgenda,
  buildFollowupMessage,
  formatLocalWhen,
  humanizeAppointmentLabel,
  insideSendWindow,
  planFollowup,
  resolveFollowupConfig,
  type FollowupConfig,
  type FollowupMessageKind,
  type StepWindow,
  FOLLOWUP_CLOSED_BY_OUTREACH_STOP,
} from './appointment-followup-plan';
import { transitionRequirementState } from './followup-requirement-state';
import { logHeatherAction } from './heather-action-sites';

const logger = createLogger('appointment-followup');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** triage cannot import apps/api feature-flags; same parse, read directly (house pattern). */
export function isAppointmentFollowupEnabled(): boolean {
  const raw = process.env.FEATURE_APPOINTMENT_FOLLOWUP;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export const ATTENDANCE_CALL_PURPOSE = 'appointment_attendance_check';
export const FOLLOWUP_SNAPSHOT_TAG = 'appointmentFollowupId';
export const FOLLOWUP_TASK_PREFIX = '[Appointment follow-up]';
export const FOLLOWUP_NOTIFICATION_TYPE = 'appointment_followup';
/** Where a dashboard notification lands. */
export const FOLLOWUP_BOARD_PATH = '/clinician-dashboard/appointment-follow-ups';

/** A send that keeps failing is given up on after this many tries (the step shows as failed). */
const MAX_SEND_FAILURES = 3;
/** A check-in call this soon will ask about attendance anyway — no extra call needed. */
const CHECKIN_COVERS_WITHIN_HOURS = 36;
/** A brand-new calendar row is left alone briefly so the path that created it can arm the loop first. */
const ARM_GRACE_MS = 2 * 60_000;
/** "I can't make it" only attaches to an appointment this close. */
const AT_RISK_HORIZON_DAYS = 14;

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export const FOLLOWUP_TRANSITIONS: Record<AppointmentFollowupState, AppointmentFollowupState[]> = {
  upcoming: ['attendance_due', 'attended', 'missed', 'cancelled'],
  attendance_due: ['attended', 'missed', 'unconfirmed', 'cancelled'],
  unconfirmed: ['attended', 'missed'],
  attended: [],
  missed: [],
  cancelled: [],
};

/**
 * The single writer of `appointment_followups.state`. Returns the updated row,
 * or null when the edge is not allowed or another writer got there first.
 */
export async function transitionFollowupState(
  row: Pick<AppointmentFollowup, 'id'>,
  from: AppointmentFollowupState,
  to: AppointmentFollowupState,
  opts: { at?: Date; patch?: Parameters<typeof appointmentFollowupRepository.setState>[2]['patch'] } = {}
): Promise<AppointmentFollowup | null> {
  if (!FOLLOWUP_TRANSITIONS[from]?.includes(to)) {
    logger.warn('Rejected appointment follow-up transition', { followupId: row.id, from, to });
    return null;
  }
  const updated = await appointmentFollowupRepository.setState(row.id, to, {
    expectedFrom: from,
    at: opts.at,
    patch: opts.patch,
  });
  if (!updated) return null;
  logger.info('Appointment follow-up transitioned', {
    callflowEvent: 'appointments.followup.transition',
    followupId: row.id,
    from,
    to,
  });
  return updated;
}

// ---------------------------------------------------------------------------
// Injectable edges (the simulation and tests replace the SMS send)
// ---------------------------------------------------------------------------

export interface FollowupDeps {
  sendSms: (to: string, body: string) => Promise<void>;
  config: FollowupConfig;
}

async function defaultSendSms(to: string, body: string): Promise<void> {
  const { createSMSClient } = await import('../../transport/src/sms-client');
  // demo-guard: n/a injectable sender seam — the demo dial guard runs in
  // runTextStep before this is reached, and records a `skipped` step instead.
  await createSMSClient().sendSMSWithRetry({ to, body });
}

function resolveDeps(overrides?: Partial<FollowupDeps>): FollowupDeps {
  return {
    sendSms: overrides?.sendSms ?? defaultSendSms,
    config: overrides?.config ?? resolveFollowupConfig(),
  };
}

// ---------------------------------------------------------------------------
// Arming
// ---------------------------------------------------------------------------

async function resolvePatientTimeZone(patientId: string): Promise<string> {
  try {
    return (await callRubricRepository.findByPatientId(patientId))?.timezone || DEFAULT_PATIENT_TIMEZONE;
  } catch {
    return DEFAULT_PATIENT_TIMEZONE;
  }
}

export interface ArmFollowupInput {
  patientId: string;
  sourceType: AppointmentFollowupSourceType;
  sourceId: string;
  appointmentAt: Date;
  appointmentType?: string | null;
  provider?: string | null;
  location?: string | null;
  /** Set when the caller already texted the patient the booking (coordinator booking). */
  confirmationAlreadySent?: { at: Date; body?: string };
  now?: Date;
}

/**
 * Create the loop for an appointment (idempotent on the source row). No-op
 * while the flag is off, and while an admin has stopped all outreach for the
 * patient (0123): the loop is Heather's reminders, so none is armed; the next
 * sweep after outreach is allowed again arms it.
 */
export async function armFollowup(input: ArmFollowupInput): Promise<AppointmentFollowup | null> {
  if (!isAppointmentFollowupEnabled()) return null;
  if (await isPatientOutreachStopped(input.patientId)) return null;
  const now = input.now ?? new Date();
  const confirmed = input.confirmationAlreadySent;
  const events: AppointmentFollowupEvent[] = confirmed
    ? [{ kind: 'confirmation', at: confirmed.at.toISOString(), status: 'sent', channel: 'sms', detail: confirmed.body }]
    : [];
  const { row, created } = await appointmentFollowupRepository.createIfAbsent({
    patientId: input.patientId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    appointmentAt: input.appointmentAt,
    label: humanizeAppointmentLabel(input.appointmentType),
    provider: input.provider ?? null,
    location: input.location ?? null,
    timeZone: await resolvePatientTimeZone(input.patientId),
    state: 'upcoming',
    confirmationHandledAt: confirmed ? confirmed.at : null,
    events,
    createdAt: now,
    updatedAt: now,
  });
  if (created) {
    logger.info('Appointment follow-up armed', {
      callflowEvent: 'appointments.followup.armed',
      followupId: row.id,
      patientId: row.patientId,
      sourceType: row.sourceType,
    });
  }
  if (isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
    try {
      const openRequirements = await followupRequirementRepository.listOpenForPatient(
        input.patientId
      );
      const unmatched = openRequirements.filter(
        (requirement) => !requirement.appointmentFollowupId
      );
      const typeMatches = input.appointmentType
        ? unmatched.filter(
            (requirement) => requirement.requirementType === input.appointmentType
          )
        : [];
      const requirement =
        typeMatches.length === 1
          ? typeMatches[0]
          : typeMatches.length === 0 && unmatched.length === 1
            ? unmatched[0]
            : undefined;
      if (requirement) {
        await followupRequirementRepository.attachBooking(requirement.id, {
          // attachBooking requires this field; preserve the current value exactly.
          bookedBy: requirement.bookedBy as NonNullable<typeof requirement.bookedBy>,
          appointmentFollowupId: row.id,
        });
      }
    } catch (error) {
      logger.error('Failed to link appointment follow-up requirement', error, {
        followupId: row.id,
        patientId: row.patientId,
      });
    }
  }
  return row;
}

interface CalendarEntry {
  sourceType: AppointmentFollowupSourceType;
  sourceId: string;
  patientId: string;
  at: Date;
  appointmentType: string | null;
  provider: string | null;
  location: string | null;
  createdAt: Date | null;
}

/** Arm a loop for every trackable appointment inside the horizon that has none yet. */
export async function syncFollowupsFromCalendar(now: Date, config: FollowupConfig): Promise<number> {
  const horizon = new Date(now.getTime() + config.trackHorizonDays * 86_400_000);
  const [scheduled, clinic] = await Promise.all([
    scheduledAppointmentRepository.findTrackableBetween(now, horizon).catch((error) => {
      logger.error('Follow-up sync: failed to load scheduled appointments', error);
      return [];
    }),
    appointmentRepository.findTrackableBetween(now, horizon).catch((error) => {
      logger.error('Follow-up sync: failed to load clinic appointments', error);
      return [];
    }),
  ]);

  const entries: CalendarEntry[] = [
    ...scheduled.flatMap((s) =>
      s.confirmedDate
        ? [{
            sourceType: 'scheduled_appointment' as const,
            sourceId: s.id,
            patientId: s.patientId,
            at: s.confirmedDate,
            appointmentType: s.appointmentType,
            provider: s.provider,
            location: s.location,
            createdAt: s.createdAt,
          }]
        : []
    ),
    ...clinic.map((a) => ({
      sourceType: 'appointment' as const,
      sourceId: a.id,
      patientId: a.patientId,
      at: a.appointmentDate,
      appointmentType: a.appointmentType,
      provider: a.provider,
      location: a.location,
      createdAt: a.createdAt,
    })),
  ];

  let armed = 0;
  for (const entry of entries) {
    // Leave a just-created row to the path that made it (it may be about to arm
    // the loop with "confirmation already sent").
    if (entry.createdAt && now.getTime() - entry.createdAt.getTime() < ARM_GRACE_MS) continue;
    try {
      const existing = await appointmentFollowupRepository.findBySource(entry.sourceType, entry.sourceId);
      if (existing) continue;
      const row = await armFollowup({ ...entry, appointmentAt: entry.at, now });
      if (row) armed += 1;
    } catch (error) {
      logger.error('Follow-up sync: failed to arm loop', error, { sourceId: entry.sourceId });
    }
  }
  return armed;
}

// ---------------------------------------------------------------------------
// Care-team surface: the one pending item + dashboard notifications
// ---------------------------------------------------------------------------

function patientDisplayName(patient: Patient | undefined): string {
  const name = [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim();
  return name || 'A patient';
}

function describeAppointment(row: AppointmentFollowup): string {
  const parts = [`${row.label} — ${formatLocalWhen(row.appointmentAt, row.timeZone, 'en')}`];
  if (row.provider) parts.push(`with ${row.provider}`);
  if (row.location) parts.push(`at ${row.location}`);
  return parts.join(' ');
}

async function notifyCareTeam(
  row: AppointmentFollowup,
  patient: Patient | undefined,
  event: 'at_risk' | 'attended' | 'missed' | 'unconfirmed',
  title: string,
  body: string
): Promise<void> {
  // Role-addressed; the route filters by payload.organizationId so a scoped
  // user only ever sees their own org's patients.
  await dashboardNotificationRepository.create({
    type: FOLLOWUP_NOTIFICATION_TYPE,
    title: title.slice(0, 300),
    body,
    link: FOLLOWUP_BOARD_PATH,
    recipientRole: 'case_manager',
    actorName: 'Heather',
    payload: {
      event,
      followupId: row.id,
      patientId: row.patientId,
      organizationId: patient?.organizationId ?? null,
    },
  });
}

/**
 * Raise — or update — THE pending item for this loop. A loop never holds more
 * than one open item: a later, more specific reason rewrites the description
 * instead of stacking a second task.
 */
async function ensureLoopTask(row: AppointmentFollowup, description: string, now: Date): Promise<void> {
  const text = `${FOLLOWUP_TASK_PREFIX} ${description}`;
  try {
    if (row.pendingItemId) {
      const existing = await pendingItemRepository.findById(row.pendingItemId);
      if (existing && existing.status !== 'completed') {
        if (existing.description !== text) await pendingItemRepository.update(existing.id, { description: text });
        return;
      }
    }
    const created = await pendingItemRepository.create({
      patientId: row.patientId,
      itemType: 'appointment',
      description: text,
      status: 'pending',
      source: 'call',
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
    });
    await appointmentFollowupRepository.update(row.id, { pendingItemId: created.id });
    row.pendingItemId = created.id;
    await appointmentFollowupRepository.appendEvent(row.id, {
      kind: 'care_team_task',
      at: now.toISOString(),
      status: 'recorded',
      channel: 'dashboard',
      detail: description,
    });
  } catch (error) {
    logger.error('Failed to raise appointment follow-up task', error, { followupId: row.id });
  }
}

async function closeLoopTask(row: AppointmentFollowup, closedBy: string, now: Date): Promise<void> {
  if (!row.pendingItemId) return;
  try {
    const item = await pendingItemRepository.findById(row.pendingItemId);
    if (!item || item.status === 'completed') return;
    await pendingItemRepository.markVerified(item.id, closedBy === 'care_team' ? 'care_team_confirm' : 'callback', now);
    await pendingItemRepository.markCompleted(item.id, closedBy);
  } catch (error) {
    logger.error('Failed to close appointment follow-up task', error, { followupId: row.id });
  }
}

async function cancelPendingAttendanceCall(row: AppointmentFollowup): Promise<void> {
  try {
    const tagged = await patientProtocolRepository.findTouchpointsBySnapshotTag(FOLLOWUP_SNAPSHOT_TAG, row.id);
    for (const touchpoint of tagged) {
      // Not yet dispatched only — never pull a call that is already ringing.
      if (touchpoint.status === 'pending' && !touchpoint.executedAt) {
        await patientProtocolRepository.cancelTouchpointIfPending(touchpoint.id);
      }
    }
  } catch (error) {
    logger.error('Failed to cancel pending attendance call', error, { followupId: row.id });
  }
}

/**
 * An admin stopped all outreach for this patient (0123,
 * apps/api/src/lib/patient-outreach-stop.ts): every open loop is cancelled
 * (closedBy 'outreach_stop'), with an event saying why, and any attendance
 * call it queued is pulled. No care-team task or notification: an admin made
 * this decision. The appointment itself is untouched. Returns the loops closed.
 */
export async function cancelFollowupsForOutreachStop(patientId: string, now = new Date()): Promise<number> {
  let closed = 0;
  const rows = await appointmentFollowupRepository.listForPatient(patientId, 100);
  for (const row of rows) {
    const from = row.state as AppointmentFollowupState;
    if (!APPOINTMENT_FOLLOWUP_OPEN_STATES.includes(from)) continue;
    const updated = await transitionFollowupState(row, from, 'cancelled', {
      at: now,
      patch: { closedAt: now, closedBy: FOLLOWUP_CLOSED_BY_OUTREACH_STOP },
    });
    if (!updated) continue;
    closed += 1;
    try {
      await appointmentFollowupRepository.appendEvent(row.id, {
        kind: 'cancelled',
        at: now.toISOString(),
        status: 'recorded',
        channel: 'dashboard',
        reason: 'patient_outreach_stopped',
        detail: 'An admin stopped all outreach for this patient.',
      });
    } catch (error) {
      logger.error('Failed to record the outreach-stop event on a follow-up', error, { followupId: row.id });
    }
    await cancelPendingAttendanceCall(updated);
  }
  if (closed > 0) {
    logger.info('Appointment follow-ups closed by an outreach stop', {
      callflowEvent: 'appointments.followup.outreach_stopped',
      patientId,
      closed,
    });
  }
  return closed;
}

// ---------------------------------------------------------------------------
// Outcome — closing the loop
// ---------------------------------------------------------------------------

export type AttendanceOutcome = 'attended' | 'missed';
export type OutcomeSource = 'patient_sms' | 'patient_call' | 'care_team';

export interface RecordOutcomeInput {
  /** Close this loop… */
  followupId?: string;
  /** …or the patient's most recent loop that is waiting on an answer. */
  patientId?: string;
  outcome: AttendanceOutcome;
  source: OutcomeSource;
  reason?: string | null;
  detail?: string | null;
  closedBy?: string;
  now?: Date;
}

/** The loop a patient's "I went" / "I didn't go" refers to: the most recent one still waiting on an answer. */
async function findLoopAwaitingOutcome(patientId: string, now: Date): Promise<AppointmentFollowup | undefined> {
  const rows = await appointmentFollowupRepository.listForPatient(patientId);
  return rows.find(
    (r) =>
      r.state === 'attendance_due' ||
      r.state === 'unconfirmed' ||
      (r.state === 'upcoming' && r.appointmentAt.getTime() <= now.getTime())
  );
}

/**
 * Close a loop as attended or missed. Safe to call from anywhere (it goes
 * through the single writer); returns null when there is no loop to close.
 */
export async function recordAttendanceOutcome(input: RecordOutcomeInput): Promise<AppointmentFollowup | null> {
  if (!isAppointmentFollowupEnabled()) return null;
  const now = input.now ?? new Date();
  const row = input.followupId
    ? await appointmentFollowupRepository.findById(input.followupId)
    : input.patientId
      ? await findLoopAwaitingOutcome(input.patientId, now)
      : undefined;
  if (!row) return null;
  // A care-team member may close a loop early (the visit was moved up and
  // happened); a patient's words only count once the appointment time has passed.
  if (row.state === 'upcoming' && input.source !== 'care_team' && row.appointmentAt.getTime() > now.getTime()) {
    return null;
  }

  const closedBy = input.closedBy ?? (input.source === 'care_team' ? 'care_team' : 'agent:heather');
  const updated = await transitionFollowupState(row, row.state as AppointmentFollowupState, input.outcome, {
    at: now,
    patch: {
      outcomeSource: input.source,
      outcomeReason: input.reason ?? null,
      outcomeDetail: input.detail ?? null,
      closedAt: now,
      closedBy,
    },
  });
  if (!updated) return null;

  if (
    isFeatureEnabled('FEATURE_ED_TRANSITIONS') &&
    (input.outcome === 'attended' || input.outcome === 'missed')
  ) {
    try {
      const requirement =
        (await followupRequirementRepository.findByAppointmentFollowupId(updated.id)) ??
        (updated.sourceType === 'scheduled_appointment'
          ? await followupRequirementRepository.findByScheduledAppointmentId(updated.sourceId)
          : undefined);
      if (requirement?.status === 'booked') {
        await transitionRequirementState(requirement.id, input.outcome);
        // heather-action: verified (attended) — the loop Heather opened closed
        // with the visit actually happening. Lane-gated and best-effort inside
        // the existing try/catch; a missed visit is not a "verified" action
        // (the second-miss handoff owns that path).
        // Fire-and-forget: the requirement transition above is the record.
        // `logHeatherAction` resolves rather than rejecting, so `void` is safe.
        if (input.outcome === 'attended') {
          void logHeatherAction({
            patientId: updated.patientId,
            at: now,
            kind: 'verified',
            summary: 'Confirmed the follow-up visit was attended.',
            refType: 'followup_requirement',
            refId: requirement.id,
            outcome: 'verified',
            verification: `attendance reported by ${input.source === 'care_team' ? 'the care team' : 'the patient'}`,
          });
        }
      }
    } catch (error) {
      logger.error('Failed to sync attendance to follow-up requirement', error, {
        followupId: updated.id,
        outcome: input.outcome,
      });
    }
  }

  await appointmentFollowupRepository.appendEvent(updated.id, {
    kind: 'outcome',
    at: now.toISOString(),
    status: 'recorded',
    channel: input.source === 'care_team' ? 'dashboard' : input.source === 'patient_call' ? 'call' : 'sms',
    reason: input.outcome,
    detail: [input.reason, input.detail].filter(Boolean).join(' — ') || undefined,
  });
  await cancelPendingAttendanceCall(updated);

  const patient = await patientRepository.findById(updated.patientId).catch(() => undefined);
  const name = patientDisplayName(patient);
  const via = input.source === 'care_team' ? 'Marked by the care team' : input.source === 'patient_call' ? 'Told Heather on a call' : 'Told Heather by text';

  if (input.outcome === 'attended') {
    await closeLoopTask(updated, closedBy, now);
    await notifyCareTeam(updated, patient, 'attended', `Loop closed: ${name} attended`, `${describeAppointment(updated)}. ${via}.`);
    return updated;
  }

  const why = [input.reason?.replace(/_/g, ' '), input.detail].filter(Boolean).join(' — ');
  if (input.source === 'care_team') {
    // The care team made the call themselves; don't hand their own finding back as a new task.
    await closeLoopTask(updated, closedBy, now);
  } else {
    await ensureLoopTask(
      updated,
      `${name} missed: ${describeAppointment(updated)}${why ? `. Reason: ${why}` : ''}. Needs rebooking.`,
      now
    );
  }
  await notifyCareTeam(updated, patient, 'missed', `${name} missed an appointment`, `${describeAppointment(updated)}${why ? `. Reason: ${why}` : ''}. ${via}.`);
  return updated;
}

/**
 * The patient said something may stop them getting to an UPCOMING appointment
 * (no ride, conflict, cost…). The most valuable moment in the loop: the care
 * team hears about it BEFORE the no-show. Returns true when it attached to a loop.
 */
export async function recordAppointmentAtRisk(input: {
  patientId: string;
  reason?: string | null;
  detail?: string | null;
  channel: 'sms' | 'call';
  now?: Date;
}): Promise<boolean> {
  if (!isAppointmentFollowupEnabled()) return false;
  const now = input.now ?? new Date();
  const rows = await appointmentFollowupRepository.listForPatient(input.patientId);
  const horizon = now.getTime() + AT_RISK_HORIZON_DAYS * 86_400_000;
  const row = rows
    .filter((r) => r.state === 'upcoming' && r.appointmentAt.getTime() > now.getTime() && r.appointmentAt.getTime() <= horizon)
    .sort((a, b) => a.appointmentAt.getTime() - b.appointmentAt.getTime())[0];
  if (!row) return false;

  const why = [input.reason?.replace(/_/g, ' '), input.detail].filter(Boolean).join(' — ') || 'no reason given';
  await appointmentFollowupRepository.appendEvent(row.id, {
    kind: 'at_risk',
    at: now.toISOString(),
    status: 'recorded',
    channel: input.channel,
    reason: input.reason ?? undefined,
    detail: input.detail ?? undefined,
  });
  const patient = await patientRepository.findById(row.patientId).catch(() => undefined);
  const name = patientDisplayName(patient);
  await ensureLoopTask(row, `${name} may not make: ${describeAppointment(row)}. Barrier: ${why}.`, now);
  await notifyCareTeam(row, patient, 'at_risk', `${name} may miss an upcoming appointment`, `${describeAppointment(row)}. Barrier: ${why}.`);
  return true;
}

/**
 * Bridge from `record_followup_appointment_status` (voice + SMS). Returns true
 * when the observation was absorbed by a loop, so the caller can skip the
 * generic "needs booking" task and the care team is not told twice.
 */
export async function onAppointmentStatusObservation(input: {
  patientId: string;
  status: string;
  barrierReason?: string | null;
  detail?: string | null;
  channel: 'sms' | 'call';
  now?: Date;
}): Promise<boolean> {
  if (!isAppointmentFollowupEnabled()) return false;
  try {
    if (input.status === 'attended' || input.status === 'no_show') {
      const closed = await recordAttendanceOutcome({
        patientId: input.patientId,
        outcome: input.status === 'attended' ? 'attended' : 'missed',
        source: input.channel === 'call' ? 'patient_call' : 'patient_sms',
        reason: input.barrierReason,
        detail: input.detail,
        now: input.now,
      });
      return Boolean(closed);
    }
    if (input.status === 'barrier') {
      return await recordAppointmentAtRisk({
        patientId: input.patientId,
        reason: input.barrierReason,
        detail: input.detail,
        channel: input.channel,
        now: input.now,
      });
    }
  } catch (error) {
    logger.error('Appointment follow-up observation hook failed', error, { patientId: input.patientId });
  }
  return false;
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export interface FollowupSweepSummary {
  armed: number;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  attendanceDue: number;
  callsScheduled: number;
  unconfirmed: number;
  cancelled: number;
  closedFromCalendar: number;
}

interface SweepContext {
  now: Date;
  deps: FollowupDeps;
  summary: FollowupSweepSummary;
  onHold: boolean;
  patients: Map<string, Patient | undefined>;
}

async function loadPatient(ctx: SweepContext, patientId: string): Promise<Patient | undefined> {
  if (!ctx.patients.has(patientId)) {
    ctx.patients.set(patientId, await patientRepository.findById(patientId).catch(() => undefined));
  }
  return ctx.patients.get(patientId);
}

function eventsOf(row: AppointmentFollowup): AppointmentFollowupEvent[] {
  return Array.isArray(row.events) ? (row.events as AppointmentFollowupEvent[]) : [];
}

function lastSentAt(row: AppointmentFollowup): number {
  return eventsOf(row)
    .filter((e) => e.status === 'sent' && e.channel === 'sms')
    .reduce((latest, e) => Math.max(latest, new Date(e.at).getTime() || 0), 0);
}

const STEP_HANDLED: Record<AppointmentFollowupStep, keyof AppointmentFollowup> = {
  confirmation: 'confirmationHandledAt',
  day_before: 'dayBeforeHandledAt',
  morning_of: 'morningOfHandledAt',
  attendance_check: 'attendanceCheckHandledAt',
  attendance_call: 'attendanceCallHandledAt',
};

async function markSkipped(
  ctx: SweepContext,
  row: AppointmentFollowup,
  step: AppointmentFollowupStep,
  reason: string
): Promise<void> {
  const claimed = await appointmentFollowupRepository.claimStep(row.id, step, ctx.now);
  if (!claimed) return;
  await appointmentFollowupRepository.appendEvent(row.id, {
    kind: step,
    at: ctx.now.toISOString(),
    status: 'skipped',
    channel: step === 'attendance_call' ? 'call' : 'sms',
    reason,
  });
  ctx.summary.skipped += 1;
}

/**
 * One text step. Never sends late: outside its window the step is recorded as
 * skipped with the reason, so the dashboard tells the truth about what the
 * patient actually received.
 */
async function runTextStep(
  ctx: SweepContext,
  row: AppointmentFollowup,
  step: FollowupMessageKind,
  window: StepWindow,
  opts: { respectGap: boolean }
): Promise<void> {
  if (row[STEP_HANDLED[step]]) return;
  const { now, deps } = ctx;
  if (now.getTime() < window.dueAt.getTime()) return;
  if (now.getTime() >= window.expiresAt.getTime()) {
    await markSkipped(ctx, row, step, ctx.onHold ? 'outreach_hold' : 'window_passed');
    return;
  }

  const patient = await loadPatient(ctx, row.patientId);
  if (!patient) return markSkipped(ctx, row, step, 'no_patient');
  if (patient.optOutAt) return markSkipped(ctx, row, step, 'opted_out');
  if (!patient.phone) return markSkipped(ctx, row, step, 'no_phone');

  // Demo-org dial guard: for the `demo` organization a number outside
  // DEMO_ALLOWED_PHONES is never texted. Recorded with this loop's existing
  // skip mechanism — the state machine keeps its single writer.
  const demoGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!demoGuard.allowed) return markSkipped(ctx, row, step, demoGuard.reason);

  // Still inside the window: wait rather than skip.
  if (ctx.onHold) return;
  if (!insideSendWindow(now, row.timeZone, deps.config)) return;
  if (opts.respectGap && now.getTime() - lastSentAt(row) < deps.config.minGapBetweenTextsMinutes * 60_000) return;

  const claimed = await appointmentFollowupRepository.claimStep(row.id, step, now);
  if (!claimed) return; // another runner has it

  const body = buildFollowupMessage(step, {
    firstName: patient.firstName,
    label: row.label,
    provider: row.provider,
    location: row.location,
    appointmentAt: row.appointmentAt,
    timeZone: row.timeZone,
    language: patient.language === 'es' ? 'es' : 'en',
    now,
  });

  try {
    await deps.sendSms(patient.phone, body);
  } catch (error) {
    const failures = eventsOf(row).filter((e) => e.kind === step && e.status === 'failed').length + 1;
    logger.error('Appointment follow-up text failed', error, { followupId: row.id, step, failures });
    await appointmentFollowupRepository.appendEvent(row.id, {
      kind: step,
      at: now.toISOString(),
      status: 'failed',
      channel: 'sms',
      reason: failures >= MAX_SEND_FAILURES ? 'gave_up' : 'will_retry',
    });
    // Give the claim back so the next sweep retries — until we give up.
    if (failures < MAX_SEND_FAILURES) await appointmentFollowupRepository.releaseStep(row.id, step);
    ctx.summary.failed += 1;
    return;
  }

  // Into the message history (dashboard thread) — best-effort, the text is already out.
  await messageRepository
    .create({ patientId: patient.id, direction: 'outbound', content: body, channel: 'sms', createdAt: now })
    .catch((error) => logger.error('Failed to persist follow-up text', error, { followupId: row.id }));
  await appointmentFollowupRepository.appendEvent(row.id, {
    kind: step,
    at: now.toISOString(),
    status: 'sent',
    channel: 'sms',
    detail: body,
  });
  row.events = [...eventsOf(row), { kind: step, at: now.toISOString(), status: 'sent', channel: 'sms', detail: body }];
  ctx.summary.sent += 1;
  logger.info('Appointment follow-up text sent', {
    callflowEvent: 'appointments.followup.text_sent',
    followupId: row.id,
    patientId: row.patientId,
    step,
  });
}

/**
 * The text went unanswered. If a check-in call is coming up soon it will ask
 * (the attendance nudge is in its context); otherwise place ONE short call
 * through the normal touchpoint pipeline.
 */
async function runAttendanceCallStep(ctx: SweepContext, row: AppointmentFollowup, dueAt: Date): Promise<void> {
  if (row.attendanceCallHandledAt || ctx.now.getTime() < dueAt.getTime()) return;
  const patient = await loadPatient(ctx, row.patientId);
  if (!patient) return markSkipped(ctx, row, 'attendance_call', 'no_patient');
  if (patient.optOutAt) return markSkipped(ctx, row, 'attendance_call', 'opted_out');
  if (!patient.phone) return markSkipped(ctx, row, 'attendance_call', 'no_phone');

  // Demo-org dial guard: don't even queue a touchpoint we would refuse to dial.
  const demoGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!demoGuard.allowed) return markSkipped(ctx, row, 'attendance_call', demoGuard.reason);

  const claimed = await appointmentFollowupRepository.claimStep(row.id, 'attendance_call', ctx.now);
  if (!claimed) return;

  try {
    const next = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(row.patientId, {
      excludeDispatched: true,
    });
    const coverBy = ctx.now.getTime() + CHECKIN_COVERS_WITHIN_HOURS * 3_600_000;
    if (next && next.scheduledTouchpoint.scheduledAt.getTime() <= coverBy) {
      await appointmentFollowupRepository.appendEvent(row.id, {
        kind: 'attendance_call',
        at: ctx.now.toISOString(),
        status: 'covered',
        channel: 'call',
        detail: `Heather will ask on the check-in call already scheduled for ${formatLocalWhen(next.scheduledTouchpoint.scheduledAt, row.timeZone, 'en')}.`,
      });
      return;
    }

    const protocol = await patientProtocolRepository.ensureAdHocProtocol(row.patientId);
    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id);
    const window = { ...DEFAULT_CALL_WINDOW, timeZone };
    const agenda = buildAttendanceCallAgenda({
      followupId: row.id,
      firstName: patient.firstName,
      label: row.label,
      appointmentAt: row.appointmentAt,
      timeZone: row.timeZone,
      language: patient.language === 'es' ? 'es' : 'en',
    });

    let target = clampToCallWindow(ctx.now, window).target;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const created = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
          channel: 'call',
          scheduledAt: target,
          purpose: ATTENDANCE_CALL_PURPOSE,
          promptOverride: agenda,
        });
        await patientProtocolRepository.tagTouchpointSnapshot(created.id, { [FOLLOWUP_SNAPSHOT_TAG]: row.id });
        await appointmentFollowupRepository.appendEvent(row.id, {
          kind: 'attendance_call',
          at: ctx.now.toISOString(),
          status: 'scheduled',
          channel: 'call',
          detail: `Call scheduled for ${formatLocalWhen(target, row.timeZone, 'en')}.`,
        });
        ctx.summary.callsScheduled += 1;
        return;
      } catch (error) {
        if (!(error instanceof DailyCallLimitError) || attempt > 0) throw error;
        // Today is full — the cap is never bypassed; try the next day's window once.
        const tomorrow = new Date(target.getTime() + 24 * 3_600_000);
        target = clampToCallWindow(tomorrow, window).target;
      }
    }
  } catch (error) {
    logger.error('Failed to schedule attendance call', error, { followupId: row.id });
    await appointmentFollowupRepository.appendEvent(row.id, {
      kind: 'attendance_call',
      at: ctx.now.toISOString(),
      status: 'skipped',
      channel: 'call',
      reason: error instanceof DailyCallLimitError ? 'daily_call_cap' : 'scheduling_failed',
    });
    ctx.summary.skipped += 1;
  }
}

/** Nobody could confirm attendance: hand it to the care team, once. */
async function raiseUnconfirmed(ctx: SweepContext, row: AppointmentFollowup): Promise<void> {
  const updated = await transitionFollowupState(row, 'attendance_due', 'unconfirmed', { at: ctx.now });
  if (!updated) return;
  ctx.summary.unconfirmed += 1;
  await cancelPendingAttendanceCall(updated);
  const patient = await loadPatient(ctx, row.patientId);
  const name = patientDisplayName(patient);
  const tried = eventsOf(updated)
    .filter((e) => (e.kind === 'attendance_check' || e.kind === 'attendance_call') && e.status !== 'failed')
    .map((e) => `${e.kind === 'attendance_check' ? 'text' : 'call'} ${e.status}${e.reason ? ` (${e.reason.replace(/_/g, ' ')})` : ''}`)
    .join(', ');
  await ensureLoopTask(
    updated,
    `Could not confirm whether ${name} attended: ${describeAppointment(updated)}. Heather tried: ${tried || 'nothing could be sent'}. Please confirm with the patient or the clinic.`,
    ctx.now
  );
  await notifyCareTeam(updated, patient, 'unconfirmed', `Attendance unconfirmed: ${name}`, `${describeAppointment(updated)}. No answer from the patient.`);
}

/**
 * Bring the loop in line with its calendar row. Returns false when the loop
 * ended here (cancelled / closed from the dashboard) and needs no further work.
 */
async function reconcileWithCalendar(ctx: SweepContext, row: AppointmentFollowup): Promise<boolean> {
  let status: string | null | undefined;
  let at: Date | null | undefined;
  if (row.sourceType === 'scheduled_appointment') {
    const source = await scheduledAppointmentRepository.findById(row.sourceId);
    status = source ? source.status : 'cancelled';
    at = source?.confirmedDate;
  } else {
    const source = await appointmentRepository.findById(row.sourceId);
    status = source ? source.status : 'cancelled';
    at = source?.appointmentDate;
  }

  if (status === 'cancelled' || status === 'rejected') {
    const updated = await transitionFollowupState(row, row.state as AppointmentFollowupState, 'cancelled', {
      at: ctx.now,
      patch: { closedAt: ctx.now, closedBy: 'calendar' },
    });
    if (updated) {
      await appointmentFollowupRepository.appendEvent(row.id, {
        kind: 'cancelled',
        at: ctx.now.toISOString(),
        status: 'recorded',
        channel: 'dashboard',
        detail: 'The appointment was cancelled on the calendar.',
      });
      await cancelPendingAttendanceCall(updated);
      ctx.summary.cancelled += 1;
    }
    return false;
  }

  // The dashboard's existing Complete / No-show buttons close the loop.
  if (status === 'completed' || status === 'no_show') {
    const closed = await recordAttendanceOutcome({
      followupId: row.id,
      outcome: status === 'completed' ? 'attended' : 'missed',
      source: 'care_team',
      now: ctx.now,
    });
    if (closed) ctx.summary.closedFromCalendar += 1;
    return false;
  }

  // Rescheduled: re-arm every reminder for the new time and re-confirm it.
  if (at && row.state === 'upcoming' && Math.abs(at.getTime() - row.appointmentAt.getTime()) > 60_000) {
    await appointmentFollowupRepository.update(row.id, {
      appointmentAt: at,
      confirmationHandledAt: null,
      dayBeforeHandledAt: null,
      morningOfHandledAt: null,
      attendanceCheckHandledAt: null,
      attendanceCallHandledAt: null,
    });
    await appointmentFollowupRepository.appendEvent(row.id, {
      kind: 'rescheduled',
      at: ctx.now.toISOString(),
      status: 'recorded',
      channel: 'dashboard',
      detail: `Moved from ${formatLocalWhen(row.appointmentAt, row.timeZone, 'en')} to ${formatLocalWhen(at, row.timeZone, 'en')}.`,
    });
    // heather-action: rescheduled — the appointment moved on the calendar and
    // every reminder was re-armed for the new time. The dates stay on the
    // loop's own event log; the ledger records the verb, since a formatted
    // date can trip the writer's DOB-shaped guard.
    // Fire-and-forget: the calendar row and the loop's event log are the
    // record; the ledger must not delay the sweep.
    void logHeatherAction({
      patientId: row.patientId,
      at: ctx.now,
      kind: 'rescheduled',
      summary: 'The follow-up appointment moved, so the reminders were re-armed for the new time.',
      refType: 'scheduled_touchpoint',
      refId: row.id,
      outcome: 'done',
      verification: 'calendar row re-read by the follow-up sweep',
    });
    Object.assign(row, {
      appointmentAt: at,
      confirmationHandledAt: null,
      dayBeforeHandledAt: null,
      morningOfHandledAt: null,
      attendanceCheckHandledAt: null,
      attendanceCallHandledAt: null,
    });
  }
  return true;
}

async function processFollowup(ctx: SweepContext, row: AppointmentFollowup): Promise<void> {
  if (!(await reconcileWithCalendar(ctx, row))) return;
  const { now, deps } = ctx;
  const plan = planFollowup(row.appointmentAt, row.timeZone, deps.config);

  if (row.state === 'upcoming') {
    // Confirmation: only worth its own text when the visit is far enough out —
    // closer than that, the reminder IS the confirmation.
    if (!row.confirmationHandledAt) {
      const leadMs = row.appointmentAt.getTime() - now.getTime();
      if (leadMs < deps.config.confirmationMinLeadHours * 3_600_000) {
        await markSkipped(ctx, row, 'confirmation', 'too_close');
      } else {
        await runTextStep(ctx, row, 'confirmation', { dueAt: row.createdAt, expiresAt: plan.dayBefore.dueAt }, { respectGap: false });
      }
    }
    await runTextStep(ctx, row, 'day_before', plan.dayBefore, { respectGap: true });
    if (plan.morningOf) {
      await runTextStep(ctx, row, 'morning_of', plan.morningOf, { respectGap: true });
    } else if (!row.morningOfHandledAt && now.getTime() >= row.appointmentAt.getTime()) {
      await markSkipped(ctx, row, 'morning_of', 'too_early_in_day');
    }

    if (now.getTime() < plan.attendanceCheck.dueAt.getTime()) return;
    const advanced = await transitionFollowupState(row, 'upcoming', 'attendance_due', { at: now });
    if (!advanced) return;
    ctx.summary.attendanceDue += 1;
    row.state = 'attendance_due';
  }

  if (row.state === 'attendance_due') {
    if (now.getTime() >= plan.timeoutAt.getTime()) {
      // Record an unsent check as skipped first, so the timeline is complete.
      await runTextStep(ctx, row, 'attendance_check', plan.attendanceCheck, { respectGap: false });
      await raiseUnconfirmed(ctx, row);
      return;
    }
    await runTextStep(ctx, row, 'attendance_check', plan.attendanceCheck, { respectGap: false });
    await runAttendanceCallStep(ctx, row, plan.attendanceCallAt);
  }
}

/**
 * One pass: arm new loops from the calendar, then advance every open loop.
 * No-op while the flag is off. A failure on one loop never blocks the rest.
 */
export async function sweepAppointmentFollowups(
  opts: { now?: Date; deps?: Partial<FollowupDeps> } = {}
): Promise<FollowupSweepSummary> {
  const summary: FollowupSweepSummary = {
    armed: 0,
    processed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    attendanceDue: 0,
    callsScheduled: 0,
    unconfirmed: 0,
    cancelled: 0,
    closedFromCalendar: 0,
  };
  if (!isAppointmentFollowupEnabled()) return summary;

  const now = opts.now ?? new Date();
  const deps = resolveDeps(opts.deps);
  summary.armed = await syncFollowupsFromCalendar(now, deps.config);

  const ctx: SweepContext = {
    now,
    deps,
    summary,
    // Fails open inside isOutreachOnHold; a hold delays texts, it never loses the loop.
    onHold: await isOutreachOnHold().catch(() => false),
    patients: new Map(),
  };

  for (const row of await appointmentFollowupRepository.listOpen()) {
    try {
      await processFollowup(ctx, row);
      summary.processed += 1;
    } catch (error) {
      logger.error('Appointment follow-up sweep failed for loop', error, { followupId: row.id });
    }
  }

  if (summary.sent || summary.armed || summary.unconfirmed || summary.callsScheduled) {
    logger.info('Appointment follow-up sweep ran', { ...summary });
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Conversation context — so a reply to a reminder is answered naturally
// ---------------------------------------------------------------------------

/** Loops worth mentioning in a conversation right now. */
const CONTEXT_UPCOMING_DAYS = 3;
const CONTEXT_PAST_DAYS = 5;

/**
 * Prompt block for the SMS conversation. The reminder texts are not part of the
 * stored chat transcript, so without this a reply of "yes I have a ride" or
 * "I couldn't go" would land with no idea what it answers.
 */
export async function buildFollowupConversationContext(
  patientId: string,
  opts: { now?: Date; language?: 'en' | 'es' } = {}
): Promise<string | undefined> {
  if (!isAppointmentFollowupEnabled()) return undefined;
  const now = opts.now ?? new Date();
  const rows = (await appointmentFollowupRepository.listForPatient(patientId)).filter((r) => {
    const delta = r.appointmentAt.getTime() - now.getTime();
    if (r.state === 'upcoming') return delta <= CONTEXT_UPCOMING_DAYS * 86_400_000;
    if (r.state === 'attendance_due' || r.state === 'unconfirmed') return -delta <= CONTEXT_PAST_DAYS * 86_400_000;
    return false;
  });
  if (rows.length === 0) return undefined;

  const lines: string[] = ['=== APPOINTMENT FOLLOW-UP (texts YOU already sent this patient) ==='];
  for (const row of rows) {
    const passed = row.appointmentAt.getTime() <= now.getTime();
    lines.push(`${passed ? 'Just passed' : 'Coming up'}: ${describeAppointment(row)}.`);
    const sent = eventsOf(row).filter((e) => e.status === 'sent' && e.channel === 'sms' && e.detail).slice(-2);
    for (const e of sent) {
      lines.push(`- You texted (${formatLocalWhen(new Date(e.at), row.timeZone, 'en')}): "${e.detail}"`);
    }
  }
  lines.push(
    'If their message is a reply to one of these texts, answer it as the natural next turn of that conversation — do not re-introduce yourself or restart a check-in.',
    '- They confirm they are going / have a ride: a short warm acknowledgement is enough.',
    '- Something may stop them going (no ride, conflict, cost, feeling unwell, want to reschedule): call record_followup_appointment_status with status="barrier", the barrierReason, and their words in detail. Tell them you are letting their care team know so someone can help. Do NOT rebook it yourself or tell them to call the clinic themselves.',
    '- They say they WENT to an appointment that has passed: call record_followup_appointment_status with status="attended", then ask kindly how it went.',
    '- They say they did NOT go: gently ask what got in the way, then call record_followup_appointment_status with status="no_show" and the reason. No judgment; the care team will help set up a new time.',
    '- If they mention new or worsening symptoms, handle that first with your usual safety rules.'
  );
  return lines.join('\n');
}
