/**
 * Tester workflow: switches and limits. Read per call, never at import.
 *
 * FEATURE_TESTER_WORKFLOW gates everything (off by default; the wcm-pilot
 * runtime refuses it and never mounts the public surface).
 */
import { isFeatureEnabled } from '../feature-flags';

export const TESTER_CONSENT_VERSION = 'tester-2026-11-22';

/** Call attempts allowed per step (a missed call or a dropped line may be retried). */
export const TESTER_MAX_ATTEMPTS_PER_STEP = 3;
/** A second Start press inside this window returns the call already in flight. */
export const TESTER_DUPLICATE_CALL_WINDOW_MS = 10 * 60 * 1000;
/** A call still 'in_progress' after this long is treated as lost. */
export const TESTER_CALL_STALE_MS = 50 * 60 * 1000;
/** New runs (a sign-up or a "Start a new run") one phone number may open per day, by default. */
export const TESTER_MAX_SESSIONS_PER_PHONE_PER_DAY = 3;
/** How long call 2 waits for Heather's note from call 1 before starting anyway. */
export const TESTER_NOTE_WAIT_MS = 90 * 1000;
/** The check-in is placed this far after the visit on the patient's clock. */
export const TESTER_FOLLOW_UP_DAYS = 2;
/** A call shorter than this many lines is offered a redo. */
export const TESTER_SHORT_CALL_TURNS = 6;

const DEFAULT_MAX_SESSIONS = 300;

export function isTesterWorkflowEnabled(): boolean {
  return isFeatureEnabled('FEATURE_TESTER_WORKFLOW');
}

/** TESTER_INVITE_CODES: comma-separated, trimmed, case-insensitive. Empty = nobody gets in. */
export function testerInviteCodes(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.TESTER_INVITE_CODES ?? '')
    .split(',')
    .map((code) => code.trim().toLowerCase())
    .filter((code) => code.length >= 4 && code.length <= 64);
}

export function isValidTesterInviteCode(code: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof code !== 'string') return false;
  const normalized = code.trim().toLowerCase();
  if (!normalized) return false;
  return testerInviteCodes(env).includes(normalized);
}

export function testerMaxSessions(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.TESTER_MAX_SESSIONS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_SESSIONS;
}

/**
 * TESTER_MAX_SESSIONS_PER_PHONE_PER_DAY: runs one phone number may open in 24 hours
 * (sign-ups and "Start a new run" together). Default 3; raise it for your own testing.
 */
export function testerMaxSessionsPerPhonePerDay(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.TESTER_MAX_SESSIONS_PER_PHONE_PER_DAY ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : TESTER_MAX_SESSIONS_PER_PHONE_PER_DAY;
}
