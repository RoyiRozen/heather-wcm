/**
 * Office hours for calls Heather makes to offices (clinics, coordinators,
 * pharmacies, suppliers). Pure: no DB, no clock.
 *
 * Replaces the fixed UTC-4 clamp that office calls used before (wrong for half
 * the year: after the November clock change it opened offices at 8:00 Eastern).
 * Wall-clock times are converted in a real IANA time zone, federal holidays are
 * skipped, and a destination's own stored hours are honored when they can be
 * read. Anything unreadable falls back to the default, never to "always open".
 */
import { localDateTimeToDate, localParts } from '../../../storage/src/lib/local-time';
import { isBusinessDay } from '../../../storage/src/lib/business-days';

export const DEFAULT_OFFICE_TIMEZONE = 'America/New_York';

/** ISO day of week: 1 = Monday … 7 = Sunday. */
export type IsoDay = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Local opening hours for one day, in hours after midnight (8.5 = 8:30). */
export type DayHours = [open: number, close: number];

export interface OfficeHoursSpec {
  /** IANA zone the hours are written in. Default America/New_York. */
  timeZone?: string | null;
  /** Hours per ISO day. When absent, `openHour`–`closeHour` Monday to Friday. */
  byDay?: Partial<Record<IsoDay, DayHours>> | null;
  openHour?: number;
  closeHour?: number;
  /** Skip US federal holidays (weekdays only). Default true. */
  skipFederalHolidays?: boolean;
}

function validTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return DEFAULT_OFFICE_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return timeZone;
  } catch {
    return DEFAULT_OFFICE_TIMEZONE;
  }
}

function validHours(hours: unknown): DayHours | null {
  if (!Array.isArray(hours) || hours.length !== 2) return null;
  const [open, close] = hours.map(Number);
  if (!Number.isFinite(open) || !Number.isFinite(close)) return null;
  if (open < 0 || close > 24 || open >= close) return null;
  return [open, close];
}

function isoDayOf(year: number, month: number, day: number): IsoDay {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return (dow === 0 ? 7 : dow) as IsoDay;
}

/** A federal holiday on a weekday. `isBusinessDay` reads server-local fields, so ask about local noon UTC. */
function isWeekdayHoliday(year: number, month: number, day: number): boolean {
  const anchor = new Date(Date.UTC(year, month - 1, day, 12));
  return !isBusinessDay(anchor, { excludeFederalHolidays: true });
}

function atLocal(year: number, month: number, day: number, hourFloat: number, timeZone: string): Date {
  const hour = Math.floor(hourFloat);
  const minute = Math.round((hourFloat - hour) * 60);
  return localDateTimeToDate({ year, month, day, hour, minute, second: 0 }, timeZone);
}

/** The hours that apply on one ISO day, or null when the office is closed that day. */
export function hoursForDay(spec: OfficeHoursSpec | undefined, isoDay: IsoDay): DayHours | null {
  if (spec?.byDay) return validHours(spec.byDay[isoDay]) ?? null;
  if (isoDay > 5) return null;
  return validHours([spec?.openHour ?? 9, spec?.closeHour ?? 17]);
}

/**
 * The next instant at or after `now` when the office is open: `now` itself when
 * it is open right now. Looks up to two weeks ahead; if nothing in the spec is
 * ever open, returns a day later so a caller never spins.
 */
export function nextOfficeOpenTime(now: Date, spec?: OfficeHoursSpec): Date {
  const timeZone = validTimeZone(spec?.timeZone);
  const skipHolidays = spec?.skipFederalHolidays !== false;
  const today = localParts(now, timeZone);
  for (let offset = 0; offset < 15; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const isoDay = isoDayOf(year, month, day);
    const hours = hoursForDay(spec, isoDay);
    if (!hours) continue;
    if (skipHolidays && isoDay <= 5 && isWeekdayHoliday(year, month, day)) continue;
    const start = atLocal(year, month, day, hours[0], timeZone);
    const end = atLocal(year, month, day, hours[1], timeZone);
    if (now.getTime() < start.getTime()) return start;
    if (now.getTime() < end.getTime()) return now;
  }
  return new Date(now.getTime() + 86_400_000);
}

/** Is the office open at `now`? */
export function isOfficeOpen(now: Date, spec?: OfficeHoursSpec): boolean {
  return nextOfficeOpenTime(now, spec).getTime() === now.getTime();
}

/**
 * "9am-5pm" style hours out of free text (best effort). Moved here unchanged
 * from consumer-clinic-call.ts so office calls and the consumer agent share it.
 */
export function parseClinicHours(hours: string | null | undefined): { openHour: number; closeHour: number } | null {
  if (!hours) return null;
  const m = hours.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[-–to]+\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  const to24 = (h: string, ap: string | undefined, fallbackAp?: string) => {
    let n = Number(h);
    const a = (ap ?? fallbackAp ?? '').toLowerCase();
    if (a === 'pm' && n < 12) n += 12;
    if (a === 'am' && n === 12) n = 0;
    return n;
  };
  const closeHour = to24(m[4], m[6]);
  const openHour = to24(m[1], m[3], m[6]?.toLowerCase() === 'pm' && Number(m[1]) < 8 ? 'pm' : 'am');
  if (openHour >= closeHour) return null;
  return { openHour, closeHour };
}

/**
 * Read a follow-up destination's stored `availability_hours` jsonb. Accepts the
 * documented structured shape `{ tz, dow: { "1": [8, 17], … } }` (ISO days,
 * 1 = Monday) and the shape the seed files actually use, `{ note: "Mon–Fri
 * 8am–5pm" }`. Returns null when nothing usable is there, so the caller keeps
 * its default rather than guessing.
 */
export function officeHoursFromDestination(raw: unknown): OfficeHoursSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const timeZone = typeof value.tz === 'string' ? value.tz : typeof value.timeZone === 'string' ? value.timeZone : null;
  if (value.dow && typeof value.dow === 'object' && !Array.isArray(value.dow)) {
    const byDay: Partial<Record<IsoDay, DayHours>> = {};
    for (const [key, hours] of Object.entries(value.dow as Record<string, unknown>)) {
      const isoDay = Number(key);
      const parsed = validHours(hours);
      if (Number.isInteger(isoDay) && isoDay >= 1 && isoDay <= 7 && parsed) byDay[isoDay as IsoDay] = parsed;
    }
    if (Object.keys(byDay).length > 0) return { timeZone, byDay };
  }
  if (typeof value.note === 'string') {
    const parsed = parseClinicHours(value.note);
    if (parsed) return { timeZone, openHour: parsed.openHour, closeHour: parsed.closeHour };
  }
  return null;
}
