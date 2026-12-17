/**
 * Laura's units — the pilot's outcome measures, computed in one pure module.
 *
 * "Laura's units" are the numbers the IntusCare pilot is judged on, distinct
 * from the operational diagnostics (reach, contact rate, protocol completion)
 * the dashboard already shows:
 *
 *   appropriateEscalationRate    escalations the care team confirmed as
 *                                 clinically warranted, over labeled ones
 *   missedSameDayEscalations     escalations that missed their response SLA
 *   escalationsResolvedOutpatient actionable escalations routed to an
 *                                 outpatient destination that actually landed
 *   verifiedClosureRate          closed pending items with independent
 *                                 verification, over all closed
 *   medianTimeToClosureHours     created → completed for closed items
 *   autonomousResolutionRate     closed items Heather owned end-to-end and
 *                                 verified, over all closed
 *   coverage                     enrolled participants whose due protocol
 *                                 contacts in the period were executed
 *   careTeamTouchesAvoided       loops the agent closed that would otherwise
 *                                 have been care-team tasks
 *
 * Every function here is pure and DB-free: the route (and the weekly evidence
 * pack, and the population lens) load rows through repositories and pass them
 * in. That is what lets the zero-data case be a unit test — every metric is
 * defined (0 / null, never NaN) when nothing has happened yet.
 */

import type { Escalation, PendingItem, ScheduledProtocolTouchpoint } from '../../../../packages/storage/src/db';
import type { CareSettingType, DispositionOutcome } from '../../../../packages/storage/src/db';
import { isEscalationSlaBreached } from '../../../../packages/triage/src/escalation-sla';
import { OUTPATIENT_CARE_SETTING_TYPES } from '../../../../packages/storage/src/repositories/care-setting-repository';

/* --------------------------------------------------------------------------
 * Inputs
 * ----------------------------------------------------------------------- */

export type EscalationMetricRow = Pick<
  Escalation,
  | 'id'
  | 'patientId'
  | 'level'
  | 'status'
  | 'createdAt'
  | 'acknowledgedAt'
  | 'clinicallyWarranted'
  | 'recommendedDisposition'
  | 'actualDisposition'
  | 'dispositionOutcome'
  | 'verificationState'
  | 'promptType'
> &
  Partial<Pick<Escalation, 'verificationAttempts'>>;

/**
 * An admin "Restart journey" closes open verification loops as `exception`
 * with a care_team attempt whose outcome starts with `withdrawn:` (written by
 * `withdrawVerificationForRestart` in packages/triage/src/escalation-verification.ts,
 * the only writer). Such a loop was withdrawn, not failed, so it is never
 * counted as a verification exception.
 */
export function isVerificationWithdrawn(attempts: unknown): boolean {
  if (!Array.isArray(attempts)) return false;
  return attempts.some(
    (a) =>
      !!a &&
      typeof a === 'object' &&
      typeof (a as { outcome?: unknown }).outcome === 'string' &&
      ((a as { outcome: string }).outcome).startsWith('withdrawn:')
  );
}

export type PendingItemMetricRow = Pick<
  PendingItem,
  | 'id'
  | 'patientId'
  | 'status'
  | 'createdAt'
  | 'completedAt'
  | 'verifiedAt'
  | 'resolutionOwner'
  | 'requiresPatientAction'
  | 'itemType'
>;

export interface EnrollmentCoverageRow {
  patientProtocolId: string;
  patientId: string;
  touchpoints: Array<
    Pick<ScheduledProtocolTouchpoint, 'scheduledAt' | 'executedAt' | 'status'>
  >;
}

export interface LauraUnitsInput {
  /** Escalations CREATED in the period. */
  escalations: EscalationMetricRow[];
  /** Pending items CLOSED (status completed) in the period. */
  closedItems: PendingItemMetricRow[];
  /** Active enrollments with their touchpoints scheduled in the period. */
  enrollments: EnrollmentCoverageRow[];
  /** Existing operational computations, relabeled as diagnostics. */
  diagnostics?: LauraUnitsDiagnostics;
}

export interface LauraUnitsDiagnostics {
  contactAttempts: number;
  contactsCompleted: number;
  contactsUnreachable: number;
  touchpointsScheduled: number;
  touchpointsCompleted: number;
  activePatients: number;
}

