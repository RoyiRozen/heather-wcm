/**
 * Care-team edits from the patient profile (Nov 6, 2026).
 *
 * A clinician can correct the diagnosis and the follow-up on the profile. Those
 * values live in the case context under `careTeamEdits` and win over everything
 * read from the discharge papers, so what Heather says matches what the care
 * team set. Pure: no database, no clock.
 */

export interface CareTeamEdits {
  diagnosis?: string;
  followUp?: string;
  /** Return precautions, one sign per entry. */
  warningSigns?: string[];
}

/** Most return precautions kept. */
export const CARE_TEAM_EDIT_MAX_WARNING_SIGNS = 30;

/** Longest value kept; the profile field caps input at this length too. */
export const CARE_TEAM_EDIT_MAX_CHARS = 500;

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, CARE_TEAM_EDIT_MAX_CHARS) : undefined;
}

/** The care-team edits on a case context (object form), or an empty object. */
export function readCareTeamEdits(caseContext: Record<string, unknown> | null | undefined): CareTeamEdits {
  const raw = caseContext?.careTeamEdits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const edits = raw as Record<string, unknown>;
  const diagnosis = clean(edits.diagnosis);
  const followUp = clean(edits.followUp);
  const warningSigns = Array.isArray(edits.warningSigns)
    ? edits.warningSigns
        .map(clean)
        .filter((sign): sign is string => Boolean(sign))
        .slice(0, CARE_TEAM_EDIT_MAX_WARNING_SIGNS)
    : [];
  return {
    ...(diagnosis ? { diagnosis } : {}),
    ...(followUp ? { followUp } : {}),
    ...(warningSigns.length > 0 ? { warningSigns } : {}),
  };
}
