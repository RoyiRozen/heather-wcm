/**
 * Patient summary: send one approved (or auto-ready) summary. Every gate is
 * re-checked here, at send time, in this order:
 *   flag + org list → opted out → phone → "no texts" →
 *   global outreach hold → assertAutomatedContactAllowed (the per-patient
 *   outreach stop) → test call / PATIENT_SUMMARY_SEND_ONLY_TO
 * then the 9 am to 8 pm patient-local window (outside it: wait, not skip),
 * then claim → Twilio → messages row → sent.
 *
 * A refused gate is a fixed skip reason, never a retry. Never throws. Never
 * logs the text, the phone number or a name.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';
import { edPatientTimeZoneFromCaseContext } from '../../../../../packages/triage/src/ed-pilot/hours';
import { patientAllowsTexts } from '../../../../../packages/triage/src/ed-pilot/safety-texts';
import {
  isPatientSummaryEnabled,
  sendOnlyTo,
  sendWindow,
  summaryOrgSlugs,
} from '../../../../../packages/triage/src/patient-summary/settings';
import {
  claimForSend,
  deliveryStatusFromTwilio,
  markSendFailed,
  markSent,
  skipSummary,
} from '../../../../../packages/triage/src/patient-summary/state';
import type { PatientSummaryRow } from '../../../../../packages/triage/src/patient-summary/store';
import type { SkipReason } from '../../../../../packages/triage/src/patient-summary/types';
import type { PatientSummaryPorts } from './ports';

const logger = createLogger('patient-summary');

export type SendOutcome = 'sent' | 'waiting_window' | 'skipped' | 'failed' | 'lost_race' | 'no_text';

function log(event: string, row: PatientSummaryRow, extra: Record<string, unknown> = {}): void {
  logger.info('Patient summary send', { callflowEvent: `patient_summary.${event}`, summaryId: row.id, patientId: row.patientId, ...extra });
}

async function skip(ports: PatientSummaryPorts, row: PatientSummaryRow, reason: SkipReason, now: Date): Promise<SendOutcome> {
  const result = await skipSummary(ports.store, row, reason, now);
  log('send_skipped', row, { reason, ok: result.ok });
  return result.ok ? 'skipped' : 'lost_race';
}

export async function sendPatientSummary(ports: PatientSummaryPorts, row: PatientSummaryRow): Promise<SendOutcome> {
  const now = ports.now();
  try {
    const text = (row.finalText ?? row.draftText ?? '').trim();
    if (!text) return 'no_text';
    if (!isPatientSummaryEnabled()) return 'waiting_window'; // the pass checks the flag first; belt and braces

    const patient = await ports.findPatient(row.patientId);
    if (!patient) return skip(ports, row, 'patient_missing', now);
    if (patient.organizationId) {
      const slug = await ports.orgSlug(patient.organizationId).catch(() => null);
      if (!slug || !summaryOrgSlugs().has(slug.trim().toLowerCase())) return skip(ports, row, 'not_eligible', now);
    } else {
      return skip(ports, row, 'not_eligible', now);
    }

    // The window first: a gate may change by morning; outside it nothing is decided.
    const timeZone = edPatientTimeZoneFromCaseContext(patient.caseContext) ?? DEFAULT_PATIENT_TIMEZONE;
    if (!sendWindow(now, timeZone).inside) return 'waiting_window';

    if (patient.optOutAt) return skip(ports, row, 'opted_out', now);
    if (!patient.phone) return skip(ports, row, 'no_phone', now);
    if (!patientAllowsTexts(patient.caseContext)) return skip(ports, row, 'no_texts', now);
    // Consent: clinician enrollment does not write a tcpa_voice_sms consent row
    // (only self sign-up does), and patients.consented_at is set on every row, so
    // neither can gate this text. The enrollment consent covers program texts, as
    // for every other Heather text; opt-out (STOP) and "no texts" above are the
    // patient's own controls. Owed: compliance confirms the summary is covered.

    if (await ports.isOutreachOnHold().catch(() => false)) return skip(ports, row, 'outreach_hold', now);
    const guard = await ports.contactAllowed({ patientId: patient.id, organizationId: patient.organizationId, to: patient.phone });
    if (!guard.allowed) {
      return skip(ports, row, guard.reason === 'patient_outreach_stopped' ? 'outreach_stopped' : 'contact_refused', now);
    }
    const onlyTo = sendOnlyTo();
    const last10 = patient.phone.replace(/\D/g, '').slice(-10);
    if (onlyTo && !onlyTo.includes(last10)) return skip(ports, row, 'send_only_to', now);
    if (row.testCall && !onlyTo?.includes(last10)) return skip(ports, row, 'test_call', now);

    const claimed = await claimForSend(ports.store, row, now);
    if (!claimed.ok) return 'lost_race';

    let sid: string | null = null;
    let status: string | null = null;
    try {
      const res = await ports.sendSms({ to: patient.phone, body: text });
      sid = res.sid;
      status = res.status;
    } catch (error) {
      await markSendFailed(ports.store, claimed.value, 'twilio', ports.now());
      logger.warn('Patient summary text failed', {
        callflowEvent: 'patient_summary.send_failed',
        summaryId: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return 'failed';
    }

    const message = await ports.saveMessage({ patientId: patient.id, content: text, twilioSid: sid }).catch(() => null);
    const sent = await markSent(ports.store, claimed.value, {
      messageId: message?.id ?? null,
      twilioSid: sid,
      deliveryStatus: deliveryStatusFromTwilio(status) ?? 'queued',
      finalText: text,
      now: ports.now(),
    });
    log('sent', row, { ok: sent.ok, segments: Math.ceil(text.length / 153), threadSaved: !!message });
    return 'sent';
  } catch (error) {
    logger.error('Patient summary send step failed', error as Error, { callflowEvent: 'patient_summary.send_error', summaryId: row.id });
    return 'failed';
  }
}
