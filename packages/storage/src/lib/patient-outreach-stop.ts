/**
 * Per-patient outreach stop: the read side (admin only, no flag; 0123).
 *
 * An admin pressed "Stop all outreach" for one patient. While that stop is
 * open, nothing automated may call or text the patient, a caregiver of theirs,
 * or a clinic on their behalf, and nothing new may be put on their schedule:
 *   - every automated call/SMS site asks `assertAutomatedContactAllowed`
 *     (outbound-dial-target.ts), which refuses with `patient_outreach_stopped`
 *   - every place a touchpoint or protocol is created for a patient calls
 *     `assertPatientOutreachSchedulable` and throws PatientOutreachStoppedError
 *
 * Same exemptions as the global hold (outreach-hold.ts): clinician escalation
 * pages, Heather's replies to a patient who texts in, and calls the patient
 * places themselves are not outreach and are never blocked here.
 *
 * The repository is imported lazily: this module sits under
 * outbound-dial-target.ts, which nearly every send site imports, so it must stay
 * a light leaf (same reason as that file).
 */

import { createLogger } from '../../../common/src/logger';

const logger = createLogger('patient-outreach-stop');

export const PATIENT_OUTREACH_STOPPED = 'patient_outreach_stopped' as const;
export const PATIENT_OUTREACH_STOPPED_CODE = 'PATIENT_OUTREACH_STOPPED' as const;

/** Thrown when something tries to schedule contact for a stopped patient. */
export class PatientOutreachStoppedError extends Error {
  readonly code = PATIENT_OUTREACH_STOPPED_CODE;

  constructor(readonly patientId: string) {
    super('Outreach for this patient was stopped by an admin. An admin must allow outreach again first.');
    this.name = 'PatientOutreachStoppedError';
  }
}

export function isPatientOutreachStoppedError(error: unknown): error is PatientOutreachStoppedError {
  return (
    error instanceof PatientOutreachStoppedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === PATIENT_OUTREACH_STOPPED_CODE)
  );
}

/**
 * True while an admin stop is open for this patient. No patient id = not
 * stopped. A read error fails open, like isOutreachOnHold: everything already
 * scheduled was cancelled when the stop was pressed, so a lookup failure can
 * only let through what was scheduled after it, and the next send re-checks.
 */
export async function isPatientOutreachStopped(patientId: string | null | undefined): Promise<boolean> {
  if (!patientId) return false;
  try {
    const { patientOutreachStopRepository } = await import('../repositories/patient-outreach-stop-repository');
    return await patientOutreachStopRepository.isOpen(patientId);
  } catch (error) {
    logger.error('Failed to read patient outreach stop; assuming not stopped', {
      patientId,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/** Throws PatientOutreachStoppedError when outreach is stopped for this patient. */
export async function assertPatientOutreachSchedulable(patientId: string | null | undefined): Promise<void> {
  if (patientId && (await isPatientOutreachStopped(patientId))) {
    throw new PatientOutreachStoppedError(patientId);
  }
}
