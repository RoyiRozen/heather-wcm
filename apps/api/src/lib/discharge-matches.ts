/**
 * Duplicate-patient matches for a parsed discharge summary, kept inside the
 * caller's organizations (PLAN section 3.13). Owner: Agent C.
 *
 * One copy of the name-splitting code that POST /api/patients/discharge-preview
 * and POST /api/patient-discharge-summary used to duplicate. `orgIds` is
 * `scopeOrgIds(req)`: undefined = unscoped (today's behavior), an array keeps
 * the candidates inside those orgs ([] matches nothing).
 */
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import {
  matchDischargeSummaryToPatients,
  type DischargePatientMatch,
  type DischargeSummaryParsed,
} from './discharge-parser';

export async function findScopedDischargeMatches(
  parsed: Pick<DischargeSummaryParsed, 'patientName' | 'mrn'>,
  orgIds: string[] | undefined
): Promise<DischargePatientMatch[]> {
  const candidateName = parsed.patientName?.includes(',')
    ? parsed.patientName.split(',').reverse().join(' ').trim()
    : parsed.patientName?.trim();
  const nameParts = (candidateName || '').split(/\s+/).filter(Boolean);
  const firstName = nameParts[0];
  const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : undefined;

  const candidates = await patientRepository.findPotentialDischargeMatches({
    mrn: parsed.mrn,
    firstName,
    lastName,
    limit: 20,
    ...(Array.isArray(orgIds) ? { organizationIds: orgIds } : {}),
  });

  return matchDischargeSummaryToPatients(parsed as DischargeSummaryParsed, candidates);
}
