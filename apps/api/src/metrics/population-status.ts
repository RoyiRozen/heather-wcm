/**
 * Population conductor status (Laura's units, Wave 7).
 *
 * One pure function that turns what we already track for a participant —
 * coverage of due protocol contacts, open escalations with their SLA and
 * verification state, open loops — into a single bucket:
 *
 *   failing    something already went wrong: a verification exception, a
 *              missed same-day (SLA-breached) escalation, or a due protocol
 *              contact that was never executed
 *   attention  something is about to: a callback awaiting confirmation
 *              (confirmation_due), or an unacknowledged escalation approaching
 *              its SLA deadline
 *   on_track   nothing open that needs a human, coverage met
 *
 * No new data — this is a lens over Waves 1–6. Deliberately conservative:
 * failing beats attention beats on_track, and an escalation only counts as
 * "approaching" when it is still unacknowledged.
 */

import type { Escalation, PendingItem, ScheduledProtocolTouchpoint } from '../../../../packages/storage/src/db';
import { isEscalationSlaBreached, slaMinutesRemaining } from '../../../../packages/triage/src/escalation-sla';
import { slaMinutesForLevel, type EscalationLevel } from '../../../../packages/triage/src/escalation-zones';
import { isTouchpointDue, isTouchpointExecuted } from './laura-units';

export type PopulationStatus = 'on_track' | 'attention' | 'failing';

export interface PopulationEscalationRow
  extends Pick<
    Escalation,
    'id' | 'level' | 'status' | 'createdAt' | 'acknowledgedAt' | 'actualDisposition' | 'dispositionOutcome' | 'verificationState'
  > {}

export interface PopulationInput {
  patientId: string;
  /** Touchpoints for the period across the participant's active enrollments. */
  touchpoints: Array<Pick<ScheduledProtocolTouchpoint, 'scheduledAt' | 'executedAt' | 'status'>>;
  /** Escalations in the period (all statuses; the function filters). */
  escalations: PopulationEscalationRow[];
  /** Open (pending/overdue) pending items. */
  openItems: Array<Pick<PendingItem, 'id' | 'status'>>;
  /** Most recent executed contact, if any. */
  lastContactAt?: Date | null;
}

export interface PopulationDerivation {
  patientId: string;
  status: PopulationStatus;
  reasons: string[];
  coverage: { due: number; executed: number; met: boolean };
  openLoops: number;
  openEscalations: number;
  openEscalationsByVerificationState: Record<'none' | 'action_window' | 'confirmation_due' | 'confirmed' | 'exception', number>;
  missedSameDay: number;
  approachingSla: number;
  lastContactAt: string | null;
}

/**
 * "Approaching" = unacknowledged and inside the last quarter of the SLA (or
 * the last 15 minutes, whichever is larger) but not yet breached.
 */
export function isApproachingSla(
  escalation: Pick<Escalation, 'createdAt' | 'level' | 'acknowledgedAt'>,
  now: Date
): boolean {
  if (escalation.acknowledgedAt) return false;
  const remaining = slaMinutesRemaining(escalation, now);
  if (remaining === null || remaining <= 0) return false;
  const total = slaMinutesForLevel(escalation.level as EscalationLevel);
  const threshold = Math.max(15, Math.ceil(total * 0.25));
  return remaining <= threshold;
}

export function derivePopulationStatus(input: PopulationInput, now: Date = new Date()): PopulationDerivation {
  const reasons: string[] = [];

  // Coverage over due contacts.
  const due = input.touchpoints.filter((tp) => isTouchpointDue(tp, now));
  const executed = due.filter(isTouchpointExecuted);
  const coverageMet = due.length === 0 || executed.length === due.length;
  if (!coverageMet) reasons.push(`coverage_miss:${due.length - executed.length}`);

  // Escalations that are still open in the care team's sense.
  const open = input.escalations.filter((e) => e.status !== 'resolved');
  const byState = { none: 0, action_window: 0, confirmation_due: 0, confirmed: 0, exception: 0 };
  let missedSameDay = 0;
  let approaching = 0;
  let exceptions = 0;
  for (const e of open) {
    byState[e.verificationState ?? 'none'] += 1;
    if (e.verificationState === 'exception') exceptions += 1;
    if (isEscalationSlaBreached(e, now)) missedSameDay += 1;
    else if (isApproachingSla(e, now)) approaching += 1;
  }
  if (exceptions > 0) reasons.push(`verification_exception:${exceptions}`);
  if (missedSameDay > 0) reasons.push(`missed_same_day:${missedSameDay}`);
  if (byState.confirmation_due > 0) reasons.push(`confirmation_due:${byState.confirmation_due}`);
  if (approaching > 0) reasons.push(`approaching_sla:${approaching}`);

  let status: PopulationStatus = 'on_track';
  if (exceptions > 0 || missedSameDay > 0 || !coverageMet) status = 'failing';
  else if (byState.confirmation_due > 0 || approaching > 0) status = 'attention';

  return {
    patientId: input.patientId,
    status,
    reasons,
    coverage: { due: due.length, executed: executed.length, met: coverageMet },
    openLoops: input.openItems.length,
    openEscalations: open.length,
    openEscalationsByVerificationState: byState,
    missedSameDay,
    approachingSla: approaching,
    lastContactAt: input.lastContactAt ? new Date(input.lastContactAt).toISOString() : null,
  };
}
