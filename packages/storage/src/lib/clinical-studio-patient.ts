/**
 * Clinical Studio test-patient marker.
 *
 * A studio patient is a normal `patients` row in the `clinical-studio` org,
 * created by "Call me as this patient"; what marks it is
 * `caseContext.source === 'clinical_studio'`. It lives here (not in apps/api)
 * so the scheduler package can read it without an app dependency: automated
 * outreach decisions (cadence tier autopilot, …) must never materialise real
 * dials against a studio row — its phone is a Twilio reserved placeholder and
 * the reviewer is reached only through the explicit per-call override.
 */

import type { Patient } from '../schema';
import { parseCaseContext } from './consumer-patient';

export const CLINICAL_STUDIO_PATIENT_SOURCE = 'clinical_studio';

export function isClinicalStudioPatient(
  patient: Pick<Patient, 'caseContext'> | null | undefined
): boolean {
  if (!patient) return false;
  const ctx = parseCaseContext(patient.caseContext);
  return ctx?.source === CLINICAL_STUDIO_PATIENT_SOURCE;
}
