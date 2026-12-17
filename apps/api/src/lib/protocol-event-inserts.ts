/**
 * Event-driven protocol inserts (doc 11 §3b / PR-4) — deterministic, not
 * model-decided. Dark behind FEATURE_PROTOCOL_EVENT_INSERTS.
 *
 * (a) A GDMT medication change → `med_change_safety` call at +7 days
 *     (STRONG-HF post-titration safety screen). If a scheduled call already
 *     lands on day 6–8, that call is re-tagged instead of adding a new one.
 * (b) A YELLOW-zone escalation → focused `recheck` call the next local day,
 *     deduped against any call already coming within the next 36 hours.
 *
 * Both are best-effort side effects: they log and swallow failures so a
 * scheduling problem can never break a medication edit or an escalation.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import {
  addLocalDaysAtHour,
  localDayKey,
} from '../../../../packages/storage/src/lib/local-time';
import { getTouchpointDefinition } from '../../../../packages/storage/src/lib/protocol-graph';
import type { EscalationData } from '../../../../packages/triage/src/event-registry';
import { inferMedicationClass } from './call-variant-modules';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('protocol-event-inserts');

export function isProtocolEventInsertsEnabled(): boolean {
  return isFeatureEnabled('FEATURE_PROTOCOL_EVENT_INSERTS');
}

/**
 * Med classes whose changes trigger the +7d safety call. Config-listable via
 * GDMT_SAFETY_CLASSES (comma-separated class names matching the inferred /
 * stored `medicationClass` labels); defaults to the four pillars + loop
 * diuretic. Which classes count is a clinical sign-off item (doc 11 §5 #5).
 */
const DEFAULT_GDMT_SAFETY_CLASSES = [
  'Beta-blocker',
  'ARNi',
  'ACE inhibitor',
  'ARB',
  'MRA',
  'SGLT2 inhibitor',
  'Loop diuretic (water pill)',
];

function gdmtSafetyClasses(): string[] {
  const raw = process.env.GDMT_SAFETY_CLASSES;
  if (!raw?.trim()) return DEFAULT_GDMT_SAFETY_CLASSES;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const SAFETY_CALL_OFFSET_DAYS = 7;
/** A scheduled call landing on day 6–8 post-change absorbs the safety screen. */
const RETAG_WINDOW_DAYS = [6, 7, 8];
const RECHECK_DEDUPE_HOURS = 36;
const INSERT_HOUR_LOCAL = 10;

type PendingCall = {
  id: string;
  scheduledAt: Date;
  callVariant: string | null;
  purpose: string;
};

async function findPendingCalls(patientProtocolId: string): Promise<PendingCall[]> {
  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
  return touchpoints
    .filter((tp) => tp.status === 'pending' && !tp.executedAt)
    .map((tp) => {
      const definition = getTouchpointDefinition(tp);
      return {
        id: tp.id,
        scheduledAt: new Date(tp.scheduledAt),
        callVariant: definition.callVariant ?? null,
        purpose: definition.purpose,
        channel: definition.channel,
        isBlocked: tp.isBlocked,
      };
    })
    .filter((tp) => tp.channel === 'call' && !tp.isBlocked)
    .map(({ id, scheduledAt, callVariant, purpose }) => ({ id, scheduledAt, callVariant, purpose }));
}

/**
 * (a) Medication change consumer. Call after a medication edit lands; decides
 * whether it warrants a +7d safety call and schedules/re-tags accordingly.
 */
export async function maybeScheduleMedChangeSafetyCall(input: {
  patientId: string;
  medicationName: string;
  medicationClass?: string | null;
  changeTypes: string[];
}): Promise<void> {
  if (!isProtocolEventInsertsEnabled()) return;
  try {
    // Only regimen changes count — reconciliation confirmations don't.
    const regimenChangeTypes = input.changeTypes.filter((type) =>
      ['added', 'removed', 'dosage_changed', 'frequency_changed'].includes(type)
    );
    if (regimenChangeTypes.length === 0) return;

    const medClass = inferMedicationClass({
      name: input.medicationName,
      medicationClass: input.medicationClass,
    });
    if (!medClass || !gdmtSafetyClasses().includes(medClass)) return;

    const [protocol] = await patientProtocolRepository.findActiveByPatientId(input.patientId);
    if (!protocol) return;

    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id);
    const now = new Date();
    const pendingCalls = await findPendingCalls(protocol.id);

    // Dedupe: one pending safety call at a time.
    if (pendingCalls.some((call) => call.callVariant === 'med_change_safety')) {
      logger.info('Med-change safety call already pending — skipping', {
        patientId: input.patientId,
      });
      return;
    }

    const guidance =
      `A heart-failure medication was recently changed (${medClass}: ${input.medicationName}, ` +
      `${regimenChangeTypes.join(', ')}). Run the post-medication-change safety screen. ` +
      'Never advise dose changes — gather tolerability findings for the care team.';

    // Re-tag a call already landing on day 6–8 instead of adding another.
    const retagDayKeys = new Set(
      RETAG_WINDOW_DAYS.map((days) =>
        localDayKey(addLocalDaysAtHour(now, days, INSERT_HOUR_LOCAL, 0, timeZone), timeZone)
      )
    );
    const absorbing = pendingCalls.find((call) =>
      retagDayKeys.has(localDayKey(call.scheduledAt, timeZone))
    );
    if (absorbing) {
      await patientProtocolRepository.setTouchpointCallVariant(
        absorbing.id,
        'med_change_safety',
        guidance
      );
      logger.info('Re-tagged scheduled call as med-change safety screen', {
        patientId: input.patientId,
        scheduledTouchpointId: absorbing.id,
      });
      return;
    }

    const scheduledAt = addLocalDaysAtHour(
      now,
      SAFETY_CALL_OFFSET_DAYS,
      INSERT_HOUR_LOCAL,
      0,
      timeZone
    );
    const created = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      channel: 'call',
      scheduledAt,
      purpose: 'med_change_safety',
      promptOverride: guidance,
      callVariant: 'med_change_safety',
    });
    logger.info('Scheduled med-change safety call (+7d)', {
      patientId: input.patientId,
      scheduledTouchpointId: created.id,
      scheduledAt: scheduledAt.toISOString(),
      medicationClass: medClass,
    });
  } catch (error) {
    logger.error('Failed to schedule med-change safety call (non-blocking)', error, {
      patientId: input.patientId,
    });
  }
}

