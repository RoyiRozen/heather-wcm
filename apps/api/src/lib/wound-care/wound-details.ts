/**
 * The enrollment form's "Wound details" (`caseContext.wound`), read tolerantly.
 *
 * `patients.case_context` is a JSON string written by two different writers
 * (see ed-discharge-context.ts); the wound block is written only by the
 * enrollment page when the RA picks the "Wound care" variant. Nothing here is
 * inferred: an unknown wound type reads as undefined.
 */
import type { WoundType } from '../wound-pathway-types';

export const WOUND_TYPES: readonly WoundType[] = [
  'diabetic_foot_ulcer',
  'venous_leg_ulcer',
  'pressure_injury',
  'surgical_wound',
  'other',
];

export const WOUND_TYPE_LABELS: Record<WoundType, string> = {
  diabetic_foot_ulcer: 'Diabetic foot ulcer',
  venous_leg_ulcer: 'Venous leg ulcer',
  pressure_injury: 'Pressure injury, foot or heel',
  surgical_wound: 'Surgical wound, leg or foot',
  other: 'Other',
};

export function isWoundType(value: unknown): value is WoundType {
  return typeof value === 'string' && (WOUND_TYPES as readonly string[]).includes(value);
}

export interface WoundDetails {
  woundType?: WoundType;
  hasDiabetes?: boolean;
  location?: string;
}

/** caseContext may be a JSON string or an already-parsed object. */
export function parseCaseContextObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function parseWoundDetails(caseContext: unknown): WoundDetails | null {
  const wound = parseCaseContextObject(caseContext).wound;
  if (!wound || typeof wound !== 'object' || Array.isArray(wound)) return null;
  const w = wound as Record<string, unknown>;
  const location = typeof w.location === 'string' && w.location.trim() ? w.location.trim() : undefined;
  return {
    ...(isWoundType(w.woundType) ? { woundType: w.woundType } : {}),
    ...(typeof w.hasDiabetes === 'boolean' ? { hasDiabetes: w.hasDiabetes } : {}),
    ...(location ? { location } : {}),
  };
}

export const WOUND_LOCATION_MAX_LENGTH = 120;

export type WoundDetailsInputResult =
  | { ok: true; wound: WoundDetails | null }
  | { ok: false; field: string; error: string };

/**
 * Strict check of `caseContext.wound` on patient create (the enrollment page's
 * "Wound details"). Absent is fine (null); present must be the exact shape.
 * A wound block never travels with an ED study diagnosis: the diagnosis
 * would select its own module, and the assignment guard refuses the pair.
 */
export function validateWoundDetailsInput(caseContext: unknown, edDiagnosis: unknown): WoundDetailsInputResult {
  const raw = parseCaseContextObject(caseContext).wound;
  if (raw === undefined || raw === null) return { ok: true, wound: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, field: 'caseContext.wound', error: 'caseContext.wound must be an object' };
  }
  const w = raw as Record<string, unknown>;
  if (!isWoundType(w.woundType)) {
    return {
      ok: false,
      field: 'caseContext.wound.woundType',
      error: `caseContext.wound.woundType must be one of: ${WOUND_TYPES.join(', ')}`,
    };
  }
  if (typeof w.hasDiabetes !== 'boolean') {
    return { ok: false, field: 'caseContext.wound.hasDiabetes', error: 'caseContext.wound.hasDiabetes must be true or false' };
  }
  if (w.location !== undefined && w.location !== null) {
    if (typeof w.location !== 'string' || w.location.length > WOUND_LOCATION_MAX_LENGTH) {
      return {
        ok: false,
        field: 'caseContext.wound.location',
        error: `caseContext.wound.location must be text of at most ${WOUND_LOCATION_MAX_LENGTH} characters`,
      };
    }
  }
  if (typeof edDiagnosis === 'string' && edDiagnosis.trim()) {
    return {
      ok: false,
      field: 'edDiagnosis',
      error: "Wound care doesn't use an ED study diagnosis. Clear the diagnosis and try again.",
    };
  }
  return { ok: true, wound: parseWoundDetails({ wound: w }) };
}
