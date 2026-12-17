/**
 * Extracts agent-usable context from an HF patient profile and medications table.
 * Designed to be called once at session start and cached — no repeated DB hits.
 */

import type { HfPatientProfile, Patient } from '../../../../packages/storage/src/db';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { isTrialPatient } from '../../../../packages/storage/src/trial-patient';

export interface HfProfileContextData {
  age?: number;
  gender?: string;
  medications: string[];
  clinicalSummary: string;
  socialDeterminants: string;
  dischargeInstructions?: string;
  briefNarrative?: string;
  fullProfileText: string;
}

/**
 * Fetch HF profile for a patient. Returns null if none exists.
 * Single indexed PK lookup — sub-millisecond on Postgres.
 */
export async function fetchHfProfile(patientId: string): Promise<HfPatientProfile | null> {
  const profile = await hfPatientProfileRepository.findByPatientId(patientId);
  return profile ?? null;
}

/**
 * Fetch active medications from the medications table for a patient.
 * Returns formatted medication strings. Indexed query on patient_id.
 */
export async function fetchPatientMedications(patientId: string): Promise<string[]> {
  const meds = await medicationRepository.findByPatientId(patientId, true);
  return meds.map(m => {
    let entry = m.medicationName;
    if (m.dosage) entry += ` ${m.dosage}`;
    if (m.frequency) entry += ` (${m.frequency})`;
    return entry;
  });
}

/**
 * Active medications with dosage/frequency/class detail, for per-class GDMT
 * adherence probing (doc 11 PR-3). Same indexed query as above.
 */
export async function fetchPatientMedicationsDetailed(patientId: string): Promise<
  Array<{
    name: string;
    dosage?: string | null;
    frequency?: string | null;
    medicationClass?: string | null;
    dischargeDirective?: string | null;
    indication?: string | null;
    indicationSource?: string | null;
  }>
> {
  const meds = await medicationRepository.findByPatientId(patientId, true);
  return meds.map((m) => ({
    name: m.medicationName,
    dosage: m.dosage,
    frequency: m.frequency,
    medicationClass: m.medicationClass,
    // 0073: what the discharge document said to do with this drug. null means
    // unknown, which must never be presented to the patient as "new".
    dischargeDirective: m.dischargeDirective,
    // 0086: the stated WHY, for the med walk's "started you on X for Y" line.
    indication: m.indication,
    indicationSource: m.indicationSource,
  }));
}

export function formatDetailedMedications(
  meds: Array<{ name: string; dosage?: string | null; frequency?: string | null }>
): string[] {
  return meds.map((med) => {
    let entry = med.name;
    if (med.dosage) entry += ` ${med.dosage}`;
    if (med.frequency) entry += ` (${med.frequency})`;
    return entry;
  });
}

/**
 * Merge medications from all sources, deduplicating by lowercase name prefix.
 * Priority: medications table > caseContext > HF profile diuretics.
 */
export function mergeMedications(
  medicationsTableMeds: string[],
  caseContextMeds: string[],
  hfProfileMeds: string[]
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const list of [medicationsTableMeds, caseContextMeds, hfProfileMeds]) {
    for (const med of list) {
      const key = med.toLowerCase().split(/\s/)[0];
      if (!seen.has(key)) {
        seen.add(key);
        result.push(med);
      }
    }
  }
  return result;
}

/**
 * Merge medications for a patient. Demo/trial patients use only the medications table
 * (canonical four-drug seed) — not case_context or HF profile diuretic fields.
 */
export function mergePatientMedications(
  patient: Pick<Patient, 'phone' | 'caseContext'> | null | undefined,
  medicationsTableMeds: string[],
  caseContextMeds: string[],
  hfProfileMeds: string[]
): string[] {
  if (patient && isTrialPatient(patient)) {
    return medicationsTableMeds;
  }
  return mergeMedications(medicationsTableMeds, caseContextMeds, hfProfileMeds);
}

/**
 * Extract structured context from an HF profile for agent consumption.
 */
/** US customary cup. Fluid restrictions are prescribed in ml but spoken in cups. */
export const ML_PER_CUP = 240;

/**
 * Render a millilitre fluid target as cups for patient-facing speech.
 *
 * Rounds to the nearest half cup: a restriction is a target, not a dose, and
 * "8 and a half cups" is actionable in a way that "8.33 cups" is not.
 */
