/**
 * Missed-call SMS (CTP pilot CC-9, Rishabh's ask):
 * when an outbound Heather call doesn't reach the patient, text once —
 * "sorry I missed you, call me back anytime" — so the patient can call back
 * in (inbound phone→patient matching resumes the conversation with full
 * context). One SMS per retry episode, sent on the FIRST retryable outcome.
 *
 * Gates (all must pass):
 *  - FEATURE_MISSED_CALL_SMS env flag (default OFF; flip is decision D-5)
 *  - patient exists, has a phone, and has not opted out (optOutAt null)
 *  - active TCPA voice/SMS consent on file
 *
 * Copy is draft D-2.4 pending sign-off — exported constants so approved text
 * can be swapped without touching the gating logic.
 */

import { createLogger } from '../../common/src/logger';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import {
  assertAutomatedContactAllowed,
  resolveOutboundDialTarget,
} from '../../storage/src/lib/outbound-dial-target';
import { consentRepository } from '../../storage/src/repositories/consent-repository';
import { isEdSafetyOpsEnabled } from '../../triage/src/ed-pilot/settings';
import { patientAllowsTexts } from '../../triage/src/ed-pilot/safety-texts';

const logger = createLogger('missed-call-sms');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isMissedCallSmsEnabled(): boolean {
  const raw = process.env.FEATURE_MISSED_CALL_SMS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export const MISSED_CALL_SMS_BODY_EN =
  "Hi, it's Heather from your care team — sorry I missed you. I'll try again soon, or you can call me back at this number anytime.";

export const MISSED_CALL_SMS_BODY_ES =
  'Hola, soy Heather de tu equipo de atención — siento no haberte encontrado. Volveré a llamar pronto, o puedes llamarme a este número cuando quieras.';

export type MissedCallSmsOutcome =
  | 'sent'
  | 'disabled'
  | 'no_patient'
  | 'no_phone'
  | 'opted_out'
  /** ED pilot program (F12): the patient asked for no texts (calls continue). */
  | 'no_texts'
  | 'no_tcpa_consent'
  /** Demo org: the resolved number is not in DEMO_ALLOWED_PHONES (retired). */
  | 'demo_phone_not_allowed'
  /** An admin stopped all outreach for this patient (0123). */
  | 'patient_outreach_stopped'
  /** Calls and texts are off for this site (TELEPHONY=off, wcm-pilot). */
  | 'telephony_off'
  | 'failed';

/**
 * Best-effort, never throws — a failed courtesy text must never break the
 * retry ladder. `sendSms` is injectable for tests; the default lazily creates
 * the Twilio client so local dev without credentials just logs and skips.
 */
export async function maybeSendMissedCallSMS(
  patientId: string,
  deps: {
    sendSms?: (to: string, body: string) => Promise<unknown>;
  } = {}
): Promise<MissedCallSmsOutcome> {
  try {
    if (!isMissedCallSmsEnabled()) return 'disabled';

    const patient = await patientRepository.findById(patientId);
    if (!patient) return 'no_patient';
    if (!patient.phone) return 'no_phone';
    if (patient.optOutAt) return 'opted_out';
    // ED pilot program (F12, behind ED_SAFETY_OPS): "no texts" means no missed-call text either.
    if (isEdSafetyOpsEnabled() && !patientAllowsTexts(patient.caseContext)) return 'no_texts';

    const tcpa = await consentRepository.findActiveForPatient(patientId, 'tcpa_voice_sms');
    if (!tcpa) {
      logger.info('Missed-call SMS skipped — no active TCPA consent on file', { patientId });
      return 'no_tcpa_consent';
    }

    const body = patient.language === 'es' ? MISSED_CALL_SMS_BODY_ES : MISSED_CALL_SMS_BODY_EN;

    const send =
      deps.sendSms ??
      (async (to: string, smsBody: string) => {
        const { createSMSClient } = await import('../../transport/src/sms-client');
        const client = createSMSClient();
        // demo-guard: n/a injectable sender seam — the demo dial guard runs in
        // maybeSendMissedCallSMS before `send` is invoked.
        return client.sendSMSWithRetry({ to, body: smsBody });
      });

    // Block 11: the "sorry I missed you" text goes to whoever we actually called.
    const dialTarget = await resolveOutboundDialTarget(patient);

    // The contact hook: a courtesy text is still automated outreach.
    const guard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: dialTarget.phone,
    });
    if (!guard.allowed) {
      logger.warn('Missed-call SMS skipped: the contact policy refused it', {
        patientId,
        reason: guard.reason,
      });
      return guard.reason;
    }

    await send(dialTarget.phone, body);
    logger.info('Missed-call SMS sent', {
      callflowEvent: 'schedule.retry.missed_call_sms',
      patientId,
    });
    return 'sent';
  } catch (error) {
    logger.error('Missed-call SMS failed', error, { patientId });
    return 'failed';
  }
}
