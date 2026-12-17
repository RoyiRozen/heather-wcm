/**
 * Patient context resolver for the `get_patient_context` tool.
 *
 * The pure formatter `processPatientContextLookup` in
 * `packages/triage/src/escalation-detector.ts` only reads the in-memory cache
 * built at session start. When that cache is empty (enrichment race, missing
 * patientId on the session, or data added after session start), the agent would
 * apologize even though the patient has medications and history in the DB.
 *
 * This resolver is the channel-agnostic source of truth used by voice, public
 * text chat, playground, dashboard, and SMS paths. It:
 *
 *   1. Returns the cached value when the requested field is populated (fast path).
 *   2. If the field is empty and a patientId is attached, loads the same merged
 *      DB context used at session start (medications table, case_context, HF profile).
 *   3. Backfills the session cache so subsequent tool calls are instant.
 *   4. Distinguishes "no patient attached" vs "no data on file" for accurate replies.
 */

import type { PatientContext } from '../../../../packages/models/src/prompt-builder';
import { processPatientContextLookup } from '../../../../packages/triage/src/escalation-detector';
import { createLogger } from '../../../../packages/common/src/logger';
import posthog from './posthog';
import { loadPatientContextFromDatabase } from './patient-context-loader';

const logger = createLogger('patient-context-resolver');

export type PatientContextField =
  | 'medications'
  | 'history'
  | 'memories'
  | 'discharge_instructions'
  | 'clinical_profile'
  | 'social_determinants'
  | 'full_profile';

export type PatientContextResolutionSource =
  | 'cache'
  | 'db'
  | 'no-patient'
  | 'empty';

export interface PatientContextResolutionResult {
  result: string;
  source: PatientContextResolutionSource;
  cacheUpdated: boolean;
}

export interface ResolvePatientContextOptions {
  field: PatientContextField;
  patientId?: string;
  cachedContext?: PatientContext;
  channel?: string;
  sessionId?: string;
  /** Pass true for voice/playground so discharge tool can fall back to case_context. */
  includeRawCaseContextDocument?: boolean;
}

const EMPTY_HISTORY = 'No detailed history provided.';

function isFieldPopulatedInCache(field: PatientContextField, ctx?: PatientContext): boolean {
  if (!ctx) return false;

  switch (field) {
    case 'medications':
      return (ctx.medications?.length ?? 0) > 0;
    case 'history':
      return Boolean(ctx.history?.trim()) && ctx.history !== EMPTY_HISTORY;
    case 'memories':
      return Boolean(ctx.patientMemoryContext?.trim());
    case 'discharge_instructions':
      return Boolean(ctx.hfDischargeInstructions?.trim() || ctx.rawDocument?.trim());
    case 'clinical_profile':
      return Boolean(ctx.hfClinicalSummary?.trim());
    case 'social_determinants':
      return Boolean(ctx.hfSocialDeterminants?.trim());
    case 'full_profile':
      return Boolean(ctx.hfFullProfileText?.trim() || ctx.rawDocument?.trim());
    default:
      return false;
  }
}

function mergePatientContext(target: PatientContext, source: PatientContext): void {
  if (source.firstName) target.firstName = source.firstName;
  if (source.lastName) target.lastName = source.lastName;
  if (source.dateOfBirth) target.dateOfBirth = source.dateOfBirth;
  if (source.age != null) target.age = source.age;
  if (source.medications?.length) target.medications = source.medications;
  if (source.history && source.history !== EMPTY_HISTORY) target.history = source.history;
  if (source.patientMemoryContext) target.patientMemoryContext = source.patientMemoryContext;
  if (source.rawDocument) target.rawDocument = source.rawDocument;
  if (source.hfClinicalSummary) target.hfClinicalSummary = source.hfClinicalSummary;
  if (source.hfSocialDeterminants) target.hfSocialDeterminants = source.hfSocialDeterminants;
  if (source.hfDischargeInstructions) target.hfDischargeInstructions = source.hfDischargeInstructions;
  if (source.hfBriefNarrative) target.hfBriefNarrative = source.hfBriefNarrative;
  if (source.hfFullProfileText) target.hfFullProfileText = source.hfFullProfileText;
  if (source.baselineWeight != null) target.baselineWeight = source.baselineWeight;
  if (source.dischargeDate) target.dischargeDate = source.dischargeDate;
  if (source.mrn) target.mrn = source.mrn;
  if (source.riskScore) target.riskScore = source.riskScore;
}

