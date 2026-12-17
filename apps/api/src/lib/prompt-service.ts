/**
 * Prompt Service
 * Consolidates system prompt building logic to avoid duplication across routes
 */

import {
  HFPromptBuilder,
  extractDateOfBirthFromCaseContext,
  type PatientContext,
} from '../../../../packages/models/src/prompt-builder';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import { createLogger } from '../../../../packages/common/src/logger';
import { caseContextForModel } from './paper-facts/read';
import type { Patient } from '../../../../packages/storage/src/db';

const logger = createLogger('prompt-service');

export type Channel = 'sms' | 'voice' | 'web';

export interface CaseContextData {
  firstName?: string;
  lastName?: string;
  diagnosis?: string;
  ejectionFraction?: string;
  keyConcerns?: string[];
  medications?: string[];
  backgroundInfo?: string;
  recentHospitalizations?: Array<{ date: string; reason: string }>;
  diseasePhase?: string;
  [key: string]: unknown;
}

export interface BuildSystemPromptOptions {
  patient: Pick<Patient, 'id' | 'firstName' | 'lastName' | 'language' | 'caseContext' | 'diseasePhase'>;
  channel: Channel;
  includeTools?: boolean;
}

export interface SystemPromptResult {
  systemPrompt: string;
  patientContext: PatientContext;
  diseasePhase?: string;
}

/**
 * Parse case context from patient record
 */
export function parseCaseContext(caseContextJson: string | null): CaseContextData | null {
  if (!caseContextJson) return null;
  
  try {
    return JSON.parse(caseContextJson) as CaseContextData;
  } catch (e) {
    logger.warn('Failed to parse case context JSON', { error: (e as Error).message });
    return null;
  }
}

/**
 * Build patient context from case context data
 */
export function buildPatientContext(
  patient: Pick<Patient, 'firstName' | 'lastName'>,
  caseContext: CaseContextData | null
): PatientContext {
  if (!caseContext) {
    return {
      firstName: patient.firstName || undefined,
      history: 'No detailed history provided',
      condition: 'heart failure',
    };
  }

  // Build history parts from case context
  const historyParts: string[] = [];
  if (caseContext.diagnosis) historyParts.push(`Diagnosis: ${caseContext.diagnosis}`);
  if (caseContext.ejectionFraction) historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
  if (caseContext.keyConcerns?.length) historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
  if (caseContext.recentHospitalizations?.length) {
    const hospInfo = caseContext.recentHospitalizations
      .map((h) => `${h.date}: ${h.reason}`)
      .join('; ');
    historyParts.push(`Recent hospitalizations: ${hospInfo}`);
  }

  return {
    firstName: patient.firstName || caseContext.firstName,
    lastName: patient.lastName || caseContext.lastName,
    dateOfBirth: extractDateOfBirthFromCaseContext(caseContext as Record<string, unknown>),
    medications: caseContext.medications || [],
    history: historyParts.join('\n\n') || caseContext.backgroundInfo || 'No detailed history provided',
    condition: 'heart failure',
    rawDocument: JSON.stringify(caseContextForModel(caseContext), null, 2),
  };
}

/**
 * Build complete system prompt with patient context and escalation handling
 */
export function buildSystemPrompt(options: BuildSystemPromptOptions): SystemPromptResult {
  const { patient, channel, includeTools = true } = options;

  const caseContext = parseCaseContext(patient.caseContext);
  const patientContext = buildPatientContext(patient, caseContext);
  const diseasePhase = caseContext?.diseasePhase || patient.diseasePhase || undefined;

  const basePrompt = HFPromptBuilder.build({
    language: (patient.language as 'en' | 'es') || 'en',
    channel,
    diseasePhase,
    patientContext,
    includeTools,
  });

  const systemPrompt = buildSystemPromptWithEscalations(basePrompt, diseasePhase);

  logger.debug('Built system prompt with patient context', {
    patientId: patient.id,
    channel,
    hasMedications: (patientContext.medications?.length || 0) > 0,
    medicationCount: patientContext.medications?.length || 0,
    diseasePhase,
    historyLength: patientContext.history?.length || 0,
  });

  return {
    systemPrompt,
    patientContext,
    diseasePhase,
  };
}

/**
 * Build fallback system prompt when case context is unavailable or parsing fails
 */
export function buildFallbackSystemPrompt(
  patient: Pick<Patient, 'id' | 'firstName' | 'language'>,
  channel: Channel
): SystemPromptResult {
  const patientContext: PatientContext = {
    firstName: patient.firstName || undefined,
    history: 'No detailed history provided',
    condition: 'heart failure',
  };

  const basePrompt = HFPromptBuilder.build({
    language: (patient.language as 'en' | 'es') || 'en',
    channel,
    patientContext,
    includeTools: true,
  });

  const systemPrompt = buildSystemPromptWithEscalations(basePrompt);

  logger.debug('Built fallback system prompt', {
    patientId: patient.id,
    channel,
  });

  return {
    systemPrompt,
    patientContext,
    diseasePhase: undefined,
  };
}
