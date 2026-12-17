/**
 * Protocol steps while the phone is off (TELEPHONY=off, wcm-pilot; WCM AWS
 * package D, decision B of Dec 10, 2026: docs/wcm-aws/DECISIONS.md).
 *
 * Every protocol step is a call or a text, so with the phone off each NEW step
 * is saved as `skipped` with reason `telephony_off`: the plan still shows on
 * the patient profile and nothing waits to fire later (the executor only picks
 * `pending` steps). Every insert into scheduled_protocol_touchpoints goes
 * through this. With the phone on the row is returned unchanged.
 */

import { TELEPHONY_OFF_REASON, isTelephonyOff } from '../../../common/src/telephony-mode';

type TouchpointRowShape = {
  status?: 'pending' | 'completed' | 'skipped' | 'cancelled' | null;
  result?: unknown;
  blockedReason?: string | null;
};

export function withTelephonyOffSkip<T extends TouchpointRowShape>(row: T, env: NodeJS.ProcessEnv = process.env): T {
  if (!isTelephonyOff(env)) return row;
  const result =
    row.result && typeof row.result === 'object' && !Array.isArray(row.result)
      ? { ...(row.result as Record<string, unknown>), skipReason: TELEPHONY_OFF_REASON }
      : { skipReason: TELEPHONY_OFF_REASON };
  return { ...row, status: 'skipped', blockedReason: TELEPHONY_OFF_REASON, result };
}
