/**
 * Reads a scheduled touchpoint's own protocol day and checkpoint name so the
 * call schedule can label a call the way the test lab labels a checkpoint —
 * "Day 0 · Onboarding".
 *
 * Both values are authored on the template and copied into the scheduled row's
 * `definitionSnapshot` when the protocol is assigned:
 *
 *   dayOffset   — the day the template says this touchpoint falls on
 *   callVariant — the focus module for the call (onboarding, teach_back, …),
 *                 null for a plain check-in
 *
 * This replaced a lookup that guessed the checkpoint from the day number. That
 * was wrong in three ways this is not: it stamped heart-failure names onto every
 * other protocol, it recomputed the day from the protocol start date in the
 * viewer's timezone (an evening start shifted every call by one), and it gave
 * the two calls scheduled on the same day the same name. Here the day is the
 * number the template authored, and the name comes from the touchpoint itself,
 * so any protocol that sets `callVariant` is labelled correctly with no
 * per-protocol table to maintain.
 */

/** Snapshot fields this module reads. A subset of the stored JSON. */
export type TouchpointSnapshotForDay = {
  dayOffset?: number | null;
  callVariant?: string | null;
  purpose?: string | null;
} | null | undefined;

/**
 * Focus-module keys → display names, matching the checkpoint labels in
 * `packages/storage/src/repositories/dev-patient-testing-repository.ts`. A key
 * that is not listed falls back to its own words, so a new variant added to a
 * template shows up readably without a change here.
 */
const VARIANT_LABELS: Record<string, string> = {
  onboarding: 'Onboarding',
  fill_check: 'Fill check',
  teach_back: 'Teach-back',
  appointment_support: 'Appointment support',
  gdmt_check: 'GDMT check',
  med_change_safety: 'Medication-change safety',
  recheck: 'Focused re-check',
  graduation: 'Graduation',
};

function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

/** The day the template placed this touchpoint on, or null if not recorded. */
export function protocolDayOf(snapshot: TouchpointSnapshotForDay): number | null {
  const day = snapshot?.dayOffset;
  return typeof day === 'number' && Number.isFinite(day) && day >= 0 ? day : null;
}

/**
 * Protocol day for a date, counted in whole local calendar days from the care
 * protocol's start — the day a person reading a calendar would call it.
 *
 * Needed because a manually scheduled call cannot use its stored `dayOffset`.
 * That field is written relative to the AD-HOC protocol, whose start date is
 * whenever the first one-off call was ever booked, and it floors elapsed hours
 * rather than counting calendar days. A call Heather scheduled during a Day 0
 * conversation was landing on the calendar as "Day 2" for exactly that reason.
 */
export function protocolDayFromDate(
  careStartDate: string | Date | null | undefined,
  at: Date
): number | null {
  if (!careStartDate) return null;
  const start = careStartDate instanceof Date ? careStartDate : new Date(careStartDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(at.getTime())) return null;
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const day = Math.round((midnight(at) - midnight(start)) / 86_400_000);
  return day >= 0 ? day : null;
}

/** Local calendar-date key, for grouping calls that share a day. */
export function calendarDayKey(at: Date): string {
  return `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;
}

/**
 * The checkpoint name for a call, from its focus module. Null for a call with
 * no variant — a plain check-in, which has no distinguishing name to give.
 */
export function checkpointNameOf(snapshot: TouchpointSnapshotForDay): string | null {
  const variant = snapshot?.callVariant?.trim();
  if (!variant) return null;
  return VARIANT_LABELS[variant] ?? humanize(variant) ?? null;
}

/**
 * Whether this is the second attempt at a day's call rather than the first.
 * The HF cascade names them `..._call` and `..._retry`; both carry the same
 * day and variant, so without this the pair renders identically.
 */
export function isRetryTouchpoint(snapshot: TouchpointSnapshotForDay): boolean {
  const purpose = snapshot?.purpose?.trim().toLowerCase() ?? '';
  return /(^|[_-])retry([_-]|$)/.test(purpose);
}
