/**
 * Trial / demo patient helpers.
 * Demo patients are useful for exercising the product without inventing clinical
 * history. A patient's first real weight is their baseline.
 */

import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  db,
  type Patient,
  patients,
  weightLogs,
  messages,
  transcripts,
  escalations,
  clinicalConcerns,
  clinicalConcernObservations,
  escalationEvents,
  medications,
  medicationChanges,
  pendingItems,
  appointments,
  scheduledAppointments,
  aiInteractions,
  callRecords,
  callRecordings,
  phoneNumberChanges,
  streamingSessions,
  motivationProfiles,
  patientCampaigns,
  interactionChecklists,
  patientProtocols,
  scheduledProtocolTouchpoints,
  messageFeedback,
} from './db';
import { createLogger } from '../../common/src/logger';
import { patientRepository } from './repositories/patient-repository';
import { weightLogRepository } from './repositories/weight-log-repository';
import { hfPatientProfileRepository } from './repositories/hf-patient-profile-repository';
import { medicationRepository } from './repositories/medication-repository';
import { escalationRepository } from './repositories/escalation-repository';
import type {
  HfPatientProfile,
  NewPendingItem,
} from './db';

const logger = createLogger('trial-patient');

/** Default demo line — a dialable US number; safe to change in the dashboard later. */
export const TRIAL_PATIENT_PHONE = '+12125550199';
// Demo patients are named by their care-journey stage so the stage is obvious at
// a glance (first name = stage word, last name kept). Canonical = Stabilization Rozen.
export const TRIAL_PATIENT_FIRST_NAME = 'Stabilization';
export const TRIAL_PATIENT_LAST_NAME = 'Rozen';

/** Queue-anchor patient refreshed on Clinician Dashboard load. */
export const SHELDON_MILLER_PHONE = '+19995550312';
export const SHELDON_MILLER_FIRST_NAME = 'Arthur';
export const SHELDON_MILLER_LAST_NAME = 'Miller';

/** User-facing diagnosis in caseContext / Clinical status (no demo markers). */
export const TRIAL_PATIENT_CLINICAL_DIAGNOSIS = 'Heart failure';

export const TRIAL_ANCHOR_ESCALATION_PROMPT_TYPE = 'dyspnea-worsening';
export const TRIAL_ANCHOR_ESCALATION_LEVEL = 'urgent' as const;
export const TRIAL_ANCHOR_ESCALATION_REASON = 'Worsening shortness of breath detected';
export const TRIAL_ANCHOR_ESCALATION_PATIENT_MESSAGE =
  'More short of breath than usual — winded walking to the kitchen.';

/** Demo medication list synced to the medications table on create/refresh. */
export type TrialPatientMedicationSeed = {
  medicationName: string;
  dosage?: string;
  frequency?: string;
  medicationClass?: string;
};

export const TRIAL_PATIENT_DEMO_MEDICATIONS: TrialPatientMedicationSeed[] = [
  {
    medicationName: 'Atorvastatin',
    dosage: '40 mg',
    frequency: 'Once daily at bedtime',
    medicationClass: 'Statin',
  },
  {
    medicationName: 'Metformin',
    dosage: '500 mg',
    frequency: 'Twice daily with meals',
    medicationClass: 'Diabetes',
  },
  {
    medicationName: 'Amlodipine',
    dosage: '5 mg',
    frequency: 'Once daily',
    medicationClass: 'Antihypertensive',
  },
  {
    medicationName: 'Aspirin',
    dosage: '81 mg',
    frequency: 'Once daily',
    medicationClass: 'Antiplatelet',
  },
];

/**
 * Hardcoded HF clinical/social background for the canonical demo patient (Royi Rozen).
 * Sourced from profile row P002 so the demo carries a full, realistic heart-failure
 * profile that flows into voice prompts and the Clinician Dashboard. This is the
 * "background information" injected into the demo patient's hf_patient_profiles row;
 * everything is reset to this on a memory reset.
 *
 * Enum values mirror the CSV importer's mapping helpers
 * (see scripts/import-hf-patients-from-csv.ts).
 */
export const TRIAL_PATIENT_HF_PROFILE: Omit<
  HfPatientProfile,
  'patientId' | 'createdAt' | 'updatedAt'
