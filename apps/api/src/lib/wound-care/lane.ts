/**
 * Is this conversation on the ED wound care lane? (FEATURE_WOUND_CARE_PROTOCOL)
 *
 * Flag FIRST: with the flag off this returns false without any lookup, so an
 * HF or ED call pays nothing. Then the storage-level preset check.
 */
import { isFeatureEnabled } from '../feature-flags';
import { isWoundCareLanePatient } from '../../../../../packages/storage/src/lib/wound-care-lane';

export async function isWoundCareConversation(patientId: string | null | undefined): Promise<boolean> {
  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) return false;
  if (!patientId) return false;
  return isWoundCareLanePatient(patientId);
}
