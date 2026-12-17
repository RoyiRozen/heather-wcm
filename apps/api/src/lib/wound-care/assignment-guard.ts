/**
 * Who may be put on the ED wound care preset (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * Enforced in POST /api/protocols/patients/:patientId/assign, the one path
 * every assignment goes through (the enrollment page calls it too). A filtered
 * radio on the enrollment page is a hint; this is the rule.
 *
 * Refusals, in order:
 *   1. flag off, or the patient's org has no wound care content (unlisted, or
 *      listed with unsigned content outside the demo org)
 *   2. not English (every pathway row has `es: null`)
 *   3. no wound type on the chart (`caseContext.wound.woundType`)
 *   4. an ED study diagnosis is set (it would select its own module and let
 *      the ED adaptive cadence schedule extra touchpoints)
 */
import { isFeatureEnabled } from '../feature-flags';
import { loadWoundCareForOrg } from './sites';
import { isWoundCarePresetKey } from '../../../../../packages/storage/src/lib/wound-care-lane';
import { parseWoundDetails } from './wound-details';

export const WOUND_CARE_REFUSALS = {
  notEnabled: "Wound care isn't turned on for this site yet.",
  englishOnly: 'Wound care is English only for now.',
  noWoundType: 'Pick the wound type first.',
  hasEdDiagnosis: "Wound care doesn't use an ED study diagnosis. Clear the diagnosis and try again.",
} as const;

export interface WoundCareGuardPatient {
  language?: string | null;
  caseContext?: unknown;
  edDiagnosis?: string | null;
}

export type WoundCareGuardResult = { ok: true } | { ok: false; status: 422; error: string };

/**
 * Null when the preset is not the wound care preset (nothing to check).
 * `orgSlug` is resolved by the caller so this stays synchronous and testable.
 */
export function checkWoundCareAssignment(
  presetKey: string | null | undefined,
  patient: WoundCareGuardPatient,
  orgSlug: string | null
): WoundCareGuardResult | null {
  if (!isWoundCarePresetKey(presetKey)) return null;
  const refuse = (error: string): WoundCareGuardResult => ({ ok: false, status: 422, error });

  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL') || !loadWoundCareForOrg(orgSlug)) {
    return refuse(WOUND_CARE_REFUSALS.notEnabled);
  }
  const language = (patient.language ?? 'en').trim().toLowerCase();
  if (language !== 'en' && !language.startsWith('en-')) return refuse(WOUND_CARE_REFUSALS.englishOnly);
  if (!parseWoundDetails(patient.caseContext)?.woundType) return refuse(WOUND_CARE_REFUSALS.noWoundType);
  if (patient.edDiagnosis && patient.edDiagnosis.trim()) return refuse(WOUND_CARE_REFUSALS.hasEdDiagnosis);
  return { ok: true };
}
