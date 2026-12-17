/**
 * Patient-local wording for wound care dates. Pure; English only.
 */
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';

/** "Thursday, October 1" */
export function formatWoundCallDay(at: Date, timeZone: string = DEFAULT_PATIENT_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric' }).format(at);
}

/** "Thursday, October 1 at 10:00 AM" */
export function formatWoundCallDayAndTime(at: Date, timeZone: string = DEFAULT_PATIENT_TIMEZONE): string {
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(at);
  return `${formatWoundCallDay(at, timeZone)} at ${time}`;
}
