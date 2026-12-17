/**
 * Is the phone on for this site? (WCM AWS package D.) The pure part, with no
 * React or API import, so the root test run (which has no frontend packages
 * installed) can load it. The hook lives in telephony.ts.
 */

export const TELEPHONY_OFF_FALLBACK_MESSAGE = 'Calls and texts are off for this site.';

export interface TelephonyState {
  /** True only when the server said the phone is off. */
  off: boolean;
  /** The sentence to show next to a greyed-out control; null when the phone is on. */
  reason: string | null;
}

export const PHONE_ON: TelephonyState = { off: false, reason: null };

/** Pure: the server's answer → what the screen shows. Anything unexpected = phone on. */
export function telephonyStateFrom(body: unknown): TelephonyState {
  if (!body || typeof body !== 'object') return PHONE_ON;
  const { telephony, telephonyOffMessage } = body as { telephony?: unknown; telephonyOffMessage?: unknown };
  if (telephony !== 'off') return PHONE_ON;
  const reason =
    typeof telephonyOffMessage === 'string' && telephonyOffMessage.trim()
      ? telephonyOffMessage.trim()
      : TELEPHONY_OFF_FALLBACK_MESSAGE;
  return { off: true, reason };
}
