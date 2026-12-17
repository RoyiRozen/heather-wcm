/**
 * Office calls: phone menus, hold and voicemail. One setting and its limits.
 * Read per call, never at import, so a deploy-time env change applies to the
 * next call.
 *
 *   OFFICE_PHONE_NAV_MODE = off (default) | shadow | on
 *     off    today's office calls exactly, byte for byte
 *     shadow the line tracker listens and logs what it would do; nothing changes
 *     on     Heather's voice hears only people; menus, hold and voicemail are
 *            handled by the server (see docs/office-calls/)
 *
 * The wcm-pilot runtime refuses shadow/on (apps/api/src/lib/pilot-runtime.ts).
 */

export type OfficePhoneNavMode = 'off' | 'shadow' | 'on';

export function officePhoneNavMode(env: NodeJS.ProcessEnv = process.env): OfficePhoneNavMode {
  const raw = (env.OFFICE_PHONE_NAV_MODE ?? '').trim().toLowerCase();
  return raw === 'shadow' || raw === 'on' ? raw : 'off';
}

export interface OfficeCallLimits {
  /** Ringing before Twilio gives up (no answer). */
  ringSeconds: number;
  /** Quiet after pickup before Heather says "Hello?". */
  answerQuietMs: number;
  /** Total time Heather may spend in phone menus. */
  menuMs: number;
  /** Key presses per call. */
  maxPresses: number;
  /** Times the same menu may be heard before the stuck ladder starts. */
  menuRepeatsBeforeStuck: number;
  /** Maximum hold. */
  holdMs: number;
  /** Talking with a person. */
  talkMs: number;
  /** Whole call (Twilio timeLimit + bridge timer). */
  callMs: number;
  /** Voice-model spend per call, in US dollars. */
  spendCapUsd: number;
  /** Office calls live at once on one server. */
  maxConcurrentCalls: number;
  /** Dials per day to one office number, across all patients. */
  maxDialsPerOfficePerDay: number;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const value = Number(env[key]);
  if (!Number.isFinite(value) || env[key] === undefined || env[key] === '') return fallback;
  return Math.min(max, Math.max(min, value));
}

export function officeCallLimits(env: NodeJS.ProcessEnv = process.env): OfficeCallLimits {
  return {
    ringSeconds: num(env, 'OFFICE_CALL_RING_SECONDS', 30, 10, 60),
    answerQuietMs: num(env, 'OFFICE_CALL_ANSWER_QUIET_MS', 4_000, 2_000, 10_000),
    menuMs: num(env, 'OFFICE_CALL_MENU_MINUTES', 5, 1, 10) * 60_000,
    maxPresses: num(env, 'OFFICE_CALL_MAX_PRESSES', 12, 1, 20),
    menuRepeatsBeforeStuck: num(env, 'OFFICE_CALL_MENU_REPEATS', 3, 2, 5),
    holdMs: num(env, 'OFFICE_CALL_MAX_HOLD_MINUTES', 15, 5, 25) * 60_000,
    talkMs: num(env, 'OFFICE_CALL_TALK_MINUTES', 12, 3, 20) * 60_000,
    callMs: num(env, 'OFFICE_CALL_MAX_MINUTES', 30, 10, 45) * 60_000,
    spendCapUsd: num(env, 'OFFICE_CALL_SPEND_CAP_USD', 2, 0.25, 10),
    maxConcurrentCalls: num(env, 'OFFICE_CALL_MAX_CONCURRENT', 5, 1, 50),
    maxDialsPerOfficePerDay: num(env, 'OFFICE_CALL_MAX_DIALS_PER_OFFICE_PER_DAY', 4, 1, 20),
  };
}
