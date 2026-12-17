/**
 * Which patients the tester controls may reset (ED session fix P0-7).
 *
 * "Start over", "Run teach-back again" and — for anyone who is not an admin or
 * developer — every data-changing `/api/dev/time-travel` route are allowed only
 * on a patient that is positively marked as test data. A live CTP heart-failure
 * patient must never be fast-forwarded, re-dialed or reset from the tester bar.
 *
 * True only when one of these holds:
 *   - `caseContext.testPatient === true` (set by the ED session cohort script
 *     and on every start-over copy);
 *   - `caseContext.trialPatient === true` (demo / trial seeds,
 *     packages/storage/src/trial-patient.ts);
 *   - `caseContext.source === 'clinical_studio'` (a Clinical Studio patient,
 *     packages/storage/src/lib/clinical-studio-patient.ts);
 *   - the patient's organization slug is `demo` or `clinical-studio`.
 *
 * Deliberately NOT reused: `isTrialPatient`, whose legacy branch treats any
 * patient with the old demo phone number as a trial patient. A phone match is
 * not a test marker, and patients.phone is not unique.
 */

import type { Patient } from '../../../../packages/storage/src/schema';
import { parseCaseContext } from '../../../../packages/storage/src/lib/consumer-patient';
import { isClinicalStudioPatient } from '../../../../packages/storage/src/lib/clinical-studio-patient';

/** Orgs that hold only test data. */
export const TEST_ORG_SLUGS: ReadonlySet<string> = new Set(['demo', 'clinical-studio']);

export function isResettableTestPatient(
  patient: Pick<Patient, 'caseContext'> | null | undefined,
  orgSlug: string | null | undefined
): boolean {
  if (!patient) return false;
  if (orgSlug && TEST_ORG_SLUGS.has(orgSlug)) return true;
  const ctx = parseCaseContext(patient.caseContext);
  if (ctx?.testPatient === true) return true;
  if (ctx?.trialPatient === true) return true;
  return isClinicalStudioPatient(patient);
}
