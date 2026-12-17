/**
 * Appointment follow-up loop → what the dashboard draws (pure; no DB, no clock).
 *
 * One loop becomes five steps on a track — Booked · Day before · Morning of ·
 * Attendance check · Outcome — each with a status the care team can trust:
 * a reminder that was skipped says so and says why, rather than looking sent.
 */
import type { AppointmentFollowup } from '../../../../packages/storage/src/schema';
import type {
  AppointmentFollowupEvent,
  AppointmentFollowupState,
} from '../../../../packages/storage/src/repositories/appointment-followup-repository';
import {
  planFollowup,
  type FollowupConfig,
  DEFAULT_FOLLOWUP_CONFIG,
  FOLLOWUP_CLOSED_BY_OUTREACH_STOP,
} from '../../../../packages/triage/src/appointment-followup-plan';

export type FollowupStepKey = 'confirmation' | 'day_before' | 'morning_of' | 'attendance_check' | 'outcome';

/** sent/attended = done well · skipped/failed/missed/unconfirmed = didn't happen · scheduled/waiting = still to come. */
export type FollowupStepStatus =
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'scheduled'
  | 'waiting'
  | 'attended'
  | 'missed'
  | 'unconfirmed'
  | 'cancelled';

export interface FollowupStepView {
  key: FollowupStepKey;
  label: string;
  status: FollowupStepStatus;
  /** When it happened. */
  at: string | null;
  /** When it is planned, for a step still to come. */
  plannedAt: string | null;
  /** One plain sentence: why it was skipped, what Heather is doing next, what the patient said. */
  note: string | null;
  /** The exact text the patient received. */
  message: string | null;
}

export type FollowupAttention = 'at_risk' | 'missed' | 'unconfirmed' | null;

export interface FollowupLoopView {
  id: string;
  patientId: string;
  patientName: string;
  label: string;
  provider: string | null;
  location: string | null;
  appointmentAt: string;
  timeZone: string;
  state: AppointmentFollowupState;
  /** Why this loop is in the care team's "needs you" group, if it is. */
  attention: FollowupAttention;
  attentionNote: string | null;
  steps: FollowupStepView[];
  outcome: {
    value: 'attended' | 'missed';
    source: string | null;
    reason: string | null;
    detail: string | null;
    closedAt: string | null;
  } | null;
  /** Whether the loop's single care-team pending item is still open. */
  hasOpenTask: boolean;
  events: AppointmentFollowupEvent[];
}

export interface FollowupBoardSummary {
  upcoming: number;
  awaitingAnswer: number;
  needsAttention: number;
  attended: number;
  missed: number;
  unconfirmed: number;
  /** attended + missed over every loop that has ended — how often the loop actually closes. null = none ended yet. */
  closedLoopRate: number | null;
  /** attended over attended + missed. null = no known outcomes yet. */
  attendanceRate: number | null;
}

const SKIP_REASONS: Record<string, string> = {
  opted_out: 'Patient has opted out of texts.',
  no_phone: 'No phone number on file.',
  no_patient: 'Patient record not found.',
  outreach_hold: 'Outreach was on hold for the whole send window.',
  window_passed: 'The send window passed before this could go out.',
  too_close: 'Booked close to the visit, so the reminder served as the confirmation.',
  too_early_in_day: 'The visit was too early in the day for a morning text.',
  gave_up: 'The text failed to send after several tries.',
  will_retry: 'The text failed to send — Heather is retrying.',
  daily_call_cap: "The patient's daily call limit was reached.",
  scheduling_failed: 'The call could not be scheduled.',
  patient_outreach_stopped: 'An admin stopped all outreach for this patient.',
};

const SOURCE_LABELS: Record<string, string> = {
  patient_sms: 'The patient told Heather by text',
  patient_call: 'The patient told Heather on a call',
  care_team: 'Marked by the care team',
};

const STEP_LABELS: Record<FollowupStepKey, string> = {
  confirmation: 'Booked & confirmed',
  day_before: 'Day-before reminder',
  morning_of: 'Morning-of reminder',
  attendance_check: 'Attendance check',
  outcome: 'Outcome',
};

function eventsOf(row: AppointmentFollowup): AppointmentFollowupEvent[] {
  return Array.isArray(row.events) ? (row.events as AppointmentFollowupEvent[]) : [];
}

function latest(events: AppointmentFollowupEvent[], kind: string): AppointmentFollowupEvent | undefined {
  return [...events].reverse().find((e) => e.kind === kind);
}

function textStep(
  row: AppointmentFollowup,
  events: AppointmentFollowupEvent[],
  key: Exclude<FollowupStepKey, 'outcome'>,
  plannedAt: Date | null
): FollowupStepView {
  const base = { key, label: STEP_LABELS[key], message: null as string | null };
  const event = latest(events, key);
  if (event?.status === 'sent') {
    return { ...base, status: 'sent', at: event.at, plannedAt: null, note: null, message: event.detail ?? null };
  }
  if (event?.status === 'skipped') {
    return { ...base, status: 'skipped', at: event.at, plannedAt: null, note: SKIP_REASONS[event.reason ?? ''] ?? 'Not sent.' };
  }
  if (event?.status === 'failed') {
    const retrying = event.reason === 'will_retry' && row.state !== 'cancelled';
    return {
      ...base,
      status: retrying ? 'scheduled' : 'failed',
      at: event.at,
      plannedAt: null,
      note: SKIP_REASONS[event.reason ?? ''] ?? 'The text failed to send.',
    };
  }
  if (row.state === 'cancelled') return { ...base, status: 'cancelled', at: null, plannedAt: null, note: null };
  if (!plannedAt) {
    return { ...base, status: 'skipped', at: null, plannedAt: null, note: SKIP_REASONS.too_early_in_day };
  }
  return { ...base, status: 'scheduled', at: null, plannedAt: plannedAt.toISOString(), note: null };
}