> = {
  profileId: 'P002',
  age: 83,
  gender: 'Male',
  race: 'Hispanic/Latino',
  ethnicity: 'Mexican',
  primaryLanguage: 'English',
  borough: 'Brooklyn',
  neighborhood: 'Canarsie',
  housingType: 'Assisted living',
  livingSituation: 'Lives alone',
  primaryCaregiver: 'Self',
  hfType: 'hfrEF',
  nyhaClass: 'III',
  lvefPercent: '15',
  comorbidities: 'T2DM, Prior MI, Dementia, Depression',
  educationLevel: 'HS graduate or GED',
  insurance: 'Medicare + Medicaid',
  incomeLevel: 'Below poverty',
  financialStrain: 'moderate',
  sviLevel: 'Moderate',
  sdiLevel: 'Moderate',
  foodSecurity: 'At risk',
  housingStability: 'Stable',
  transportationAccess: 'Adequate',
  socialSupport: 'None',
  healthLiteracy: 'Adequate',
  diureticMedication: null,
  diureticDose: null,
  diureticFrequency: null,
  additionalDiuretic: 'No',
  mraUse: 'No',
  numberHospitalizations2yr: 2,
  numberEdVisits2yr: 5,
  stageOfChange: 'Contemplation',
  preferredContact: 'Call-self',
  medicationAdherence: 'sometimes_compliant',
  mainAdherenceBarrier: 'Depression',
  weightMonitoringFrequency: 'Daily',
  weightMonitoringBarrier: 'None',
  fluidAdherence: 'sometimes_compliant',
  dietAdherence: 'sometimes_compliant',
  dietBarrier: 'Cost',
  // Standard HF restrictions (0072). Real values on the demo patient so the
  // "Target honesty" prompt rule has something to state — 2000 ml renders to
  // the patient as "about 8 cups a day", never as milliliters.
  fluidTargetMl: 2000,
  sodiumTargetMg: 2000,
  // This patient HAS a restriction, so the 0075 waiver flag is false.
  fluidRestrictionWaived: false,
  symptomBurden:
    'Cannot walk more than one room without resting; ankle edema 2+; sleeps in recliner some nights; daily fatigue',
  uclaLonelinessScore: 6,
  depressionSeverity: 'moderate',
  adlStatus:
    'Needs help with heavy IADLs (shopping, cleaning, cooking); dresses slowly; bathes with grab bars; manages finances with family help; uses pill organizer filled by family; occasional confusion with medication schedule',
  cognitiveStatus: 'Mild impairment',
  briefNarrative:
    'Arthur is an 83-year-old man living alone in a rent-stabilized apartment in Canarsie. He has chronic heart failure with mild exertional fatigue that is currently near baseline. His self-care is usually steady, though he sometimes misses parts of his medication routine when his mood is low or his day starts late. He wants to stay independent and is willing to keep tracking daily weights when the care team keeps the plan simple. He occasionally misses cardiology follow-up appointments because transportation takes planning, so reminders and ride planning help. He uses a pill organizer, and family members sometimes check in to help him stay on routine. Diet is constrained by cost, so practical low-sodium swaps are more useful than broad diet advice. He is in the contemplation stage: he knows the routines matter and is open to small, concrete next steps.',
  dischargeInstructions: null,
};

export type TrialPatientCaseContext = {
  trialPatient?: boolean;
  trialPatientKey?: string;
  trialCanonicalWeightLogId?: string;
  /** Keeps one open dyspnea escalation fresh for the Clinician Dashboard queue. */
  trialAnchorEscalation?: boolean;
  trialCanonicalEscalationId?: string;
  [key: string]: unknown;
};

export function parseTrialCaseContext(patient: Patient): TrialPatientCaseContext {
  if (!patient.caseContext) return {};
  try {
    return JSON.parse(patient.caseContext) as TrialPatientCaseContext;
  } catch {
    return {};
  }
}

export function normalizeTrialPhone(phone: string): string {
  return String(phone).replace(/[\s\-\.\(\)]/g, '');
}

export function isValidTrialPhone(phone: string): boolean {
  const clean = normalizeTrialPhone(phone);
  return /^\+?[0-9]{7,20}$/.test(clean);
}

export function isTrialPatient(patient: Pick<Patient, 'phone' | 'caseContext'>): boolean {
  const ctx = parseTrialCaseContext(patient as Patient);
  if (ctx.trialPatient === true) return true;
  if (typeof ctx.trialPatientKey === 'string' && ctx.trialPatientKey.startsWith('demo_')) return true;
  // Legacy: John Smith seed before trialPatient flag was always set on update
  const normalized = normalizeTrialPhone(patient.phone);
  return normalized === normalizeTrialPhone(TRIAL_PATIENT_PHONE);
}

