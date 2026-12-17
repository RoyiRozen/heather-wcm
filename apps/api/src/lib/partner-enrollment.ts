/**
 * Partner enrollment intake helpers (pure — no DB, unit-testable).
 *
 * The partner feed (e.g. IntusCare population-health risk flags) speaks in
 * risk-stratification terms; Heather's patient row speaks riskScore
 * red/yellow/green. This module owns that mapping plus per-record validation
 * so the route stays thin and the rules stay testable.
 */

export interface PartnerEnrollmentRecord {
  /** Partner's own identifier, echoed back in results + webhook. */
  externalId?: string;
  firstName?: string;
  lastName?: string;
  phone: string;
  email?: string;
  language?: string; // 'en' | 'es'
  mrn?: string;
  /**
   * Partner risk flag → riskScore. Accepts the partner vocabulary
   * (high/rising/watch) or MedComm's native red/yellow/green.
   */
  riskFlag?: string;
  primaryDiagnosis?: string;
  conditionRoute?: string; // 'hf' | 'general'
  baselineWeightLbs?: number | string;
  caseContext?: Record<string, unknown>;
  /**
   * TCPA consent attestation — REQUIRED. The partner/PACE program attests the
   * member (or authorized representative) consented to automated voice+SMS.
   * Recorded in the consents audit table; no outbound contact without it.
   */
  consent?: {
    tcpaVoiceSms: boolean;
    grantedAt?: string;
    source?: string;
  };
}

export type RiskScore = 'red' | 'yellow' | 'green';

const RISK_FLAG_MAP: Record<string, RiskScore> = {
  // Partner vocabulary
  high: 'red',
  critical: 'red',
  rising: 'yellow',
  moderate: 'yellow',
  watch: 'green',
  low: 'green',
  stable: 'green',
  // Native vocabulary (pass-through)
  red: 'red',
  yellow: 'yellow',
  green: 'green',
};

/** Map a partner risk flag to riskScore; null when absent/unrecognized. */
export function mapRiskFlag(riskFlag?: string): RiskScore | null {
  if (!riskFlag) return null;
  return RISK_FLAG_MAP[riskFlag.trim().toLowerCase()] ?? null;
}

export interface EnrollmentValidation {
  ok: boolean;
  errors: string[];
}

/** Validate one enrollment record. Phone format is checked by the route via
 * normalizePatientPhoneNumber (single source of truth for phone rules). */
export function validateEnrollmentRecord(record: PartnerEnrollmentRecord): EnrollmentValidation {
  const errors: string[] = [];

  if (!record.phone || !String(record.phone).trim()) {
    errors.push('phone is required');
  }
  if (!record.consent?.tcpaVoiceSms) {
    errors.push('consent.tcpaVoiceSms attestation is required for enrollment');
  }
  if (record.riskFlag && !mapRiskFlag(record.riskFlag)) {
    errors.push(
      `unrecognized riskFlag '${record.riskFlag}' (accepted: high|rising|watch|red|yellow|green)`
    );
  }
  if (record.language && !['en', 'es'].includes(record.language)) {
    errors.push(`unsupported language '${record.language}' (accepted: en|es)`);
  }
  if (record.conditionRoute && !['hf', 'general'].includes(record.conditionRoute)) {
    errors.push(`unsupported conditionRoute '${record.conditionRoute}' (accepted: hf|general)`);
  }

  return { ok: errors.length === 0, errors };
}

export type EnrollmentResultStatus = 'created' | 'duplicate' | 'error';

export interface EnrollmentResult {
  externalId?: string;
  phone: string;
  status: EnrollmentResultStatus;
  patientId?: string;
  errors?: string[];
}