export function buildFollowupLoopView(
  row: AppointmentFollowup,
  ctx: { patientName: string; hasOpenTask: boolean; config?: FollowupConfig }
): FollowupLoopView {
  const events = eventsOf(row);
  const plan = planFollowup(row.appointmentAt, row.timeZone, ctx.config ?? DEFAULT_FOLLOWUP_CONFIG);
  const state = row.state as AppointmentFollowupState;

  const attendance = textStep(row, events, 'attendance_check', plan.attendanceCheck.dueAt);
  // What Heather did when the text went unanswered belongs with the attendance step.
  const call = latest(events, 'attendance_call');
  if (call && (state === 'attendance_due' || state === 'unconfirmed')) {
    attendance.note =
      call.status === 'covered' || call.status === 'scheduled'
        ? `No reply yet. ${call.detail ?? ''}`.trim()
        : `No reply, and a follow-up call was not placed. ${SKIP_REASONS[call.reason ?? ''] ?? ''}`.trim();
  }

  const outcomeStep: FollowupStepView = (() => {
    const base = { key: 'outcome' as const, label: STEP_LABELS.outcome, plannedAt: null, message: null };
    const why = [row.outcomeReason?.replace(/_/g, ' '), row.outcomeDetail].filter(Boolean).join(' — ');
    const via = SOURCE_LABELS[row.outcomeSource ?? ''] ?? null;
    switch (state) {
      case 'attended':
        return { ...base, status: 'attended', at: row.closedAt?.toISOString() ?? null, note: [via, why].filter(Boolean).join('. ') || null };
      case 'missed':
        return { ...base, status: 'missed', at: row.closedAt?.toISOString() ?? null, note: [via, why].filter(Boolean).join('. ') || null };
      case 'unconfirmed':
        return { ...base, status: 'unconfirmed', at: null, note: 'Heather could not reach the patient for an answer. Confirm with the patient or the clinic.' };
      case 'cancelled':
        return {
          ...base,
          status: 'cancelled',
          at: row.closedAt?.toISOString() ?? null,
          // 0123: an admin's outreach stop ends Heather's follow-up; the visit itself still stands.
          note:
            row.closedBy === FOLLOWUP_CLOSED_BY_OUTREACH_STOP
              ? 'An admin stopped all outreach for this patient, so Heather is not following up on this visit.'
              : 'The appointment was cancelled.',
        };
      case 'attendance_due':
        return { ...base, status: 'waiting', at: null, note: "Waiting on the patient's answer." };
      default:
        return { ...base, status: 'scheduled', at: null, note: null };
    }
  })();

  const atRisk = latest(events, 'at_risk');
  let attention: FollowupAttention = null;
  let attentionNote: string | null = null;
  if (state === 'upcoming' && atRisk) {
    attention = 'at_risk';
    attentionNote = `Patient may not make it: ${[atRisk.reason?.replace(/_/g, ' '), atRisk.detail].filter(Boolean).join(' — ') || 'no reason given'}.`;
  } else if (state === 'unconfirmed') {
    attention = 'unconfirmed';
    attentionNote = 'Nobody has confirmed whether the patient went.';
  } else if (state === 'missed' && ctx.hasOpenTask) {
    attention = 'missed';
    attentionNote = 'Missed — needs rebooking.';
  }

  return {
    id: row.id,
    patientId: row.patientId,
    patientName: ctx.patientName,
    label: row.label,
    provider: row.provider ?? null,
    location: row.location ?? null,
    appointmentAt: row.appointmentAt.toISOString(),
    timeZone: row.timeZone,
    state,
    attention,
    attentionNote,
    steps: [
      textStep(row, events, 'confirmation', row.createdAt),
      textStep(row, events, 'day_before', plan.dayBefore.dueAt),
      textStep(row, events, 'morning_of', plan.morningOf?.dueAt ?? null),
      attendance,
      outcomeStep,
    ],
    outcome:
      state === 'attended' || state === 'missed'
        ? {
            value: state,
            source: row.outcomeSource ?? null,
            reason: row.outcomeReason ?? null,
            detail: row.outcomeDetail ?? null,
            closedAt: row.closedAt?.toISOString() ?? null,
          }
        : null,
    hasOpenTask: ctx.hasOpenTask,
    events,
  };
}

export function summarizeFollowupBoard(loops: FollowupLoopView[]): FollowupBoardSummary {
  const count = (state: AppointmentFollowupState) => loops.filter((l) => l.state === state).length;
  const attended = count('attended');
  const missed = count('missed');
  const unconfirmed = count('unconfirmed');
  const ended = attended + missed + unconfirmed;
  return {
    // At-risk loops are counted under needsAttention, not here, so the tiles add up to the groups.
    upcoming: loops.filter((l) => l.state === 'upcoming' && !l.attention).length,
    awaitingAnswer: count('attendance_due'),
    needsAttention: loops.filter((l) => l.attention).length,
    attended,
    missed,
    unconfirmed,
    closedLoopRate: ended > 0 ? (attended + missed) / ended : null,
    attendanceRate: attended + missed > 0 ? attended / (attended + missed) : null,
  };
}
