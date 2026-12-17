/**
 * ED voicemail (ED pilot program 2026-10-16, PLAN 6.6.4, F17, D16), behind
 * ED_SAFETY_OPS. Called from the Twilio status webhook (webhooks.ts) when a
 * machine answers.
 *
 * The call variant lives on the touchpoint, not the call record (CODE_MAP
 * correction 6): call record -> interaction checklist -> scheduled touchpoint
 * (definitionSnapshot.callVariant / purpose) -> protocol template. That lookup
 * now runs BEFORE the voicemail redirect.
 *
 *  - In-ED session: hang up, no message, no missed-call text, no automatic
 *    retry (the RA retries); the dashboard reads "not reached".
 *  - At-home ED call: L22, then L23 once per retry episode if texts are allowed
 *    (opt-out, "no texts" and the global outreach hold block it).
 *  - Everyone else: null, so the caller keeps resolveVoicemailAction exactly.
 * Logs ids only. Never throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { callRecordRepository } from '../../../../../packages/storage/src/repositories/call-record-repository';
import { interactionChecklistRepository } from '../../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { patientProtocolRepository } from '../../../../../packages/storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../../../packages/storage/src/repositories/protocol-template-repository';
import { isOutreachOnHold } from '../../../../../packages/storage/src/lib/outreach-hold';
import {
  assertAutomatedContactAllowed,
  resolveOutboundDialTarget,
} from '../../../../../packages/storage/src/lib/outbound-dial-target';
import { consentRepository } from '../../../../../packages/storage/src/repositories/consent-repository';
import { isMissedCallSmsEnabled } from '../../../../../packages/scheduler/src/missed-call-sms';
import type { Patient } from '../../../../../packages/storage/src/schema';
import { isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { edAlertRowDecision, isEdAlertPresetKey } from '../../../../../packages/triage/src/ed-pilot/alert-routing';
import {
  buildEdMissedCallText,
  buildEdVoicemailMessage,
  edVoicemailKindFor,
  patientAllowsTexts,
  type EdVoicemailKind,
} from '../../../../../packages/triage/src/ed-pilot/safety-texts';
import { loadEscalationDestinationLabelForPatient } from '../../../../../packages/triage/src/escalation-destination-label';
import { buildEdVoicemailTwiml } from '../voice-voicemail';

const logger = createLogger('ed-voicemail');

export interface EdVoicemailPlan {
  kind: EdVoicemailKind;
  scheduledTouchpointId: string | null;
  patientId: string;
  /** The touchpoint snapshot already carries a missed-call text stamp (retry episode). */
  missedCallTextAlreadySent: boolean;
}

function snapshotField(snapshot: unknown, key: string): unknown {
  return snapshot && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>)[key] : undefined;
}