export function formatMlAsCups(ml: number): string {
  if (!Number.isFinite(ml) || ml <= 0) return '0 cups';
  const cups = Math.round((ml / ML_PER_CUP) * 2) / 2;
  if (cups === 1) return '1 cup';
  return `${cups % 1 === 0 ? cups : cups.toFixed(1)} cups`;
}

export function extractHfProfileContext(
  profile: HfPatientProfile,
  options?: { caseContext?: string | null }
): HfProfileContextData {
  const medications: string[] = [];
  if (profile.diureticMedication) {
    let entry = profile.diureticMedication;
    if (profile.diureticDose) entry += ` ${profile.diureticDose}`;
    if (profile.diureticFrequency) entry += ` (${profile.diureticFrequency})`;
    medications.push(entry);
  }
  if (profile.additionalDiuretic && profile.additionalDiuretic.toLowerCase() !== 'none') {
    medications.push(profile.additionalDiuretic);
  }
  if (profile.mraUse && !['none', 'no', 'n/a'].includes(profile.mraUse.toLowerCase())) {
    medications.push(`MRA: ${profile.mraUse}`);
  }

  const clinicalParts: string[] = [];
  if (profile.hfType && profile.hfType !== 'unknown') clinicalParts.push(`HF type: ${profile.hfType}`);
  if (profile.nyhaClass && profile.nyhaClass !== 'unknown') clinicalParts.push(`NYHA Class: ${profile.nyhaClass}`);
  if (profile.lvefPercent) clinicalParts.push(`LVEF: ${profile.lvefPercent}%`);
  if (profile.comorbidities) clinicalParts.push(`Comorbidities: ${profile.comorbidities}`);
  if (profile.symptomBurden) clinicalParts.push(`Symptom burden: ${profile.symptomBurden}`);
  if (profile.depressionSeverity && profile.depressionSeverity !== 'unknown')
    clinicalParts.push(`Depression severity: ${profile.depressionSeverity}`);
  if (profile.cognitiveStatus) clinicalParts.push(`Cognitive status: ${profile.cognitiveStatus}`);
  if (profile.adlStatus) clinicalParts.push(`ADL status: ${profile.adlStatus}`);
  if (profile.medicationAdherence && profile.medicationAdherence !== 'unknown')
    clinicalParts.push(`Medication adherence: ${profile.medicationAdherence}`);
  if (profile.mainAdherenceBarrier) clinicalParts.push(`Main adherence barrier: ${profile.mainAdherenceBarrier}`);
  // Personal restrictions (0072). Rendered in CUPS because that is the unit
  // patients measure in and the unit the prompt requires; the milliliter figure
  // rides along so the care-team-facing text stays precise. Once this line is
  // present the existing "Target honesty" rule can finally state a real number.
  if (profile.fluidTargetMl != null)
    clinicalParts.push(
      `Fluid target: about ${formatMlAsCups(profile.fluidTargetMl)} per day (${profile.fluidTargetMl} ml — say CUPS to the patient, never milliliters)`
    );
  // 0075: an explicit "no restriction" is clinical information, not a data gap.
  // Without this Heather falls back to "I don't have your specific target" for a
  // patient whose physician deliberately did not restrict them.
  // 4.3: the goal the PATIENT stated on a call, filling the gap when the chart
  // has no target. Unconfirmed — Heather uses it honestly ("you mentioned
  // about 8 cups a day"), and a pending item asks the team to confirm it.
  else if (options?.caseContext) {
    try {
      const context = JSON.parse(options.caseContext) as {
        patientReportedFluidTargetMl?: unknown;
      };
      const reported = context.patientReportedFluidTargetMl;
      if (
        !profile.fluidRestrictionWaived &&
        typeof reported === 'number' &&
        Number.isFinite(reported) &&
        reported > 0
      ) {
        clinicalParts.push(
          `Fluid target (PATIENT-REPORTED, unconfirmed): about ${formatMlAsCups(reported)} per day (${reported} ml). The patient stated this on a call; the chart has no limit on file. Use it honestly ("you mentioned about ${formatMlAsCups(reported)} a day") — never present it as a prescribed limit. The care team will confirm it.`
        );
      }
    } catch {
      // malformed caseContext — skip
    }
  }
  if (profile.fluidTargetMl == null && profile.fluidRestrictionWaived)
    clinicalParts.push(
      'Fluid target: NO fluid restriction prescribed for this patient (reviewed and deliberately not restricted — do not tell them you lack their target, and do not flag high intake as excessive)'
    );
  if (profile.sodiumTargetMg != null)
    clinicalParts.push(`Sodium target: ${profile.sodiumTargetMg} mg per day`);
  if (profile.fluidAdherence && profile.fluidAdherence !== 'unknown')
    clinicalParts.push(`Fluid adherence: ${profile.fluidAdherence}`);
  if (profile.dietAdherence && profile.dietAdherence !== 'unknown')
    clinicalParts.push(`Diet adherence: ${profile.dietAdherence}`);
  if (profile.dietBarrier) clinicalParts.push(`Diet barrier: ${profile.dietBarrier}`);
  if (profile.weightMonitoringFrequency) clinicalParts.push(`Weight monitoring: ${profile.weightMonitoringFrequency}`);
  if (profile.weightMonitoringBarrier) clinicalParts.push(`Weight monitoring barrier: ${profile.weightMonitoringBarrier}`);
  if (profile.numberHospitalizations2yr != null)
    clinicalParts.push(`Hospitalizations (2yr): ${profile.numberHospitalizations2yr}`);
  if (profile.numberEdVisits2yr != null)
    clinicalParts.push(`ED visits (2yr): ${profile.numberEdVisits2yr}`);
  if (profile.stageOfChange) clinicalParts.push(`Stage of change: ${profile.stageOfChange}`);

  const socialParts: string[] = [];
  if (profile.livingSituation) socialParts.push(`Living situation: ${profile.livingSituation}`);
  if (profile.primaryCaregiver) socialParts.push(`Primary caregiver: ${profile.primaryCaregiver}`);
  if (profile.socialSupport) socialParts.push(`Social support: ${profile.socialSupport}`);
  if (profile.housingType) socialParts.push(`Housing: ${profile.housingType}`);
  if (profile.housingStability) socialParts.push(`Housing stability: ${profile.housingStability}`);
  if (profile.transportationAccess) socialParts.push(`Transportation: ${profile.transportationAccess}`);
  if (profile.foodSecurity) socialParts.push(`Food security: ${profile.foodSecurity}`);
  if (profile.financialStrain && profile.financialStrain !== 'unknown')
    socialParts.push(`Financial strain: ${profile.financialStrain}`);
  if (profile.healthLiteracy) socialParts.push(`Health literacy: ${profile.healthLiteracy}`);
  if (profile.incomeLevel) socialParts.push(`Income level: ${profile.incomeLevel}`);
  if (profile.insurance) socialParts.push(`Insurance: ${profile.insurance}`);
  if (profile.educationLevel) socialParts.push(`Education: ${profile.educationLevel}`);
  if (profile.preferredContact) socialParts.push(`Preferred contact: ${profile.preferredContact}`);
  if (profile.uclaLonelinessScore != null)
    socialParts.push(`UCLA Loneliness Score: ${profile.uclaLonelinessScore}`);

  const fullParts: string[] = [];
  if (profile.age) fullParts.push(`Age: ${profile.age}`);
  if (profile.gender) fullParts.push(`Gender: ${profile.gender}`);
  if (profile.race) fullParts.push(`Race: ${profile.race}`);
  if (profile.ethnicity) fullParts.push(`Ethnicity: ${profile.ethnicity}`);
  if (profile.primaryLanguage) fullParts.push(`Primary language: ${profile.primaryLanguage}`);
  if (profile.borough) fullParts.push(`Borough: ${profile.borough}`);
  if (profile.neighborhood) fullParts.push(`Neighborhood: ${profile.neighborhood}`);
  if (clinicalParts.length > 0) fullParts.push('--- Clinical ---', ...clinicalParts);
  if (medications.length > 0) fullParts.push('--- Medications ---', ...medications.map(m => `• ${m}`));
  if (socialParts.length > 0) fullParts.push('--- Social Determinants ---', ...socialParts);
  if (profile.briefNarrative) fullParts.push('--- Narrative ---', profile.briefNarrative);
  if (profile.dischargeInstructions) fullParts.push('--- Discharge Instructions ---', profile.dischargeInstructions);

  return {
    age: profile.age ?? undefined,
    gender: profile.gender ?? undefined,
    medications,
    clinicalSummary: clinicalParts.join('\n') || 'No clinical summary available.',
    socialDeterminants: socialParts.join('\n') || 'No social determinants data.',
    dischargeInstructions: profile.dischargeInstructions ?? undefined,
    briefNarrative: profile.briefNarrative ?? undefined,
    fullProfileText: fullParts.join('\n'),
  };
}