function slugifyTrialKey(firstName: string, lastName: string, phone: string): string {
  const namePart = `${firstName}_${lastName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  const phonePart = normalizeTrialPhone(phone).replace(/\D/g, '').slice(-4);
  return `demo_${namePart || 'patient'}_${phonePart}`;
}

export function normalizeTrialClinicalLabels(
  ctx: TrialPatientCaseContext
): TrialPatientCaseContext {
  const diagnosisRaw = typeof ctx.diagnosis === 'string' ? ctx.diagnosis : '';
  const diagnosis =
    diagnosisRaw.replace(/\s*\(demo\)\s*/gi, '').trim() || TRIAL_PATIENT_CLINICAL_DIAGNOSIS;
  return { ...ctx, diagnosis };
}

function buildTrialCaseContext(firstName: string, lastName: string, phone: string): TrialPatientCaseContext {
  return normalizeTrialClinicalLabels({
    trialPatient: true,
    trialPatientKey: slugifyTrialKey(firstName, lastName, phone),
    diagnosis: TRIAL_PATIENT_CLINICAL_DIAGNOSIS,
    socialContext: 'Structured heart failure follow-up with home monitoring',
  });
}

function mergeTrialCaseContextForUpdate(
  existing: TrialPatientCaseContext,
  firstName: string,
  lastName: string,
  phone: string
): TrialPatientCaseContext {
  const base = buildTrialCaseContext(firstName, lastName, phone);
  return normalizeTrialClinicalLabels({
    ...base,
    ...existing,
    trialPatient: true,
    trialPatientKey: base.trialPatientKey,
    diagnosis: TRIAL_PATIENT_CLINICAL_DIAGNOSIS,
  });
}

function isSheldonMillerName(patient: Pick<Patient, 'firstName' | 'lastName'>): boolean {
  return (
    patient.firstName?.trim().toLowerCase() === SHELDON_MILLER_FIRST_NAME.toLowerCase() &&
    patient.lastName?.trim().toLowerCase() === SHELDON_MILLER_LAST_NAME.toLowerCase()
  );
}

function isSheldonMillerAnchorCandidate(patient: Patient): boolean {
  if (!isTrialPatient(patient)) return false;
  const ctx = parseTrialCaseContext(patient);
  return ctx.trialAnchorEscalation === true || isSheldonMillerName(patient);
}

/**
 * The single queue-anchor demo patient (identity is patient id + trialAnchorEscalation,
 * not a fixed phone — phone may be edited in the dashboard).
 */
export async function findSheldonMillerAnchorPatient(): Promise<Patient | undefined> {
  const all = await patientRepository.findAll();
  const candidates = all.filter(isSheldonMillerAnchorCandidate);
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const withAnchor = candidates.filter((p) => parseTrialCaseContext(p).trialAnchorEscalation === true);
  const pool = withAnchor.length > 0 ? withAnchor : candidates;
  const named = pool.filter(isSheldonMillerName);
  return named[0] ?? pool.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
}

/**
 * Keep one Sheldon / queue-anchor demo row. Removes extra copies (e.g. from an old
 * bootstrap that looked up a stale default phone). Does not reset phone to the seed value.
 */
export async function consolidateDuplicateSheldonMillerPatients(): Promise<Patient | undefined> {
  const all = await patientRepository.findAll();
  const sheldonCandidates = all.filter(isSheldonMillerAnchorCandidate);

  if (sheldonCandidates.length === 0) return undefined;

  let canonical =
    sheldonCandidates.find((p) => parseTrialCaseContext(p).trialAnchorEscalation === true) ??
    sheldonCandidates.filter(isSheldonMillerName)[0] ??
    sheldonCandidates.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];

  for (const dupe of sheldonCandidates) {
    if (dupe.id === canonical.id) continue;
    logger.warn('Removing duplicate Sheldon Miller demo patient', {
      removedId: dupe.id,
      keptId: canonical.id,
    });
    await patientRepository.delete(dupe.id);
  }

  canonical = (await patientRepository.findById(canonical.id))!;

  let ctx = parseTrialCaseContext(canonical);
  ctx.trialAnchorEscalation = true;
  ctx = normalizeTrialClinicalLabels(ctx);
  await persistTrialCaseContext(canonical.id, ctx);

  return canonical;
}

async function persistTrialCaseContext(
  patientId: string,
  ctx: TrialPatientCaseContext
): Promise<void> {
  await patientRepository.updateCaseContext(patientId, JSON.stringify(ctx));
}

/**
 * Remove the retired synthetic weight seed without touching real patient-entered
 * weights. New demo patients begin with no prior weight, so their first reported
 * reading establishes the baseline naturally.
 */
export async function syncTrialPatientWeight(patient: Patient): Promise<void> {
  if (!isTrialPatient(patient)) return;

  let ctx = parseTrialCaseContext(patient);
  ctx.trialPatient = true;
  if (!ctx.trialPatientKey) {
    ctx.trialPatientKey = slugifyTrialKey(
      patient.firstName || 'demo',
      patient.lastName || 'patient',
      patient.phone
    );
  }

  const retiredSyntheticWeightLogId = ctx.trialCanonicalWeightLogId;
  const hasRetiredSyntheticWeight = !!retiredSyntheticWeightLogId;
  if (retiredSyntheticWeightLogId) {
    await weightLogRepository.delete(retiredSyntheticWeightLogId);
    logger.info('Removed retired trial synthetic weight', {
      patientId: patient.id,
      weightLogId: retiredSyntheticWeightLogId,
    });
    ctx.trialCanonicalWeightLogId = undefined;
  }

  if (hasRetiredSyntheticWeight && patient.baselineWeightLbs != null) {
    await db
      .update(patients)
      .set({ baselineWeightLbs: null, updatedAt: new Date() })
      .where(eq(patients.id, patient.id));
  }

  await persistTrialCaseContext(patient.id, ctx);
}

/**
 * Ensure the demo patient carries the hardcoded HF clinical/social background.
 * Idempotent: upserts the canonical P002-derived profile onto the patient's
 * hf_patient_profiles row so voice prompts and the Clinician Dashboard always
 * see a full heart-failure profile. Called on demo create/refresh and after a
 * keep-weight memory reset.
 */
export async function syncTrialPatientHfProfile(patient: Patient): Promise<void> {
  if (!isTrialPatient(patient)) return;
  try {
    await hfPatientProfileRepository.upsertForPatient(
      patient.id,
      TRIAL_PATIENT_HF_PROFILE
    );
    logger.info('Synced trial patient HF profile', { patientId: patient.id });
  } catch (error) {
    logger.error('Failed to sync trial patient HF profile', { patientId: patient.id, error });
  }
}

/**
 * True when the patient was enrolled from a discharge summary, so caseContext
 * carries their real medication list (reconciled into rows by
 * apps/api/src/lib/discharge-medication-sync).
 */
export function hasEnrolmentMedications(patient: Patient): boolean {
  const meds = (parseTrialCaseContext(patient) as { medications?: unknown }).medications;
  return Array.isArray(meds) && meds.some((m) => typeof m === 'string' && m.trim().length > 0);
}

/**
 * Replace medications only for generic ad-hoc demo patients. Seeded roster
 * patients carry scenario-specific medication lists and must never be replaced
 * with the generic list during a call or dashboard refresh.
 *
 * The same applies to anyone enrolled from a discharge summary. This function
 * DELETES every medication row for the patient before reseeding, and it runs on
 * dashboard load and at call placement — so a patient enrolled on furosemide had
 * their real regimen silently replaced by the generic demo list within minutes,
 * and the dashboard showed drugs they were never prescribed while the diuretic
 * that matters for heart failure vanished from both the chart and call context.
 */
export async function syncTrialPatientMedications(patient: Patient): Promise<void> {
  if (!isTrialPatient(patient)) return;
  if (parseTrialCaseContext(patient).demoRoster) return;
  if (hasEnrolmentMedications(patient)) return;

  // Idempotency: when the roster already equals the active seed, skip the
  // advisory-locked delete+reseed entirely — a single read instead of a write
  // transaction + dedupe. Any read error falls through to the authoritative reseed.
  try {
    const sig = (m: {
      medicationName?: unknown;
      dosage?: unknown;
      frequency?: unknown;
      medicationClass?: unknown;
    }): string =>
      [m.medicationName, m.dosage, m.frequency, m.medicationClass]
        .map((x) => String(x ?? '').trim().toLowerCase())
        .join('|');
    const existing = await medicationRepository.findByPatientId(patient.id, false);
    const current = existing.map(sig).sort();
    const desired = TRIAL_PATIENT_DEMO_MEDICATIONS.map(sig).sort();
    const alreadySeeded =
      existing.every((m) => m.isActive) &&
      current.length === desired.length &&
      current.every((s, i) => s === desired[i]);
    if (alreadySeeded) return;
  } catch {
    // fall through to the reseed
  }

  try {
    await db.transaction(async (tx) => {
      // Serialize concurrent demo med syncs (bootstrap + refresh can overlap).
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${patient.id}::text))`);
      await tx.delete(medications).where(eq(medications.patientId, patient.id));
      for (const med of TRIAL_PATIENT_DEMO_MEDICATIONS) {
        await tx.insert(medications).values({
          patientId: patient.id,
          medicationName: med.medicationName,
          dosage: med.dosage,
          frequency: med.frequency,
          medicationClass: med.medicationClass,
          isActive: true,
        });
      }
    });
    await medicationRepository.dedupeByNameForPatient(patient.id);

    logger.info('Synced trial patient medications', {
      patientId: patient.id,
      medicationCount: TRIAL_PATIENT_DEMO_MEDICATIONS.length,
    });
  } catch (error) {
    logger.error('Failed to sync trial patient medications', { patientId: patient.id, error });
  }
}

