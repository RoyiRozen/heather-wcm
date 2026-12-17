/**
 * Autonomous resolution rate (CTP #3 Block 5.2, 2026-09-04).
 *
 * The headline number the positioning rests on, and the one Kay and Jeanette
 * were really asking for on Aug 21: "we've got ownership of information that
 * nobody is really acting on", "it's that gap between picking up on what we've
 * discovered and actually doing something about it."
 *
 * Reach and engagement do not answer that. This does: of the problems Heather
 * found, how many did she CLOSE without a human touching it and without asking
 * the patient to do the work?
 *
 * Three definitional choices that decide whether the number is honest:
 *
 * 1. `heather_autonomous` requires a VERIFIED close, not a hopeful one. The
 *    refill arrived (the patient said so on a later call), the recheck found
 *    the weight back under the tier, the dose-timing plan held. "We raised an
 *    item and nothing bad happened" is not a resolution.
 * 2. `patient_action_required` is tracked separately and excluded from the
 *    numerator. A problem the patient solved by making three phone calls was
 *    not resolved autonomously — it was delegated, which is the exact failure
 *    mode this whole plan exists to stop.
 * 3. Identification is keyed and idempotent. Re-running a post-call pass over
 *    the same call must not inflate the denominator, which is the easiest way
 *    to make this number quietly lie.
 *
 * Pure — the caller supplies events.
 */

export const PROBLEM_KINDS = [
  'escalation',
  'supplies_missing',
  'discharge_instruction_confusion',
  'prescriber_question',
  'refill_need',
  'missed_dose_barrier',
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

export const CLOSED_BY_VALUES = [
  'heather_autonomous',
  'care_team',
  'clinician',
  'patient',
  'unresolved',
] as const;
export type ClosedBy = (typeof CLOSED_BY_VALUES)[number];

export interface ProblemIdentified {
  /** Stable per problem: re-running a pass must not create a second row. */
  key: string;
  kind: ProblemKind;
  patientId: string;
  identifiedAt: Date | string;
  /** True when the row was reconstructed from history rather than observed live. */
  backfilled?: boolean;
}

export interface ProblemClosed {
  key: string;
  closedBy: ClosedBy;
  /** Did closing it require the PATIENT to do something? */
  patientActionRequired: boolean;
  closedAt: Date | string;
  /** How we know it actually closed — required for heather_autonomous. */
  verification?: string | null;
  backfilled?: boolean;
}

/** Dedupe by key; the first identification of a problem wins. */
export function dedupeIdentified(events: ProblemIdentified[]): ProblemIdentified[] {
  const seen = new Map<string, ProblemIdentified>();
  for (const event of events) {
    if (!seen.has(event.key)) seen.set(event.key, event);
  }
  return [...seen.values()];
}

/** Dedupe by key; the LAST close wins (a reopened item can close again). */
export function dedupeClosed(events: ProblemClosed[]): ProblemClosed[] {
  const seen = new Map<string, ProblemClosed>();
  for (const event of events) seen.set(event.key, event);
  return [...seen.values()];
}

/**
 * Does this close count toward the numerator?
 *
 * Deliberately strict on all three axes. A number that flatters itself is
 * worthless to Brock's narrative and dangerous to a clinical decision.
 */
export function countsAsAutonomous(close: ProblemClosed): boolean {
  if (close.closedBy !== 'heather_autonomous') return false;
  if (close.patientActionRequired) return false;
  // An unverified autonomous close is an assumption, not a resolution.
  return Boolean(close.verification && close.verification.trim());
}

export interface ResolutionRate {
  identified: number;
  closedAutonomously: number;
  /** null when nothing was identified — never 0%, which reads as failure. */
  rate: number | null;
  byKind: Record<string, { identified: number; closedAutonomously: number }>;
  backfilledIdentified: number;
}

function inWindow(at: Date | string, from?: Date, to?: Date): boolean {
  const time = new Date(at).getTime();
  if (Number.isNaN(time)) return false;
  if (from && time < from.getTime()) return false;
  if (to && time > to.getTime()) return false;
  return true;
}

/**
 * The ratio, over a window.
 *
 * A problem counts in the denominator by when it was IDENTIFIED, and in the
 * numerator only if its close also counts. That means a problem identified at
 * the end of a window and closed after it reads as unresolved for that window
 * — which is honest: at the time the window closed, it was.
 */
export function computeResolutionRate(
  identified: ProblemIdentified[],
  closed: ProblemClosed[],
  options: { from?: Date; to?: Date } = {}
): ResolutionRate {
  const problems = dedupeIdentified(identified).filter((event) =>
    inWindow(event.identifiedAt, options.from, options.to)
  );
  const closes = new Map(dedupeClosed(closed).map((event) => [event.key, event]));

  const byKind: Record<string, { identified: number; closedAutonomously: number }> = {};
  let closedAutonomously = 0;

  for (const problem of problems) {
    const bucket = (byKind[problem.kind] ??= { identified: 0, closedAutonomously: 0 });
    bucket.identified += 1;
    const close = closes.get(problem.key);
    if (close && countsAsAutonomous(close)) {
      bucket.closedAutonomously += 1;
      closedAutonomously += 1;
    }
  }

  return {
    identified: problems.length,
    closedAutonomously,
    rate: problems.length === 0 ? null : closedAutonomously / problems.length,
    byKind,
    backfilledIdentified: problems.filter((p) => p.backfilled).length,
  };
}

/** The KPI sentence, for the admin dashboard and the digest header. */
export function formatResolutionRate(rate: ResolutionRate): string {
  if (rate.rate === null) return 'No problems identified in this window yet.';
  const percent = Math.round(rate.rate * 100);
  const suffix = rate.backfilledIdentified
    ? ` (${rate.backfilledIdentified} reconstructed from history)`
    : '';
  return `Heather closed ${rate.closedAutonomously} of ${rate.identified} identified problems without care-team action or patient legwork — ${percent}%${suffix}.`;
}

/** The definition, shown in the admin tooltip so nobody has to guess. */
export const RESOLUTION_RATE_DEFINITION =
  'Problems Heather identified (escalations, missing supplies, discharge confusion, prescriber questions, refill needs, and missed doses with a barrier) that she then closed with a verified outcome, without a care-team member acting and without the patient having to chase anything.';