function emptyFieldMessage(field: PatientContextField): string {
  switch (field) {
    case 'medications':
      return (
        "I don't see any medications on file for you yet. If you're taking medications, " +
        "let me know what you're on and I can flag it for your care team to review."
      );
    case 'history':
      return "I don't see a detailed medical history on file for you yet.";
    case 'memories':
      return 'No recent patient-reported changes on file.';
    case 'discharge_instructions':
      return 'No discharge instructions on file.';
    case 'clinical_profile':
      return 'No clinical profile on file.';
    case 'social_determinants':
      return 'No social determinants data on file.';
    case 'full_profile':
      return 'No full profile on file.';
    default:
      return 'No patient context on file for that section.';
  }
}

function captureEmptyResolution(options: {
  field: PatientContextField;
  patientId?: string;
  channel?: string;
  sessionId?: string;
  source: PatientContextResolutionSource;
}) {
  const { field, patientId, channel, sessionId, source } = options;
  posthog.capture({
    distinctId: patientId || sessionId || 'anonymous-chat',
    event: 'patient_context_lookup_empty',
    properties: {
      field,
      source,
      channel,
      session_id: sessionId,
      has_patient_id: Boolean(patientId),
    },
  });
}

/**
 * Resolve a `get_patient_context` request with DB fallback when the cache is empty.
 */
export async function resolvePatientContextField(
  options: ResolvePatientContextOptions
): Promise<PatientContextResolutionResult> {
  const { field, patientId, cachedContext, channel, sessionId, includeRawCaseContextDocument } =
    options;

  if (isFieldPopulatedInCache(field, cachedContext)) {
    return {
      result: processPatientContextLookup(field, cachedContext || {}),
      source: 'cache',
      cacheUpdated: false,
    };
  }

  if (!patientId) {
    logger.info('get_patient_context called without patientId', { sessionId, channel, field });
    captureEmptyResolution({ field, patientId, channel, sessionId, source: 'no-patient' });
    return {
      result:
        field === 'medications'
          ? "I don't have access to your medication list in this conversation. " +
            'I can still answer general questions. For a review of your medicines, please check with your doctor or pharmacist.'
          : "I don't have that information in this conversation. " +
            'I can still help with general heart failure education.',
      source: 'no-patient',
      cacheUpdated: false,
    };
  }

  let liveContext: PatientContext | undefined;
  try {
    liveContext = await loadPatientContextFromDatabase(patientId, {
      includeMemories: field === 'memories' || field === 'full_profile',
      includeRawCaseContextDocument: includeRawCaseContextDocument ?? false,
    });
  } catch (error) {
    logger.error(
      'Live patient context fetch failed',
      error instanceof Error ? error : new Error(String(error)),
      { patientId, field }
    );
    liveContext = undefined;
  }

  const cacheWasPopulatedForField = isFieldPopulatedInCache(field, cachedContext);
  if (liveContext && cachedContext) {
    mergePatientContext(cachedContext, liveContext);
  }
  const cacheUpdated =
    Boolean(cachedContext && liveContext) &&
    !cacheWasPopulatedForField &&
    isFieldPopulatedInCache(field, cachedContext);

  const contextForLookup = liveContext || cachedContext || {};

  if (!isFieldPopulatedInCache(field, contextForLookup)) {
    logger.info('get_patient_context resolved empty after live fetch', {
      sessionId,
      channel,
      patientId,
      field,
    });
    captureEmptyResolution({ field, patientId, channel, sessionId, source: 'empty' });
    return {
      result: emptyFieldMessage(field),
      source: 'empty',
      cacheUpdated,
    };
  }

  logger.info('get_patient_context recovered via live DB fetch', {
    sessionId,
    channel,
    patientId,
    field,
  });

  return {
    result: processPatientContextLookup(field, contextForLookup),
    source: 'db',
    cacheUpdated,
  };
}
