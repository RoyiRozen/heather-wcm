/**
 * Phone off for a site (WCM AWS package D, Dec 10, 2026).
 *
 * WCM Phase I runs with no calls and no texts. `TELEPHONY=off` in the
 * wcm-pilot runtime turns every Twilio path off:
 *   - the Twilio settings are no longer required at startup (pilot-runtime.ts);
 *   - the SMS and voice clients never build a Twilio connection and every
 *     send, dial or call change throws TelephonyOffError before any network;
 *   - assertAutomatedContactAllowed refuses with `telephony_off`;
 *   - every new protocol step is saved as skipped (`telephony_off`), so the
 *     plan shows on the profile and never fires;
 *   - the dashboard greys out Call and Message (GET /api/runtime-capabilities).
 *
 * Outside wcm-pilot the setting is ignored: Railway and Vercel behave exactly
 * as before. Pure: reads only the env it is given.
 */

export const TELEPHONY_OFF_REASON = 'telephony_off' as const;

/** The one sentence the dashboard and every refusal use. */
export const TELEPHONY_OFF_MESSAGE = 'Calls and texts are off for this site.';

export type TelephonyMode = 'on' | 'off';

function isWcmPilotProfile(env: NodeJS.ProcessEnv): boolean {
  return (env.MEDCOMM_RUNTIME_PROFILE ?? '').trim().toLowerCase() === 'wcm-pilot';
}

/** The raw value is valid when unset, `on` or `off` (pilot-runtime refuses anything else). */
export function isValidTelephonySetting(value: string | undefined): boolean {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === '' || raw === 'on' || raw === 'off';
}

export function resolveTelephonyMode(env: NodeJS.ProcessEnv = process.env): TelephonyMode {
  if (!isWcmPilotProfile(env)) return 'on';
  return (env.TELEPHONY ?? '').trim().toLowerCase() === 'off' ? 'off' : 'on';
}

export function isTelephonyOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveTelephonyMode(env) === 'off';
}

export class TelephonyOffError extends Error {
  readonly code = TELEPHONY_OFF_REASON;
  constructor() {
    super(`${TELEPHONY_OFF_MESSAGE} (TELEPHONY=off)`);
    this.name = 'TelephonyOffError';
  }
}

export function isTelephonyOffError(error: unknown): error is TelephonyOffError {
  return (
    error instanceof TelephonyOffError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === TELEPHONY_OFF_REASON)
  );
}
