/**
 * Best-time retry shaping (CC-15, scheduling application).
 *
 * Applies the learned per-patient rubric to the call-retry ladder, gated by
 * FEATURE_BEST_TIME_SCHEDULING (default OFF — flag off means byte-identical
 * behavior to the hard-coded 10/20/60/120 ladder).
 *
 * Policy when ON:
 * - Every retry is clamped to calling hours (8:00-21:00 patient-local). The
 *   blind `now + delay` ladder could previously dial at 10:47pm.
 * - Early retries (attempts 2-3, fired 10-20 min after the miss) keep their
 *   short back-off: the patient was probably just briefly busy, and immediacy
 *   beats window placement.
 * - Late retries (attempts 4-5, fired 1-2h out) snap forward into the
 *   patient's learned answer window when one starts within the next 24h and
 *   the rubric is confident enough. Never moves a retry EARLIER than the
 *   ladder's back-off (protects the widening-spacing intent) and never more
 *   than 24h out (an unreached post-discharge HF patient must not silently
 *   wait for "next Tuesday").
 */

import { addLocalDaysAtHour, localParts } from './cadence-guardrails';
import {
  DEFAULT_PATIENT_TIMEZONE,
  WEEKDAY_KEYS,
  type WeekdayKey,
} from './call-time-stats';

export const CALLING_HOURS = { startHour: 8, endHour: 21 };

/** Attempts >= this use window snapping; earlier ones only get the quiet-hours clamp. */
export const WINDOW_SNAP_FROM_ATTEMPT = 4;
/** Minimum rubric confidence before the scheduler trusts its windows. */
export const MIN_RUBRIC_CONFIDENCE = 0.4;
/** Never delay a retry more than this to reach a learned window. */
export const MAX_WINDOW_WAIT_MS = 24 * 60 * 60 * 1000;

export interface RubricWindow {
  weekdays: WeekdayKey[];
  startHour: number; // patient-local, inclusive
  endHour: number; // patient-local, exclusive
}

export function isBestTimeSchedulingEnabled(): boolean {
  const value = (process.env.FEATURE_BEST_TIME_SCHEDULING ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

function weekdayOf(date: Date, timezone: string): WeekdayKey {
  const local = localParts(date, timezone);
  return WEEKDAY_KEYS[new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()];
}

/** Roll a time forward to calling hours: <8am → 8am same day; >=9pm → 8am next day. */
export function clampToCallingHours(target: Date, timezone: string): Date {
  const local = localParts(target, timezone);
  if (local.hour >= CALLING_HOURS.startHour && local.hour < CALLING_HOURS.endHour) {
    return target;
  }
  const daysForward = local.hour >= CALLING_HOURS.endHour ? 1 : 0;
  return addLocalDaysAtHour(target, daysForward, CALLING_HOURS.startHour, 0, timezone);
}

export function isInsideWindow(date: Date, window: RubricWindow, timezone: string): boolean {
  const local = localParts(date, timezone);
  return (
    window.weekdays.includes(weekdayOf(date, timezone)) &&
    local.hour >= window.startHour &&
    local.hour < window.endHour
  );
}

/** Earliest window start strictly after `from`, across the next 8 local days. */
export function nextWindowStart(
  from: Date,
  windows: RubricWindow[],
  timezone: string
): Date | null {
  let best: Date | null = null;
  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    for (const window of windows) {
      const candidate = addLocalDaysAtHour(from, dayOffset, window.startHour, 0, timezone);
      if (candidate.getTime() <= from.getTime()) continue;
      if (!window.weekdays.includes(weekdayOf(candidate, timezone))) continue;
      if (!best || candidate.getTime() < best.getTime()) best = candidate;
    }
  }
  return best;
}

export interface ShapeRetryInput {
  /** Ladder baseline: now + back-off delay. */
  baseline: Date;
  /** The attempt about to be scheduled (2-5). */
  attemptNumber: number;
  windows: RubricWindow[];
  confidence: number | null;
  timezone?: string;
}

export interface ShapeRetryResult {
  at: Date;
  shaped: boolean;
  reasons: string[];
}

/** Pure policy — see module doc. Unit-tested directly. */
export function shapeRetryTime(input: ShapeRetryInput): ShapeRetryResult {
  const timezone = input.timezone || DEFAULT_PATIENT_TIMEZONE;
  const reasons: string[] = [];

  let at = clampToCallingHours(input.baseline, timezone);
  if (at.getTime() !== input.baseline.getTime()) {
    reasons.push(`clamped to calling hours (8:00-21:00 ${timezone})`);
  }

  const trusted =
    input.attemptNumber >= WINDOW_SNAP_FROM_ATTEMPT &&
    input.windows.length > 0 &&
    (input.confidence ?? 0) >= MIN_RUBRIC_CONFIDENCE;

  if (trusted && !input.windows.some((w) => isInsideWindow(at, w, timezone))) {
    const windowStart = nextWindowStart(at, input.windows, timezone);
    if (windowStart && windowStart.getTime() - at.getTime() <= MAX_WINDOW_WAIT_MS) {
      reasons.push(
        `moved into learned answer window starting ${windowStart.toISOString()}`
      );
      at = windowStart;
    } else {
      reasons.push('no learned window within 24h; keeping ladder time');
    }
  }

  return { at, shaped: at.getTime() !== input.baseline.getTime(), reasons };
}

/** Parse windows persisted on a rubric row's jsonb column; drops malformed entries. */
export function parseRubricWindows(raw: unknown): RubricWindow[] {
  if (!Array.isArray(raw)) return [];
  const windows: RubricWindow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const weekdays = Array.isArray(record.weekdays)
      ? record.weekdays.filter((d): d is WeekdayKey =>
          WEEKDAY_KEYS.includes(d as WeekdayKey)
        )
      : [];
    const startHour = Number(record.startHour);
    const endHour = Number(record.endHour);
    if (
      weekdays.length === 0 ||
      !Number.isInteger(startHour) ||
      !Number.isInteger(endHour) ||
      startHour < CALLING_HOURS.startHour ||
      endHour > CALLING_HOURS.endHour ||
      endHour <= startHour
    ) {
      continue;
    }
    windows.push({ weekdays, startHour, endHour });
  }
  return windows;
}
