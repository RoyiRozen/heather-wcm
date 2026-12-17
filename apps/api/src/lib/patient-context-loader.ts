/**
 * Loads a full PatientContext from the database (active medications table, case_context,
 * HF profile, and Memory V2 context. Shared by session enrichment, chat prompts, and
 * the get_patient_context tool resolver so every channel sees the same data.
 */

import {
  appendCaseContextHistoryFields,
  extractDateOfBirthFromCaseContext,
  patientRowFieldsForPromptContext,
  type PatientContext,
} from '../../../../packages/models/src/prompt-builder';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { callRubricRepository } from '../../../../packages/storage/src/repositories/call-rubric-repository';
import { buildPatientMemoryAgenda } from '../../../../packages/triage/src/patient-memory-v2';
import { isFeatureEnabled } from './feature-flags';
import { caseContextForModel } from './paper-facts/read';
import {
  formatUpcomingAppointmentsBlock,
  loadAppointmentAttendanceNudge,
  loadUpcomingAppointments,
} from './appointments-context';
import {
  extractHfProfileContext,
  fetchHfProfile,
  fetchPatientMedications,
  fetchPatientMedicationsDetailed,
} from './hf-profile-context';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Demo / template patient aliases used by the web realtime playground. */
export const TEMPLATE_PATIENT_PHONE_MAP: Record<string, string> = {
  'template-maria': '+15555550121',
  'template-james': '+15555550102',
  'template-patricia': '+15555550103',
};

export interface ResolvePatientIdentifierResult {
  patientId?: string;
  patient?: Awaited<ReturnType<typeof patientRepository.findById>>;
}

/**
 * Resolve a client-supplied patient id: UUID, E.164 phone, or template alias.
 */
export async function resolvePatientIdentifier(
  patientIdOrAlias: string | undefined
): Promise<ResolvePatientIdentifierResult> {
  if (!patientIdOrAlias?.trim()) {
    return {};
  }

  const trimmed = patientIdOrAlias.trim();

  if (UUID_REGEX.test(trimmed)) {
    const patient = await patientRepository.findById(trimmed);
    return patient ? { patientId: patient.id, patient } : {};
  }

  const phone = TEMPLATE_PATIENT_PHONE_MAP[trimmed] || (trimmed.startsWith('+') ? trimmed : null);
  if (!phone) {
    return {};
  }

  const patient = await patientRepository.findByPhone(phone);
  return patient ? { patientId: patient.id, patient } : {};
}

