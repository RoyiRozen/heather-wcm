/**
 * In-call texting switches (2026-11-22). Read per call, never at import. Pure
 * apart from reading the environment.
 *
 *   IN_CALL_TEXT              on by default; "false" (or 0/no/off) turns it off
 *   IN_CALL_TEXT_ORG_SLUGS    orgs whose calls get the tool (default
 *                             "demo,clinical-studio": the demo org and the
 *                             Clinical Studio / public tester patients)
 *
 * The wcm-pilot runtime never activates it (checked by the caller, which owns
 * the runtime profile). Off, or an org not on the list = the call's prompt and
 * tool list are exactly today's.
 */

const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
export const DEFAULT_IN_CALL_TEXT_ORG_SLUGS = ['demo', 'clinical-studio'] as const;

/** Texts one call may send. A fourth request is refused and said out loud instead. */
export const IN_CALL_TEXT_MAX_PER_CALL = 3;
/** Longest text Heather may send (two SMS segments). */
export const IN_CALL_TEXT_MAX_CHARS = 320;
/** The Twilio send must answer within this, or the tool says it could not confirm. */
export const IN_CALL_TEXT_SEND_TIMEOUT_MS = 6000;

export function isInCallTextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.IN_CALL_TEXT;
  if (raw === undefined || raw.trim() === '') return true;
  return !FALSE_VALUES.has(raw.trim().toLowerCase());
}

export function inCallTextOrgSlugs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.IN_CALL_TEXT_ORG_SLUGS;
  const list =
    raw === undefined || raw.trim() === ''
      ? [...DEFAULT_IN_CALL_TEXT_ORG_SLUGS]
      : raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return new Set(list);
}
