import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import { HFPromptBuilder, type PatientContext } from '../../../../packages/models/src/prompt-builder';
import { loadPatientContextFromDatabase } from './patient-context-loader';
import {
  getPublicChatDirectReplyInstruction,
  getPublicChatPromptBaseLanguage,
  type PublicChatLanguage,
} from './chat-language';
import { getPublicChatKnowledgeInstruction } from './chat-knowledge';

export interface ResolvedChatSessionContext {
  resolvedPatientId?: string;
  patientDisplayName?: string;
  patientContextForPrompt?: PatientContext;
  systemPrompt: string;
}

/**
 * Build the system prompt for a public-chat session.
 *
 * SECURITY (C2 + H5): This function was previously accepting `sessionContext`
 * and `sessionProtocol` strings from the unauthenticated request body and
 * concatenating them verbatim into the system prompt. That made a full persona
 * override trivial from any anonymous caller. It also piped the RAW case-context
 * JSON blob (`caseContextRaw`) into the PatientContext as `rawDocument`, which
 * the prompt builder then embedded into the system prompt — leaking every
 * case-context field we hadn't explicitly whitelisted.
 *
 * The fixed version:
 *   - Takes NO free-text overrides. The `protocol` and `patientContext` body
 *     fields are dead-lettered by the route handler before we get here.
 *   - Extracts only curated, whitelisted fields from the DB-backed case context.
 *   - Does not set `rawDocument` on PatientContext for public chat.
 *
 * Free-text protocol/context overrides remain available — but ONLY on the
 * authenticated playground route, which requires a clinician JWT.
 */
export async function resolveChatSessionContext(options: {
  patientId?: string;
  language: PublicChatLanguage;
}): Promise<ResolvedChatSessionContext> {
  const { patientId, language } = options;
  const isValidPatientId =
    typeof patientId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patientId);

  let patientContextForPrompt: PatientContext | undefined;
  let resolvedPatientId: string | undefined;
  let patientDisplayName: string | undefined;
  let diseasePhase: string | undefined;

  if (isValidPatientId) {
    const patient = await patientRepository.findById(patientId);

    if (patient) {
      resolvedPatientId = patient.id;
      patientDisplayName = [patient.firstName, patient.lastName].filter(Boolean).join(' ') || undefined;

      patientContextForPrompt = await loadPatientContextFromDatabase(patient.id, {
        includeMemories: true,
        includeRawCaseContextDocument: false,
      });

      if (patient.caseContext) {
        try {
          const caseContext = JSON.parse(patient.caseContext);
          diseasePhase = caseContext.diseasePhase || patient.diseasePhase || undefined;
        } catch {
          // ignore malformed case_context
        }
      }

      if (!diseasePhase) {
        diseasePhase = patient.diseasePhase || undefined;
      }
    }
  }

  const promptBaseLanguage = getPublicChatPromptBaseLanguage(language);
  const basePrompt = HFPromptBuilder.build({
    language: promptBaseLanguage,
    channel: 'web',
    diseasePhase,
    patientContext: patientContextForPrompt,
    includeTools: true,
  });

  const promptDirectives: string[] = [
    buildSystemPromptWithEscalations(basePrompt, diseasePhase),
    getPublicChatDirectReplyInstruction(language),
    getPublicChatKnowledgeInstruction(language),
  ];

  return {
    resolvedPatientId,
    patientDisplayName,
    patientContextForPrompt,
    systemPrompt: promptDirectives.join('\n\n'),
  };
}
