/**
 * Pure course metrics for a 90-day lower-extremity wound episode.
 *
 * No I/O, no clock, no randomness: the caller supplies the replayed visit list,
 * the same-day escalations and the resolution ledger's own buckets. In
 * particular `closedByHeather` / `handedOff` / `stillOpen` come STRAIGHT from
 * the ledger (`assembleResolutionLedger` → `EpisodeSummary.closeOut`) and are
 * never re-derived here, so "closed by Heather" keeps one definition across the
 * product.
 *
 * Definitions follow `clinical/wound_le_pathway.v0.json` `measures[]` exactly;
 * `WOUND_MEASURE_FORMULAS` below is keyed by those same measure keys so every
 * rendered number can show the formula beside it.
 */

import type { WoundCourseMetrics } from './wound-pathway-types';

/**
 * The primary measure's window. The clinical champion may change this; it is a
 * pathway parameter, not a law.
 */
export const FIRST_VISIT_PRIMARY_DAYS = 14;

/**
 * The longest gap between attended visits that still counts as "weekly cadence
 * held". The clinical champion may change this; it is a pathway parameter, not
 * a law.
 */
export const CADENCE_MAX_GAP_DAYS = 14;

/** A missed visit counts as recovered when it is re-attended within this many days. */
export const MISS_RECOVERY_WINDOW_DAYS = 7;

/** The default course horizon, in days. */
export const DEFAULT_COURSE_HORIZON_DAYS = 90;

export interface WoundCourseVisit {
  visitIndex: number;
  /** Protocol day the visit sat on. */
  day: number;
  status: 'attended' | 'missed';
}

export interface WoundCourseMetricsInput {
  visits: WoundCourseVisit[];
  /** Planned visits at enrollment; falls back to the replayed visit count. */
  visitsPlanned?: number;
  sameDayEscalations: Array<{ day: number; acknowledgedSameDay: boolean }>;
  /** Straight from the episode close-out. Never recounted here. */
  ledger: { closedByHeather: number; handedOff: number; stillOpen: number };
  suppliesGapsClosed: number;
  ridesBooked: number;
  horizonDays?: number;
  /**
   * The day the wound course ENDED, when it ended before the horizon — the day
   * the wound center discharged her as healed. The pathway measures cadence
   * "from visit 1 to course end **or** day 90", so a course that finished early
   * is measured to its own end; the quiet tail after a healed wound is not a
   * cadence break. Absent = the course ran to the horizon.
   */
  courseEndDay?: number;
}

/**
 * The formula text shown beside every rendered number, keyed by the pathway's
 * own `measures[].key`. Kept here rather than re-typed into the renderer so the
 * page and the pathway document cannot drift.
 */
export const WOUND_MEASURE_FORMULAS: Readonly<Record<string, string>> = Object.freeze({
  first_visit_kept_14d:
    'patients with visit 1 attended on or before day 14 ÷ patients enrolled',
  visits_per_patient: 'attended wound-center visits in days 0 to 90 ÷ patients enrolled',
  weekly_cadence_held:
    'patients with no gap longer than 14 days between attended visits, from visit 1 to course end or day 90 ÷ patients with a visit 1',
  escalations_same_day:
    'same-day escalations acknowledged by the care manager the same calendar day ÷ same-day escalations (target 100%)',
  closed_by_heather:
    'resolution-ledger resolved_alone ÷ problems found (same definition as computeAutonomousResolution)',
  tcm_eligible:
    'interactive contact within 2 business days and a face-to-face visit within 7 or 14 days; the billing clinician attests; a Heather-only contact is needs_attestation',
});

/** Ascending by day, then by visit index, so ties replay deterministically. */
function ordered(visits: WoundCourseVisit[]): WoundCourseVisit[] {
  return [...visits].sort(
    (left, right) => left.day - right.day || left.visitIndex - right.visitIndex
  );
}

export function computeWoundCourseMetrics(
  input: WoundCourseMetricsInput
): WoundCourseMetrics {
  const horizonDays = input.horizonDays ?? DEFAULT_COURSE_HORIZON_DAYS;
  const visits = ordered(input.visits);
  const attended = visits.filter((visit) => visit.status === 'attended');
  const missed = visits.filter((visit) => visit.status === 'missed');

  const firstAttended = attended[0] ?? null;
  const firstVisitDay = firstAttended ? firstAttended.day : null;

  // A miss is recovered when THAT visit index is attended again within the
  // window. Matching on the visit index (not merely "some later visit") is what
  // makes a rebooked visit different from simply waiting for next week's.
  let missedRecoveredWithin7Days = 0;
  for (const miss of missed) {
    const recovery = attended.find(
      (visit) =>
        visit.visitIndex === miss.visitIndex &&
        visit.day >= miss.day &&
        visit.day - miss.day <= MISS_RECOVERY_WINDOW_DAYS
    );
    if (recovery) missedRecoveredWithin7Days += 1;
  }

  // Longest gap between consecutive ATTENDED visits. null when fewer than two.
  let longestGapDays: number | null = null;
  for (let index = 1; index < attended.length; index += 1) {
    const gap = attended[index].day - attended[index - 1].day;
    if (longestGapDays === null || gap > longestGapDays) longestGapDays = gap;
  }

  // Cadence: no gap longer than CADENCE_MAX_GAP_DAYS from visit 1 to the course
  // end. The tail from the last attended visit to the course end counts as a
  // gap, otherwise a course that simply stopped at week 6 would "hold cadence".
  // `courseEndDay` is how a course that genuinely FINISHED early (healed and
  // discharged from the wound center) is measured to its own end rather than to
  // day 90. With no attended visit at all there is no cadence to hold.
  const courseEndDay = Math.min(input.courseEndDay ?? horizonDays, horizonDays);
  let weeklyCadenceHeld = false;
  if (firstAttended) {
    const gaps: number[] = [];
    for (let index = 1; index < attended.length; index += 1) {
      gaps.push(attended[index].day - attended[index - 1].day);
    }
    gaps.push(Math.max(0, courseEndDay - attended[attended.length - 1].day));
    weeklyCadenceHeld = gaps.every((gap) => gap <= CADENCE_MAX_GAP_DAYS);
  }

  const sameDayEscalations = input.sameDayEscalations.length;
  const sameDayEscalationsReachedCareManagerSameDay = input.sameDayEscalations.filter(
    (escalation) => escalation.acknowledgedSameDay
  ).length;

  return {
    firstVisitKept: firstAttended !== null,
    firstVisitDay,
    firstVisitWithin14Days:
      firstVisitDay !== null && firstVisitDay <= FIRST_VISIT_PRIMARY_DAYS,
    visitsPlanned: input.visitsPlanned ?? visits.length,
    visitsKept: attended.length,
    visitsMissed: missed.length,
    missedRecoveredWithin7Days,
    longestGapDays,
    weeklyCadenceHeld,
    sameDayEscalations,
    sameDayEscalationsReachedCareManagerSameDay,
    closedByHeather: input.ledger.closedByHeather,
    handedOff: input.ledger.handedOff,
    stillOpen: input.ledger.stillOpen,
    suppliesGapsClosed: input.suppliesGapsClosed,
    ridesBooked: input.ridesBooked,
  };
}
