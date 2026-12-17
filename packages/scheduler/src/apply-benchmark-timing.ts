/**
 * Apply the contact-timing benchmark to a protocol's scheduled calls.
 * =================================================================
 * Runs AFTER a protocol is assigned (called from the API, so scheduler→storage
 * stays one-directional — no circular import into the enrollment path). For each
 * still-pending, future CALL touchpoint it asks the reasoner for the best local
 * time (benchmark + patient/medication factors) and reschedules the touchpoint to
 * that time, keeping its calendar day.
 *
 * Gated by FEATURE_CONTACT_TIME_REASONING (default OFF) — a no-op when disabled,
 * so default scheduling is unchanged. Explicit, manually-scheduled calls
 * (calendar / physician-set times) are left alone: their time IS the request.
 *
 * LLM cost is bounded: the decision only depends on weekday + purpose (+ the
 * patient's constant factors), so it is computed once per (weekday, purpose) and
 * reused across touchpoints.
 */
import { createLogger } from '../../common/src/logger';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { medicationRepository } from '../../storage/src/repositories/medication-repository';
import {
  isContactTimeReasoningEnabled,
  resolveCallTime,
  type CallPurposeKind,
  type CallTimeFactors,
} from './contact-time-reasoner';
import { readContactTimingPrefs, resolveMedicationTimes } from './scheduling-preferences';
import { getPickupHistory } from './contact-outcome-log';
import { localParts, localDateTimeToDate } from '../../storage/src/lib/local-time';

const logger = createLogger('benchmark-timing');

/**
 * Place `hour:minute` on the same PATIENT-LOCAL calendar day as `at`, resolved
 * in `timeZone`. The reasoner's recommended time is a patient-local wall clock
 * ("9:26 for the patient"); applying it with a bare Date.setHours would write it
 * in the SERVER's timezone (UTC on Railway), landing every call ~4h early
 * (9:26 UTC = 5:26 Eastern). Anchoring to the patient's timezone fixes that.
 */
export function atPatientLocalTime(at: Date, hour: number, minute: number, timeZone: string): Date {
  const day = localParts(at, timeZone);
  return localDateTimeToDate(
    { year: day.year, month: day.month, day: day.day, hour, minute, second: 0 },
    timeZone
  );
}

function purposeKind(purpose?: string | null): CallPurposeKind {
  const p = (purpose || '').toLowerCase();
  if (/\bmed\b|medication|dose|adherence|pill/.test(p)) return 'medication_reminder';
  return 'check_in';
}

/** Manually/explicitly scheduled calls carry their own requested time — skip them. */
function isExplicitlyScheduled(tp: {
  definitionSnapshot?: unknown;
  result?: unknown;
}): boolean {
  const snap = (tp.definitionSnapshot ?? {}) as { purpose?: string };
  const res = (tp.result ?? {}) as { manuallyAdded?: boolean };
  return !!res.manuallyAdded || (snap.purpose ?? '').startsWith('manual_');
}

export async function applyBenchmarkTimingToProtocol(
  patientProtocolId: string,
): Promise<{ adjusted: number }> {
  if (!isContactTimeReasoningEnabled()) return { adjusted: 0 };

  const protocol = await patientProtocolRepository.findById(patientProtocolId);
  if (!protocol) return { adjusted: 0 };

  const patient = await patientRepository.findById(protocol.patientId);
  // The patient's scheduling timezone — the reasoner's recommended hour:minute is
  // a patient-local wall clock and must be applied in this zone, not the server's.
  const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(patientProtocolId);
  const meds = await medicationRepository.findByPatientId(protocol.patientId, true).catch(() => []);
  const prefs = readContactTimingPrefs(patient?.caseContext ?? null);
  const medicationTimes = resolveMedicationTimes(prefs, meds);

  const factors: CallTimeFactors = {
    patientPreferred:
      prefs.preferredCallTime || prefs.preferredCallWindow
        ? { time: prefs.preferredCallTime, window: prefs.preferredCallWindow, note: prefs.note }
        : null,
    medicationTimes: medicationTimes.length ? medicationTimes : null,
  };

  // The patient's own observed pickup pattern (from the contact-outcome log),
  // so the reasoner can prefer times they actually answer. Per-patient constant.
  const pickupHistory = await getPickupHistory(protocol.patientId).catch(() => null);

  const touchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocolId);
  const now = Date.now();
  const cache = new Map<string, { hour: number; minute: number; factorApplied: string; source: string }>();
  let adjusted = 0;

  for (const tp of touchpoints) {
    if (tp.status !== 'pending' || isExplicitlyScheduled(tp)) continue;
    const snap = (tp.definitionSnapshot ?? {}) as {
      channel?: string;
      purpose?: string;
      timeOfDay?: string;
    };
    if (snap.channel !== 'call') continue;
    // Immediate touchpoints (the day-0 onboarding call and Call 0) fire a fixed
    // number of minutes after enrollment on purpose — "call you in 3 minutes."
    // The reasoner's best-hour recommendation must NOT move them, or the call
    // lands hours later while the heads-up SMS still promised three minutes.
    if (snap.timeOfDay === 'immediate') continue;

    const at = new Date(tp.scheduledAt);
    if (Number.isNaN(at.getTime()) || at.getTime() <= now) continue; // never move a past/due call

    const purpose = purposeKind(snap.purpose);
    const key = `${at.getDay()}|${purpose}`;
    let hm = cache.get(key);
    if (!hm) {
      const decision = await resolveCallTime({ targetDate: at, purpose, factors, pickupHistory });
      hm = {
        hour: decision.recommendedAt.getHours(),
        minute: decision.recommendedAt.getMinutes(),
        factorApplied: decision.factorApplied,
        source: decision.source,
      };
      cache.set(key, hm);
    }

    const newAt = atPatientLocalTime(at, hm.hour, hm.minute, timeZone);
    if (newAt.getTime() === at.getTime()) continue;

    const res = await patientProtocolRepository.rescheduleTouchpointIfPending(tp.id, newAt);
    if (res) {
      adjusted++;
      logger.info('Applied benchmark contact time', {
        patientProtocolId,
        touchpointId: tp.id,
        from: at.toISOString(),
        to: newAt.toISOString(),
        factorApplied: hm.factorApplied,
        source: hm.source,
      });
    }
  }

  if (adjusted > 0) {
    logger.info('Benchmark contact timing applied to protocol', { patientProtocolId, adjusted });
  }
  return { adjusted };
}