/* --------------------------------------------------------------------------
 * Output
 * ----------------------------------------------------------------------- */

export interface LauraUnits {
  period: { start: string; end: string; days: number };
  appropriateEscalations: {
    /** Escalations with an RN precision label (clinically_warranted not null). */
    labeled: number;
    warranted: number;
    notWarranted: number;
    /** warranted / labeled as a percentage; null when nothing is labeled. */
    appropriateEscalationRatePct: number | null;
    /** Rows where a disposition was recommended (routing ran). */
    recommended: number;
    /** Rows where the care team set an actual disposition (one-tap confirm). */
    dispositioned: number;
    /** Care team accepted the recommendation as-is. */
    recommendationAccepted: number;
    /** Care team chose something else — the divergence set. */
    recommendationOverridden: number;
    byOutcome: Record<DispositionOutcome, number>;
    byActualDisposition: Record<CareSettingType, number>;
    byRecommendedDisposition: Record<CareSettingType, number>;
  };
  missedSameDayEscalations: {
    count: number;
    /** Escalations in the period that were subject to an SLA (all levels). */
    ofTotal: number;
    byLevel: Record<'emergency' | 'urgent' | 'moderate', number>;
  };
  escalationsResolvedOutpatient: {
    /** Actionable = urgent + emergency (moderate is informational). */
    actionable: number;
    /** Actual disposition in an outpatient setting AND outcome shows it landed. */
    resolvedOutpatient: number;
    /** resolvedOutpatient / actionable as a percentage; null when no actionable rows. */
    ratePct: number | null;
    /** Actual disposition ED / 911 (the number the pilot wants to shrink). */
    routedToEd: number;
  };
  verifiedClosure: {
    closed: number;
    verified: number;
    verifiedClosureRatePct: number | null;
    medianTimeToClosureHours: number | null;
  };
  autonomousResolution: {
    closed: number;
    /** resolutionOwner=agent AND requiresPatientAction=false AND verified. */
    autonomous: number;
    autonomousResolutionRatePct: number | null;
    /** = autonomous — each of these would previously have been a care-team task. */
    careTeamTouchesAvoided: number;
    byItemType: Record<string, number>;
  };
  coverage: {
    /** Active enrollments (participants) in scope. */
    enrolled: number;
    /** Enrollments that had at least one contact DUE in the period. */
    withDueContacts: number;
    /** Enrollments whose every due contact was executed. */
    covered: number;
    /** covered / withDueContacts as a percentage; null when nothing was due. */
    coveragePct: number | null;
    /** True only when every enrollment with due contacts was covered (and ≥1 was due). */
    allParticipantsContacted: boolean;
    /** Enrollments with no due contact in the period (neither covered nor missed). */
    noContactDue: number;
    /** Patient ids of enrollments that missed a due contact — the population lens uses this. */
    missedPatientIds: string[];
  };
  verificationLoop: {
    byState: Record<'none' | 'action_window' | 'confirmation_due' | 'confirmed' | 'exception', number>;
    /** confirmed / (confirmed + exception) as a percentage; null when neither. */
    confirmedRatePct: number | null;
    /** Loops withdrawn by an admin journey restart; in no byState bucket. */
    withdrawn: number;
  };
  diagnostics: LauraUnitsDiagnostics & {
    contactRatePct: number | null;
    protocolCompletionPct: number | null;
  };
}

/* --------------------------------------------------------------------------
 * Helpers
 * ----------------------------------------------------------------------- */

const OUTCOMES: DispositionOutcome[] = [
  'seen_same_day',
  'treat_and_release',
  'admitted',
  'no_show',
  'resolved_no_visit',
  'pending',
];

const SETTINGS: CareSettingType[] = ['pcp_same_day', 'house_visit', 'clinic', 'snf_eval', 'ed', 'er_911'];

/** Outcomes that mean the outpatient plan actually happened (or wasn't needed). */
const LANDED_OUTCOMES = new Set<DispositionOutcome>(['seen_same_day', 'treat_and_release', 'resolved_no_visit']);

function pct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

function zeroRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Was this touchpoint DUE in the period (scheduled at or before `now`, and not
 * cancelled/skipped)? Cancelled and skipped touchpoints were deliberately
 * removed from the plan — they are neither owed nor missed.
 */
