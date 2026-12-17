/**
 * Global outreach hold — the one-press "stop all calls and texts" switch.
 *
 * Stored in systemSettings under `outreach_hold`. While a hold is active every
 * automated outbound path refuses to dial or text a patient, regardless of
 * protocol status:
 *   - protocol touchpoints (executeProtocolSequence / executeSingleTouchpoint)
 *   - campaign interventions (executeDueCampaignInterventions)
 *   - near-term patient callbacks (near-term-patient-callback timer)
 *
 * It deliberately does NOT block clinician escalation pages or Heather's replies
 * to a patient who texts in — those are not outreach.
 *
 * Lifting the hold restores everything exactly as it was (no per-protocol state
 * is touched); only touchpoints that came due inside the scheduler's overdue
 * window (SCHEDULER_MAX_OVERDUE_MINUTES) fire afterwards, so resuming never
 * triggers a burst of catch-up calls.
 */

import { systemSettingsRepository } from '../repositories/system-settings-repository';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('outreach-hold');

export const OUTREACH_HOLD_SETTING_KEY = 'outreach_hold';

export interface OutreachHold {
  /** ISO timestamp the hold was set. */
  since: string;
  byUserId: string | null;
  byName: string | null;
  reason: string | null;
}

/** Returns the active hold, or null when outreach is running normally. */
export async function getOutreachHold(): Promise<OutreachHold | null> {
  const raw = await systemSettingsRepository.get(OUTREACH_HOLD_SETTING_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OutreachHold> & { active?: boolean };
    if (!parsed || typeof parsed !== 'object' || parsed.active !== true) return null;
    return {
      since: typeof parsed.since === 'string' ? parsed.since : new Date(0).toISOString(),
      byUserId: typeof parsed.byUserId === 'string' ? parsed.byUserId : null,
      byName: typeof parsed.byName === 'string' ? parsed.byName : null,
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    };
  } catch (error) {
    // A corrupt value must never silently disable the hold check in the wrong
    // direction: treat unparseable as "no hold" but shout about it.
    logger.error('Corrupt outreach_hold setting; treating as no hold', error);
    return null;
  }
}

/** True while the global hold is on. Callers should log + skip, never throw. */
export async function isOutreachOnHold(): Promise<boolean> {
  try {
    return (await getOutreachHold()) !== null;
  } catch (error) {
    // Fail open only for a DB read error — the safety net will re-check next tick.
    logger.error('Failed to read outreach hold; assuming no hold', error);
    return false;
  }
}

export async function setOutreachHold(input: {
  byUserId?: string | null;
  byName?: string | null;
  reason?: string | null;
}): Promise<OutreachHold> {
  const hold: OutreachHold = {
    since: new Date().toISOString(),
    byUserId: input.byUserId ?? null,
    byName: input.byName ?? null,
    reason: input.reason ?? null,
  };
  await systemSettingsRepository.set(
    OUTREACH_HOLD_SETTING_KEY,
    JSON.stringify({ active: true, ...hold }),
    input.byUserId ?? undefined
  );
  logger.warn('OUTREACH HOLD SET — all automated calls and texts are stopped', { ...hold });
  return hold;
}

export async function clearOutreachHold(input: {
  byUserId?: string | null;
  byName?: string | null;
}): Promise<void> {
  await systemSettingsRepository.set(
    OUTREACH_HOLD_SETTING_KEY,
    JSON.stringify({
      active: false,
      clearedAt: new Date().toISOString(),
      clearedByUserId: input.byUserId ?? null,
      clearedByName: input.byName ?? null,
    }),
    input.byUserId ?? undefined
  );
  logger.warn('OUTREACH HOLD CLEARED — automated calls and texts resume', {
    byUserId: input.byUserId ?? null,
    byName: input.byName ?? null,
  });
}