function buildClinicalSummaryFromCaseContext(caseContext: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (caseContext.diseasePhase) parts.push(`Disease phase: ${String(caseContext.diseasePhase)}`);
  if (caseContext.ejectionFraction) parts.push(`Ejection fraction: ${String(caseContext.ejectionFraction)}`);
  if (caseContext.diagnosis != null && caseContext.diagnosis !== '') {
    const d = caseContext.diagnosis;
    parts.push(`Diagnosis: ${Array.isArray(d) ? d.join(', ') : String(d)}`);
  }
  if (caseContext.symptomBurden != null && caseContext.symptomBurden !== '') {
    parts.push(`Symptom burden: ${String(caseContext.symptomBurden)}`);
  }
  if (Array.isArray(caseContext.keyConcerns) && caseContext.keyConcerns.length > 0) {
    parts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** Human-readable label for a care_stage enum value (fallback when no explicit label is stored). */
function humanizeCareStage(stage: string): string {
  return stage
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Build the "where to pick up" block from a patient's stage data so the agent
 * continues the care journey instead of restarting intake. Reads the structured
 * stage fields stored on case_context (last-session summary, symptom trajectory,
 * open action items + questions, reminders) plus the patients.care_stage column.
 */
export function buildCareStageContext(
  caseContext: Record<string, unknown>,
  careStage: string | null | undefined
): string | undefined {
  const stage = careStage && careStage !== 'unknown' ? String(careStage) : undefined;
  const label =
    typeof caseContext.careStageLabel === 'string' && caseContext.careStageLabel.trim()
      ? caseContext.careStageLabel.trim()
      : stage
        ? humanizeCareStage(stage)
        : undefined;

  const asList = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];

  const lastSessionSummary =
    typeof caseContext.lastSessionSummary === 'string' ? caseContext.lastSessionSummary.trim() : '';
  const lastSessionAt =
    typeof caseContext.lastSessionAt === 'string' ? caseContext.lastSessionAt.trim() : '';
  const symptomTrajectory =
    typeof caseContext.symptomTrajectory === 'string' ? caseContext.symptomTrajectory.trim() : '';
  const openActions = asList(caseContext.openActions);
  const openQuestions = asList(caseContext.openQuestions);
  const reminders = asList(caseContext.stageReminders);

  // Nothing stage-specific to surface.
  if (
    !label &&
    !lastSessionSummary &&
    !symptomTrajectory &&
    openActions.length === 0 &&
    openQuestions.length === 0 &&
    reminders.length === 0
  ) {
    return undefined;
  }

  const lines: string[] = ['=== CARE STAGE — WHERE TO PICK UP ==='];
  if (label) lines.push(`Stage: ${label}${stage && label !== stage ? ` (${stage})` : ''}`);
  if (lastSessionSummary) {
    lines.push(`Last session${lastSessionAt ? ` (${lastSessionAt})` : ''}: ${lastSessionSummary}`);
  }
  if (symptomTrajectory) lines.push(`Symptom trajectory: ${symptomTrajectory}`);
  if (openActions.length > 0) {
    lines.push('Open action items from last contact:');
    openActions.forEach((item) => lines.push(`- ${item}`));
  }
  if (openQuestions.length > 0) {
    lines.push('Open questions to address with the patient:');
    openQuestions.forEach((item) => lines.push(`- ${item}`));
  }
  if (reminders.length > 0) {
    lines.push('Reminders for this call:');
    reminders.forEach((item) => lines.push(`- ${item}`));
  }
  lines.push(
    'This patient is already enrolled and mid-journey. Continue from this stage and these open items — do not restart the intake from scratch or re-ask baseline questions already covered.'
  );
  return lines.join('\n');
}

function buildDischargeInstructionsFromCaseContext(
  caseContext: Record<string, unknown>
): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(caseContext.recentHospitalizations) && caseContext.recentHospitalizations.length > 0) {
    const hospInfo = caseContext.recentHospitalizations
      .map((h: { date?: string; reason?: string }) => `${h.date ?? 'recent'}: ${h.reason ?? 'hospitalization'}`)
      .join('; ');
    parts.push(`Recent hospitalization(s): ${hospInfo}`);
  }
  if (caseContext.caseManagerNotes) {
    parts.push(`Care team notes: ${String(caseContext.caseManagerNotes)}`);
  }
  if (caseContext.pastNeeds) {
    parts.push(String(caseContext.pastNeeds));
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

export interface LoadPatientContextOptions {
  /** Include transcript-derived memories (extra DB round-trip). Default true. */
  includeMemories?: boolean;
  /**
   * When true, attach stringified case_context as rawDocument for tool fallbacks
   * (voice / clinician playground). Public HTTP chat should leave this false.
   */
  includeRawCaseContextDocument?: boolean;
}

/**
 * Build the canonical PatientContext for a patient id from all DB sources.
 */
export async function loadPatientContextFromDatabase(
  patientId: string,
  options: LoadPatientContextOptions = {}
): Promise<PatientContext | undefined> {
  const { includeMemories = true, includeRawCaseContextDocument = false } = options;

  const patient = await patientRepository.findById(patientId);
  if (!patient) {
    return undefined;
  }

  const [
    patientMemoryContext,
    hfProfile,
    medsTableMeds,
    medsDetailed,
    upcomingAppointments,
    appointmentAttendanceNudge,
  ] = await Promise.all([
    includeMemories
      ? buildPatientMemoryAgenda(patient.id)
          .then((agenda) => agenda.criticalContext)
          .catch(() => undefined)
      : Promise.resolve(undefined),
    fetchHfProfile(patient.id),
    fetchPatientMedications(patient.id),
    fetchPatientMedicationsDetailed(patient.id).catch(
      () => [] as Awaited<ReturnType<typeof fetchPatientMedicationsDetailed>>
    ),
    // Appointments as the 5th protocol component. Dark by default: with the
    // flags off nothing is queried and no prompt text changes. The appointment
    // loop / coordinator booking need the same calendar read to know whether
    // anything is scheduled, so any of the flags triggers the query.
    isFeatureEnabled('FEATURE_APPOINTMENTS_CONTEXT') ||
    isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') ||
    isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP') ||
    isFeatureEnabled('FEATURE_COORDINATOR_BOOKING')
      ? loadUpcomingAppointments(patient.id).catch(() => [])
      : Promise.resolve([]),
    // Day-of attendance loop: ask "did you make it?" for a just-passed
    // appointment on the next call. Under FEATURE_APPOINTMENT_LOOP, or the
    // follow-up loop (whose unanswered "how did it go?" text is picked up by the
    // next check-in call through this same nudge).
    isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') || isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP')
      ? loadAppointmentAttendanceNudge(patient.id).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  const hfContext = hfProfile
    ? extractHfProfileContext(hfProfile, { caseContext: patient.caseContext ?? null })
    : null;
  const historyParts: string[] = [];
  let caseContextRaw: string | undefined;
  let dateOfBirth: string | undefined;
  let parsedCaseContext: Record<string, unknown> | undefined;

  if (patient.caseContext) {
    try {
      const caseContext = JSON.parse(patient.caseContext) as Record<string, unknown>;
      parsedCaseContext = caseContext;
      if (includeRawCaseContextDocument) {
        caseContextRaw = JSON.stringify(caseContextForModel(caseContext), null, 2);
      }
      dateOfBirth = extractDateOfBirthFromCaseContext(caseContext);

      if (caseContext.backgroundInfo) historyParts.push(String(caseContext.backgroundInfo));
      if (caseContext.socialContext) historyParts.push(`Social context: ${String(caseContext.socialContext)}`);
      if (caseContext.familyInfo) historyParts.push(`Family: ${String(caseContext.familyInfo)}`);
      if (caseContext.emotionalState) historyParts.push(`Emotional state: ${String(caseContext.emotionalState)}`);
      if (caseContext.caseManagerNotes) historyParts.push(`Case manager notes: ${String(caseContext.caseManagerNotes)}`);
      if (caseContext.diseasePhase) historyParts.push(`Disease phase: ${String(caseContext.diseasePhase)}`);
      if (caseContext.ejectionFraction) historyParts.push(`Ejection fraction: ${String(caseContext.ejectionFraction)}`);
      if (Array.isArray(caseContext.keyConcerns) && caseContext.keyConcerns.length > 0) {
        historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
      }
      if (Array.isArray(caseContext.recentHospitalizations) && caseContext.recentHospitalizations.length > 0) {
        const hospInfo = caseContext.recentHospitalizations
          .map((h: { date?: string; reason?: string }) => `${h.date ?? 'recent'}: ${h.reason ?? 'hospitalization'}`)
          .join('; ');
        historyParts.push(`Recent hospitalizations: ${hospInfo}`);
      }
      appendCaseContextHistoryFields(caseContext, historyParts);
    } catch {
      // Malformed case_context — HF profile + medications table still apply.
    }
  }

  if (hfContext?.clinicalSummary) historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
  if (hfContext?.briefNarrative) historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);

  // CC-15: learned conversational hints from the per-patient outreach rubric
  // (non-clinical — pacing, preferred name, topics that engage). One indexed
  // lookup; best-effort so a rubric read can never break context loading.
  if (isFeatureEnabled('FEATURE_CALL_RUBRICS')) {
    try {
      const rubric = await callRubricRepository.findByPatientId(patient.id);
      if (rubric?.approachNotes) {
        historyParts.push(
          `Outreach approach notes (learned from prior calls — conversational style hints, not clinical facts): ${rubric.approachNotes}`
        );
      }
    } catch {
      // Rubric unavailable — context proceeds without it.
    }
  }

  // Current medications must come only from reconciled active medication rows.
  // Discharge/case-context meds can include stale or stopped meds, so they
  // should not be presented to Heather as what the patient is taking now.
  const medications = medsTableMeds;

  const caseClinicalSummary = parsedCaseContext
    ? buildClinicalSummaryFromCaseContext(parsedCaseContext)
    : undefined;
  const caseDischargeInstructions = parsedCaseContext
    ? buildDischargeInstructionsFromCaseContext(parsedCaseContext)
    : undefined;
  const careStageContext = buildCareStageContext(parsedCaseContext ?? {}, patient.careStage);

  return {
    firstName: patient.firstName || undefined,
    lastName: patient.lastName || undefined,
    dateOfBirth,
    age: hfContext?.age,
    medications,
    medicationsDetailed: medsDetailed.length > 0 ? medsDetailed : undefined,
    history: historyParts.join('\n\n') || 'No detailed history provided.',
    condition: 'heart failure',
    patientMemoryContext,
    rawDocument: caseContextRaw,
    hfClinicalSummary: hfContext?.clinicalSummary || caseClinicalSummary,
    hfSocialDeterminants: hfContext?.socialDeterminants,
    hfDischargeInstructions: hfContext?.dischargeInstructions || caseDischargeInstructions,
    hfBriefNarrative: hfContext?.briefNarrative,
    hfFullProfileText: hfContext?.fullProfileText,
    upcomingAppointmentsBlock:
      [
        formatUpcomingAppointmentsBlock(upcomingAppointments, 'en', {
          appointmentLoop: isFeatureEnabled('FEATURE_APPOINTMENT_LOOP'),
          countdownReminder: isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP'),
          coordinatorBooking: isFeatureEnabled('FEATURE_COORDINATOR_BOOKING'),
        }),
        appointmentAttendanceNudge,
      ]
        .filter(Boolean)
        .join('\n\n') || undefined,
    careStageContext,
    ...patientRowFieldsForPromptContext(patient),
  };
}