/**
 * (b) Yellow-zone escalation hook: schedule a focused next-day recheck call
 * unless a call is already coming within RECHECK_DEDUPE_HOURS.
 */
export async function maybeScheduleYellowZoneRecheck(escalation: EscalationData): Promise<void> {
  if (!isProtocolEventInsertsEnabled()) return;
  try {
    // YELLOW zone only ('urgent'). RED ('emergency') pages a clinician —
    // cadence is theirs to decide.
    if (escalation.level !== 'urgent') return;

    const [protocol] = await patientProtocolRepository.findActiveByPatientId(escalation.patientId);
    if (!protocol) return;

    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id);
    const now = new Date();
    const pendingCalls = await findPendingCalls(protocol.id);

    const dedupeHorizon = now.getTime() + RECHECK_DEDUPE_HOURS * 60 * 60 * 1000;
    const upcoming = pendingCalls.find(
      (call) => call.scheduledAt.getTime() <= dedupeHorizon
    );
    if (upcoming) {
      logger.info('Yellow-zone recheck skipped — a call is already coming', {
        patientId: escalation.patientId,
        upcomingTouchpointId: upcoming.id,
        upcomingAt: upcoming.scheduledAt.toISOString(),
      });
      return;
    }

    const scheduledAt = addLocalDaysAtHour(now, 1, INSERT_HOUR_LOCAL, 0, timeZone);
    const created = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      channel: 'call',
      scheduledAt,
      purpose: 'yellow_zone_recheck',
      promptOverride:
        `Focused re-check of yesterday's yellow-zone signal: ${escalation.reason}. ` +
        'Has it improved, stayed the same, or worsened? Re-measure the relevant value and compare.',
      callVariant: 'recheck',
    });
    logger.info('Scheduled next-day yellow-zone recheck call', {
      patientId: escalation.patientId,
      escalationId: escalation.id,
      scheduledTouchpointId: created.id,
      scheduledAt: scheduledAt.toISOString(),
    });
  } catch (error) {
    logger.error('Failed to schedule yellow-zone recheck (non-blocking)', error, {
      patientId: escalation.patientId,
      escalationId: escalation.id,
    });
  }
}
