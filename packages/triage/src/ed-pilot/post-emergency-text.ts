/**
 * The post-emergency check text (ED pilot program 2026-10-16, PLAN 6.6.2, D9),
 * behind ED_SAFETY_OPS.
 *
 * When an emergency-level escalation is created for a patient on an ED
 * protocol, from a call or a text, ONE text is scheduled at
 * +edPostEmergencyTextMinutes() (12; 10 to 15): L21 "This is Heather from your
 * {team}, checking in. Were you able to get help? No need to reply if you're
 * busy." Urgent alerts never get it (3.1, O15).
 *
 * It is a touchpoint on the patient's ED protocol, created through
 * addTouchpointToProtocol, so the every-minute protocol pass sends it (and keeps
 * it across a restart: the in-process near-term timer would lose it, so it is
 * not used). It is a safety text: the ED hours never hold it. Blocked by an
 * opt-out, "no texts" (here and again at send time) and the global outreach
 * hold (the executor sends nothing while it is set; O7, the hold wins).
 *
 * Skipped (logged, ids only): no active ED protocol; the RA-started in-ED
 * session ran in the last hour (the patient is with the ED staff); a check text
 * is already scheduled or sent for this patient in the last 30 minutes. That
 * dedup is serialized per patient within a process (R2 P2-5); two processes
 * raising rows for one patient at the same moment can still schedule two texts
 * (closing that needs a DB lock or a unique key, i.e. a migration).
 * Fire-and-forget from the detector: never awaited before a page, never throws.
 */
import { createLogger } from '../../../common/src/logger';
import { patientRepository } from '../../../storage/src/repositories/patient-repository';
import { patientProtocolRepository } from '../../../storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../storage/src/repositories/protocol-template-repository';
import { edAlertRowDecision, isEdAlertPresetKey } from './alert-routing';
import { edPostEmergencyTextMinutes, isEdSafetyOpsEnabled } from './settings';
import { ED_IN_ED_SESSION_PURPOSE, ED_POST_EMERGENCY_TEXT_PURPOSE } from './hours';
import { buildPostEmergencyCheckText, patientAllowsTexts } from './safety-texts';
import type { Patient } from '../../../storage/src/schema';

const logger = createLogger('ed-post-emergency-text');

const DEDUP_WINDOW_MS = 30 * 60 * 1000;
const IN_ED_RECENT_MS = 60 * 60 * 1000;

export type PostEmergencyTextOutcome =
  | { scheduled: true; touchpointId: string; scheduledAt: Date }
  | {
      scheduled: false;
      reason:
        | 'switch_off'
        | 'not_emergency'
        | 'no_patient'
        | 'not_ed'
        | 'opted_out'
        | 'no_texts'
        | 'no_active_ed_protocol'
        | 'in_ed_session'
        | 'already_scheduled'
        | 'error';
    };

function purposeOf(snapshot: unknown): string {
  const purpose = snapshot && typeof snapshot === 'object' ? (snapshot as { purpose?: unknown }).purpose : null;
  return typeof purpose === 'string' ? purpose.replace(/^manual_/, '') : '';
}

/**
 * R2 P2-5: one decision at a time per patient in this process, so two
 * emergency rows raised together (the listener and the tool on one call) read
 * the dedup window one after the other and schedule ONE text. Two processes
 * can still race (no lock without a migration); see the header.
 */
const inFlightByPatient = new Map<string, Promise<unknown>>();

