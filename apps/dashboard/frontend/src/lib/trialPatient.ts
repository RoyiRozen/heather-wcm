import type { Patient } from '../api';

/** Must match packages/storage/src/trial-patient.ts */
export const TRIAL_PATIENT_PHONE = '+12125550199';
// Demo patients are named by care-journey stage (first name = stage word).
export const TRIAL_PATIENT_FIRST_NAME = 'Stabilization';
export const TRIAL_PATIENT_LAST_NAME = 'Rozen';

/** Queue-anchor demo — must match packages/storage/src/trial-patient.ts */
export const SHELDON_MILLER_PHONE = '+19995550312';
export const SHELDON_MILLER_FIRST_NAME = 'Decompensation';
export const SHELDON_MILLER_LAST_NAME = 'Miller';

function parseTrialCaseContext(
  caseContext: Pick<Patient, 'caseContext'>['caseContext']
): Record<string, unknown> {
  if (!caseContext) return {};
  if (typeof caseContext === 'object') return caseContext;
  try {
    const parsed = JSON.parse(caseContext);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function isTrialPatient(patient: Pick<Patient, 'phone' | 'caseContext'> | null | undefined): boolean {
  if (!patient) return false;
  const ctx = parseTrialCaseContext(patient.caseContext);
  if (ctx.trialPatient === true) return true;
  if (typeof ctx.trialPatientKey === 'string' && ctx.trialPatientKey.startsWith('demo_')) return true;

  // Legacy John Smith seed before trialPatient flag was persisted
  const normalized = (patient.phone || '').replace(/[\s\-\.\(\)]/g, '');
  return normalized === TRIAL_PATIENT_PHONE.replace(/[\s\-\.\(\)]/g, '');
}

export function demoPatientDisplayName(
  patient: Pick<Patient, 'firstName' | 'lastName'> | null | undefined
): string {
  if (!patient) return 'this demo patient';
  const name = [patient.firstName, patient.lastName].filter(Boolean).join(' ');
  return name || 'this demo patient';
}