export function isTouchpointDue(
  tp: Pick<ScheduledProtocolTouchpoint, 'scheduledAt' | 'status'>,
  now: Date
): boolean {
  if (tp.status === 'cancelled' || tp.status === 'skipped') return false;
  return new Date(tp.scheduledAt).getTime() <= now.getTime();
}

/** Executed = the system actually made the contact attempt (dialed / sent). */
export function isTouchpointExecuted(
  tp: Pick<ScheduledProtocolTouchpoint, 'executedAt' | 'status'>
): boolean {
  return !!tp.executedAt || tp.status === 'completed';
}

/* --------------------------------------------------------------------------
 * Per-metric computations (each exported so the weekly pack can pick one)
 * ----------------------------------------------------------------------- */

export function computeAppropriateEscalations(
  escalations: EscalationMetricRow[]
): LauraUnits['appropriateEscalations'] {
  const byOutcome = zeroRecord(OUTCOMES);
  const byActualDisposition = zeroRecord(SETTINGS);
  const byRecommendedDisposition = zeroRecord(SETTINGS);
  let labeled = 0;
  let warranted = 0;
  let notWarranted = 0;
  let recommended = 0;
  let dispositioned = 0;
  let accepted = 0;
  let overridden = 0;

  for (const e of escalations) {
    if (e.clinicallyWarranted === true) {
      labeled += 1;
      warranted += 1;
    } else if (e.clinicallyWarranted === false) {
      labeled += 1;
      notWarranted += 1;
    }
    byOutcome[e.dispositionOutcome ?? 'pending'] += 1;
    if (e.recommendedDisposition) {
      recommended += 1;
      byRecommendedDisposition[e.recommendedDisposition] += 1;
    }
    if (e.actualDisposition) {
      dispositioned += 1;
      byActualDisposition[e.actualDisposition] += 1;
      if (e.recommendedDisposition) {
        if (e.recommendedDisposition === e.actualDisposition) accepted += 1;
        else overridden += 1;
      }
    }
  }

  return {
    labeled,
    warranted,
    notWarranted,
    appropriateEscalationRatePct: pct(warranted, labeled),
    recommended,
    dispositioned,
    recommendationAccepted: accepted,
    recommendationOverridden: overridden,
    byOutcome,
    byActualDisposition,
    byRecommendedDisposition,
  };
}

export function computeMissedSameDay(
  escalations: EscalationMetricRow[],
  now: Date
): LauraUnits['missedSameDayEscalations'] {
  const byLevel = zeroRecord(['emergency', 'urgent', 'moderate'] as const);
  let count = 0;
  for (const e of escalations) {
    if (isEscalationSlaBreached(e, now)) {
      count += 1;
      byLevel[e.level] += 1;
    }
  }
  return { count, ofTotal: escalations.length, byLevel };
}

export function computeResolvedOutpatient(
  escalations: EscalationMetricRow[]
): LauraUnits['escalationsResolvedOutpatient'] {
  const outpatient = new Set<CareSettingType>(OUTPATIENT_CARE_SETTING_TYPES);
  let actionable = 0;
  let resolvedOutpatient = 0;
  let routedToEd = 0;
  for (const e of escalations) {
    if (e.level !== 'urgent' && e.level !== 'emergency') continue;
    actionable += 1;
    if (!e.actualDisposition) continue;
    if (e.actualDisposition === 'ed' || e.actualDisposition === 'er_911') routedToEd += 1;
    if (outpatient.has(e.actualDisposition) && LANDED_OUTCOMES.has(e.dispositionOutcome)) {
      resolvedOutpatient += 1;
    }
  }
  return { actionable, resolvedOutpatient, ratePct: pct(resolvedOutpatient, actionable), routedToEd };
}

export function computeVerifiedClosure(closedItems: PendingItemMetricRow[]): LauraUnits['verifiedClosure'] {
  const closed = closedItems.length;
  let verified = 0;
  const hours: number[] = [];
  for (const item of closedItems) {
    if (item.verifiedAt) verified += 1;
    if (item.completedAt) {
      const ms = new Date(item.completedAt).getTime() - new Date(item.createdAt).getTime();
      if (Number.isFinite(ms) && ms >= 0) hours.push(ms / 3_600_000);
    }
  }
  const med = median(hours);
  return {
    closed,
    verified,
    verifiedClosureRatePct: pct(verified, closed),
    medianTimeToClosureHours: med === null ? null : Math.round(med * 10) / 10,
  };
}

