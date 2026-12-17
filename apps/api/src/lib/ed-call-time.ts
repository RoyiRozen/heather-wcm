/**
 * ED calls: the visit date and the simulated clock (Nov 4, 2026).
 *
 * - The enrollment day is the discharge date (the RA enrolls the patient in the
 *   emergency department), so Heather is told the visit date and which day after
 *   it today is, in case it comes up. The patient's recorded discharge date wins
 *   when there is one; otherwise the care protocol's start (the enrollment).
 * - On a simulated-time test call, the stored call notes carry the simulated day
 *   they belong to (effective_day) but a real timestamp minutes apart. Each note
 *   is moved to its simulated day, keeping its real time of day.
 * Pure: no database, no clock of its own.
 */

/** YYYY-MM-DD of an instant on the patient's clock. */
export function localYmd(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Whole calendar days from `from` to `to` on the patient's clock (0 = same day). */
export function localDaysBetween(from: Date, to: Date, timeZone: string): number {
  const a = Date.parse(`${localYmd(from, timeZone)}T00:00:00Z`);
  const b = Date.parse(`${localYmd(to, timeZone)}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/** "Wednesday, November 4" on the patient's clock. */
export function spokenDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric' }).format(at);
}

/**
 * The ED VISIT block. `inEd` = the in-ED session (the patient is still in the
 * emergency department, so today is the visit day). Empty when there is no date.
 */
export function buildEdVisitDateBlock(input: {
  visitDate: Date | null;
  now: Date;
  timeZone: string;
  inEd?: boolean;
}): string {
  if (!input.visitDate || Number.isNaN(input.visitDate.getTime())) return '';
  const date = spokenDate(input.visitDate, input.timeZone);
  const days = Math.max(0, localDaysBetween(input.visitDate, input.now, input.timeZone));
  const today = input.inEd
    ? 'They are still in the emergency department today, so today is the day of the visit.'
    : days === 0
      ? 'Today is the day of that visit.'
      : `Today is Day ${days} after that visit (${days === 1 ? '1 day' : `${days} days`} ago).`;
  return [
    '=== ED VISIT ===',
    `They were seen in the emergency department and discharged on ${date}, the day they were enrolled with us.`,
    today,
    'Use this if the visit, the discharge, or how long ago it was comes up. Never guess a different date.',
  ].join('\n');
}

/**
 * Simulated-time calls only: move each note to its effective_day (the simulated
 * day it belongs to), keeping its real time of day, so "Day 2, 5 days ago" and
 * the time of the last call both read right. Rows without an effective_day are
 * left as they are.
 */
export function shiftNotesToSimulatedDays<T extends { generatedAt?: Date | string | null; effectiveDay?: string | null }>(
  rows: T[],
  timeZone: string
): T[] {
  return rows.map((row) => {
    if (!row.effectiveDay || !row.generatedAt) return row;
    const at = new Date(row.generatedAt);
    if (Number.isNaN(at.getTime())) return row;
    const shiftDays = Math.round(
      (Date.parse(`${row.effectiveDay}T00:00:00Z`) - Date.parse(`${localYmd(at, timeZone)}T00:00:00Z`)) / 86_400_000
    );
    return shiftDays === 0 ? row : { ...row, generatedAt: new Date(at.getTime() + shiftDays * 86_400_000) };
  });
}
