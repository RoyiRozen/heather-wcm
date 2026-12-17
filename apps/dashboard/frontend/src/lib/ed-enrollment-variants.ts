/**
 * The EDP tile's lanes and the per-lane details the gate requires.
 *
 * Pure so the variant list and the gate check are testable without rendering
 * the enrollment page. The server is the rule (create validation + the
 * assignment guard); this is the hint.
 */

export const ED_WOUND_CARE_PRESET_KEY = 'ed_wound_care';

export type EdProtocolVariant = { value: string; label: string; note: string };

/** The ED pilot lanes an RA can choose between on the EDP tile. */
export function buildEdProtocolVariants(
  edTransitionsEnabled: boolean,
  woundCareEnabled = false,
): EdProtocolVariant[] {
  const variants: EdProtocolVariant[] = [
    {
      value: 'ed_teachback_7day',
      label: 'Teach-Back + 7-Day Follow-Up',
      note: 'In-ED teach-back session now, then Day 1 text, Day 2 call, Day 7 wrap-up',
    },
    {
      value: 'ed_followup_7day',
      label: '7-Day Follow-Up only',
      note: 'Welcome text this evening, then Day 1 text, Day 2 call, Day 7 wrap-up',
    },
    {
      value: 'ed_teachback_only',
      label: 'Teach-Back only',
      note: 'In-ED teach-back session now, and nothing scheduled afterwards',
    },
  ];

  if (edTransitionsEnabled) {
    variants.push({
      value: 'ed_transitions_7day',
      label: 'ED Transitions (7-Day)',
      note: 'In-ED intro now, same-day check-in call this evening, then Day 1–7 follow-up with coverage-based routing',
    });
  }

  if (woundCareEnabled) {
    variants.push({
      value: ED_WOUND_CARE_PRESET_KEY,
      label: 'Wound care',
      note: 'For a leg or foot wound. Call tomorrow morning: medicines, new redness, swelling or pain, and fever. Then 48 to 72 hours or 7 days, depending on the answers.',
    });
  }

  return variants;
}

/**
 * Keys MUST match WOUND_TYPES in apps/api/src/lib/wound-care/wound-details.ts;
 * the server rejects anything else.
 */
export const WOUND_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'diabetic_foot_ulcer', label: 'Diabetic foot ulcer' },
  { value: 'venous_leg_ulcer', label: 'Venous leg ulcer' },
  { value: 'pressure_injury', label: 'Pressure injury, foot or heel' },
  { value: 'surgical_wound', label: 'Surgical wound, leg or foot' },
  { value: 'other', label: 'Other' },
];

export const WOUND_LOCATION_MAX_LENGTH = 120;

export type WoundDetailsForm = {
  woundType: string;
  /** null until the RA answers; required. */
  hasDiabetes: boolean | null;
  location: string;
};

export const INITIAL_WOUND_DETAILS: WoundDetailsForm = { woundType: '', hasDiabetes: null, location: '' };

export function isWoundCareVariant(presetKey: string | null | undefined): boolean {
  return presetKey === ED_WOUND_CARE_PRESET_KEY;
}

/**
 * The gate's check for the EDP tile: an error to show, or null to proceed.
 *
 * `callPlanInfers` is true when the call plan is on for this org: Heather infers
 * the discharge diagnosis from the papers: no manual pick and no review box on
 * the intake step, so nothing blocks enrolling.
 */
export function edGateError(
  presetKey: string,
  edDiagnosis: string,
  wound: WoundDetailsForm,
  callPlanInfers = false,
): string | null {
  if (isWoundCareVariant(presetKey)) {
    if (!wound.woundType) return 'Select the wound type to continue.';
    if (wound.hasDiabetes === null) return 'Say whether the patient has diabetes to continue.';
    return null;
  }
  // Heather reads the discharge diagnosis off the papers: nothing to pick or confirm.
  if (callPlanInfers) return null;
  // Call plan off: the ED diagnosis selects the clinical module that carries this
  // patient's red-flag tiers, expected course, and teach-back items. Without it
  // the call still runs, but generically, so it is required, not optional.
  if (!edDiagnosis) return 'Select the discharge diagnosis to continue.';
  return null;
}

/** `caseContext.wound` as the server validates it. */
export function buildWoundCaseContext(
  wound: WoundDetailsForm,
): { woundType: string; hasDiabetes: boolean; location?: string } | undefined {
  if (!wound.woundType || wound.hasDiabetes === null) return undefined;
  const location = wound.location.trim().slice(0, WOUND_LOCATION_MAX_LENGTH);
  return {
    woundType: wound.woundType,
    hasDiabetes: wound.hasDiabetes,
    ...(location ? { location } : {}),
  };
}

/** "Wound care · Venous leg ulcer · Diabetes: yes" for the review step. */
export function woundSummaryLabel(wound: WoundDetailsForm): string | null {
  const type = WOUND_TYPE_OPTIONS.find((o) => o.value === wound.woundType)?.label;
  if (!type) return null;
  const parts = ['Wound care', type];
  if (wound.hasDiabetes !== null) parts.push(`Diabetes: ${wound.hasDiabetes ? 'yes' : 'no'}`);
  return parts.join(' · ');
}
