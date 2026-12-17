/**
 * Resolves the patient view `shouldSkipAmd` needs.
 *
 * The org slug is loaded only when `AMD_SKIP_TEST_PATIENTS` is on. With the
 * opt-in off this returns the case context already on the row and does not
 * touch the database, so production dials are unchanged.
 */

import {
  amdSkipTestPatientsEnabled,
  shouldSkipAmd,
  type AmdSkipDecision,
  type AmdSkipPatient,
} from '../../../common/src/amd-skip';
import { organizationRepository } from '../repositories/organization-repository';

export async function amdSkipPatientFor(
  patient: { caseContext?: string | null; organizationId?: string | null } | null | undefined,
): Promise<AmdSkipPatient | null> {
  if (!patient) return null;
  const view: AmdSkipPatient = { caseContext: patient.caseContext ?? null };
  if (!amdSkipTestPatientsEnabled() || !patient.organizationId) return view;
  try {
    const org = await organizationRepository.getById(patient.organizationId);
    view.organizationSlug = org?.slug ?? null;
  } catch {
    // A failed org read must not skip AMD. Case-context marks still apply.
  }
  return view;
}

export async function shouldSkipAmdForPatient(
  toNumber: string | null | undefined,
  patient: { caseContext?: string | null; organizationId?: string | null } | null | undefined,
): Promise<AmdSkipDecision> {
  const byNumber = shouldSkipAmd({ toNumber, patient: null });
  if (byNumber.skip || !amdSkipTestPatientsEnabled()) return byNumber;
  return shouldSkipAmd({
    toNumber,
    patient: await amdSkipPatientFor(patient),
  });
}
