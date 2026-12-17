/**
 * When to call an office again after an ending no person resolved. Pure.
 *
 *   no answer / busy        +90 min (the existing gap), inside office hours
 *   voicemail, no message   the other half of the day
 *   left a voicemail        next business day (give them time to call back)
 *   hold too long           next business day, first hour after opening
 *   phone menu failed       once more (+90 min), then a person takes it
 *   office closed           the next open time, at least an hour away
 *   dropped on our side     +10 min, once
 *   wrong / not in service / fax / limit reached: stop, a person takes it
 * Never more than maxAttempts dials, never past the per-office daily cap.
 */
import type { LineResult } from './tracker';
import { DEFAULT_OFFICE_TIMEZONE, nextOfficeOpenTime, type OfficeHoursSpec } from './office-hours';
import { localDateTimeToDate, localParts } from '../../../storage/src/lib/local-time';

export const OFFICE_RETRY_GAP_MS = 90 * 60_000;

export interface OfficeRetryInput {
  result: LineResult;
  /** The attempt that just ended (1-based). */
  attempt: number;
  maxAttempts: number;
  /** Endings of the earlier attempts on this task, oldest first. */
  previousResults: LineResult[];
  now: Date;
  hours?: OfficeHoursSpec;
  /** Dials already made today to this office number, across all patients. */
  dialsTodayToOffice?: number;
  maxDialsPerOfficePerDay?: number;
}

export type OfficeRetryPlan =
  | { retry: true; at: Date; reason: string }
  | { retry: false; handoff: boolean; reason: string };

const STOP: Partial<Record<LineResult, string>> = {
  wrong_number: 'wrong_number',
  not_in_service: 'not_in_service',
  fax: 'fax_line',
  limit_reached: 'limit_reached',
};

/** Midnight that starts the office's next local calendar day. */
function nextLocalMidnight(now: Date, timeZone: string | null | undefined): Date {
  const zone = timeZone || DEFAULT_OFFICE_TIMEZONE;
  let today;
  try {
    today = localParts(now, zone);
  } catch {
    today = localParts(now, DEFAULT_OFFICE_TIMEZONE);
  }
  const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return localDateTimeToDate({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0, minute: 0, second: 0 }, zone);
}

export function planNextOfficeAttempt(input: OfficeRetryInput): OfficeRetryPlan {
  const stop = STOP[input.result];
  if (stop) return { retry: false, handoff: true, reason: stop };
  if (input.result === 'person' || (input.result === 'left_voicemail' && input.attempt >= input.maxAttempts)) {
    return { retry: false, handoff: input.result !== 'person', reason: input.result === 'person' ? 'reached_person' : 'attempts_used' };
  }
  if (input.attempt >= input.maxAttempts) return { retry: false, handoff: true, reason: 'attempts_used' };

  const open = (at: Date) => nextOfficeOpenTime(at, input.hours);
  const now = input.now.getTime();
  let at: Date;
  let reason: string;
  switch (input.result) {
    case 'menu_failed':
      if (input.previousResults.includes('menu_failed')) return { retry: false, handoff: true, reason: 'menu_failed_twice' };
      at = open(new Date(now + OFFICE_RETRY_GAP_MS));
      reason = 'menu_retry_once';
      break;
    case 'call_failed':
      at = input.previousResults.includes('call_failed') ? open(new Date(now + OFFICE_RETRY_GAP_MS)) : open(new Date(now + 10 * 60_000));
      reason = 'dropped_retry';
      break;
    case 'voicemail_no_message':
      at = open(new Date(now + 4 * 3_600_000));
      reason = 'other_half_of_day';
      break;
    case 'left_voicemail':
    case 'hold_timeout':
      // The office's first opening on its next local day, plus a few minutes.
      at = new Date(open(nextLocalMidnight(input.now, input.hours?.timeZone)).getTime() + 5 * 60_000);
      reason = input.result === 'hold_timeout' ? 'next_morning' : 'next_business_day';
      break;
    case 'office_closed':
      at = open(new Date(now + 60 * 60_000));
      reason = 'next_open_time';
      break;
    default:
      at = open(new Date(now + OFFICE_RETRY_GAP_MS));
      reason = 'standard_gap';
  }

  if ((input.dialsTodayToOffice ?? 0) >= (input.maxDialsPerOfficePerDay ?? Infinity)) {
    const tomorrow = open(nextLocalMidnight(input.now, input.hours?.timeZone));
    if (tomorrow.getTime() > at.getTime()) {
      at = tomorrow;
      reason = `${reason}+office_daily_cap`;
    }
  }
  return { retry: true, at, reason };
}
