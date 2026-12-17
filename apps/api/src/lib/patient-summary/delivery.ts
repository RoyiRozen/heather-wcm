/**
 * Patient summary: Twilio's delivery callback (/webhooks/twilio/sms-status)
 * → the summary row that carries the message SID. Forward-only, through the
 * one writer. Flag first (off = no I/O). Most SIDs are not summaries: that is
 * a quiet NOT_FOUND. Never throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isPatientSummaryEnabled } from '../../../../../packages/triage/src/patient-summary/settings';
import { deliveryStatusFromTwilio, recordDelivery } from '../../../../../packages/triage/src/patient-summary/state';
import type { PatientSummaryStore } from '../../../../../packages/triage/src/patient-summary/store';

const logger = createLogger('patient-summary');
const SID_RE = /^(SM|MM)[0-9a-f]{32}$/i;

export async function recordPatientSummaryDelivery(
  sid: unknown,
  status: unknown,
  deps: { store?: PatientSummaryStore; now?: Date } = {}
): Promise<boolean> {
  if (!isPatientSummaryEnabled()) return false;
  if (typeof sid !== 'string' || !SID_RE.test(sid)) return false;
  const to = deliveryStatusFromTwilio(typeof status === 'string' ? status : null);
  if (!to) return false;
  try {
    const store =
      deps.store ??
      ((await import('../../../../../packages/storage/src/repositories/patient-summary-repository')).patientSummaryRepository as unknown as PatientSummaryStore);
    const result = await recordDelivery(store, sid, to, deps.now ?? new Date());
    if (result.ok) {
      logger.info('Patient summary delivery', { callflowEvent: 'patient_summary.delivery', summaryId: result.value.id, status: to });
    }
    return result.ok;
  } catch {
    return false;
  }
}
