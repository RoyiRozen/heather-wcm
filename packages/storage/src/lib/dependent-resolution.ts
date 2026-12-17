/**
 * Dependency resolution for scheduled touchpoints.
 *
 * A touchpoint can depend on an earlier one (`dependencyId`). When the
 * dependency resolves, each dependent is either unblocked (it runs) or has its
 * whole branch skipped. The dependency can resolve two ways:
 *
 *   - it COMPLETED with a real outcome (a call result, an SMS send), or
 *   - it was SKIPPED and never ran — e.g. an ED patient asked for no texts, so
 *     the Day 1 SMS was skipped with `patient_no_texts`.
 *
 * The rule is the same for both: a dependent with no outcome gate
 * (`whenOutcomes` empty) always runs; a dependent gated on specific outcomes
 * runs only if the dependency produced one of them. A skip is modelled as the
 * synthetic outcome `'skipped'`, so a plain sequential dependent (no gate) is
 * still released after a skip.
 *
 * This is the fix for the stall where a Day 1 SMS skipped for "no texts" left
 * every downstream call (Day 2, Day 7, …) `is_blocked` forever: the skip path
 * used to return before any dependent resolution ran.
 */

/** The synthetic outcome a skipped dependency resolves its dependents under. */
export const SKIPPED_DEPENDENCY_OUTCOME = 'skipped';

/**
 * Does a dependent run, given the outcome its dependency resolved under?
 * No gate (`whenOutcomes` empty/absent) → always runs. Otherwise only when the
 * outcome is one the gate lists.
 */
export function dependentRunsForOutcome(
  outcome: string,
  whenOutcomes: readonly string[] | null | undefined
): boolean {
  if (!whenOutcomes || whenOutcomes.length === 0) return true;
  return whenOutcomes.includes(outcome);
}
