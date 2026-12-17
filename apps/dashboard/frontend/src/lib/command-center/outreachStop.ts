/**
 * Words for the per-patient "Stop all outreach" control (admin only; the
 * stop status itself is shown to the whole care team). Pure, so the copy is
 * tested: fixed wording, no em dashes, counts said in plain English.
 */
import type { PatientOutreachStopView, StopPatientOutreachResult } from '../../api';

export const OUTREACH_STOP_REASON_MAX = 500;

/** "Nov 6, 2026" in the viewer's locale; the raw value when it is not a date. */
export function formatStopDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "a", "a and b", "a, b, and c". */
function joinList(items: string[]): string {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** The first name, or "this patient". */
export function displayName(firstName: string | null | undefined): string {
  return firstName?.trim() || 'this patient';
}

/** The line under "Outreach stopped": when, and by whom. */
export function stoppedByLine(stop: Pick<PatientOutreachStopView, 'stoppedAt' | 'stoppedByName'>): string {
  const by = stop.stoppedByName?.trim();
  return `Stopped ${formatStopDate(stop.stoppedAt)}${by ? ` by ${by}` : ''}.`;
}

/** What a stop means, said to everyone who opens the profile. */
export function stoppedExplanation(firstName: string | null | undefined): string {
  const name = displayName(firstName);
  return `Heather will not call or text ${name}, and nothing new can be scheduled, until an admin allows outreach again. If ${name} texts or calls in, Heather still answers.`;
}

/** The toast after a stop. */
export function stopResultMessage(result: StopPatientOutreachResult, firstName: string | null | undefined): string {
  const name = displayName(firstName);
  const protocols = result.cancelledProtocolIds.length;
  const touchpoints = result.closedCounts.touchpoints ?? 0;
  // Appointment reminders, care-loop work, calls to a clinic, campaign texts.
  const other = Object.entries(result.closedCounts)
    .filter(([key]) => key !== 'touchpoints')
    .reduce((sum, [, value]) => sum + (Number.isFinite(value) ? value : 0), 0);
  const cancelled: string[] = [];
  if (protocols > 0) cancelled.push(plural(protocols, 'protocol', 'protocols'));
  if (touchpoints > 0) cancelled.push(plural(touchpoints, 'scheduled call or text', 'scheduled calls and texts'));
  if (other > 0) cancelled.push(plural(other, 'other planned contact', 'other planned contacts'));
  const lead = result.alreadyStopped
    ? `Outreach was already stopped for ${name}.`
    : `Outreach stopped for ${name}.`;
  const tail =
    cancelled.length > 0
      ? ` Cancelled ${joinList(cancelled)}.`
      : result.alreadyStopped
        ? ' Nothing new had been scheduled.'
        : ' Nothing was scheduled.';
  const warn =
    result.warnings.length > 0
      ? ' Some scheduled items could not be cancelled; they will still be refused when they come due.'
      : '';
  return `${lead}${tail}${warn}`;
}
