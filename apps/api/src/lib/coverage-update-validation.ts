/**
 * Body validation for PATCH /api/patients/:id/coverage (FEATURE_ED_TRANSITIONS).
 *
 * Pure and dependency-free so it is testable without an HTTP harness, and so
 * the route stays a thin shell around it. The route is the ONLY caller.
 *
 * Two deliberate rules:
 *  - `eligibilityStatus` is REQUIRED. A care-team coverage observation with no
 *    eligibility verdict says nothing routing can use; silently recording
 *    "unknown" would look like a confirmation on the dashboard.
 *  - `payerClass` is OPTIONAL, because a care manager may confirm eligibility
 *    without changing the payer class of record. When it IS given, it also
 *    updates `patients.payer` — which is why an invalid value must be rejected
 *    rather than dropped.
 */

export const COVERAGE_ELIGIBILITY_STATUSES = [
  'active',
  'inactive',
  'unavailable',
  'unknown',
] as const;
export type CoverageEligibilityStatusInput = (typeof COVERAGE_ELIGIBILITY_STATUSES)[number];

export const COVERAGE_PAYER_CLASSES = [
  'commercial',
  'medicare',
  'medicaid',
  'uninsured',
  'unsure',
] as const;
export type CoveragePayerClassInput = (typeof COVERAGE_PAYER_CLASSES)[number];

export interface CoverageUpdateInput {
  eligibilityStatus: CoverageEligibilityStatusInput;
  payerClass?: CoveragePayerClassInput;
  planLabel?: string;
  detail?: string;
}

export type CoverageUpdateValidation =
  | { ok: true; value: CoverageUpdateInput }
  | { ok: false; error: string; field: string };

function readOptionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Validate the PATCH body. Never throws; unknown extra keys are ignored. */
export function validateCoverageUpdate(body: unknown): CoverageUpdateValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'A JSON object body is required', field: 'body' };
  }
  const raw = body as Record<string, unknown>;

  const eligibilityStatus = raw.eligibilityStatus;
  if (
    typeof eligibilityStatus !== 'string' ||
    !(COVERAGE_ELIGIBILITY_STATUSES as readonly string[]).includes(eligibilityStatus)
  ) {
    return {
      ok: false,
      error: `eligibilityStatus must be one of: ${COVERAGE_ELIGIBILITY_STATUSES.join(', ')}`,
      field: 'eligibilityStatus',
    };
  }

  const value: CoverageUpdateInput = {
    eligibilityStatus: eligibilityStatus as CoverageEligibilityStatusInput,
  };

  if (raw.payerClass !== undefined && raw.payerClass !== null && raw.payerClass !== '') {
    if (
      typeof raw.payerClass !== 'string' ||
      !(COVERAGE_PAYER_CLASSES as readonly string[]).includes(raw.payerClass)
    ) {
      return {
        ok: false,
        error: `payerClass must be one of: ${COVERAGE_PAYER_CLASSES.join(', ')}`,
        field: 'payerClass',
      };
    }
    value.payerClass = raw.payerClass as CoveragePayerClassInput;
  }

  const planLabel = readOptionalText(raw.planLabel, 120);
  if (planLabel) value.planLabel = planLabel;
  const detail = readOptionalText(raw.detail, 500);
  if (detail) value.detail = detail;

  return { ok: true, value };
}

/**
 * The `patients.payer` value for a confirmed payer class. `patients.payer` is
 * the pilot's own vocabulary (see PILOT_PAYERS), which capitalizes the two
 * government payers; 'unsure' is not a payer of record, so it never writes.
 */
export function payerOfRecordFor(payerClass: CoveragePayerClassInput): string | null {
  switch (payerClass) {
    case 'medicare':
      return 'Medicare';
    case 'medicaid':
      return 'Medicaid';
    case 'commercial':
      return 'commercial';
    case 'uninsured':
      return 'uninsured';
    default:
      return null;
  }
}
