import { createLogger } from '../../../../packages/common/src/logger';
import { buildAssessmentMedicationPromptBlock } from './assessment-medication-context';
import { fetchPatientMedications } from './hf-profile-context';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { isTrialPatient } from '../../../../packages/storage/src/trial-patient';
import { loadPatientContextFromDatabase } from './patient-context-loader';
import type { LLMStreamRouter } from '../llm/streamRouter';

const logger = createLogger('voice-medication-context');

export type AssessmentMedicationSessionFields = {
  patientId?: string;
  assessmentMedicationPromptBlock?: string;
  cachedAssessmentMedications?: string[];
};

/**
 * At assessment phase start: refresh merged medications from DB, cache on session + router,
 * and inject a prompt block so Heather can remind the patient without a tool call.
 */
export async function ensureAssessmentMedicationContext(
  session: AssessmentMedicationSessionFields,
  llmRouter: LLMStreamRouter,
  language: 'en' | 'es' = 'en'
): Promise<void> {
  if (!session.patientId) return;
  if (session.cachedAssessmentMedications && session.assessmentMedicationPromptBlock) {
    llmRouter.mergeCachedMedications(session.cachedAssessmentMedications);
    return;
  }

  let medications: string[] = [];
  try {
    const patient = await patientRepository.findById(session.patientId);
    if (patient && isTrialPatient(patient)) {
      medications = await fetchPatientMedications(session.patientId);
    } else {
      const ctx = await loadPatientContextFromDatabase(session.patientId, {
        includeMemories: false,
      });
      medications = ctx?.medications ?? [];
    }
  } catch (error) {
    logger.error('Failed to load assessment medication context; continuing without meds', error, {
      patientId: session.patientId,
    });
  }

  session.cachedAssessmentMedications = medications;
  session.assessmentMedicationPromptBlock = buildAssessmentMedicationPromptBlock(
    medications,
    language
  );
  llmRouter.mergeCachedMedications(medications);

  logger.info('Assessment medication context cached', {
    patientId: session.patientId,
    medicationCount: medications.length,
  });
}
