/**
 * CCM/RPM shadow-billing orchestration (Brock <> Royi call, Jul 1 2026).
 *
 * Glue in the same shape as `tcm-documentation.ts`: gather recorded facts for
 * a patient-month (repository) -> evaluate against the CCM/RPM catalog
 * (deterministic, packages/storage/src/lib/ccm-requirements.ts) -> build the
 * Epic-pasteable monthly note (deterministic) -> persist idempotently.
 *
 * No LLM anywhere in this path: a billing summary must render identically for
 * identical inputs.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import {
  buildMonthlyBillingNote,
  CCM_RPM_CATALOG_VERSION,
  evaluateBillingMonth,
  type BillingMonthEvaluation,
} from '../../../../packages/storage/src/lib/ccm-requirements';
import {
  formatBillingMonth,
  isValidBillingMonth,
  patientBillingRepository,
  type BillingMonthSources,
} from '../../../../packages/storage/src/repositories/patient-billing-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import type { Patient, PatientBillingMonth } from '../../../../packages/storage/src/schema';

const logger = createLogger('ccm-billing');

export interface BillingMonthResult {
  row: PatientBillingMonth;
  evaluation: BillingMonthEvaluation;
  note: string;
  sources: BillingMonthSources;
}

export function currentBillingMonth(now: Date = new Date()): string {
  return formatBillingMonth(now);
}

export function patientDisplayName(patient: Pick<Patient, 'firstName' | 'lastName'>): string {
  const name = [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim();
  return name || 'Not recorded';
}

/**
 * Evaluate one patient's calendar month and persist the result.
 * Idempotent: recomputes from source data and upserts on (patient_id, month).
 */
export async function generatePatientBillingMonth(
  patient: Patient,
  month: string
): Promise<BillingMonthResult> {
  if (!isValidBillingMonth(month)) {
    throw new Error(`Invalid billing month (expected YYYY-MM): ${month}`);
  }

  const { inputs, sources } = await patientBillingRepository.gatherMonthInputs(patient.id, month);
  const evaluation = evaluateBillingMonth(inputs);
  const generatedAt = new Date();

  const note = buildMonthlyBillingNote({
    patient: {
      name: patientDisplayName(patient),
      // Patient DOB is not a first-class column (demographics derive from
      // patientProfile/caseContext) — never fabricate; the note prints
      // "Not recorded".
      dateOfBirth: null,
      mrn: patient.mrn ?? null,
    },
    evaluation,
    sources: {
      callRecords: sources.callRecordIds.length,
      transcripts: sources.transcriptIds.length,
      weightLogs: sources.weightLogIds.length,
    },
    generatedAt,
  });

  const row = await patientBillingRepository.upsertMonth({
    patientId: patient.id,
    month,
    interactiveMinutes: inputs.interactiveMinutes.toFixed(1),
    interactiveContacts: inputs.interactiveContacts,
    smsTouches: inputs.smsTouches,
    weightReadingDays: inputs.weightReadingDays,
    evaluation,
    readyCptCodes: evaluation.readyCptCodes,
    estShadowDollars: evaluation.estShadowDollarsTotal.toFixed(2),
    note,
    sources,
    catalogVersion: CCM_RPM_CATALOG_VERSION,
    generatedAt,
  });

  logger.info('Generated CCM/RPM shadow billing month', {
    patientId: patient.id,
    month,
    interactiveMinutes: inputs.interactiveMinutes,
    readyCptCodes: evaluation.readyCptCodes,
    estShadowDollarsTotal: evaluation.estShadowDollarsTotal,
  });

  return { row, evaluation, note, sources };
}

export async function generatePatientBillingMonthById(
  patientId: string,
  month: string
): Promise<BillingMonthResult | null> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return null;
  return generatePatientBillingMonth(patient, month);
}

export function isPostCallBillingRefreshEnabled(): boolean {
  return process.env.ENABLE_POST_CALL_BILLING_REFRESH !== 'false';
}

/**
 * Refresh the patient's current billing month right after a conversation ends,
 * so `patient_billing_months` reflects the call without waiting for a
 * dashboard view to trigger the on-demand recompute. Same deterministic
 * idempotent upsert as the endpoint; never throws — a billing refresh must
 * never take down call teardown.
 */
export async function refreshCurrentBillingMonthForPatient(patientId: string): Promise<void> {
  if (!isPostCallBillingRefreshEnabled()) return;
  try {
    await generatePatientBillingMonthById(patientId, currentBillingMonth());
  } catch (error) {
    logger.error('Post-call billing month refresh failed', error as Error, { patientId });
  }
}