async function publicTableExists(tableName: string): Promise<boolean> {
  const result = await db.execute<{ exists: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ${tableName}
    ) AS "exists"
  `);
  return Boolean(result.rows[0]?.exists);
}

/**
 * Clear demo interaction history for a trial patient.
 */
export async function clearTrialPatientHistoryBeyondWeight(patient: Patient): Promise<{
  cleared: boolean;
  keptWeightLogId?: string;
}> {
  if (!isTrialPatient(patient)) {
    return { cleared: false };
  }

  await syncTrialPatientWeight(patient);

  const refreshed = await patientRepository.findById(patient.id);
  if (!refreshed) {
    throw new Error(`Patient not found: ${patient.id}`);
  }

  const ctx = parseTrialCaseContext(refreshed);
  const keepWeightLogId = ctx.trialCanonicalWeightLogId;
  const patientId = patient.id;
  const hasMessageFeedbackTable = await publicTableExists('message_feedback');
  const hasCallRecordingsTable = await publicTableExists('call_recordings');

  await db.transaction(async (tx) => {
    const protocols = await tx
      .select({ id: patientProtocols.id })
      .from(patientProtocols)
      .where(eq(patientProtocols.patientId, patientId));
    const protocolIds = protocols.map((p) => p.id);

    if (protocolIds.length > 0) {
      await tx
        .delete(scheduledProtocolTouchpoints)
        .where(inArray(scheduledProtocolTouchpoints.patientProtocolId, protocolIds));
      await tx.delete(patientProtocols).where(eq(patientProtocols.patientId, patientId));
    }

    await tx.delete(escalationEvents).where(eq(escalationEvents.patientId, patientId));
    await tx
      .delete(clinicalConcernObservations)
      .where(eq(clinicalConcernObservations.patientId, patientId));
    // Demo refresh: clear call-generated escalations (e.g. weight). Anchor dyspnea is restored after tx.
    await tx.delete(escalations).where(eq(escalations.patientId, patientId));
    await tx.delete(clinicalConcerns).where(eq(clinicalConcerns.patientId, patientId));
    await tx.delete(interactionChecklists).where(eq(interactionChecklists.patientId, patientId));
    await tx.delete(aiInteractions).where(eq(aiInteractions.patientId, patientId));
    if (hasCallRecordingsTable) {
      await tx.delete(callRecordings).where(eq(callRecordings.patientId, patientId));
    }
    await tx.delete(callRecords).where(eq(callRecords.patientId, patientId));
    await tx.delete(streamingSessions).where(eq(streamingSessions.patientId, patientId));
    await tx.delete(scheduledAppointments).where(eq(scheduledAppointments.patientId, patientId));

    const patientTranscriptRows = await tx
      .select({ id: transcripts.id })
      .from(transcripts)
      .where(eq(transcripts.patientId, patientId));
    const transcriptIds = patientTranscriptRows.map((row) => row.id);
    if (hasMessageFeedbackTable && transcriptIds.length > 0) {
      await tx
        .delete(messageFeedback)
        .where(inArray(messageFeedback.transcriptId, transcriptIds));
    }

    await tx.delete(messages).where(eq(messages.patientId, patientId));
    await tx.delete(transcripts).where(eq(transcripts.patientId, patientId));
    await tx.delete(phoneNumberChanges).where(eq(phoneNumberChanges.patientId, patientId));
    await tx.delete(medicationChanges).where(eq(medicationChanges.patientId, patientId));
    await tx.delete(medications).where(eq(medications.patientId, patientId));
    await tx.delete(pendingItems).where(eq(pendingItems.patientId, patientId));
    await tx.delete(appointments).where(eq(appointments.patientId, patientId));
    await tx.delete(motivationProfiles).where(eq(motivationProfiles.patientId, patientId));
    await tx.delete(patientCampaigns).where(eq(patientCampaigns.patientId, patientId));

    if (keepWeightLogId) {
      await tx
        .delete(weightLogs)
        .where(and(eq(weightLogs.patientId, patientId), ne(weightLogs.id, keepWeightLogId)));
    } else {
      await tx.delete(weightLogs).where(eq(weightLogs.patientId, patientId));
    }

  });

  await syncTrialPatientWeight(refreshed);

  // Re-assert the hardcoded HF background; the reset keeps only the weight, so
  // restore the full clinical/social profile for the freshly-cleared demo patient.
  await syncTrialPatientHfProfile(refreshed);
  await syncTrialPatientMedications(refreshed);

  // The reset wipes pending_items, so restore the care-journey
  // stage (open action items and stage fields) so the
  // freshly-cleared demo patient still picks up mid-journey on the next call.
  await syncTrialPatientStage(refreshed);

  let clearedPatient = (await patientRepository.findById(patient.id))!;
  const ctxAfterClear = parseTrialCaseContext(clearedPatient);
  const preserveAnchor = ctxAfterClear.trialAnchorEscalation === true;
  if (ctxAfterClear.trialCanonicalEscalationId) {
    ctxAfterClear.trialCanonicalEscalationId = undefined;
    await persistTrialCaseContext(patient.id, ctxAfterClear);
    clearedPatient = (await patientRepository.findById(patient.id))!;
  }

  if (preserveAnchor) {
    await syncTrialPatientAnchorEscalation(clearedPatient);
    clearedPatient = (await patientRepository.findById(patient.id))!;
  }

  logger.info('Cleared trial patient interaction history', {
    patientId: patient.id,
    keptWeightLogId: keepWeightLogId,
  });

  return { cleared: true, keptWeightLogId: keepWeightLogId };
}

export async function refreshTrialPatientIfNeeded(patient: Patient | undefined): Promise<void> {
  if (!patient || !isTrialPatient(patient)) return;
  const ctx = normalizeTrialClinicalLabels(parseTrialCaseContext(patient));
  const prior = parseTrialCaseContext(patient);
  if (ctx.diagnosis !== prior.diagnosis) {
    await persistTrialCaseContext(patient.id, ctx);
    patient = (await patientRepository.findById(patient.id)) ?? patient;
  }
  await syncTrialPatientWeight(patient);
  await syncTrialPatientMedications(patient);
}

/**
 * Upsert the canonical unreviewed dyspnea escalation and set createdAt to now so the
 * patient stays in the dashboard queue's 6-hour "fresh alert" tier.
 */
export async function syncTrialPatientAnchorEscalation(patient: Patient): Promise<void> {
  if (!isTrialPatient(patient)) return;

  let ctx = parseTrialCaseContext(patient);
  if (!ctx.trialAnchorEscalation) return;

  const now = new Date();
  ctx.trialPatient = true;

  let canonical =
    ctx.trialCanonicalEscalationId != null
      ? await escalationRepository.findById(ctx.trialCanonicalEscalationId)
      : undefined;

  if (!canonical) {
    const patientEscalations = await escalationRepository.findByPatientId(patient.id);
    canonical = patientEscalations.find(
      (e) =>
        e.promptType === TRIAL_ANCHOR_ESCALATION_PROMPT_TYPE &&
        e.status !== 'resolved'
    );
  }

  if (canonical) {
    await db
      .update(escalations)
      .set({
        createdAt: now,
        status: 'unreviewed',
        level: TRIAL_ANCHOR_ESCALATION_LEVEL,
        promptType: TRIAL_ANCHOR_ESCALATION_PROMPT_TYPE,
        reason: TRIAL_ANCHOR_ESCALATION_REASON,
        patientMessage: TRIAL_ANCHOR_ESCALATION_PATIENT_MESSAGE,
      })
      .where(eq(escalations.id, canonical.id));
    ctx.trialCanonicalEscalationId = canonical.id;
  } else {
    const created = await escalationRepository.create({
      patientId: patient.id,
      promptType: TRIAL_ANCHOR_ESCALATION_PROMPT_TYPE,
      level: TRIAL_ANCHOR_ESCALATION_LEVEL,
      reason: TRIAL_ANCHOR_ESCALATION_REASON,
      patientMessage: TRIAL_ANCHOR_ESCALATION_PATIENT_MESSAGE,
      status: 'unreviewed',
      createdAt: now,
    });
    ctx.trialCanonicalEscalationId = created.id;
    logger.info('Created trial anchor escalation', {
      patientId: patient.id,
      escalationId: created.id,
    });
  }

  await db
    .delete(escalations)
    .where(
      and(
        eq(escalations.patientId, patient.id),
        ne(escalations.id, ctx.trialCanonicalEscalationId!)
      )
    );

  await persistTrialCaseContext(patient.id, ctx);
}

export async function ensureTrialPatientSheldonMiller(options?: {
  clearHistory?: boolean;
}): Promise<EnsureTrialPatientResult> {
  await consolidateDuplicateSheldonMillerPatients();
  const existing = await findSheldonMillerAnchorPatient();
  const result = await ensureDemoPatient({
    patientId: existing?.id,
    firstName: SHELDON_MILLER_FIRST_NAME,
    lastName: SHELDON_MILLER_LAST_NAME,
    phone: existing ? normalizeTrialPhone(existing.phone) : SHELDON_MILLER_PHONE,
    clearHistory: options?.clearHistory,
  });

  let patient = result.patient;
  patient = (await patientRepository.findById(patient.id))!;
  await db.update(patients).set({ riskScore: 'red' }).where(eq(patients.id, patient.id));
  patient = (await patientRepository.findById(patient.id))!;

  return { ...result, patient };
}

/**
 * The dashboard bootstrap re-seed is heavy (~10 serialized DB writes) but the
 * demo data almost never changes between loads. We throttle the full re-seed to
 * at most once per window and serve the cached patient on intervening loads, and
 * collapse concurrent calls (e.g. React StrictMode's double-invoke) onto one
 * shared promise. This keeps the dashboard read path off the write-heavy path.
 */
const SHELDON_RESEED_THROTTLE_MS = 60_000;
let sheldonReseedAt = 0;
let sheldonCachedPatient: Patient | undefined;
let sheldonReseedInFlight: Promise<Patient> | undefined;

async function reseedTrialPatientSheldon(): Promise<Patient> {
  let patient = await consolidateDuplicateSheldonMillerPatients();
  if (!patient) {
    patient = await findSheldonMillerAnchorPatient();
  }

  if (!patient) {
    const result = await ensureTrialPatientSheldonMiller();
    return result.patient;
  }

  if (!isTrialPatient(patient)) {
    throw new Error('Sheldon Miller phone is assigned to a non-demo patient.');
  }

  await syncTrialPatientWeight(patient);
  await syncTrialPatientHfProfile(patient);
  await syncTrialPatientMedications(patient);
  await syncTrialPatientStage(patient);

  patient = (await patientRepository.findById(patient.id))!;
  await db.update(patients).set({ riskScore: 'red' }).where(eq(patients.id, patient.id));
  return (await patientRepository.findById(patient.id))!;
}

/**
 * Ensure Arthur Miller exists and refresh his stable watch-list context (dashboard load).
 * Throttled: the full re-seed runs at most once per {@link SHELDON_RESEED_THROTTLE_MS};
 * within that window the cached patient is returned without touching the DB.
 */
export async function refreshTrialPatientSheldonForDashboard(): Promise<Patient> {
  const now = Date.now();
  if (sheldonCachedPatient && now - sheldonReseedAt < SHELDON_RESEED_THROTTLE_MS) {
    return sheldonCachedPatient;
  }
  // Collapse concurrent loads (StrictMode double-fire, parallel tabs) onto one re-seed.
  if (sheldonReseedInFlight) {
    return sheldonReseedInFlight;
  }

  sheldonReseedInFlight = reseedTrialPatientSheldon()
    .then((patient) => {
      sheldonCachedPatient = patient;
      sheldonReseedAt = Date.now();
      return patient;
    })
    .finally(() => {
      sheldonReseedInFlight = undefined;
    });

  return sheldonReseedInFlight;
}

export type EnsureTrialPatientResult = {
  patient: Patient;
  created: boolean;
  weightLoggedAt: Date | null;
  historyCleared: boolean;
};

export type EnsureDemoPatientParams = {
  firstName: string;
  lastName: string;
  phone: string;
  /** @deprecated Retained for request compatibility; demo refreshes never clear history. */
  clearHistory?: boolean;
  /** Refresh an existing demo patient by id (optional name/phone updates). */
  patientId?: string;
};

/**
 * Create or update a demo patient with custom name/phone and no synthetic weight history.
 */
export async function ensureDemoPatient(params: EnsureDemoPatientParams): Promise<EnsureTrialPatientResult> {
  const firstName = params.firstName.trim() || 'Demo';
  const lastName = params.lastName.trim() || 'Patient';
  const phone = normalizeTrialPhone(params.phone);

  if (!isValidTrialPhone(phone)) {
    throw new Error('Invalid phone number. Use digits with optional + prefix (e.g. +19995550301).');
  }

  let patient: Patient | undefined;
  let created = false;

  if (params.patientId) {
    patient = await patientRepository.findById(params.patientId);
    if (!patient) {
      throw new Error(`Patient not found: ${params.patientId}`);
    }
    if (!isTrialPatient(patient)) {
      throw new Error('Patient is not marked as a demo patient.');
    }
    const phoneTaken = await patientRepository.findByPhone(phone);
    if (phoneTaken && phoneTaken.id !== patient.id) {
      throw new Error('Another patient already uses this phone number.');
    }
    const mergedContext = mergeTrialCaseContextForUpdate(
      parseTrialCaseContext(patient),
      firstName,
      lastName,
      phone
    );
    await patientRepository.updatePatient(patient.id, {
      firstName,
      lastName,
      phone,
      caseContext: JSON.stringify(mergedContext),
    });
    patient = (await patientRepository.findById(patient.id))!;
  } else {
    const existing = await patientRepository.findByPhone(phone);
    if (existing) {
      patient = existing;
      const mergedContext = mergeTrialCaseContextForUpdate(
        parseTrialCaseContext(patient),
        firstName,
        lastName,
        phone
      );
      await patientRepository.updatePatient(patient.id, {
        firstName,
        lastName,
        phone,
        caseContext: JSON.stringify(mergedContext),
      });
      patient = (await patientRepository.findById(patient.id))!;
    } else {
      const caseContext = buildTrialCaseContext(firstName, lastName, phone);
      patient = await patientRepository.create({
        phone,
        language: 'en',
        firstName,
        lastName,
        diseasePhase: 'post-acute-followup',
        riskScore: 'green',
        onboardingStatus: 'calls_enabled',
        trustLevel: 75,
        caseContext: JSON.stringify(caseContext),
        consentedAt: new Date(),
      });
      created = true;
      logger.info('Created demo patient', { patientId: patient.id, phone });
    }
  }

  // Demo/test identities are stable patient records. A phone/name refresh must
  // never erase their conversations, memory, calls, or other patient-scoped
  // history. Keep accepting the legacy flag so old clients do not fail, but
  // deliberately ignore it.
  if (params.clearHistory) {
    logger.warn('Ignoring retired demo history-reset request', { patientId: patient.id });
  }
  await syncTrialPatientWeight(patient);
  patient = (await patientRepository.findById(patient.id))!;

  // Always (re)assert the hardcoded HF clinical/social background so the demo
  // patient carries a full heart-failure profile in voice prompts and the dashboard.
  await syncTrialPatientHfProfile(patient);
  await syncTrialPatientMedications(patient);

  // (Re)assert the demo patient's care-journey stage so a call picks up mid-journey
  // (care_stage column + stage fields on case_context + recent memory + open items).
  await syncTrialPatientStage(patient);
  patient = (await patientRepository.findById(patient.id))!;

  return { patient, created, weightLoggedAt: null, historyCleared: false };
}

export function isSheldonMillerTrialPatient(
  patient: Pick<Patient, 'phone' | 'firstName' | 'lastName' | 'caseContext'>
): boolean {
  if (!isTrialPatient(patient)) return false;
  const ctx = parseTrialCaseContext(patient as Patient);
  if (ctx.trialAnchorEscalation === true) return true;
  return (
    patient.firstName?.trim().toLowerCase() === SHELDON_MILLER_FIRST_NAME.toLowerCase() &&
    patient.lastName?.trim().toLowerCase() === SHELDON_MILLER_LAST_NAME.toLowerCase()
  );
}

/**
 * Create or update the default John Smith demo patient.
 */
export async function ensureTrialPatientJohnSmith(options?: {
  clearHistory?: boolean;
}): Promise<EnsureTrialPatientResult> {
  return ensureDemoPatient({
    firstName: TRIAL_PATIENT_FIRST_NAME,
    lastName: TRIAL_PATIENT_LAST_NAME,
    phone: TRIAL_PATIENT_PHONE,
    clearHistory: options?.clearHistory,
  });
}

// ===========================================================================
// Demo patient care-journey stages
// ---------------------------------------------------------------------------
// Each demo patient sits at a distinct, clinically-coherent point in their HF
// journey. The stage seed is written across the DB so a live call pulls it in
// as context (patients.care_stage column + structured stage fields on
// case_context + open pending_items) and the
// agent continues from the right point instead of restarting intake.
// ===========================================================================

/** Stable keys for the demo care-journey stages. */
export type TrialStageKey =
  | 'early_stabilization'
  | 'decompensation'
  | 'chronic_maintenance';

type StagePendingItemType =
  | 'follow_up_call'
  | 'appointment'
  | 'medication_refill'
  | 'lab'
  | 'reschedule'
  | 'call_pcp'
  | 'call_labs';

interface StagePendingItemSeed {
  itemType: StagePendingItemType;
  description: string;
  /** Due date relative to "now" in days (negative = overdue, 0 = today). */
  dueInDays: number;
  status?: 'pending' | 'overdue';
}

export interface TrialPatientStageSeed {
  careStage: 'early_stabilization' | 'decompensation' | 'chronic_maintenance';
  diseasePhase: 'post-acute-followup' | 'active-disease' | 'preventive-wellness';
  /** Human-readable stage label shown to the agent. */
  careStageLabel: string;
  /** How many days ago the prior check-in happened. */
  lastSessionDaysAgo: number;
  /** Plain-language summary of the last conversation (drives "where to pick up"). */
  lastSessionSummary: string;
  /** Direction of travel for symptoms over recent days/weeks. */
  symptomTrajectory: string;
  /** Open action items carried over from last contact (also seeded as pending_items). */
  openActions: string[];
  /** Questions the patient asked that the agent still owes an answer to. */
  openQuestions: string[];
  /** Things the agent should remember to do/raise on this call. */
  reminders: string[];
  pendingItems: StagePendingItemSeed[];
}

/**
 * The three demo stages. Content is intentionally name-agnostic so it reads
 * naturally for whichever demo patient maps to the stage (Heather already knows
 * the patient's name from the rest of the context).
 */
export const TRIAL_PATIENT_STAGE_SEEDS: Record<TrialStageKey, TrialPatientStageSeed> = {
  // Recently discharged, building the daily self-care routine. Stable so far.
  early_stabilization: {
    careStage: 'early_stabilization',
    diseasePhase: 'post-acute-followup',
    careStageLabel: 'Early stabilization — ~2 weeks post-discharge, building the daily self-care routine',
    lastSessionDaysAgo: 3,
    lastSessionSummary:
      'No prior weight was recorded, and the patient is starting a daily morning weight log. No new shortness of breath or swelling. They were unsure how much salt is in the canned soup they eat most days; Heather promised to follow up with low-sodium guidance. Patient also asked to be reminded to call cardiology to confirm the upcoming follow-up visit.',
    symptomTrajectory:
      'Stable for the past week: no dyspnea at rest, mild exertional fatigue unchanged, no ankle edema. The first daily weight will establish the baseline.',
    openActions: [
      'Confirm the cardiology follow-up appointment (NYP Brooklyn Methodist Cardiology).',
      'Pick up the potassium chloride refill at CVS (86th St).',
    ],
    openQuestions: [
      'How much sodium is in canned soup, and what are easy low-sodium swaps? (Heather promised to follow up.)',
    ],
    reminders: [
      'Remind the patient to bring their pill organizer and weight log to the cardiology visit.',
    ],
    pendingItems: [
      {
        itemType: 'follow_up_call',
        description: 'Confirm cardiology follow-up appointment (NYP Brooklyn Methodist Cardiology).',
        dueInDays: 2,
      },
      {
        itemType: 'medication_refill',
        description: 'Pick up potassium chloride 20 mEq refill at CVS (86th St).',
        dueInDays: 1,
      },
    ],
  },

  // Stable watch-list patient pinned for the Clinician Dashboard queue.
  decompensation: {
    careStage: 'decompensation',
    diseasePhase: 'post-acute-followup',
    careStageLabel: 'Stable watch-list — recent mild weight fluctuation, routine follow-up planned',
    lastSessionDaysAgo: 1,
    lastSessionSummary:
      'Patient reported feeling about the same overall. Weight was up about 1 lb from baseline after a salty meal but is being tracked with daily morning weights. No emergency symptoms were reported. Heather reinforced medication consistency and routine follow-up with the care team.',
    symptomTrajectory:
      'Stable over the last week: mild exertional fatigue at baseline, no new swelling, no dyspnea at rest, and weight near baseline with one small fluctuation.',
    openActions: [
      'Routine care-team review of the weight log at the next check-in.',
      'Confirm the next cardiology follow-up date.',
    ],
    openQuestions: [
      'Does the patient have the next cardiology follow-up on the calendar?',
    ],
    reminders: [
      'Confirm whether the patient took their scheduled evening medications.',
      'Reinforce daily morning weights and low-sodium choices.',
    ],
    pendingItems: [
      {
        itemType: 'follow_up_call',
        description: 'Routine follow-up: review daily weights and confirm cardiology appointment.',
        dueInDays: 2,
        status: 'pending',
      },
      {
        itemType: 'call_pcp',
        description: 'Confirm cardiology follow-up date.',
        dueInDays: 3,
      },
    ],
  },

  // Stable long-term self-management; routine monthly touchpoint.
  chronic_maintenance: {
    careStage: 'chronic_maintenance',
    diseasePhase: 'preventive-wellness',
    careStageLabel: 'Chronic maintenance — stable HF, long-term self-management',
    lastSessionDaysAgo: 7,
    lastSessionSummary:
      'Monthly check-in: weight stable at 150 lb, no symptoms, good medication adherence reported. Patient mentioned an upcoming trip and asked whether they’d have enough medication to cover two weeks away; Heather said she’d remind them to request early refills. Patient declined this year’s flu shot last fall and agreed to think about it.',
    symptomTrajectory:
      'Stable at baseline for several weeks: no recent dyspnea changes, no edema, weight flat. No ED visits or hospitalizations since the index admission.',
    openActions: [
      'Request early medication refills to cover the two-week trip.',
      'Routine cardiology follow-up is due (annual).',
    ],
    openQuestions: [
      'Will the current medication supply last through a two-week trip? (Advise an early refill; confirm travel dates.)',
    ],
    reminders: [
      'Offer the flu vaccination again.',
      'Confirm travel dates so refill timing lines up.',
    ],
    pendingItems: [
      {
        itemType: 'medication_refill',
        description: 'Request early medication refills to cover the two-week trip.',
        dueInDays: 5,
      },
      {
        itemType: 'appointment',
        description: 'Schedule the annual routine cardiology follow-up.',
        dueInDays: 21,
      },
    ],
  },
};

/** Resolve which demo stage a patient sits at (explicit override → identity → default). */
export function resolveTrialStageKey(patient: Patient): TrialStageKey {
  const ctx = parseTrialCaseContext(patient);
  const override = typeof ctx.trialStageKey === 'string' ? ctx.trialStageKey : undefined;
  if (override && override in TRIAL_PATIENT_STAGE_SEEDS) {
    return override as TrialStageKey;
  }

  // Demo patients are named by stage (first name = stage word), so the first name
  // is the most reliable signal. Fall back to last-name / anchor identity.
  const firstName = (patient.firstName ?? '').trim().toLowerCase();
  const lastName = (patient.lastName ?? '').trim().toLowerCase();

  if (firstName === 'decompensation' || isSheldonMillerTrialPatient(patient) || lastName === 'miller') {
    return 'decompensation';
  }
  if (firstName === 'maintenance' || lastName === 'smith') {
    return 'chronic_maintenance';
  }
  // Canonical demo patient (Stabilization Rozen) and any other demo patient
  // default to the early-stabilization story.
  return 'early_stabilization';
}

function toDateOnlyString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Write the resolved care-journey stage across the DB for a demo patient:
 *  - patients.care_stage / care_stage_since / disease_phase columns
 *  - structured stage fields on case_context (read by the call-context loader)
 *  - open pending_items (the open action items from last contact)
 *
 * Idempotent: re-running replaces the seeded stage data rather than duplicating it.
 * No-op for non-demo patients so it is always safe to call from the demo flows.
 */
export async function syncTrialPatientStage(
  patient: Patient,
  options?: { stageKey?: TrialStageKey }
): Promise<TrialStageKey | undefined> {
  if (!isTrialPatient(patient)) return undefined;
  if (parseTrialCaseContext(patient).demoRoster) return undefined;

  const stageKey = options?.stageKey ?? resolveTrialStageKey(patient);
  const seed = TRIAL_PATIENT_STAGE_SEEDS[stageKey];
  const now = new Date();
  const lastSessionAt = new Date(now);
  lastSessionAt.setDate(lastSessionAt.getDate() - seed.lastSessionDaysAgo);

  // 1) Merge structured stage fields into case_context (read by patient-context-loader).
  const ctx = normalizeTrialClinicalLabels(parseTrialCaseContext(patient));
  ctx.trialPatient = true;
  ctx.trialStageKey = stageKey;
  ctx.careStage = seed.careStage;
  ctx.careStageLabel = seed.careStageLabel;
  ctx.lastSessionAt = toDateOnlyString(lastSessionAt);
  ctx.lastSessionSummary = seed.lastSessionSummary;
  ctx.symptomTrajectory = seed.symptomTrajectory;
  ctx.openActions = seed.openActions;
  ctx.openQuestions = seed.openQuestions;
  ctx.stageReminders = seed.reminders;

  // 2) Persist the stage columns + merged case_context in one update.
  await db
    .update(patients)
    .set({
      careStage: seed.careStage,
      careStageSince: now,
      diseasePhase: seed.diseasePhase,
      caseContext: JSON.stringify(ctx),
      updatedAt: now,
    })
    .where(eq(patients.id, patient.id));

  // 3) Replace open pending items with the stage's open action items.
  await db.delete(pendingItems).where(eq(pendingItems.patientId, patient.id));
  if (seed.pendingItems.length > 0) {
    const rows: NewPendingItem[] = seed.pendingItems.map((item) => {
      const due = new Date(now);
      due.setDate(due.getDate() + item.dueInDays);
      return {
        patientId: patient.id,
        itemType: item.itemType,
        description: item.description,
        dueDate: toDateOnlyString(due),
        status: item.status ?? (item.dueInDays < 0 ? 'overdue' : 'pending'),
      };
    });
    await db.insert(pendingItems).values(rows);
  }

  logger.info('Synced demo patient care stage', {
    patientId: patient.id,
    stageKey,
    careStage: seed.careStage,
    pendingItems: seed.pendingItems.length,
  });

  return stageKey;
}