/** Null = not an ED call (or the switch is off): today's voicemail handling. */
export async function resolveEdVoicemailPlan(input: {
  callSid: string;
  callRecordId?: string | null;
  patient?: Pick<Patient, 'id' | 'edDiagnosis' | 'conditionRoute'> | null;
}): Promise<EdVoicemailPlan | null> {
  if (!isEdSafetyOpsEnabled()) return null;
  // R2 P1-4: when the caller already has the patient and the pure row check
  // says not ED (heart failure, every other lane), return before any read, so
  // a machine answer costs those lanes no new awaited I/O.
  if (input.patient && edAlertRowDecision(input.patient).kind === 'not_ed') return null;
  try {
    const callRecordId = input.callRecordId ?? (await callRecordRepository.findByCallSid(input.callSid))?.id ?? null;
    const checklist = callRecordId ? await interactionChecklistRepository.findByCallRecordId(callRecordId) : undefined;
    const scheduledTouchpointId = checklist?.scheduledTouchpointId ?? null;
    const details = scheduledTouchpointId
      ? await patientProtocolRepository.findScheduledTouchpointWithDetails(scheduledTouchpointId)
      : null;
    const patient = input.patient ?? details?.patient ?? null;
    if (!patient) return null;
    const snapshot = details?.scheduledTouchpoint.definitionSnapshot;
    const callVariant = (snapshotField(snapshot, 'callVariant') as string | null | undefined) ?? details?.touchpoint?.callVariant ?? null;
    const purpose = (snapshotField(snapshot, 'purpose') as string | null | undefined) ?? details?.touchpoint?.purpose ?? null;
    const templateId = details?.patientProtocol.templateId ?? null;
    const presetKey = templateId ? ((await protocolTemplateRepository.findById(templateId))?.presetKey ?? null) : null;
    const row = edAlertRowDecision(patient);
    const isEdPatient = row.kind === 'ed' || (row.kind === 'check_preset' && isEdAlertPresetKey(presetKey));
    const kind = edVoicemailKindFor({ isEdPatient, presetKey, callVariant, purpose });
    if (!kind) return null;
    return {
      kind,
      scheduledTouchpointId,
      patientId: patient.id,
      missedCallTextAlreadySent: Boolean(snapshotField(snapshot, 'missedCallSmsSentAt')),
    };
  } catch (error) {
    logger.warn('ED voicemail lookup failed; keeping today\'s voicemail handling', {
      callSid: input.callSid,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** The TwiML for an ED machine answer (L22 at home; a hang-up in the ED). */
export async function buildEdVoicemailTwimlFor(
  plan: EdVoicemailPlan,
  language: 'en' | 'es'
): Promise<string> {
  if (plan.kind === 'in_ed') return buildEdVoicemailTwiml({ kind: 'in_ed' });
  const label = await loadEscalationDestinationLabelForPatient(plan.patientId).catch(() => null);
  return buildEdVoicemailTwiml({
    kind: 'at_home',
    language,
    message: buildEdVoicemailMessage(language === 'es' ? label?.es : label?.en, language),
  });
}

export type EdMissedCallTextOutcome =
  | 'sent'
  | 'not_at_home'
  | 'already_sent'
  /** FEATURE_MISSED_CALL_SMS is off: no missed-call text of any kind (R2 P2-6). */
  | 'disabled'
  | 'no_phone'
  | 'opted_out'
  | 'no_texts'
  /** No active TCPA voice/SMS consent on file (R2 P2-6). */
  | 'no_tcpa_consent'
  | 'outreach_hold'
  | 'not_allowed'
  | 'failed';

/**
 * L23, once per retry episode, after an at-home ED voicemail. Never throws.
 *
 * R2 P2-6: the same gates as the retry ladder's missed-call text
 * (packages/scheduler/src/missed-call-sms.ts): FEATURE_MISSED_CALL_SMS, an
 * active TCPA consent, and the number Heather actually dialed
 * (resolveOutboundDialTarget), plus the ED gates (no texts, outreach hold).
 */
export async function sendEdMissedCallText(
  plan: EdVoicemailPlan,
  patient: Pick<Patient, 'id' | 'phone' | 'optOutAt' | 'caseContext' | 'language' | 'organizationId'>,
  deps: { sendSMS: (to: string, body: string) => Promise<unknown>; now?: Date }
): Promise<EdMissedCallTextOutcome> {
  if (plan.kind !== 'at_home') return 'not_at_home';
  if (plan.missedCallTextAlreadySent) return 'already_sent';
  if (!isMissedCallSmsEnabled()) return 'disabled';
  if (!patient.phone) return 'no_phone';
  if (patient.optOutAt) return 'opted_out';
  if (!patientAllowsTexts(patient.caseContext)) return 'no_texts';
  try {
    if (await isOutreachOnHold()) return 'outreach_hold';
    const tcpa = await consentRepository.findActiveForPatient(patient.id, 'tcpa_voice_sms');
    if (!tcpa) return 'no_tcpa_consent';
    const dialTarget = await resolveOutboundDialTarget(patient);
    const guard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: dialTarget.phone,
    });
    if (!guard.allowed) return 'not_allowed';
    const lang = patient.language === 'es' ? 'es' : 'en';
    const label = await loadEscalationDestinationLabelForPatient(patient.id).catch(() => null);
    const body = buildEdMissedCallText(lang === 'es' ? label?.es : label?.en, lang);
    await deps.sendSMS(dialTarget.phone, body);
    if (plan.scheduledTouchpointId) {
      await patientProtocolRepository
        .markMissedCallSmsSent(plan.scheduledTouchpointId, deps.now ?? new Date())
        .catch(() => undefined);
    }
    logger.info('ED missed-call text sent', {
      callflowEvent: 'ed_voicemail.missed_call_text',
      patientId: patient.id,
      scheduledTouchpointId: plan.scheduledTouchpointId,
    });
    return 'sent';
  } catch (error) {
    logger.warn('ED missed-call text failed (non-blocking)', {
      patientId: patient.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}