function oneAtATimeForPatient<T>(patientId: string, run: () => Promise<T>): Promise<T> {
  const previous = inFlightByPatient.get(patientId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const settled = current.catch(() => undefined);
  inFlightByPatient.set(patientId, settled);
  void settled.then(() => {
    if (inFlightByPatient.get(patientId) === settled) inFlightByPatient.delete(patientId);
  });
  return current;
}

type PostEmergencyPatient = Pick<
  Patient,
  'id' | 'edDiagnosis' | 'conditionRoute' | 'optOutAt' | 'caseContext' | 'language'
>;

export async function schedulePostEmergencyCheckText(input: {
  patientId: string;
  escalationId: string;
  level: string;
  now?: Date;
  /** The patient's destination label words (loaded by the caller when it has them). */
  loadLabel?: (patientId: string) => Promise<{ en: string; es: string }>;
  /** R2 P2-20: the patient the caller already loaded (no second read). */
  patient?: PostEmergencyPatient | null;
}): Promise<PostEmergencyTextOutcome> {
  const log = (outcome: PostEmergencyTextOutcome) => {
    logger.info('ED post-emergency check text', {
      callflowEvent: outcome.scheduled ? 'ed_post_emergency_text.scheduled' : 'ed_post_emergency_text.skipped',
      patientId: input.patientId,
      escalationId: input.escalationId,
      ...(outcome.scheduled
        ? { touchpointId: outcome.touchpointId, scheduledAt: outcome.scheduledAt.toISOString() }
        : { reason: outcome.reason }),
    });
    return outcome;
  };
  if (!isEdSafetyOpsEnabled()) return { scheduled: false, reason: 'switch_off' };
  if ((input.level ?? '').toLowerCase() !== 'emergency') return { scheduled: false, reason: 'not_emergency' };
  if (input.patient && edAlertRowDecision(input.patient).kind === 'not_ed') {
    return log({ scheduled: false, reason: 'not_ed' });
  }
  return oneAtATimeForPatient(input.patientId, () => decideAndSchedule(input, log));
}

async function decideAndSchedule(
  input: Parameters<typeof schedulePostEmergencyCheckText>[0],
  log: (outcome: PostEmergencyTextOutcome) => PostEmergencyTextOutcome
): Promise<PostEmergencyTextOutcome> {
  try {
    const now = input.now ?? new Date();
    const patient = input.patient && input.patient.id === input.patientId
      ? input.patient
      : await patientRepository.findById(input.patientId);
    if (!patient) return log({ scheduled: false, reason: 'no_patient' });
    const row = edAlertRowDecision(patient);
    if (row.kind === 'not_ed') return log({ scheduled: false, reason: 'not_ed' });
    if (patient.optOutAt) return log({ scheduled: false, reason: 'opted_out' });
    if (!patientAllowsTexts(patient.caseContext)) return log({ scheduled: false, reason: 'no_texts' });

    // The patient's active ED protocol (wound care excluded).
    let edProtocolId: string | null = null;
    for (const protocol of await patientProtocolRepository.findActiveByPatientId(patient.id)) {
      if (!protocol.templateId) continue;
      const template = await protocolTemplateRepository.findById(protocol.templateId);
      if (isEdAlertPresetKey(template?.presetKey)) {
        edProtocolId = protocol.id;
        break;
      }
    }
    if (!edProtocolId) return log({ scheduled: false, reason: row.kind === 'ed' ? 'no_active_ed_protocol' : 'not_ed' });

    const recent = await patientProtocolRepository.findTouchpointsScheduledSinceForPatient(
      patient.id,
      new Date(now.getTime() - IN_ED_RECENT_MS)
    );
    if (
      recent.some(
        (t) =>
          purposeOf(t.definitionSnapshot) === ED_IN_ED_SESSION_PURPOSE &&
          new Date(t.scheduledAt).getTime() <= now.getTime() &&
          t.status !== 'cancelled'
      )
    ) {
      return log({ scheduled: false, reason: 'in_ed_session' });
    }
    if (
      recent.some(
        (t) =>
          purposeOf(t.definitionSnapshot) === ED_POST_EMERGENCY_TEXT_PURPOSE &&
          Math.abs(new Date(t.scheduledAt).getTime() - now.getTime()) <= DEDUP_WINDOW_MS &&
          t.status !== 'cancelled'
      )
    ) {
      return log({ scheduled: false, reason: 'already_scheduled' });
    }

    const label = input.loadLabel
      ? await input.loadLabel(patient.id).catch(() => null)
      : await import('../escalation-destination-label')
          .then((m) => m.loadEscalationDestinationLabelForPatient(patient.id))
          .catch(() => null);
    const lang = patient.language === 'es' ? 'es' : 'en';
    const text = buildPostEmergencyCheckText(lang === 'es' ? label?.es : label?.en, lang);
    const scheduledAt = new Date(now.getTime() + edPostEmergencyTextMinutes() * 60 * 1000);
    const created = await patientProtocolRepository.addTouchpointToProtocol(edProtocolId, {
      channel: 'sms',
      scheduledAt,
      purpose: ED_POST_EMERGENCY_TEXT_PURPOSE,
      messageTemplate: text,
    });
    return log({ scheduled: true, touchpointId: created.id, scheduledAt });
  } catch (error) {
    logger.error('ED post-emergency check text could not be scheduled (non-blocking)', error, {
      patientId: input.patientId,
      escalationId: input.escalationId,
    });
    return { scheduled: false, reason: 'error' };
  }
}
