/**
 * WCM ED study participant marker at enrollment (ED pilot WS-C, PLAN 6.3.4).
 *
 * The enrollment page shows one checkbox, "WCM ED study participant", on an ED
 * study enrollment (not wound care) while the server's ED_STUDY_ASSESSMENT
 * switch is on. It is checked by default for a WCM ED user (department 'ed';
 * the department exists only in the WCM org). When checked, the patient's
 * caseContext carries `study: { protocol: 'wcm-ed-heather-2026', participant: true }`
 * through the existing create path; the in-ED session reads it. Unchecked, or
 * off the ED study lane, the caseContext is unchanged. Pure.
 *
 * Mirrors `CaseContextStudy` in apps/api/src/lib/study-assessment/types.ts (the
 * frontend cannot import server files).
 */

export const STUDY_PROTOCOL_ID = 'wcm-ed-heather-2026' as const;

export interface CaseContextStudy {
  protocol: typeof STUDY_PROTOCOL_ID;
  participant: true;
}

export const STUDY_CHECKBOX_LABEL = 'WCM ED study participant';
export const STUDY_CHECKBOX_HINT =
  'Heather asks the study questions before and after the teaching on the in-ED session. English only.';

/** Checked by default for a WCM ED user (department 'ed'); unchecked otherwise. */
export function studyParticipantDefault(department: string | null | undefined): boolean {
  return department === 'ed';
}

/** Whether the checkbox applies: the switch is on and this is an ED study enrollment (not wound care). */
export function studyCheckboxApplies(input: { enabled: boolean; isEdEnrollment: boolean; isWoundCareEnrollment: boolean }): boolean {
  return input.enabled && input.isEdEnrollment && !input.isWoundCareEnrollment;
}

/**
 * The caseContext to send: the marker added only when the checkbox applies and
 * is checked; otherwise the same object back (key for key).
 */
export function withStudyMarker<T extends Record<string, unknown>>(
  caseContext: T,
  input: { applies: boolean; checked: boolean }
): T | (T & { study: CaseContextStudy }) {
  if (!input.applies || !input.checked) return caseContext;
  return { ...caseContext, study: { protocol: STUDY_PROTOCOL_ID, participant: true } };
}
