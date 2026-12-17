/**
 * Opt-in skip for Twilio answering-machine detection on outbound patient calls.
 *
 * Default (both env vars unset) is today's behavior: async AMD stays on, and a
 * machine verdict can still move the call to voicemail. Two explicit opts-in
 * turn that off for test lines only:
 *
 * - `AMD_SKIP_NUMBERS`: comma-separated phone numbers. Whitespace and
 *   formatting are ignored; a bare US 10-digit number is read as +1.
 * - `AMD_SKIP_TEST_PATIENTS`: `1` / `true` / `yes` / `on`. When that is set,
 *   a patient already marked as test data also skips AMD. The mark is the one
 *   dev time-travel uses (`isResettableTestPatient`: `caseContext.testPatient`,
 *   `caseContext.trialPatient`, Clinical Studio `source`, or org slug `demo` /
 *   `clinical-studio`) plus the `demo_` trial key that `test-patient:reset`
 *   accepts. A phone-number match alone is not a mark — `isTrialPatient`'s
 *   legacy trial-phone branch is deliberately not reused, because
 *   `patients.phone` is not unique.
 */

import { normalizePatientPhoneNumber } from './phone';

export type AmdSkipReason = 'number_allowlist' | 'test_patient';

export type AmdSkipDecision =
  | { skip: false; reason: null }
  | { skip: true; reason: AmdSkipReason };

export interface AmdSkipPatient {
  caseContext?: string | null;
  /**
   * Organization slug when the caller already resolved it. `demo` and
   * `clinical-studio` are test orgs in `isResettableTestPatient`.
   */
  organizationSlug?: string | null;
}

export type AmdSkipEnv = {
  AMD_SKIP_NUMBERS?: string;
  AMD_SKIP_TEST_PATIENTS?: string;
  [key: string]: string | undefined;
};

/** Same org slugs as `TEST_ORG_SLUGS` in `apps/api/src/lib/test-patient.ts`. */
const AMD_SKIP_TEST_ORG_SLUGS: ReadonlySet<string> = new Set(['demo', 'clinical-studio']);

const TRUE_VALUES: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);

/** Clinical Studio marker. Kept in step with `CLINICAL_STUDIO_PATIENT_SOURCE`. */
const CLINICAL_STUDIO_SOURCE = 'clinical_studio';

export function amdSkipTestPatientsEnabled(env: AmdSkipEnv = process.env): boolean {
  const raw = env.AMD_SKIP_TEST_PATIENTS;
  if (!raw) return false;
  return TRUE_VALUES.has(raw.trim().toLowerCase());
}

/**
 * Last four dialed digits for logs. Never returns the rest of the number.
 * `none` when the value has no digits.
 */
export function phoneLast4(value: string | null | undefined): string {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return 'none';
  return digits.slice(-4);
}

export function amdSkippedLogData(
  decision: AmdSkipDecision,
  toNumber: string | null | undefined,
): { callflowEvent: 'voice.amd.skipped'; reason: AmdSkipReason; toLast4: string } | null {
  if (!decision.skip) return null;
  return {
    callflowEvent: 'voice.amd.skipped',
    reason: decision.reason,
    toLast4: phoneLast4(toNumber),
  };
}

/**
 * Comparable E.164 form, or null when the value cannot be a phone number.
 * Formatting (spaces, hyphens, dots, parentheses) is stripped first.
 */
export function canonicalAmdPhone(input: string | null | undefined): string | null {
  if (input == null) return null;
  const trimmed = String(input).trim();
  if (!trimmed) return null;
  const normalized = normalizePatientPhoneNumber(trimmed);
  if (normalized.ok) return normalized.e164;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

export function parseAmdSkipNumbers(raw: string | undefined): Set<string> {
  const numbers = new Set<string>();
  if (!raw) return numbers;
  for (const part of raw.split(',')) {
    const canonical = canonicalAmdPhone(part);
    if (canonical) numbers.add(canonical);
  }
  return numbers;
}

function readCaseContext(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * True when this patient is marked test data for the AMD skip.
 * Does not read the phone number.
 */
export function isAmdSkipTestPatient(patient: AmdSkipPatient | null | undefined): boolean {
  if (!patient) return false;
  if (patient.organizationSlug && AMD_SKIP_TEST_ORG_SLUGS.has(patient.organizationSlug)) {
    return true;
  }
  const ctx = readCaseContext(patient.caseContext);
  if (!ctx) return false;
  if (ctx.testPatient === true) return true;
  if (ctx.trialPatient === true) return true;
  if (typeof ctx.trialPatientKey === 'string' && ctx.trialPatientKey.startsWith('demo_')) {
    return true;
  }
  return ctx.source === CLINICAL_STUDIO_SOURCE;
}

export function shouldSkipAmd(input: {
  toNumber?: string | null;
  patient?: AmdSkipPatient | null;
  env?: AmdSkipEnv;
}): AmdSkipDecision {
  const env = input.env ?? process.env;
  const dialed = canonicalAmdPhone(input.toNumber);
  if (dialed && parseAmdSkipNumbers(env.AMD_SKIP_NUMBERS).has(dialed)) {
    return { skip: true, reason: 'number_allowlist' };
  }
  if (amdSkipTestPatientsEnabled(env) && isAmdSkipTestPatient(input.patient)) {
    return { skip: true, reason: 'test_patient' };
  }
  return { skip: false, reason: null };
}
