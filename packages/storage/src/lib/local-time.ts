/**
 * Patient-local wall-clock utilities shared by the base protocol scheduler
 * (protocol-graph.ts / patient-protocol-repository.ts) and the cadence
 * guardrails in packages/scheduler. Native Intl only — no tz library.
 *
 * Single source of truth for the calling window: 9am–8pm patient-local
 * (doc 11 §3c deterministic guardrails; sign-off item 6).
 */

export const DEFAULT_PATIENT_TIMEZONE = 'America/New_York';

export interface CallWindow {
  startHourLocal: number;
  endHourLocal: number;
  timeZone: string;
}

export const DEFAULT_CALL_WINDOW: CallWindow = {
  startHourLocal: 9,
  endHourLocal: 20,
  timeZone: DEFAULT_PATIENT_TIMEZONE,
};

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

/** Convert a wall-clock time in an IANA zone to an instant without fixed offsets. */
export function localDateTimeToDate(parts: LocalParts, timeZone: string): Date {
  const desiredAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  let candidate = new Date(desiredAsUtc);
  // Two passes handle ordinary DST offsets and transitions for the daytime
  // calling hours used here (which are never in the skipped/repeated 2am hour).
  for (let pass = 0; pass < 2; pass++) {
    const actual = localParts(candidate, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second
    );
    candidate = new Date(candidate.getTime() + desiredAsUtc - actualAsUtc);
  }
  return candidate;
}

export function addLocalDaysAtHour(
  base: Date,
  days: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const local = localParts(base, timeZone);
  const calendar = new Date(Date.UTC(local.year, local.month - 1, local.day + days));
  return localDateTimeToDate(
    {
      year: calendar.getUTCFullYear(),
      month: calendar.getUTCMonth() + 1,
      day: calendar.getUTCDate(),
      hour,
      minute,
      second: 0,
    },
    timeZone
  );
}

/** `YYYY-MM-DD` of the instant in the given zone — stable per-local-day bucket key. */
export function localDayKey(date: Date, timeZone: string): string {
  const local = localParts(date, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local.year}-${pad(local.month)}-${pad(local.day)}`;
}

/**
 * Clamp an instant into the calling window. Before the window start it rolls
 * to the window start the same local day; at/after the window end it rolls to
 * the window start on the next local day. Minutes are preserved when the hour
 * is inside the window.
 */
export function clampToCallWindow(
  target: Date,
  window: CallWindow = DEFAULT_CALL_WINDOW
): { target: Date; clamped: boolean } {
  const local = localParts(target, window.timeZone);
  if (local.hour >= window.startHourLocal && local.hour < window.endHourLocal) {
    return { target, clamped: false };
  }
  const daysForward = local.hour >= window.endHourLocal ? 1 : 0;
  return {
    target: addLocalDaysAtHour(target, daysForward, window.startHourLocal, 0, window.timeZone),
    clamped: true,
  };
}