export function computeAutonomousResolution(
  closedItems: PendingItemMetricRow[]
): LauraUnits['autonomousResolution'] {
  const closed = closedItems.length;
  let autonomous = 0;
  const byItemType: Record<string, number> = {};
  for (const item of closedItems) {
    const isAutonomous =
      item.resolutionOwner === 'agent' && item.requiresPatientAction === false && !!item.verifiedAt;
    if (!isAutonomous) continue;
    autonomous += 1;
    byItemType[item.itemType] = (byItemType[item.itemType] ?? 0) + 1;
  }
  return {
    closed,
    autonomous,
    autonomousResolutionRatePct: pct(autonomous, closed),
    careTeamTouchesAvoided: autonomous,
    byItemType,
  };
}

export function computeCoverage(enrollments: EnrollmentCoverageRow[], now: Date): LauraUnits['coverage'] {
  let withDueContacts = 0;
  let covered = 0;
  let noContactDue = 0;
  const missedPatientIds: string[] = [];
  for (const enrollment of enrollments) {
    const due = enrollment.touchpoints.filter((tp) => isTouchpointDue(tp, now));
    if (due.length === 0) {
      noContactDue += 1;
      continue;
    }
    withDueContacts += 1;
    if (due.every(isTouchpointExecuted)) {
      covered += 1;
    } else {
      missedPatientIds.push(enrollment.patientId);
    }
  }
  return {
    enrolled: enrollments.length,
    withDueContacts,
    covered,
    coveragePct: pct(covered, withDueContacts),
    allParticipantsContacted: withDueContacts > 0 && covered === withDueContacts,
    noContactDue,
    missedPatientIds: Array.from(new Set(missedPatientIds)),
  };
}

export function computeVerificationLoop(escalations: EscalationMetricRow[]): LauraUnits['verificationLoop'] {
  const byState = zeroRecord(['none', 'action_window', 'confirmation_due', 'confirmed', 'exception'] as const);
  let withdrawn = 0;
  for (const e of escalations) {
    if (e.verificationState === 'exception' && isVerificationWithdrawn(e.verificationAttempts)) {
      withdrawn += 1;
      continue;
    }
    byState[e.verificationState ?? 'none'] += 1;
  }
  const settled = byState.confirmed + byState.exception;
  return { byState, confirmedRatePct: pct(byState.confirmed, settled), withdrawn };
}

/* --------------------------------------------------------------------------
 * Assembly
 * ----------------------------------------------------------------------- */

export function computeLauraUnits(
  input: LauraUnitsInput,
  period: { start: Date; end: Date; now?: Date }
): LauraUnits {
  const now = period.now ?? new Date();
  const days = Math.max(1, Math.round((period.end.getTime() - period.start.getTime()) / 86_400_000));
  const diagnostics: LauraUnitsDiagnostics = input.diagnostics ?? {
    contactAttempts: 0,
    contactsCompleted: 0,
    contactsUnreachable: 0,
    touchpointsScheduled: 0,
    touchpointsCompleted: 0,
    activePatients: 0,
  };
  return {
    period: { start: period.start.toISOString(), end: period.end.toISOString(), days },
    appropriateEscalations: computeAppropriateEscalations(input.escalations),
    missedSameDayEscalations: computeMissedSameDay(input.escalations, now),
    escalationsResolvedOutpatient: computeResolvedOutpatient(input.escalations),
    verifiedClosure: computeVerifiedClosure(input.closedItems),
    autonomousResolution: computeAutonomousResolution(input.closedItems),
    coverage: computeCoverage(input.enrollments, now),
    verificationLoop: computeVerificationLoop(input.escalations),
    diagnostics: {
      ...diagnostics,
      contactRatePct: pct(diagnostics.contactsCompleted, diagnostics.contactAttempts),
      protocolCompletionPct: pct(diagnostics.touchpointsCompleted, diagnostics.touchpointsScheduled),
    },
  };
}
