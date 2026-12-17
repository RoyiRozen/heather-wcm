/**
 * Twilio Webhook Routes
 * Handle inbound SMS, voice calls, and status callbacks
 */

import express from 'express';
import type { Request, Response } from 'express';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createLogger } from '../../../../packages/common/src/logger';
import { withVoiceCallLogs } from '../lib/voice-log-context';
import { storePrivateAudio, TWILIO_RECORDING_PREFIX } from '../lib/private-audio-store';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createVoiceClient } from '../../../../packages/transport/src/voice-client';
import { createTTSClient } from '../../../../packages/transport/src/tts-client';
import { createOpenAIClient, OpenAIClient } from '../../../../packages/models/src/openai-client';
import { retrievePatientEducation } from '../../../../packages/models/src/patient-education';
import { enforcePatientResponseGuardrails } from '../../../../packages/models/src/patient-response-guardrails';
import { getSecondReaderRunner } from '../../../../packages/triage/src/second-reader-runner';
import {
  HFPromptBuilder,
  appendCaseContextHistoryFields,
  extractDateOfBirthFromCaseContext,
  patientRowFieldsForPromptContext,
  type PatientContext,
} from '../../../../packages/models/src/prompt-builder';
import { conversationManager } from '../../../../packages/models/src/conversation-manager';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { realInboundSmsPatientDeps, resolveInboundSmsPatient } from '../lib/inbound-sms-patient';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { isAwaitingEnrollmentConfirmation } from '../lib/sms-enrollment-confirmation';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import {
  getPatientFacingAITools,
  processEscalationToolCall,
  processWeightLogToolCall,
  processMedicationAdherenceToolCall,
  } from '../../../../packages/triage/src/escalation-detector';
import { processTriageEscalationToolCall } from '../../../../packages/triage/src/escalation-triage-tool';
import { SMS_CONVERSATION_INACTIVITY_MS } from '../../../../packages/triage/src/conversation-safety-audit';
import { enqueuePatientStatusSummary } from '../../../../packages/triage/src/patient-status-summary';
import {
  processSchedulingToolCall,
  processUpdateAppointmentToolCall,
} from '../../../../packages/triage/src/scheduling-detector';
import { processScheduledMessageToolCall } from '../../../../packages/triage/src/scheduled-message-handler';
import { processResolveEscalationToolCall } from '../../../../packages/triage/src/escalation-resolution';
import { processConfirmEscalationOutcomeToolCall } from '../../../../packages/triage/src/escalation-verification';
import { processNextCallTimeToolCall } from '../../../../packages/triage/src/next-call-time-tool';
import { processAppointmentAvailabilityToolCall } from '../../../../packages/triage/src/appointment-availability-tool';
import {
  APPOINTMENT_STATUS_TOOL_NAME,
  getAppointmentStatusTool,
  processAppointmentStatusToolCall,
} from '../../../../packages/triage/src/appointment-status-tool';
import {
  COVERAGE_STATUS_TOOL_NAME,
  filterToolsForPatientLane,
  handleCoverageStatus,
} from '../../../../packages/triage/src/coverage-status-tool';
import { buildFollowupConversationContext } from '../../../../packages/triage/src/appointment-followup';
import {
  DISCHARGE_PLAN_STATUS_TOOL_NAME,
  RECORD_LOOP_UPDATE_TOOL_NAME,
  getCareLoopChatTools,
  handleGetDischargePlanStatus,
  handleRecordLoopUpdate,
  loadCareLoopConversationContext,
} from '../../../../packages/triage/src/care-loop-tools';
import { isEdCadencePatient } from '../../../../packages/scheduler/src/ed-cadence-scheduler';
import {
  isEdTransitionsConversation,
  runEdTransitionsPostCall,
} from '../lib/ed-transitions-post-call';
import { runCareLoopsPostContact } from '../lib/care-loops/post-contact';
import { runComprehensionPostCall } from '../lib/teach-back-post-call';
import { maybeDraftClosure } from '../lib/ed-episode/loader';
import { ocrDocumentBuffer } from '../lib/discharge-parser';
import {
  fetchTwilioMedia,
  intakeInboundPhotos,
  parseTwilioMedia,
} from '../lib/inbound-photo-intake';
import { clinicalMonitoringListener } from '../../../../packages/triage/src/clinical-monitoring-listener';
import {
  buildPatientMemoryAgenda,
  enqueuePatientMemoryV2,
  getPatientMemoryTopicToolResult,
} from '../../../../packages/triage/src/patient-memory-v2';
import {
  CARE_COMPANION_INTRO_EN,
  CARE_COMPANION_INTRO_ES,
} from '../../../../packages/models/src/language-guidelines';
import {
  MotivationAgent,
  type MotivationState,
  type TTMStage,
} from '../../../../packages/models/src/motivation-agent';
import { motivationProfileRepository } from '../../../../packages/storage/src/repositories/motivation-profile-repository';
import { isFeatureEnabled, isPilotMode } from '../lib/feature-flags';
import { onMachineAnswer, onPatientCallEnded } from '../lib/nurse-line/runner';
import { lookupMedicineForTool } from '../lib/medicine-reference';
import { caseContextForModel } from '../lib/paper-facts/read';
import { withPapersFirst } from '../../../../packages/triage/src/paper-facts/lookup';
import { startVoiceAsyncSymptomReport } from '../lib/voice-async-tool-persistence';
import { buildEdDischargeContextForPatient, isEdPatientRecord } from '../lib/ed-discharge-context';
import { buildEdSmsSystemPrompt, isEdSmsLanePatient, withoutEdSmsWithheldTools } from '../lib/ed-sms-prompt';
import { minimalWhereToGoInputs, numbersEntriesFor, whereToGoPromptBlocks, type EdWhereToGoInputs } from '../lib/where-to-go';
import { auditUnlistedNumbers, findUnlistedNumbersInTurns } from '../lib/where-to-go/audit';
import {
  POISON_CONTROL_LINE,
  UNLISTED_NUMBER_SAFE_TEXT,
  redactUnlistedNumbers,
} from '../../../../packages/triage/src/where-to-go/lines';
import { edSmsPlaceLine } from '../../../../packages/triage/src/ed-pilot/sms-place-line';
import type { WhereToGoConversation } from '../../../../packages/triage/src/where-to-go/types';

/** ED_WHERE_TO_GO (WS-B): the text conversation the resolver reads (at home, written 911). */
function smsWhereToGoConversation(inputs: EdWhereToGoInputs | undefined, language: string | null | undefined): WhereToGoConversation {
  return {
    conditionIds: inputs?.conditionIds ?? [],
    paperWarnings: inputs?.paperWarnings ?? [],
    ...(inputs?.officeContact ? { officeContact: inputs.officeContact } : {}),
    ...(inputs?.doctorContact ? { doctorContact: inputs.doctorContact } : {}),
    ...(inputs?.medicines ? { medicines: inputs.medicines } : {}),
    ...(inputs?.planRow ? { planRow: inputs.planRow } : {}),
    ...(inputs?.followUpWhen ? { followUpWhen: inputs.followUpWhen } : {}),
    officeHours: inputs?.officeHours ?? null,
    setting: 'at_home',
    language: language === 'es' ? 'es' : 'en',
    channel: 'sms',
  };
}

/**
 * The place line for a texted sign (a table or paper match, or an unmatched
 * YELLOW symptom, R1-07; undefined keeps today's text). `overdose` (R1-09): a
 * medicine taken in too large an amount, so the result names no second place,
 * unless it is an emergency or the words carry a 911 sign (R2 P0-2). Pure;
 * lives in packages/triage/src/ed-pilot/sms-place-line.ts so it is tested.
 */
const smsWhereToGoLine = edSmsPlaceLine;
import { isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { smsReplyUnavailableText } from '../lib/sms-reply-fallback';
import {
  beginSmsSymptomCheck,
  smsCheckTakesMessage,
  smsHelpKeyword,
  type SmsCheckTurn,
} from '../lib/symptom-check/sms';
import { symptomCheckChecklistScan } from '../lib/symptom-check/checklist';
import { CHECK_SYMPTOM_TOOL_NAME } from '../../../../packages/triage/src/symptom-check/tool';
import { smsToolNotAvailableResult, smsTools } from '../lib/sms-tools';
import { RECORD_TOPIC_SCORE_CHAT_TOOL, RECORD_TOPIC_SCORE_TOOL_NAME, buildReinforcementBlock } from '../lib/teach-back-v2/prompt';
import { handleRecordTopicScore } from '../lib/teach-back-v2/record';
import { assessEdSymptomChatTool, ASSESS_ED_SYMPTOM_TOOL_NAME, edKnowledgeSmsBlock } from '../lib/ed-knowledge/prompt';
import { TRIAGE_LIVE_TEXT_BLOCK, withTriageDecisionTool } from '../../../../packages/triage/src/triage-decision/tool';
import { universalFloorNet } from '../../../../packages/triage/src/triage-decision/floor';
import { isTriageDecisionLiveForText } from '../lib/triage-decision/activation';
import {
  edMedicationAddendum,
  handleAssessEdSymptom,
  handleEdEducationQuestion,
  type EdEducationToolResult,
} from '../lib/ed-knowledge/tool-handlers';
import { escalateFromSmsAssessment, withSmsEscalationNote } from '../lib/ed-safety-ops/sms-assessment-escalation';
import { decideEdAfterHoursReply } from '../lib/ed-safety-ops/after-hours-sms';
import {
  buildEdVoicemailTwimlFor,
  resolveEdVoicemailPlan,
  sendEdMissedCallText,
  type EdVoicemailPlan,
} from '../lib/ed-safety-ops/voicemail';
import { maybeCreateStudyWrapUp } from '../lib/ed-safety-ops/study-wrap-up';
import {
  getEdContactPreferencesTool,
  processContactPreferencesToolCall,
  RECORD_CONTACT_PREFERENCES_TOOL_NAME,
} from '../../../../packages/triage/src/contact-preferences-tool';
import { isEdSafetyOpsEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
// ED pilot (WS-C): the as-needed adherence check runs only for an ED patient.
import { isEdTeachbackOnePassEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { isEdAdherencePatient } from '../../../../packages/triage/src/ed-as-needed-medicine';
import { isConsumerPatient } from '../../../../packages/storage/src/lib/consumer-patient';
import { assertAutomatedContactAllowedForSafetyPath } from '../../../../packages/storage/src/lib/outbound-dial-target';
import { handleConsumerInboundSms } from '../lib/consumer-sms-handler';
import { generateCareManagementNote } from '../llm/care-documentation';
import { refreshCurrentBillingMonthForPatient } from '../lib/ccm-billing';
import {
  fetchHfProfile,
  extractHfProfileContext,
  fetchPatientMedications,
  mergePatientMedications,
} from '../lib/hf-profile-context';
import { resolvePatientContextField } from '../lib/patient-context-resolver';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import {
  canGenerateTcmOutreachDocumentation,
  generateAndPersistTcmOutreachDocumentation,
} from '../lib/tcm-documentation';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import {
  getStageCategoryBlock,
  getRecommendedTechniqueForStage,
  getTechniqueCategoryBlock,
} from '../../../../packages/triage/src/mi-scripts';
import {
  amdSkipTestPatientsEnabled,
  amdSkippedLogData,
  shouldSkipAmd,
  type AmdSkipDecision,
} from '../../../../packages/common/src/amd-skip';
import { shouldSkipAmdForPatient } from '../../../../packages/storage/src/lib/amd-skip-patient';
import {
  buildVoicemailTwiml,
  isMachineAnsweredBy,
  resolveVoicemailAction,
  shouldTreatMachineAsVoicemail,
} from '../lib/voice-voicemail';
import { blockPilotPatientInitiatedLiveVoice } from '../middleware/pilot-runtime';
import {
  isDischargePhotosEnabled,
  isDischargePhotosLanePatient,
} from '../../../../packages/triage/src/discharge-photos/eligibility';
import { hasOpenRequest } from '../../../../packages/triage/src/discharge-photos/packet-rules';
import {
  GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME,
  REQUEST_DISCHARGE_PHOTO_TOOL_NAME,
  getDischargePhotoChatTools,
} from '../../../../packages/triage/src/discharge-photos/tool-schemas';
import type { GetDischargePhotoFactsResult } from '../../../../packages/triage/src/discharge-photos/types';
import { loadDischargePhotoConversationContext } from '../lib/discharge-photos/context';
import { fetchTwilioMediaSafely, MediaFetchError } from '../lib/discharge-photos/media-fetch';
import { loadPatientSummarySmsContext } from '../lib/patient-summary/sms-context';
import { recordPatientSummaryDelivery } from '../lib/patient-summary/delivery';
import {
  AI_ACTION_GET_FACTS,
  AI_ACTION_REQUEST,
  handleGetDischargePhotoFacts,
  handleRequestDischargePhoto,
} from '../lib/discharge-photos/tool-handlers';
import {
  applyAskWhatItIsReply,
  attachDocumentPages,
  captionNeedsConversation,
  claimAckText,
  collectVerifiedQuotes,
  isRetryDelivery,
  isYesKeyword,
  kickPhotoWork,
  loadLanePackets,
  matchAskWhatItIsReply,
  openRequestIfAskedWithoutTool,
  raiseBodyPhotoItem,
  shouldBypassYesForPatient,
  type AttachDocumentPagesResult,
} from '../lib/discharge-photos/sms-intake';

const logger = createLogger('webhooks');
const router = express.Router();

/**
 * Demo-org dial guard for an SMS reply. Replying to an inbound text sends to
 * the number that texted in, so for the `demo` organization that number must be
 * on DEMO_ALLOWED_PHONES like any other. Returns true when the reply may be
 * sent; logs and returns false when it must not. Never throws.
 */
async function replyAllowedForDemoOrg(
  patient: { id: string; organizationId?: string | null } | null | undefined,
  to: string,
  context: string
): Promise<boolean> {
  // SAFETY PATH: bounded to 300 ms, resolving to ALLOW on timeout, so a slow
  // database can never delay or drop Heather's reply to an inbound text.
  const guard = await assertAutomatedContactAllowedForSafetyPath({
    patientId: patient?.id,
    organizationId: patient?.organizationId,
    to,
  });
  if (guard.allowed) return true;
  logger.warn('SMS reply blocked by the demo dial guard', {
    patientId: patient?.id ?? null,
    context,
    reason: guard.reason,
  });
  return false;
}
const voicemailRedirectedCalls = new Set<string>();

/**
 * Sanitize CallSid to prevent "undefined" string issues in URLs
 * Returns empty string if CallSid is undefined, null, or the literal string "undefined"
 */
function sanitizeCallSid(callSid: unknown): string {
  if (!callSid) return '';
  const str = String(callSid);
  if (str === 'undefined' || str === 'null') return '';
  return str;
}

/**
 * Safely extract unique query parameters from request
 * Handles cases where the same parameter appears multiple times (takes first value)
 */
function getUniqueQueryParams(req: Request, keys: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  for (const key of keys) {
    const value = req.query[key] || req.body?.[key];
    if (value) {
      // If value is an array (duplicate params), take the first one
      params[key] = Array.isArray(value) ? String(value[0]) : String(value);
    }
  }
  return params;
}

async function maybeCreateListenerEscalation(
  patientId: string,
  transcriptId: string | undefined,
  transcript: string,
  source: string,
  /**
   * Symptom check (FEATURE_SYMPTOM_CHECK, active patients only): the words the
   * rubric reads, with the checked mentions removed. The page still quotes the
   * whole message. Undefined = today's call, byte for byte.
   */
  matchTranscript?: string
) {
  const candidate = clinicalMonitoringListener.selectEscalationCandidate(matchTranscript ?? transcript);
  if (!candidate) {
    return null;
  }

  const escalationId = await processEscalationToolCall(
    patientId,
    transcriptId,
    {
      promptType: candidate.promptType,
      level: candidate.level,
      reason: candidate.reason,
      patientMessage: matchTranscript === undefined ? candidate.patientMessage : transcript.trim(),
    },
    `Clinical monitoring listener detected ${candidate.criterionId} during ${source}.`,
    { raisedBy: 'sms_rubric' }
  );
  // ED pilot program (6.6.1): the after-hours reply reads the level. The symptom
  // check links a floor sign's page to its check by the id.
  return { ...candidate, escalationId: typeof escalationId === 'string' ? escalationId : null };
}

function isRecentSmsTranscript(transcript: { updatedAt?: Date | string | null } | undefined): boolean {
  if (!transcript?.updatedAt) {
    return false;
  }
  const updatedAt = new Date(transcript.updatedAt).getTime();
  return Number.isFinite(updatedAt) && Date.now() - updatedAt <= SMS_CONVERSATION_INACTIVITY_MS;
}

function enqueueVoicePatientStatusSummary(params: {
  transcriptId: string;
  patientId: string;
  callSid?: string;
  source: string;
}) {
  void enqueuePatientStatusSummary({
    transcriptId: params.transcriptId,
    patientId: params.patientId,
    channel: 'voice',
  }).catch((error: unknown) => {
    logger.error('Failed to enqueue patient status summary', error, {
      transcriptId: params.transcriptId,
      patientId: params.patientId,
      callSid: params.callSid,
      source: params.source,
    });
  });
}

function enqueuePatientMemoryForTranscript(params: {
  transcriptId: string;
  patientId: string;
  callSid?: string;
  source: string;
}) {
  void enqueuePatientMemoryV2({
    transcriptId: params.transcriptId,
  }).catch((error: unknown) => {
    logger.error('Failed to enqueue Patient Memory V2', error, {
      transcriptId: params.transcriptId,
      patientId: params.patientId,
      callSid: params.callSid,
      source: params.source,
    });
  });
}

function triageStatusMayHaveEscalation(status: string): boolean {
  return status === 'created' || status === 'duplicate_existing' || status === 'emergency_guidance_required';
}

async function processConversationTriageToolCall(params: {
  patientId: string;
  transcriptId?: string;
  conversationId?: string;
  functionArgs: string | object;
  aiResponse: string;
  /** ED text lane (Oct 15, 2026): the acknowledgement promises no follow-up. */
  lane?: 'ed_discharge';
  /** FEATURE_SYMPTOM_CHECK (dark): the text's check, for the RED rules it owns. */
  symptomCheck?: Parameters<typeof processTriageEscalationToolCall>[0]['symptomCheck'];
  /** ED_WHERE_TO_GO (R1-07): the text's where-to-go conversation (ED lane only). */
  whereToGo?: WhereToGoConversation;
}) {
  const lane = params.lane ? { lane: params.lane } : {};
  const whereToGo = params.lane && params.whereToGo ? { whereToGo: params.whereToGo } : {};
  const result = await processTriageEscalationToolCall({
    patientId: params.patientId,
    transcriptId: params.transcriptId,
    conversationId: params.conversationId,
    functionArgs: params.functionArgs,
    ...lane,
    ...(params.symptomCheck ? { symptomCheck: params.symptomCheck } : {}),
    ...whereToGo,
    createEscalation: (escalationArgs) =>
      processEscalationToolCall(
        params.patientId,
        params.transcriptId,
        escalationArgs,
        params.aiResponse,
        { returnDetailed: true, raisedBy: 'triage_tool', ...lane, ...whereToGo }
      ),
  });

  if (params.conversationId && triageStatusMayHaveEscalation(result.status)) {
    conversationManager.markEscalationDetected(params.conversationId);
  }

  return result;
}

/**
 * Build a URL with the given parameters (no duplicates)
 */
function buildProcessUrl(baseUrl: string, path: string, params: Record<string, string>): string {
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value && value !== 'undefined' && value !== 'null') {
      searchParams.set(key, value);
    }
  }
  return `${baseUrl}${path}?${searchParams.toString()}`;
}

/**
 * Last-resort fallback when the LLM produces no usable text.
 * Should rarely trigger now that tool-call follow-up loop is in place.
 * Intentionally generic and safe — never concatenates patient messages.
 */
function buildFallbackMessage(_messages: ChatCompletionMessageParam[]): string {
  return "I'm here to help. Could you tell me a bit more? If it's urgent, please call 911 or your care team directly.";
}

/**
 * Update interaction checklist when a tool call is processed
 * Maps tool calls to checklist items and marks them complete
 */
async function updateInteractionChecklist(
  transcriptId: string | undefined,
  toolName: string,
  toolArgs: Record<string, unknown>
): Promise<void> {
  if (!transcriptId) return;

  try {
    // Find checklist associated with this transcript
    const checklist = await interactionChecklistRepository.findByTranscriptId(transcriptId);
    if (!checklist) {
      // No active checklist for this interaction - that's ok, not all interactions are part of a protocol
      return;
    }

    // Map tool to checklist item
    const itemKey = interactionChecklistRepository.mapToolToChecklistItem(toolName, toolArgs);
    if (!itemKey) return;

    // Mark the item complete
    await interactionChecklistRepository.markItemComplete(
      checklist.id,
      itemKey,
      toolArgs,
      'tool_call'
    );

    logger.info('Updated interaction checklist from tool call', {
      checklistId: checklist.id,
      toolName,
      itemKey,
    });
  } catch (error) {
    // Don't fail the main flow if checklist update fails
    logger.warn('Failed to update interaction checklist', {
      transcriptId,
      toolName,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

// Initialize clients
let smsClient: ReturnType<typeof createSMSClient>;
let voiceClient: ReturnType<typeof createVoiceClient>;
let openaiClient: OpenAIClient;
let ttsClient: ReturnType<typeof createTTSClient> | undefined;

try {
  // Log environment state for debugging (without exposing sensitive values)
  logger.info('🔍 Environment check at module initialization', {
    hasOpenAIKey: !!process.env.OPENAI_API_KEY,
    hasTwilioAccount: !!process.env.TWILIO_ACCOUNT_SID,
    hasBaseUrl: !!process.env.BASE_URL,
    isVercel: !!process.env.VERCEL,
    nodeEnv: process.env.NODE_ENV,
    hasBlobToken: !!process.env.BLOB_READ_WRITE_TOKEN,
  });

  smsClient = createSMSClient();

  // Try to initialize TTS client (optional - falls back to Polly if fails)
  try {
    ttsClient = createTTSClient();
    logger.info('✅ OpenAI TTS client initialized successfully');
  } catch (ttsError) {
    logger.warn('⚠️ OpenAI TTS not available, will use Polly fallback', {
      error: ttsError instanceof Error ? ttsError.message : 'Unknown error',
      reason: 'Missing or invalid OPENAI_API_KEY',
    });
    ttsClient = undefined; // Explicitly set to undefined for fallback
  }

  const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
  voiceClient = createVoiceClient(ttsClient, baseUrl);
  openaiClient = createOpenAIClient();

  if (ttsClient) {
    logger.info('🎉 Webhooks initialized with OpenAI TTS support');
  } else {
    logger.info('🔊 Webhooks initialized with Polly TTS fallback');
  }
} catch (error) {
  logger.error('❌ Failed to initialize webhook clients', error);
}

/**
 * POST /webhooks/twilio/sms
 * Handle inbound SMS from patients
 */
router.post('/twilio/sms', async (req: Request, res: Response) => {
  // Never-silent reply: set to the texter once Heather's own flow has them,
  // and `replyHandedOff` once her reply (or a deliberate block) is decided. The
  // catch below sends the fixed "couldn't reply" text only between the two.
  let replyPatient: { id: string; organizationId?: string | null; language?: string | null } | null = null;
  let replyHandedOff = false;
  // Symptom check (FEATURE_SYMPTOM_CHECK): the open check's fixed line for the never-silent fallback.
  let smsCheck: SmsCheckTurn | null = null;
  try {
    const { From: from, MessageSid: twilioSid } = req.body;
    // MMS: a photo-only message arrives with an EMPTY Body. Defaulting to ''
    // rather than requiring a body is the fix for a real bug — the guard below
    // used to 400 on `!body`, so a patient who texted a photo of their stitches
    // with no caption got "Bad Request" and Heather never saw it.
    const body: string = typeof req.body.Body === 'string' ? req.body.Body : '';
    const inboundMedia = parseTwilioMedia(req.body as Record<string, unknown>);

    logger.info('Received inbound SMS', {
      from,
      twilioSid,
      bodyLength: body.length,
      mediaCount: inboundMedia.length,
    });

    // `from` is still required — without it there is nobody to reply to. A
    // message with neither text nor media is genuinely empty.
    if (!from || (!body && inboundMedia.length === 0)) {
      logger.warn('Missing required SMS parameters');
      res.status(400).send('Bad Request');
      return;
    }

    // Normalize the message body for keyword detection
    const normalizedBody = body.trim().toUpperCase();

    // Handle STOP keyword (opt-out)
    if (
      normalizedBody === 'STOP' ||
      normalizedBody === 'STOPALL' ||
      normalizedBody === 'UNSUBSCRIBE' ||
      normalizedBody === 'CANCEL' ||
      normalizedBody === 'END' ||
      normalizedBody === 'QUIT'
    ) {
      logger.info('STOP keyword received', { from });
      // Twilio automatically handles STOP - no message will be sent after this
      const patient = await patientRepository.findOrCreate(from);

      // Pilot P1 (opt-out hardening): opt-out takes effect immediately —
      // 1. stamp optOutAt (single source of truth for active/inactive),
      // 2. cancel all active protocols + their pending touchpoints so the
      //    scheduler never dials an opted-out patient,
      // 3. append a consent audit row (protocol withdrawal documentation).
      await patientRepository.setOptOut(patient.id, true, 'sms');
      try {
        const activeProtocols = await patientProtocolRepository.findActiveByPatientId(patient.id);
        for (const protocol of activeProtocols) {
          await patientProtocolRepository.cancel(protocol.id, 'Patient opted out via STOP keyword');
        }
        logger.info('Cancelled active protocols on opt-out', {
          patientId: patient.id,
          cancelled: activeProtocols.length,
        });
      } catch (error) {
        logger.error('Failed to cancel protocols on opt-out — manual review needed', error, {
          patientId: patient.id,
        });
      }
      await consentRepository.logConsentEvent({
        patientId: patient.id,
        event: 'opt_out',
        channel: 'sms',
        reason: `STOP keyword ("${normalizedBody}")`,
      });
      logger.info('Patient opted out', { patientId: patient.id, phone: patient.phone });

      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // Consumer Heather (FEATURE_CONSUMER_AGENT): a consumer patient's texts go
    // to the consumer brain. Placed AFTER STOP (opt-out is universal) and
    // BEFORE the pilot START/HELP/YES handlers, which would otherwise swallow a
    // consumer's "YES" approval reply as an HF double opt-in. Pilot patients
    // never enter this branch (no consumer marker) — nothing below changes.
    if (isFeatureEnabled('FEATURE_CONSUMER_AGENT')) {
      const consumerPatient = await patientRepository.findByPhone(from);
      if (consumerPatient && isConsumerPatient(consumerPatient)) {
        if (consumerPatient.optOutAt && normalizedBody !== 'START' && normalizedBody !== 'UNSTOP') {
          // Opted out: Twilio suppresses our sends anyway; do not run the brain.
          res.type('text/xml');
          res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
          return;
        }
        await handleConsumerInboundSms({ patient: consumerPatient, body, twilioSid });
        res.type('text/xml');
        res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
        return;
      }
    }

    // Handle START keyword (opt-in restart)
    if (normalizedBody === 'START' || normalizedBody === 'UNSTOP') {
      logger.info('START keyword received', { from });
      const patient = await patientRepository.findOrCreate(from);

      // Pilot P1: clear the opt-out stamp + audit the re-opt-in. Protocols are
      // NOT auto-resumed — re-enrollment is a clinician decision on the dashboard.
      await patientRepository.setOptOut(patient.id, false);
      await consentRepository.logConsentEvent({
        patientId: patient.id,
        event: 'opt_in',
        channel: 'sms',
        reason: `START keyword ("${normalizedBody}")`,
      });

      const welcomeMessage =
        "Welcome back to MedComm Consult heart failure monitoring. We're here to support you. Reply HELP for assistance or STOP to cancel.";

      await messageRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        content: welcomeMessage,
        channel: 'sms',
        createdAt: new Date(),
      });

      if (await replyAllowedForDemoOrg(patient, from, 'start_keyword')) {
        await smsClient.sendSMS({
          to: from,
          body: welcomeMessage,
        });
      }

      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // Handle HELP keyword
    if (normalizedBody === 'HELP' || normalizedBody === 'INFO') {
      logger.info('HELP keyword received', { from });
      const patient = await patientRepository.findOrCreate(from);

      const helpMessage =
        'MedComm Consult: Heart failure monitoring support. Msg frequency varies. For help, contact your healthcare provider. Reply STOP to cancel. Msg&data rates may apply.';

      await messageRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        content: helpMessage,
        channel: 'sms',
        createdAt: new Date(),
      });

      if (await replyAllowedForDemoOrg(patient, from, 'help_keyword')) {
        await smsClient.sendSMS({
          to: from,
          body: helpMessage,
        });
      }

      // Symptom check (D17): HELP while a chest or breathing check is open is
      // also "unsure" on its danger screen, so it ends RED; the keyword reply
      // above still goes out. Flag first: null when inactive.
      const helpRedText = await smsHelpKeyword(patient);
      if (helpRedText) {
        await messageRepository.create({ patientId: patient.id, direction: 'outbound', content: helpRedText, channel: 'sms', createdAt: new Date() });
        if (await replyAllowedForDemoOrg(patient, from, 'symptom_check_help_red')) {
          await smsClient.sendSMS({ to: from, body: helpRedText });
        }
      }

      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // FEATURE_DISCHARGE_PHOTOS: a "Yes" that answers Heather's ask for the
    // discharge papers (or comes with a photo) goes to Heather, not to the
    // enrollment reply. Flag off: no lookup, the branch below is unchanged.
    const photoYesBypass =
      isDischargePhotosEnabled() && isYesKeyword(body)
        ? await shouldBypassYesForPatient({
            patient: (await patientRepository.findBestByPhoneForInbound(from))?.patient ?? null,
            body,
            hasMedia: inboundMedia.length > 0,
          })
        : false;

    // Handle YES keyword (double opt-in confirmation). Only when the opt-in
    // request is the last thing we texted; otherwise "yes" answers Heather's
    // question and falls through to her (see sms-enrollment-confirmation.ts).
    const yesMatch =
      normalizedBody === 'YES' || normalizedBody === 'Y' || normalizedBody === 'CONFIRM'
        ? (await patientRepository.findBestByPhoneForInbound(from))?.patient
        : undefined;
    const yesIsEnrollmentConfirmation = yesMatch
      ? isAwaitingEnrollmentConfirmation(await messageRepository.findByPatientId(yesMatch.id, 10))
      : false;
    if (yesMatch && !yesIsEnrollmentConfirmation && !photoYesBypass) {
      logger.info('YES is a conversation reply, not an opt-in confirmation; passing to Heather', {
        patientId: yesMatch.id,
      });
    }
    if (!photoYesBypass && yesMatch && yesIsEnrollmentConfirmation) {
      logger.info('YES confirmation received', { patientId: yesMatch.id });
      const patient = yesMatch;

      const confirmMessage =
        "Thank you for confirming! You're now enrolled in MedComm Consult heart failure monitoring. We'll check in regularly. Reply HELP for assistance or STOP to cancel.";

      await messageRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        content: confirmMessage,
        channel: 'sms',
        createdAt: new Date(),
      });

      if (await replyAllowedForDemoOrg(patient, from, 'yes_keyword')) {
        await smsClient.sendSMS({
          to: from,
          body: confirmMessage,
        });
      }

      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // Find or create patient. patients.phone is not unique (a test cohort puts
    // several synthetic patients on one tester's phone; "start over" copies
    // reuse the phone), so with several rows the reply goes to the patient we
    // texted last. One row (every real patient): that same row, as before.
    // Dec 16, 2026: a number on no patient row goes to the test patient of its
    // newest /try run (FEATURE_TESTER_WORKFLOW first, no I/O when off), before
    // findOrCreate. Real patients always win (lib/inbound-sms-patient.ts).
    const { patient, inboundMatch, testerRun } = await resolveInboundSmsPatient(from, realInboundSmsPatientDeps());
    if (testerRun) {
      logger.info('Inbound SMS matched to a tester run', { callflowEvent: 'sms.inbound.tester_run', patientId: patient.id });
    }
    if (inboundMatch && inboundMatch.candidateCount > 1) {
      // Ids only, never the phone.
      logger.info('Inbound SMS phone is shared by several patients; picked one', {
        callflowEvent: 'sms.inbound.shared_phone_resolved',
        patientId: patient.id,
        candidatePatientIds: inboundMatch.candidateIds,
        candidateCount: inboundMatch.candidateCount,
        resolvedBy: inboundMatch.resolvedBy,
      });
    }
    logger.info('Patient identified', { patientId: patient.id, phone: patient.phone });
    // FEATURE_DISCHARGE_PHOTOS: the photo lane, read once. Flag first (no I/O off).
    const photoLane = await isDischargePhotosLanePatient(patient);

    // Check for active motivation session
    const motivationProfile = await motivationProfileRepository.findByPatientId(patient.id);

    if (
      motivationProfile &&
      motivationProfile.status === 'in_progress' &&
      // Symptom check (invariant 18): a reply to an open check, a floor sign or
      // a checked symptom leaves the motivation agent for the normal path.
      !(await smsCheckTakesMessage(patient, body, {}, { includeNewMentions: true }))
    ) {
      logger.info('Routing to Motivation Agent', { patientId: patient.id });

      // Reconstruct state from profile or transcript
      // For now, we'll assume the agent manages state via the transcript we pass
      // But wait, the agent expects a MotivationState object.
      // We need to persist this state.
      // Simplified approach: We'll store the state in the motivation_profiles table if we added a column,
      // but we didn't add a 'state' column.
      // Let's use the 'barriers' column to store the whole state for now or just re-build it?
      // Actually, the plan said "Show how this state is persisted or reconstructed from transcripts."
      // Reconstructing from full transcript might be expensive.
      // Let's assume we can store the state in a temporary way or just use the profile data we have.

      // Better approach for this MVP:
      // 1. Retrieve the last X messages to rebuild context
      // 2. Or, just use the 'values', 'healthGoals' etc from the profile as the current state

      // Let's instantiate the agent
      const motivationAgent = new MotivationAgent(openaiClient);

      // Rebuild state from profile
      // We need to fetch the conversation history for this session.
      // Let's assume the last N messages since 'in_progress' status are part of it.
      // For simplicity, we'll just pass the recent conversation history.

      const recentMessages = await messageRepository.findByPatientId(patient.id, 20); // Get last 20
      const transcript = recentMessages.reverse().map((m) => ({
        role: m.direction === 'inbound' ? 'user' : 'assistant',
        content: m.content,
      })) as ChatCompletionMessageParam[];

      const currentState: MotivationState = {
        stage: 'rapport', // Default, logic to determine stage would be better but complex for MVP
        ttmStage: ((motivationProfile as { ttmStage?: string }).ttmStage as TTMStage) || 'unknown',
        // We could try to infer stage or just let the agent figure it out from history?
        // The agent prompt says "Your conversation has 5 stages".
        // If we pass the transcript, the LLM *should* be able to pick up where it left off.
        values: motivationProfile.values || [],
        healthGoals: motivationProfile.healthGoals || [],
        barriers: (motivationProfile.barriers as Record<string, string[]>) || {},
        importanceScore: motivationProfile.importanceScore || undefined,
        confidenceScore: motivationProfile.confidenceScore || undefined,
        preferredSupportStyle: motivationProfile.preferredSupportStyle || undefined,
        transcript: transcript,
      };

      const result = await motivationAgent.processMessage(body, currentState);

      // Save inbound message
      await messageRepository.create({
        patientId: patient.id,
        direction: 'inbound',
        content: body,
        channel: 'sms',
        twilioSid,
        createdAt: new Date(),
      });

      // Save outbound message
      await messageRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        content: result.reply,
        channel: 'sms',
        createdAt: new Date(),
      });

      // Send SMS
      if (await replyAllowedForDemoOrg(patient, from, 'motivation_reply')) {
        await smsClient.sendSMS({
          to: from,
          body: result.reply,
        });
      }

      // Update profile with new data
      await motivationProfileRepository.update(motivationProfile.id, {
        values: result.updatedState.values,
        healthGoals: result.updatedState.healthGoals,
        barriers: result.updatedState.barriers,
        importanceScore: result.updatedState.importanceScore,
        confidenceScore: result.updatedState.confidenceScore,
        preferredSupportStyle: result.updatedState.preferredSupportStyle,
        status: result.updatedState.stage === 'complete' ? 'completed' : 'in_progress',
      });

      if (result.isEscalation) {
        // Handle escalation (notify CM, etc.)
        // For now, the agent reply already contains the safety message.
        // We might want to trigger the standard escalation flow too?
        // Let's log it.
        logger.warn('Escalation detected during motivation intake', { patientId: patient.id });
      }

      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // FEATURE_DISCHARGE_PHOTOS: a Twilio retry of a photo message already
    // recorded gets no second row and no second reply.
    if (photoLane && inboundMedia.length > 0 && twilioSid && (await isRetryDelivery({ twilioSid }))) {
      logger.info('Duplicate photo delivery ignored', {
        callflowEvent: 'discharge_photos.retry_ignored',
        patientId: patient.id,
      });
      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // Normal flow continues below...
    replyPatient = patient;
    // Save inbound message.
    // `content` is NOT NULL, and a photo-only MMS has no text — so a
    // placeholder keeps the transcript readable instead of showing a blank
    // turn. The photo itself lives in `message_media`, not here.
    const inboundMessage = await messageRepository.create({
      patientId: patient.id,
      direction: 'inbound',
      content: body || (inboundMedia.length > 0 ? '[photo]' : ''),
      channel: 'sms',
      twilioSid,
      createdAt: new Date(),
    });

    // Inbound photos (FEATURE_PATIENT_PHOTOS, off by default). Awaited, not
    // fire-and-forget: the decision drives what Heather says back on THIS turn,
    // and discharge text read here is context for the reply. It never throws.
    let photoIntake: Awaited<ReturnType<typeof intakeInboundPhotos>> | null = null;
    // FEATURE_DISCHARGE_PHOTOS (photo lane only): pages are queued for the
    // background reader (no OCR here) and attached to a packet.
    let photoPages: AttachDocumentPagesResult | null = null;
    if (photoLane && inboundMedia.length > 0 && inboundMessage?.id) {
      const lanePackets = await loadLanePackets(patient.id);
      const documentRows: Array<{ id: string }> = [];
      const bodyRows: Array<{ id: string }> = [];
      photoIntake = await intakeInboundPhotos({
        patientId: patient.id,
        messageId: inboundMessage.id,
        twilioMessageSid: twilioSid,
        media: inboundMedia,
        caption: body,
        expectingDocument: hasOpenRequest(lanePackets, new Date()),
        language: patient.language === 'es' ? 'es' : 'en',
        deferExtraction: true,
        onRow: (row) => {
          if (row.kind === 'discharge_document') documentRows.push({ id: row.id });
          else if (row.kind === 'wound_or_site') bodyRows.push({ id: row.id });
        },
      }).catch((error) => {
        logger.error('Inbound photo intake failed', error, { patientId: patient.id });
        return null;
      });
      if (documentRows.length > 0) {
        photoPages = await attachDocumentPages({ patient, rows: documentRows, caption: body });
      }
      for (const row of bodyRows) {
        await raiseBodyPhotoItem({ patient, mediaId: row.id });
      }
    } else if (inboundMedia.length > 0 && inboundMessage?.id) {
      photoIntake = await intakeInboundPhotos({
        patientId: patient.id,
        messageId: inboundMessage.id,
        twilioMessageSid: twilioSid,
        media: inboundMedia,
        caption: body,
        language: patient.language === 'es' ? 'es' : 'en',
        deps: {
          // The ONLY path that reads an image, and it is reached only for a
          // photo the patient said is paperwork. Reuses the same vision OCR
          // the discharge upload uses.
          extractDocumentText: async (item) => {
            const { buffer, contentType } = await fetchTwilioMedia(item);
            return ocrDocumentBuffer(buffer, contentType, 'discharge-photo');
          },
        },
      }).catch((error) => {
        logger.error('Inbound photo intake failed', error, { patientId: patient.id });
        return null;
      });
    }

    // FEATURE_DISCHARGE_PHOTOS: the answer to "what does this show?" about an
    // earlier photo reclassifies it (paperwork is read; a body photo goes to a person).
    if (photoLane && inboundMedia.length === 0) {
      const askMatch = await matchAskWhatItIsReply({ patient, body, hasMedia: false });
      if (askMatch) {
        const answered = await applyAskWhatItIsReply(askMatch);
        if (answered.kind === 'discharge_document' && answered.attach.packetId) {
          photoPages = answered.attach;
          photoIntake = {
            stored: 0,
            action: { kind: 'extract_document', reason: 'The patient said the earlier photo is paperwork.' },
            extractedText: null,
          };
        } else if (answered.kind === 'wound_or_site') {
          photoIntake = { stored: 0, action: answered.overrideAction, extractedText: null };
        }
      }
    }

    // Determine the active conversation (reuse latest SMS transcript only — not voice/web)
    let activeConversationId: string | undefined;
    const latestSmsTranscript = await transcriptRepository.findLatestByPatientIdAndChannel(
      patient.id,
      'sms'
    );
    if (latestSmsTranscript && isRecentSmsTranscript(latestSmsTranscript)) {
      activeConversationId = latestSmsTranscript.conversationId;
    }

    // Get or create conversation
    const { conversationId, messages, transcriptId } = await conversationManager.getConversation(
      patient.id,
      activeConversationId
    );

    // Jev second reader (SECOND_READER_MODE, default off): independent read of the inbound
    // text. Fire-and-forget; never awaited, never blocks the Twilio response. The runner
    // sanitizes SMS text before it goes anywhere and records the injection flag on the row.
    void getSecondReaderRunner()
      .observePatientTurn({
        patientId: patient.id,
        transcriptId,
        conversationId,
        channel: 'sms',
        language: patient.language ?? undefined,
        latestTurn: body,
        recentTurns: messages
          .filter(
            (message): message is { role: 'user' | 'assistant'; content: string } =>
              (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string'
          )
          .slice(-4),
        livePatientTurns: [
          ...messages.flatMap((message) =>
            message.role === 'user' && typeof message.content === 'string' ? [message.content] : []
          ),
          body,
        ],
        hasActiveEscalation: conversationManager.getEscalationState(conversationId).detected,
      })
      .catch((error) => logger.error('Second reader patient turn failed', error, { patientId: patient.id }));

    // FEATURE_DISCHARGE_PHOTOS: paperwork with no question gets a short fixed
    // acknowledgement (no model call); the background worker reads it and
    // texts the answer. Flag off / off the lane: photoPages is null.
    if (
      photoPages?.packetId &&
      photoIntake?.action?.kind === 'extract_document' &&
      !captionNeedsConversation(body) &&
      // Symptom check (invariant 18): a reply to an open check is never swallowed by the ack.
      !(await smsCheckTakesMessage(patient, body))
    ) {
      const ackText = await claimAckText({ patient, packetId: photoPages.packetId, allOverLimit: photoPages.allOverLimit });
      let ackTranscriptId = transcriptId;
      if (ackText) {
        await messageRepository.create({
          patientId: patient.id,
          direction: 'outbound',
          content: ackText,
          channel: 'sms',
          createdAt: new Date(),
        });
        // Handed off right before the send (same place as the normal reply), so
        // a throw before this point still gets the never-silent fallback text.
        replyHandedOff = true;
        if (await replyAllowedForDemoOrg(patient, from, 'discharge_photo_ack')) {
          await smsClient.sendSMS({ to: from, body: ackText });
        }
        if (activeConversationId && messages.some((message) => message.role === 'system')) {
          const userTurn = body.trim() ? `[photo] ${body.trim()}` : '[photo]';
          const withAck = conversationManager.addMessage(
            conversationManager.addMessage(messages, 'user', userTurn),
            'assistant',
            ackText
          );
          ackTranscriptId = await conversationManager.saveConversation(
            patient.id,
            conversationId,
            withAck,
            transcriptId,
            undefined,
            'sms'
          );
        }
        logger.info('Discharge photo acknowledged', {
          callflowEvent: 'discharge_photos.ack_sent',
          patientId: patient.id,
          packetId: photoPages.packetId,
        });
      }
      if (body.trim()) {
        await maybeCreateListenerEscalation(patient.id, transcriptId, body, 'sms webhook');
      }
      await kickPhotoWork(patient.id);
      if (ackTranscriptId) {
        const emittedTranscriptId = ackTranscriptId;
        setImmediate(() => emitTranscriptUpdated(emittedTranscriptId));
      }
      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }
    if (photoPages?.packetId) {
      // The caption needs a real reply; the pages are still read in the background.
      await kickPhotoWork(patient.id);
    }

    // Build system prompt with patient context using HFPromptBuilder
    let currentMessages = messages;

    // ED text lane (ED_SESSION_FIX_PLAN 2026-09-28, P1-3): an ED patient's text
    // is answered by the ED text persona, built from the same discharge facts
    // the ED calls use. Everyone else (HF) gets exactly today's prompt.
    const onEdSmsLane = isEdSmsLanePatient(patient);

    // Fetch memories, HF profile, and medications table in parallel
    const [memoryPromptState, hfProfile, medsTableMeds, appointmentFollowupContext, edSmsDischarge] = await Promise.all([
      buildPatientMemoryAgenda(patient.id),
      fetchHfProfile(patient.id),
      fetchPatientMedications(patient.id),
      // Appointment follow-up loop: what Heather already texted about an upcoming
      // or just-passed appointment, so a reply is answered in context. Undefined
      // unless FEATURE_APPOINTMENT_FOLLOWUP is on and a loop is near.
      buildFollowupConversationContext(patient.id, {
        language: patient.language === 'es' ? 'es' : 'en',
      }).catch(() => undefined),
      // ED text lane only; never throws (an empty context on failure).
      onEdSmsLane ? buildEdDischargeContextForPatient(patient.id) : Promise.resolve(undefined),
    ]);
    const withAppointmentFollowup = (prompt: string): string =>
      appointmentFollowupContext ? `${prompt}\n\n${appointmentFollowupContext}` : prompt;
    // The ED text prompt, when this texter is on the ED lane; null for HF.
    const edSmsPrompt = edSmsDischarge
      ? withAppointmentFollowup(
          buildEdSmsSystemPrompt(edSmsDischarge.context, patient.language === 'es' ? 'es' : 'en', {
            // ED_WHERE_TO_GO (WS-B, switch first): the WHERE TO GO and numbers blocks.
            ...(isEdWhereToGoEnabled()
              ? {
                  whereToGo: whereToGoPromptBlocks({
                    inputs: edSmsDischarge.whereToGo,
                    context: edSmsDischarge.context,
                    language: patient.language === 'es' ? 'es' : 'en',
                    setting: 'at_home',
                    channel: 'sms',
                  }),
                }
              : {}),
          })
        )
      : null;
    // Every place below that builds the HF text prompt goes through this, so
    // an ED texter never gets the HF persona and HF is unchanged byte for byte
    // (the HF builder only runs for HF). Pinned in sms-webhook-prompt-lane.test.ts.
    const smsSystemPrompt = (buildHfPrompt: () => string): string =>
      edSmsPrompt ?? withAppointmentFollowup(buildHfPrompt());
        const hfContext = hfProfile
          ? extractHfProfileContext(hfProfile, { caseContext: patient.caseContext ?? null })
          : null;

    let diseasePhase: string | undefined;
    let fullPatientContext: PatientContext | undefined;

    if (patient.caseContext) {
      try {
        const caseContext = JSON.parse(patient.caseContext);

        // Build comprehensive history from all caseContext fields
        const historyParts: string[] = [];
        if (caseContext.backgroundInfo) historyParts.push(caseContext.backgroundInfo);
        if (caseContext.socialContext)
          historyParts.push(`Social context: ${caseContext.socialContext}`);
        if (caseContext.familyInfo) historyParts.push(`Family: ${caseContext.familyInfo}`);
        if (caseContext.emotionalState)
          historyParts.push(`Emotional state: ${caseContext.emotionalState}`);
        if (caseContext.caseManagerNotes)
          historyParts.push(`Case manager notes: ${caseContext.caseManagerNotes}`);
        if (caseContext.diseasePhase)
          historyParts.push(`Disease phase: ${caseContext.diseasePhase}`);
        if (caseContext.ejectionFraction)
          historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
        if (caseContext.keyConcerns?.length)
          historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
        if (caseContext.recentHospitalizations?.length) {
          const hospInfo = caseContext.recentHospitalizations
            .map((h: { date: string; reason: string }) => `${h.date}: ${h.reason}`)
            .join('; ');
          historyParts.push(`Recent hospitalizations: ${hospInfo}`);
        }
        appendCaseContextHistoryFields(caseContext as Record<string, unknown>, historyParts);

        // Merge HF profile clinical data into history
        const caseContextMeds: string[] = caseContext.medications || [];
        if (hfContext?.clinicalSummary)
          historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
        if (hfContext?.briefNarrative)
          historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);

        // Merge medications from all sources
        const medications = mergePatientMedications(
          patient,
          medsTableMeds,
          caseContextMeds,
          hfContext?.medications || []
        );

        // Build PatientContext for HFPromptBuilder
        fullPatientContext = {
          firstName: patient.firstName || caseContext.firstName,
          lastName: patient.lastName || caseContext.lastName,
          dateOfBirth: extractDateOfBirthFromCaseContext(caseContext as Record<string, unknown>),
          age: hfContext?.age,
          medications,
          history:
            historyParts.join('\n\n') ||
            caseContext.backgroundInfo ||
            'No detailed history provided',
          condition: 'heart failure',
          rawDocument: JSON.stringify(caseContextForModel(caseContext), null, 2),
          patientMemoryContext: memoryPromptState.criticalContext,
          hfClinicalSummary: hfContext?.clinicalSummary,
          hfSocialDeterminants: hfContext?.socialDeterminants,
          hfDischargeInstructions: hfContext?.dischargeInstructions,
          hfBriefNarrative: hfContext?.briefNarrative,
          hfFullProfileText: hfContext?.fullProfileText,
          ...patientRowFieldsForPromptContext(patient),
        };

        diseasePhase = caseContext.diseasePhase || patient.diseasePhase;

        // Build system prompt using HFPromptBuilder (the ED text prompt on the ED lane)
        const enhancedPrompt = smsSystemPrompt(() =>
          buildSystemPromptWithEscalations(
            HFPromptBuilder.build({
              language: (patient.language as 'en' | 'es') || 'en',
              channel: 'sms',
              diseasePhase,
              patientContext: fullPatientContext,
              includeTools: true,
            }),
            diseasePhase
          )
        );

        logger.info('Building system prompt with patient context for SMS', {
          patientId: patient.id,
          hasMedications: fullPatientContext?.medications?.length || 0 > 0,
          medicationCount: fullPatientContext?.medications?.length || 0,
          medications: fullPatientContext?.medications,
          diseasePhase,
          historyLength: fullPatientContext?.history?.length || 0,
        });

        // Always update/add system prompt with patient context
        if (currentMessages.length === 0) {
          currentMessages = conversationManager.addMessage(
            currentMessages,
            'system',
            enhancedPrompt
          );
          logger.info('Added system prompt with patient context to new SMS conversation', {
            patientId: patient.id,
          });
        } else {
          const systemMessageIndex = currentMessages.findIndex((msg) => msg.role === 'system');
          if (systemMessageIndex >= 0) {
            (currentMessages[systemMessageIndex] as { role: 'system'; content: string }).content =
              enhancedPrompt;
            logger.info('Updated existing system prompt with patient context for SMS', {
              patientId: patient.id,
            });
          } else {
            currentMessages = [
              { role: 'system' as const, content: enhancedPrompt },
              ...currentMessages,
            ];
            logger.info('Added system prompt with patient context to existing SMS conversation', {
              patientId: patient.id,
            });
          }
        }
      } catch (e) {
        logger.warn('Failed to parse patient case context for SMS', {
          patientId: patient.id,
          error: (e as Error).message,
        });
        // Fallback: use HF profile data if caseContext parsing fails
        if (currentMessages.length === 0) {
          const historyParts: string[] = [];
          if (hfContext?.clinicalSummary)
            historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
          if (hfContext?.briefNarrative)
            historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
          fullPatientContext = {
            firstName: patient.firstName || undefined,
            age: hfContext?.age,
            medications: mergePatientMedications(patient, medsTableMeds, [], hfContext?.medications || []),
            history: historyParts.join('\n\n') || 'No detailed history provided',
            condition: 'heart failure',
            patientMemoryContext: memoryPromptState.criticalContext,
            hfClinicalSummary: hfContext?.clinicalSummary,
            hfSocialDeterminants: hfContext?.socialDeterminants,
            hfDischargeInstructions: hfContext?.dischargeInstructions,
            hfBriefNarrative: hfContext?.briefNarrative,
            hfFullProfileText: hfContext?.fullProfileText,
            ...patientRowFieldsForPromptContext(patient),
          };
          const enhancedPrompt = smsSystemPrompt(() =>
            buildSystemPromptWithEscalations(
              HFPromptBuilder.build({
                language: (patient.language as 'en' | 'es') || 'en',
                channel: 'sms',
                patientContext: fullPatientContext,
                includeTools: true,
              })
            )
          );
          currentMessages = conversationManager.addMessage(
            currentMessages,
            'system',
            enhancedPrompt
          );
        }
      }
    } else {
      // No caseContext — use HF profile data if available
      if (!fullPatientContext) {
        const historyParts: string[] = [];
        if (hfContext?.clinicalSummary)
          historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
        if (hfContext?.briefNarrative)
          historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
        fullPatientContext = {
          firstName: patient.firstName || undefined,
          age: hfContext?.age,
          medications: mergePatientMedications(patient, medsTableMeds, [], hfContext?.medications || []),
          history: historyParts.join('\n\n') || 'No detailed history provided',
          condition: 'heart failure',
          patientMemoryContext: memoryPromptState.criticalContext,
          hfClinicalSummary: hfContext?.clinicalSummary,
          hfSocialDeterminants: hfContext?.socialDeterminants,
          hfDischargeInstructions: hfContext?.dischargeInstructions,
          hfBriefNarrative: hfContext?.briefNarrative,
          hfFullProfileText: hfContext?.fullProfileText,
          ...patientRowFieldsForPromptContext(patient),
        };
      }
      if (currentMessages.length === 0) {
        diseasePhase = patient.diseasePhase ?? undefined;
        const enhancedPrompt = smsSystemPrompt(() =>
          buildSystemPromptWithEscalations(
            HFPromptBuilder.build({
              language: (patient.language as 'en' | 'es') || 'en',
              channel: 'sms',
              diseasePhase,
              patientContext: fullPatientContext,
              includeTools: true,
            })
          )
        );
        currentMessages = conversationManager.addMessage(currentMessages, 'system', enhancedPrompt);
      }
    }

    // ED text lane: the two fallback branches above only write a system prompt
    // into a NEW conversation, so a thread that started under the HF persona
    // (before this fix) would keep it. Replace it on every ED turn.
    if (edSmsPrompt) {
      const systemIndex = currentMessages.findIndex((msg) => msg.role === 'system');
      currentMessages =
        systemIndex >= 0
          ? currentMessages.map((msg, i) => (i === systemIndex ? { role: 'system' as const, content: edSmsPrompt } : msg))
          : [{ role: 'system' as const, content: edSmsPrompt }, ...currentMessages];
      logger.info('SMS answered with the ED text persona', {
        callflowEvent: 'sms.ed_lane.prompt',
        patientId: patient.id,
      });
    }

    // Symptom check (FEATURE_SYMPTOM_CHECK; null = inactive, today's path):
    // the deterministic step before the model. Today's rubric listener then
    // reads the text with the checked mentions removed (the whole text for a
    // floor sign, whose page is linked to the check).
    const previousAssistantTurn = [...currentMessages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string')?.content;
    smsCheck = await beginSmsSymptomCheck({
      patient,
      transcriptId,
      conversationKey: transcriptId ?? conversationId,
      body,
      builtLane: edSmsPrompt ? 'ed' : 'non_ed',
      edConditionIds: edSmsDischarge?.edKnowledge?.conditionIds ?? null,
      warningSigns: edSmsDischarge?.context.warningSymptoms ?? null,
      whereToGo: isEdWhereToGoEnabled() && edSmsDischarge ? smsWhereToGoConversation(edSmsDischarge.whereToGo, patient.language) : null,
      previousAssistantTurn: typeof previousAssistantTurn === 'string' ? previousAssistantTurn : null,
    });
    // FEATURE_SYMPTOM_CHECK (dark): the ED text prompt is rebuilt every turn, so
    // its lines that send a bare chest pain to 911 are fixed here (HF texts keep
    // their persisted prompt; the policy rides smsSystemExtra for both).
    if (smsCheck && edSmsPrompt) {
      const check = smsCheck;
      currentMessages = currentMessages.map((msg) =>
        msg.role === 'system' && typeof msg.content === 'string' ? { ...msg, content: check.rewritePrompt(msg.content) } : msg
      );
    }

    // Add patient message
    currentMessages = conversationManager.addMessage(currentMessages, 'user', body);
    // Triage decision live for this ED text (Nov 25, 2026, step 5; demo and
    // clinical-studio by default): the symptom tool decides. Off = today's path.
    const smsTriageLive =
      onEdSmsLane && Boolean(edSmsDischarge?.edKnowledge) && !smsCheck
        ? await isTriageDecisionLiveForText({
            patientId: patient.id,
            organizationId: patient.organizationId ?? null,
            edLane: true,
            symptomCheckActive: false,
          }).catch(() => false)
        : false;
    // With the decision live, the keyword listener alerts at once only for a
    // sign on the 9-1-1 list. Any other warning word waits for the decision;
    // if Heather does not run the symptom tool on this text, the listener's
    // alert is raised exactly as today (deferredListenerAlert below), so a text
    // is never less covered than before.
    let deferredListenerAlert: (() => Promise<unknown>) | null = null;
    let listenerCandidate: Awaited<ReturnType<typeof maybeCreateListenerEscalation>>;
    if (smsCheck) {
      listenerCandidate = await maybeCreateListenerEscalation(patient.id, transcriptId, body, 'sms webhook', smsCheck.listenerText);
    } else if (smsTriageLive && universalFloorNet(body) === null && clinicalMonitoringListener.selectEscalationCandidate(body)) {
      listenerCandidate = null;
      deferredListenerAlert = () => maybeCreateListenerEscalation(patient.id, transcriptId, body, 'sms webhook (no triage decision this text)');
      logger.info('Text warning word held for the triage decision', {
        callflowEvent: 'triage_decision.sms_listener_deferred',
        patientId: patient.id,
        transcriptId,
      });
    } else {
      listenerCandidate = await maybeCreateListenerEscalation(patient.id, transcriptId, body, 'sms webhook');
    }
    const raiseDeferredListenerAlert = async (why: string) => {
      const raise = deferredListenerAlert;
      deferredListenerAlert = null;
      if (!raise) return;
      logger.info('Held text warning word raised as today', { callflowEvent: 'triage_decision.sms_listener_raised', patientId: patient.id, transcriptId, why });
      await raise().catch((error: unknown) =>
        logger.error('Held text warning word could not be raised', error, { patientId: patient.id, transcriptId })
      );
    };
    if (smsCheck) await smsCheck.afterListener(listenerCandidate);

    // ED pilot program (6.6.1, D8, behind ED_SAFETY_OPS): outside the ED active
    // hours an ED text gets a short fixed reply and no model turn, AFTER the
    // listener escalation above and the deterministic ED detectors inside
    // (a 911-level text gets the 911 reply and an alert). A reply within an
    // hour of a safety text takes the normal path. Null = the normal path.
    // Symptom check: a reply to an OPEN check is answered by the check, after hours too.
    const edAfterHours = onEdSmsLane && !smsCheck?.ownsTurn
      ? await decideEdAfterHoursReply({
          patient,
          transcriptId,
          body,
          listenerLevel: listenerCandidate?.level ?? null,
          assess: async () => {
            const edKnowledge = edSmsDischarge?.edKnowledge;
            return edKnowledge
              ? handleAssessEdSymptom({ patientWords: body }, edKnowledge, {
                  patientId: patient.id,
                  organizationId: patient.organizationId ?? null,
                  channel: 'sms',
                  // Nov 27, 2026: after-hours texts follow the same decision (floor, then ask first).
                  ...(smsTriageLive ? { triageDecision: true } : {}),
                  sessionId: transcriptId,
                  transcriptId,
                  turnRef: 'after-hours',
                  ...(isEdWhereToGoEnabled() && edSmsDischarge?.whereToGo
                    ? { whereToGo: smsWhereToGoConversation(edSmsDischarge.whereToGo, patient.language) }
                    : {}),
                })
              : null;
          },
          whereToGo:
            isEdWhereToGoEnabled() && edSmsDischarge ? smsWhereToGoConversation(edSmsDischarge.whereToGo, patient.language) : null,
          process: (pid, tid, args, aiResponse, options) =>
            'returnDetailed' in options
              ? processEscalationToolCall(pid, tid, args, aiResponse, { ...options, raisedBy: 'ed_after_hours' })
              : processEscalationToolCall(pid, tid, args, aiResponse, { ...options, raisedBy: 'ed_after_hours' }),
        })
      : null;
    if (edAfterHours) {
      // The after-hours reply has no model turn: a held warning word is raised now.
      await raiseDeferredListenerAlert('after_hours_reply');
      const afterHoursText = edAfterHours.reply;
      await messageRepository.create({
        patientId: patient.id,
        direction: 'outbound',
        content: afterHoursText,
        channel: 'sms',
        createdAt: new Date(),
      });
      replyHandedOff = true;
      if (await replyAllowedForDemoOrg(patient, from, 'ed_after_hours_reply')) {
        await smsClient.sendSMS({ to: from, body: afterHoursText });
      }
      const afterHoursTranscriptId = await conversationManager.saveConversation(
        patient.id,
        conversationId,
        conversationManager.addMessage(currentMessages, 'assistant', afterHoursText),
        transcriptId,
        undefined,
        'sms'
      );
      if (afterHoursTranscriptId) {
        const emittedTranscriptId = afterHoursTranscriptId;
        setImmediate(() => emitTranscriptUpdated(emittedTranscriptId));
      }
      res.type('text/xml');
      res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }

    // Truncate if needed to manage token limits
    currentMessages = conversationManager.truncateConversation(currentMessages, 20);

    // ED transitions (FEATURE_ED_TRANSITIONS, dark): the lane answer for THIS
    // conversation, read once and reused for both the tool list below and the
    // tool dispatch further down. Flag-first, so an HF text costs no lookup
    // with the flag off.
    const onEdTransitionsLane = await isEdTransitionsConversation(patient.id);

    // FEATURE_ED_KNOWLEDGE_BANK: an ED patient's texts are answered from Brock's
    // bank (policy block + assess_ed_symptom). Flag-first inside; undefined for
    // everyone else, so their messages and tool list are unchanged. The block
    // rides this call only and is never persisted into the conversation.
    // FEATURE_ED_TEACHBACK_V2 rides the same lookup: an ED patient's text thread
    // reinforces their top open teach-back gap once (English only).
    const smsEdResult =
      (isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK') || isFeatureEnabled('FEATURE_ED_TEACHBACK_V2')) &&
      isEdPatientRecord(patient)
        ? (edSmsDischarge ?? (await buildEdDischargeContextForPatient(patient.id)))
        : undefined;
    const smsEdKnowledge = smsEdResult?.edKnowledge;
    const smsReinforcement =
      smsEdResult?.teachBackV2 && (patient.language ?? 'en').toLowerCase().startsWith('en')
        ? buildReinforcementBlock(smsEdResult.teachBackV2.gaps, smsEdResult.teachBackV2.keyPoints)
        : null;
    const smsEdKnowledgeBlock =
      [smsEdKnowledge ? edKnowledgeSmsBlock(smsEdKnowledge) : null, smsReinforcement].filter(Boolean).join('\n\n') || null;

    // Close the loop (FEATURE_CARE_LOOPS, dark): the discharge-plan block and the
    // two care-loop tools, for care-loops lane patients only. Flag-first inside;
    // null for everyone else, so their messages and tool list are unchanged.
    const smsCareLoops = await loadCareLoopConversationContext(patient.id, {
      channel: 'sms',
      language: patient.language,
    });
    // FEATURE_DISCHARGE_PHOTOS: the patient-sent papers block and the two photo
    // tools, for photo-lane patients only. null for everyone else.
    const smsPhotoContext = photoLane
      ? await loadDischargePhotoConversationContext(patient.id, { channel: 'sms', language: patient.language })
      : null;
    // FEATURE_PATIENT_SUMMARY: the after-call summary text sent in the last 48 h,
    // so a reply about it has context. null (byte-identical) otherwise.
    const smsPatientSummaryBlock = await loadPatientSummarySmsContext(patient.id);
    const smsSystemExtra =
      [
        smsEdKnowledgeBlock,
        smsCareLoops?.promptBlock,
        smsPhotoContext?.promptBlock,
        smsCheck?.systemBlock(listenerCandidate),
        smsPatientSummaryBlock,
        smsTriageLive ? TRIAGE_LIVE_TEXT_BLOCK : null,
      ]
        .filter(Boolean)
        .join('\n\n') || null;

    // Get AI response with patient-facing tools. The global list carries
    // record_coverage_status whenever the flag is on; it is withheld from every
    // patient who is not on the transitions lane, because a tool schema is
    // prompt text and HF / WCM study conversations must not see it.
    // Only tools the dispatch below runs are offered by text (lib/sms-tools.ts):
    // call-only tools are left out, never answered with a silent "Done.".
    // ED text lane: no weight/fluid tools (as on the ED calls).
    const smsLaneTools = smsTools(filterToolsForPatientLane(getPatientFacingAITools(), onEdTransitionsLane));
    const aiResult = await openaiClient.chat({
      feature: 'sms_reply',
      usageContext: { patientId: patient.id, transcriptId },
      messages: smsSystemExtra
        ? [...currentMessages.slice(0, -1), { role: 'system' as const, content: smsSystemExtra }, ...currentMessages.slice(-1)]
        : currentMessages,
      temperature: 0.7,
      maxTokens: 500,
      tools: [
        // FEATURE_SYMPTOM_CHECK (dark): create_escalation gains floorSign while the check runs on this text.
        ...((smsCheck ? smsCheck.decorateChatTools : <T,>(t: T[]) => t)(edSmsPrompt ? withoutEdSmsWithheldTools(smsLaneTools) : smsLaneTools)).map((tool) =>
          // FEATURE_ED_EPISODE_TRACKING: the pilot's texts say which visit, too.
          smsEdKnowledge && isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING') && tool.function.name === APPOINTMENT_STATUS_TOOL_NAME
            ? getAppointmentStatusTool({ edEpisodeTracking: true })
            : tool
        ),
        // FEATURE_SYMPTOM_CHECK (dark): the symptom check variant while the check runs chest on this text.
        ...(smsEdKnowledge && smsEdKnowledgeBlock
          ? smsTriageLive
            ? withTriageDecisionTool([assessEdSymptomChatTool()])
            : [smsCheck?.assessChatTool() ?? assessEdSymptomChatTool()]
          : []),
        ...(smsReinforcement ? [RECORD_TOPIC_SCORE_CHAT_TOOL] : []),
        ...(smsCareLoops ? getCareLoopChatTools() : []),
        ...(smsPhotoContext ? getDischargePhotoChatTools() : []),
        // ED pilot program (F12, 6.6.3, behind ED_SAFETY_OPS): "no texts" by text too.
        ...(edSmsPrompt && isEdSafetyOpsEnabled() ? [getEdContactPreferencesTool('check_in')] : []),
        // FEATURE_SYMPTOM_CHECK (dark): check_symptom (non-ED lanes) while the check runs on this text.
        ...(smsCheck ? smsCheck.tools() : []),
      ],
      toolChoice: 'auto',
    });

    logger.info('OpenAI response received', {
      finishReason: aiResult.finishReason,
      hasToolCalls: !!aiResult.toolCalls,
    });
    // A held warning word: the decision runs only if Heather called the symptom tool.
    if (deferredListenerAlert && !(aiResult.toolCalls ?? []).some((call) => call.function?.name === ASSESS_ED_SYMPTOM_TOOL_NAME)) {
      await raiseDeferredListenerAlert('no_symptom_tool_call');
    }

    // Track AI actions for documentation
    const aiActions: string[] = [];
    // FEATURE_DISCHARGE_PHOTOS: this turn's get_discharge_photo_facts results.
    const photoFactResults: GetDischargePhotoFactsResult[] = [];
    // ...and whether request_discharge_photo was called this turn.
    let photoRequestToolCalled = false;

    // Track the final AI content — may come from tool follow-up loop
    let aiContent: string;
    const patientEducationContext = [
      fullPatientContext?.history,
      fullPatientContext?.hfClinicalSummary,
      fullPatientContext?.hfDischargeInstructions,
      fullPatientContext?.medications?.join(', '),
    ]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('. ');

    // Handle tool calls with follow-up loop so the LLM produces a proper patient-facing response
    if (aiResult.toolCalls && aiResult.toolCalls.length > 0) {
      const escalationContent =
        typeof aiResult.message.content === 'string' ? aiResult.message.content : '';

      // Build tool result map: toolCallId -> result string
      const toolResultMap: Record<string, string> = {};

      // Set by the ED knowledge-bank branch below (assignment inside the condition).
      let edSmsAnswer: EdEducationToolResult | null = null;
      // The patient's own texts in this conversation (this one included): the
      // evidence the weight and symptom writers check, as a call passes its turns.
      const smsPatientTurns = currentMessages.flatMap((m) =>
        m.role === 'user' && typeof m.content === 'string' ? [m.content] : []
      );
      for (const toolCall of aiResult.toolCalls) {
        let toolArgs: any;
        try {
          toolArgs =
            typeof toolCall.function.arguments === 'string'
              ? JSON.parse(toolCall.function.arguments)
              : toolCall.function.arguments;
        } catch (parseError) {
          if (toolCall.function.name !== 'triage_escalation') {
            throw parseError;
          }
          toolArgs = {};
        }

        if (toolCall.function.name === 'create_escalation') {
          // ED_WHERE_TO_GO (WS-B): on the ED text lane the row records where the
          // patient was sent and the reply names the place for this sign (L24).
          // Level and paging are unchanged; switch off = today's call, byte for byte.
          // ED pilot program (WS-F, F13): the ED text lane also dedups and stamps
          // on the patient's own clock (time-travel test patients). HF unchanged.
          const smsWhereToGo =
            edSmsPrompt && isEdWhereToGoEnabled() ? smsWhereToGoConversation(edSmsDischarge?.whereToGo, patient.language) : null;
          let smsCreated: unknown;
          if (smsCheck) {
            // FEATURE_SYMPTOM_CHECK (dark): detailed, with the check's server guard
            // (live turns = this thread's patient texts, for the guard only; the
            // live-evidence gates stay off by text). B's and F's options kept.
            smsCreated = await processEscalationToolCall(patient.id, transcriptId, toolCall.function.arguments, escalationContent, {
              returnDetailed: true,
              raisedBy: 'heather_tool',
              ...(smsWhereToGo ? { lane: 'ed_discharge' as const, whereToGo: smsWhereToGo } : {}),
              ...(edSmsPrompt ? { usePatientClock: true } : {}),
              symptomCheckGuard: (request) => smsCheck!.guard(request, smsPatientTurns),
            });
          } else if (smsWhereToGo) {
            smsCreated = await processEscalationToolCall(patient.id, transcriptId, toolCall.function.arguments, escalationContent, {
              returnDetailed: true,
              raisedBy: 'heather_tool',
              lane: 'ed_discharge',
              whereToGo: smsWhereToGo,
              usePatientClock: true,
            });
          } else {
            smsCreated = await processEscalationToolCall(
              patient.id,
              transcriptId,
              toolCall.function.arguments,
              escalationContent,
              edSmsPrompt ? { usePatientClock: true, raisedBy: 'heather_tool' } : { raisedBy: 'heather_tool' }
            );
          }
          const smsCreatedStatus =
            smsCheck && smsCreated && typeof smsCreated === 'object' ? String((smsCreated as { status?: unknown }).status ?? '') : '';
          if (smsCreatedStatus === 'needs_symptom_check' || smsCreatedStatus === 'needs_live_evidence') {
            // FEATURE_SYMPTOM_CHECK (dark): no row; the check (or the question) answers this turn.
            aiActions.push('Asked the symptom check first');
            toolResultMap[toolCall.id] = JSON.stringify(smsCreated);
            continue;
          }
          // Symptom check: the model's escalation joins the open check's episode (one page).
          if (smsCheck) await smsCheck.noteModelEscalation(smsCreated, toolArgs?.level, toolArgs?.promptType);
          aiActions.push('Created escalation for clinical review');
          // ED text lane (Oct 15, 2026): Heather promises no follow-up; the
          // patient contacts their own doctor. HF keeps its line.
          const smsPlace = smsWhereToGo ? smsWhereToGoLine(smsWhereToGo, toolArgs) : {};
          const smsPlaceLine = smsPlace.line;
          toolResultMap[toolCall.id] = smsPlace.overdose
            ? `Recorded for care-team review. Do not say anyone will call, text, or reach out to them. Do not add another place to go or call. If you have not written it yet, and they did not say they would rather go to the emergency department, write: "${POISON_CONTROL_LINE[patient.language === 'es' ? 'es' : 'en']}"`
            : smsPlaceLine
            ? `Recorded for care-team review. Do not say anyone will call, text, or reach out to them. Start by naming the sign (for example "Constant belly pain is one of the warning signs on your list."), then give the place in these words: "${smsPlaceLine}" Never write "You're discharged".`
            : edSmsPrompt
            ? "Recorded for care-team review. Do not say anyone will call, text, or reach out to them. Tell them what THEY do next: call their doctor's office today, or 9-1-1 for the emergency signs."
            : 'Escalation created successfully. The care team will be notified.';
        } else if (toolCall.function.name === 'triage_escalation') {
          const smsTriageWhereToGo =
            edSmsPrompt && isEdWhereToGoEnabled() ? smsWhereToGoConversation(edSmsDischarge?.whereToGo, patient.language) : null;
          const triageResult = await processConversationTriageToolCall({
            patientId: patient.id,
            transcriptId,
            conversationId,
            functionArgs: toolCall.function.arguments,
            aiResponse: escalationContent,
            ...(edSmsPrompt ? { lane: 'ed_discharge' as const } : {}),
            // FEATURE_SYMPTOM_CHECK (dark): the RED rules the check owns ask first.
            ...(smsCheck ? { symptomCheck: (i: { text: string; promptType: string }) => smsCheck!.triageDelegate(i) } : {}),
            // R1-07: the text's where-to-go conversation, so its alert names the place.
            ...(edSmsPrompt && smsTriageWhereToGo ? { whereToGo: smsTriageWhereToGo } : {}),
          });
          aiActions.push(`Triage escalation result: ${triageResult.status}`);
          toolResultMap[toolCall.id] = JSON.stringify(triageResult);
        } else if (toolCall.function.name === 'log_daily_weight') {
          // The single weight chokepoint. A reading it asks to confirm (out of
          // range, or a number the patient never texted) is NOT stored, so the
          // model must hear that rather than "Weight logged".
          const weight = await processWeightLogToolCall(patient.id, toolCall.function.arguments, {
            transcriptId,
            reportedTranscript: smsPatientTurns.join('\n'),
          });
          aiActions.push(
            weight.needsConfirmation
              ? `Weight needs confirmation (${weight.confirmationReason ?? 'unconfirmed'})`
              : `Logged daily weight: ${weight.newWeightLbs} lbs`
          );
          toolResultMap[toolCall.id] = JSON.stringify({
            recorded: !weight.needsConfirmation,
            needsConfirmation: weight.needsConfirmation,
            confirmationReason: weight.confirmationReason ?? null,
            weightLbs: weight.newWeightLbs,
            escalationRecommended: weight.escalationRecommended,
            message: weight.message,
          });
        } else if (toolCall.function.name === 'log_medication_adherence') {
          const medicationName = toolArgs.medicationName || toolArgs.medication_name || 'medication';
          const adherenceResult = await processMedicationAdherenceToolCall(
            patient.id,
            toolCall.function.arguments,
            transcriptId,
            // ED pilot (WS-C): the as-needed check runs only for an ED patient
            // (pure check on the record in hand, no read), switch first.
            ...(isEdTeachbackOnePassEnabled() && isEdAdherencePatient(patient) ? [{ edLane: true }] : [])
          );
          aiActions.push(`Logged medication adherence for: ${medicationName}`);
          // The handler returns the medication row id when it logged, and a
          // guidance sentence when the medicine is not on the list (nothing
          // changed). Only the sentence is for the model.
          toolResultMap[toolCall.id] =
            typeof adherenceResult === 'string' && adherenceResult.startsWith('Medication "')
              ? adherenceResult
              : `Medication adherence logged for ${medicationName}.`;
        } else if (toolCall.function.name === RECORD_TOPIC_SCORE_TOOL_NAME) {
          const recorded = await handleRecordTopicScore(toolArgs, {
            patientId: patient.id,
            transcriptId: transcriptId ?? null,
            episodeKey: smsEdResult?.teachBackV2?.episodeKey ?? null,
            callId: toolCall.id,
            language: 'en',
            diagnosis: patient.edDiagnosis ?? null,
          }).catch(() => ({ recorded: false as const, reason: 'not stored' }));
          aiActions.push('Re-checked a teach-back topic by text');
          toolResultMap[toolCall.id] = JSON.stringify(recorded);
        } else if (toolCall.function.name === ASSESS_ED_SYMPTOM_TOOL_NAME) {
          const assessment = await handleAssessEdSymptom(toolArgs, smsEdKnowledge, {
            patientId: patient.id,
            organizationId: patient.organizationId ?? null,
            channel: 'sms',
            // Step 5 (Nov 25, 2026): the triage decision answers on a live org's text.
            ...(smsTriageLive ? { triageDecision: true } : {}),
            sessionId: transcriptId,
            transcriptId,
            turnRef: toolCall.id,
            // ED_WHERE_TO_GO (WS-B): the YELLOW line names where to go for this sign.
            ...(smsEdResult?.whereToGo ? { whereToGo: smsWhereToGoConversation(smsEdResult.whereToGo, patient.language) } : {}),
            // FEATURE_SYMPTOM_CHECK (dark): chest through the check while it runs on this text.
            ...(smsCheck ? { symptomCheck: (a: Record<string, unknown>, e: { nonChestRed: boolean }) => smsCheck!.assessDelegate(a, e) } : {}),
          });
          aiActions.push('Checked a symptom against the ED knowledge bank');
          // ED pilot program (F13, P0): the reply after a tool result has no
          // tools, so a RED/YELLOW from a text is recorded here, through the
          // one chokepoint, instead of waiting for a create_escalation that
          // could never run.
          const smsEscalation = await escalateFromSmsAssessment({
            patientId: patient.id,
            transcriptId,
            assessment,
            patientWords: typeof toolArgs?.patientWords === 'string' ? toolArgs.patientWords : '',
            // ED_WHERE_TO_GO (WS-B): record patient_destination the same way the
            // texted create_escalation does.
            whereToGo:
              edSmsPrompt && isEdWhereToGoEnabled() ? smsWhereToGoConversation(edSmsDischarge?.whereToGo, patient.language) : null,
            process: (pid, tid, args, aiResponse, options) =>
              'returnDetailed' in options
                ? processEscalationToolCall(pid, tid, args, aiResponse, { ...options, raisedBy: 'ed_sms_assessment' })
                : processEscalationToolCall(pid, tid, args, aiResponse, { ...options, raisedBy: 'ed_sms_assessment' }),
          });
          if (smsEscalation.created) aiActions.push('Created escalation for clinical review');
          toolResultMap[toolCall.id] = JSON.stringify(withSmsEscalationNote(assessment, smsEscalation));
        } else if (
          toolCall.function.name === 'query_patient_education' &&
          smsEdKnowledge &&
          (edSmsAnswer = await handleEdEducationQuestion(String(toolArgs.query ?? ''), smsEdKnowledge, {
            patientId: patient.id,
            channel: 'sms',
            // Nov 27, 2026: a symptom asked as a question by text goes to the triage decision too.
            ...(smsTriageLive ? { triageDecision: true } : {}),
            sessionId: transcriptId,
            transcriptId,
            turnRef: toolCall.id,
            // ED_WHERE_TO_GO (WS-B): for WS-F's symptom-question routing (6.6.8).
            ...(smsEdResult?.whereToGo ? { whereToGo: smsWhereToGoConversation(smsEdResult.whereToGo, patient.language) } : {}),
          }))
        ) {
          aiActions.push(`Answered from the ED knowledge bank (${edSmsAnswer.outcome})`);
          toolResultMap[toolCall.id] = JSON.stringify(edSmsAnswer);
        } else if (toolCall.function.name === 'query_patient_education') {
          const knowledgeResult = retrievePatientEducation(toolArgs.query, patientEducationContext);
          aiActions.push('Consulted patient education guidance');
          toolResultMap[toolCall.id] =
            knowledgeResult || 'No specific patient education guidance was found for this query.';
        } else if (toolCall.function.name === 'get_patient_context') {
          aiActions.push(`Retrieved patient context section: ${toolArgs.field}`);
          const resolution = await resolvePatientContextField({
            field: toolArgs.field,
            patientId: patient.id,
            cachedContext: fullPatientContext,
            channel: 'sms',
            includeRawCaseContextDocument: true,
          });
          toolResultMap[toolCall.id] = resolution.result;
        } else if (toolCall.function.name === 'get_patient_memory_topic') {
          const memorySummary = await getPatientMemoryTopicToolResult(
            patient.id,
            toolArgs.topic,
            toolArgs.includeHistory !== false
          );
          aiActions.push(`Retrieved patient memory topic: ${toolArgs.topic}`);
          toolResultMap[toolCall.id] = JSON.stringify(memorySummary);
        } else if (toolCall.function.name === 'create_scheduled_appointment') {
          const schedulingResult = await processSchedulingToolCall(
            patient.id,
            transcriptId,
            toolCall.function.arguments,
            escalationContent
          );
          aiActions.push('Recorded scheduling request');
          toolResultMap[toolCall.id] = schedulingResult;
        } else if (toolCall.function.name === APPOINTMENT_STATUS_TOOL_NAME) {
          // A reply to a reminder / "how did it go?" text. Same handler as the
          // voice path, so attendance closes the appointment follow-up loop.
          const statusResult = await processAppointmentStatusToolCall(
            patient.id,
            toolCall.function.arguments,
            {
              transcriptId,
              source: 'sms_tool',
              channel: 'sms',
              raiseCareTeamTask:
                isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') ||
                isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP'),
              // ED transitions (dark): the lane answer read once for this turn,
              // reused from the tool list above. The LANE, not "an ED call".
              edTransitionsLane: onEdTransitionsLane,
              edEpisodeTracking: isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING') && Boolean(smsEdKnowledge),
              // ED text lane: needs_booking must not promise that the care team
              // books it (same wording as the ED calls). HF: no lane key at all.
              ...(edSmsPrompt ? { lane: 'ed_discharge' as const } : {}),
            }
          );
          aiActions.push(`Recorded appointment status: ${statusResult.recorded ?? 'error'}`);
          toolResultMap[toolCall.id] = JSON.stringify(statusResult);
        } else if (smsCareLoops && toolCall.function.name === DISCHARGE_PLAN_STATUS_TOOL_NAME) {
          // Close the loop (dark): only advertised to care-loops lane patients.
          const planStatus = await handleGetDischargePlanStatus({ patientId: patient.id, language: patient.language });
          aiActions.push('Read the discharge plan status');
          toolResultMap[toolCall.id] = JSON.stringify(planStatus);
        } else if (smsCareLoops && toolCall.function.name === RECORD_LOOP_UPDATE_TOOL_NAME) {
          // Close the loop (dark): the patient's own report → patient_report evidence.
          const loopUpdate = await handleRecordLoopUpdate({ patientId: patient.id, args: toolCall.function.arguments, channel: 'sms' });
          aiActions.push(`Recorded discharge plan update: ${loopUpdate.recorded ? loopUpdate.loopKind : 'not recorded'}`);
          toolResultMap[toolCall.id] = JSON.stringify(loopUpdate);
        } else if (toolCall.function.name === COVERAGE_STATUS_TOOL_NAME) {
          // ED transitions (dark behind FEATURE_ED_TRANSITIONS): coverage in the
          // patient's own words. Same handler as the voice path, so a texted
          // answer fills a missing payer or raises the one [Coverage] item.
          const coverageResult = await handleCoverageStatus({
            patientId: patient.id,
            transcriptId,
            channel: 'sms',
            args: toolCall.function.arguments,
          });
          aiActions.push(
            `Recorded coverage status: ${'recorded' in coverageResult ? 'recorded' : 'error'}`
          );
          toolResultMap[toolCall.id] = JSON.stringify(coverageResult);
        } else if (toolCall.function.name === 'log_symptom_report') {
          // A stable or improving symptom becomes a clinical-concern observation,
          // the same writer the calls use. The evidence check reads THIS text.
          const symptomResult = startVoiceAsyncSymptomReport(patient.id, toolCall.function.arguments, {
            transcriptId,
            livePatientTurns: smsPatientTurns,
          });
          aiActions.push('Recorded a symptom report');
          toolResultMap[toolCall.id] = JSON.stringify(symptomResult);
        } else if (toolCall.function.name === 'lookup_medicine') {
          const medName = typeof toolArgs.medicationName === 'string' ? toolArgs.medicationName.trim() : '';
          // PAPER_FACTS with program decision W3-5: on the ED text lane (the same
          // test that picks the ED prompt) the tolerant lookup with other names,
          // then the patient's own papers first (from the ED context this webhook
          // already built). Heart failure: origin/main's lookup, byte for byte.
          let medicine: Record<string, unknown> = medName
            ? edSmsDischarge
              ? {
                  ...withPapersFirst(
                    await lookupMedicineForTool(medName, { lane: 'ed' }),
                    edSmsDischarge.context.paperFacts?.facts ?? null,
                    medName,
                    { lane: 'ed', setting: 'at_home' }
                  ),
                }
              : { ...(await lookupMedicineForTool(medName)) }
            : { found: false, medicine: '', guidance: 'No medicine name was provided to look up.' };
          // FEATURE_ED_KNOWLEDGE_BANK: Brock's row for this ED patient's condition.
          const edMed = medName ? edMedicationAddendum(medName, smsEdKnowledge) : null;
          if (edMed) medicine = { ...medicine, ...edMed };
          aiActions.push('Looked up a medicine');
          toolResultMap[toolCall.id] = JSON.stringify(medicine);
        } else if (toolCall.function.name === 'schedule_patient_message') {
          // An sms protocol touchpoint, sent by the same protocol executor as calls.
          const scheduled = await processScheduledMessageToolCall(patient.id, toolCall.function.arguments, {
            allowAdHocProtocolCreation: !isPilotMode(),
          });
          aiActions.push('Scheduled a follow-up text');
          toolResultMap[toolCall.id] = typeof scheduled === 'string' ? scheduled : JSON.stringify(scheduled);
        } else if (toolCall.function.name === 'set_next_call_time') {
          const nextCall = await processNextCallTimeToolCall(patient.id, toolCall.function.arguments);
          aiActions.push('Moved the next call time');
          toolResultMap[toolCall.id] = JSON.stringify(nextCall);
        } else if (toolCall.function.name === 'resolve_escalation') {
          // Records the patient's report only; the alert stays open for the care team.
          const resolution = await processResolveEscalationToolCall(
            patient.id,
            transcriptId,
            toolCall.function.arguments
          );
          aiActions.push('Recorded a patient-reported resolution');
          toolResultMap[toolCall.id] = JSON.stringify(resolution);
        } else if (toolCall.function.name === 'confirm_escalation_outcome') {
          // FEATURE_VERIFICATION_CALLBACK: only advertised with the flag on; the
          // handler ignores a patient with no open verification loop.
          const outcome = await processConfirmEscalationOutcomeToolCall(patient.id, toolCall.function.arguments, {
            transcriptId,
          });
          aiActions.push('Recorded an escalation outcome');
          toolResultMap[toolCall.id] = JSON.stringify(outcome);
        } else if (toolCall.function.name === 'update_appointment') {
          // FEATURE_APPT_CONFIRM: a pending-review row only; a care manager applies it.
          const update = await processUpdateAppointmentToolCall(patient.id, transcriptId, toolCall.function.arguments);
          aiActions.push('Recorded an appointment change for review');
          toolResultMap[toolCall.id] = update;
        } else if (toolCall.function.name === 'record_appointment_availability') {
          // FEATURE_COORDINATOR_BOOKING: availability for the coordinator call.
          const availability = await processAppointmentAvailabilityToolCall(patient.id, toolCall.function.arguments);
          aiActions.push('Recorded appointment availability');
          toolResultMap[toolCall.id] = JSON.stringify(availability);
        } else if (toolCall.function.name === 'select_motivational_strategy') {
          const { category, stage } = toolArgs as { category?: string; stage?: string };
          const safeCategory = category || 'Symptoms';
          const safeStage = stage || 'pre_contemplation';
          const exampleLanguageBlock = getStageCategoryBlock(safeStage, safeCategory);
          const recommendedQuestionType = getRecommendedTechniqueForStage(safeStage);
          logger.info('[MI] select_motivational_strategy called', {
            patientId: patient.id,
            category: safeCategory,
            stage: safeStage,
            recommendedQuestionType,
          });
          aiActions.push(
            `Selected motivational strategy (${recommendedQuestionType}) for ${safeCategory} at stage ${safeStage}`
          );
          toolResultMap[toolCall.id] = JSON.stringify({
            recommendedQuestionType,
            exampleLanguageBlock,
            rationale:
              'Strategy chosen based on transtheoretical stage and topic. Use this block as example language to model your next response, not verbatim.',
          });
        } else if (toolCall.function.name === 'build_motivational_question') {
          const { category, questionType } = toolArgs as {
            category?: string;
            questionType?: string;
          };
          const safeCategory = category || 'Symptoms';
          const safeQuestionType = questionType || 'open_ended_question';
          const exampleLanguageBlock = getTechniqueCategoryBlock(safeQuestionType, safeCategory);
          logger.info('[MI] build_motivational_question called', {
            patientId: patient.id,
            category: safeCategory,
            questionType: safeQuestionType,
          });
          aiActions.push(
            `Retrieved motivational example language for technique ${safeQuestionType} in category ${safeCategory}`
          );
          toolResultMap[toolCall.id] = JSON.stringify({
            exampleLanguageBlock,
            styleNotes:
              'Read these examples and then synthesize a new, brief, plain-language response in a similar MI style. Do NOT copy them verbatim.',
          });
        } else if (smsPhotoContext && toolCall.function.name === GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME) {
          // FEATURE_DISCHARGE_PHOTOS: only advertised to photo-lane patients.
          const photoFacts = await handleGetDischargePhotoFacts({
            patientId: patient.id,
            channel: 'sms',
            args: toolCall.function.arguments,
          });
          photoFactResults.push(photoFacts);
          aiActions.push(AI_ACTION_GET_FACTS);
          toolResultMap[toolCall.id] = JSON.stringify(photoFacts);
        } else if (smsPhotoContext && toolCall.function.name === REQUEST_DISCHARGE_PHOTO_TOOL_NAME) {
          photoRequestToolCalled = true;
          const photoRequest = await handleRequestDischargePhoto({
            patientId: patient.id,
            channel: 'sms',
            args: toolCall.function.arguments,
            transcriptId: transcriptId ?? null,
          });
          aiActions.push(AI_ACTION_REQUEST);
          toolResultMap[toolCall.id] = JSON.stringify(photoRequest);
        } else if (
          // ED pilot program (F12): "no texts" by text (ED lane, ED_SAFETY_OPS).
          toolCall.function.name === RECORD_CONTACT_PREFERENCES_TOOL_NAME &&
          edSmsPrompt &&
          isEdSafetyOpsEnabled()
        ) {
          const texts = typeof toolArgs?.texts === 'boolean' ? toolArgs.texts : undefined;
          const recorded =
            texts === undefined
              ? { status: 'error', message: 'Only "texts" can be recorded by text.' }
              : await processContactPreferencesToolCall(patient.id, { texts }).catch(() => ({
                  status: 'error',
                  message: 'Not saved.',
                }));
          aiActions.push('Recorded the patient\'s text-message preference');
          toolResultMap[toolCall.id] = JSON.stringify(recorded);
        } else if (smsCheck && toolCall.function.name === CHECK_SYMPTOM_TOOL_NAME) {
          // FEATURE_SYMPTOM_CHECK (dark): the one shared handler; the reply still
          // comes from the CHECK OVERRIDE below.
          toolResultMap[toolCall.id] = JSON.stringify(await smsCheck.handleTool(toolArgs));
          aiActions.push('Ran the symptom check');
        } else {
          // Not offered by text (lib/sms-tools.ts), so this is a model slip. Say
          // so plainly: "Done." made Heather report actions that never happened.
          logger.warn('SMS tool call with no text handler', {
            callflowEvent: 'sms.tool_unhandled',
            patientId: patient.id,
            tool: toolCall.function.name,
          });
          toolResultMap[toolCall.id] = smsToolNotAvailableResult(toolCall.function.name);
        }

        // Update interaction checklist if active
        await updateInteractionChecklist(transcriptId, toolCall.function.name, toolArgs);
      }

      // --- Tool-call follow-up: send tool results back to the LLM for a proper response ---

      // Add the assistant message (with tool_calls) to the conversation
      const assistantMessageWithTools: ChatCompletionMessageParam = {
        role: 'assistant' as const,
        content: aiResult.message.content ?? null,
        tool_calls: aiResult.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: {
            name: tc.function.name,
            arguments:
              typeof tc.function.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments),
          },
        })),
      } as ChatCompletionMessageParam;
      currentMessages.push(assistantMessageWithTools);

      // Add tool result messages
      for (const toolCall of aiResult.toolCalls) {
        currentMessages.push({
          role: 'tool' as const,
          tool_call_id: toolCall.id,
          content: toolResultMap[toolCall.id] || 'Done.',
        } as ChatCompletionMessageParam);
      }

      // Make a follow-up LLM call so the model can produce a proper patient-facing reply
      logger.info('Making follow-up LLM call after tool execution', {
        patientId: patient.id,
        toolCount: aiResult.toolCalls.length,
        tools: aiResult.toolCalls.map((tc) => tc.function.name),
      });

      const followUpResult = await openaiClient.chat({
        feature: 'sms_reply_followup',
        usageContext: { patientId: patient.id, transcriptId },
        // The knowledge-bank policy rides the follow-up too (never persisted), so
        // the reply speaks only from the returned entries.
        messages: smsSystemExtra
          ? [...currentMessages.slice(0, 1), { role: 'system' as const, content: smsSystemExtra }, ...currentMessages.slice(1)]
          : currentMessages,
        temperature: 0.7,
        maxTokens: 500,
        // No tools on the follow-up — we just want a text response
      });

      const followUpContent = followUpResult.message.content;
      aiContent =
        typeof followUpContent === 'string' && followUpContent.length > 0
          ? followUpContent
          : buildFallbackMessage(currentMessages);
    } else {
      // No tool calls — use the direct response
      const directContent = aiResult.message.content;
      aiContent =
        typeof directContent === 'string' && directContent.length > 0
          ? directContent
          : buildFallbackMessage(currentMessages);
    }

    // FEATURE_DISCHARGE_PHOTOS: the patient's own paperwork, word for word, may
    // be read back (empty list = the guardrails run exactly as before).
    const photoVerifiedQuotes = collectVerifiedQuotes(photoFactResults);
    aiContent = enforcePatientResponseGuardrails({
      response: aiContent,
      language: patient.language?.toLowerCase?.() === 'es' ? 'es' : 'en',
      userMessage: body,
      ...(photoVerifiedQuotes.length > 0 ? { verifiedQuotes: photoVerifiedQuotes } : {}),
      // FEATURE_SYMPTOM_CHECK (dark): the check's fixed lines are exempt, and a blocked reply falls back to its line.
      ...(smsCheck ? { approvedLines: smsCheck.approvedLines(), checkFallback: (draft: string) => smsCheck!.guardrailFallback(draft) } : {}),
    }).response;
    // No em dashes in what a patient reads (the model still writes them; same
    // rule as the investigator report's noEmDash).
    aiContent = aiContent.replace(/\s*—\s*/g, ', ');

    // ED_WHERE_TO_GO (WS-B, 6.2.6): a phone number the ED reply carries that is
    // not in this texter's numbers block is never sent. R1-11: only that number
    // is replaced ("the number on your discharge papers"), so the rest of the
    // reply (a "go back to the emergency department now") is kept; a number
    // still there after that (spelled out) gives the fixed safe text. The care
    // team gets one item either way (digits only there).
    if (edSmsPrompt && isEdWhereToGoEnabled()) {
      const smsNumbers = edSmsDischarge?.whereToGo ?? minimalWhereToGoInputs(edSmsDischarge?.context);
      const smsLanguage = patient.language === 'es' ? 'es' : 'en';
      const smsTurns = [{ text: aiContent, turnRef: `sms:${twilioSid ?? transcriptId ?? 'reply'}` }];
      if (findUnlistedNumbersInTurns(smsTurns, smsNumbers, smsLanguage, 'sms').length > 0) {
        // A wrong Poison Control number gets the safe text, which carries the real one.
        const namesPoisonControl = /poison\s*control|envenenamiento/i.test(aiContent);
        const redaction = redactUnlistedNumbers(aiContent, numbersEntriesFor(smsNumbers, smsLanguage, 'sms'), smsLanguage);
        aiContent =
          namesPoisonControl || redaction.residual || redaction.redacted === 0 ? UNLISTED_NUMBER_SAFE_TEXT[smsLanguage] : redaction.text;
        void auditUnlistedNumbers({
          patientId: patient.id,
          channel: 'sms',
          turns: smsTurns,
          inputs: smsNumbers,
          language: smsLanguage,
        }).catch(() => undefined);
      }
    }

    // PHOTO OVERRIDE — deterministic, and after the guardrails on purpose.
    //
    // When the patient sent a photo of their body, the reply is a FIXED string,
    // not whatever the model produced. The model never saw the image, so
    // anything it says about it is invention; and the specific invention to
    // fear is a reassuring one ("that looks like it's healing well"), which a
    // prompt instruction alone has repeatedly failed to prevent in this repo.
    // Replacing the text is the only control that cannot be talked around.
    //
    // The same applies to "I couldn't open that" and "what does this show?":
    // all three are facts about OUR handling, not clinical content, so they are
    // stated exactly rather than paraphrased.
    if (photoIntake?.action && photoIntake.action.kind !== 'extract_document') {
      logger.info('Replacing the model reply with the fixed photo response', {
        callflowEvent: 'photo.reply_overridden',
        patientId: patient.id,
        action: photoIntake.action.kind,
      });
      aiContent = photoIntake.action.patientMessage;
    }

    // CHECK OVERRIDE (symptom check, active patients only): deterministic, after
    // the guardrails and the photo override on purpose. A RED this turn sends
    // the fixed 911 line (and makes sure on-call is paged); a decision sends
    // its fixed lines; an asking check sends its next question.
    if (smsCheck) aiContent = await smsCheck.override(aiContent);

    // Enhance AI response with action metadata if actions were taken (stored in transcript, not sent to patient)
    const enhancedAiContent =
      aiActions.length > 0 ? `${aiContent}\n\n[AI Actions: ${aiActions.join(', ')}]` : aiContent;

    currentMessages = conversationManager.addMessage(
      currentMessages,
      'assistant',
      enhancedAiContent
    );

    // Save conversation (tagged as SMS channel)
    const savedTranscriptId = await conversationManager.saveConversation(
      patient.id,
      conversationId,
      currentMessages,
      transcriptId,
      undefined, // userId
      'sms' // channel
    );

    // Jev second reader: independent read of Heather's finalized reply (what the patient gets).
    void getSecondReaderRunner()
      .observeAssistantTurn({
        patientId: patient.id,
        transcriptId: savedTranscriptId,
        conversationId,
        channel: 'sms',
        language: patient.language ?? undefined,
        text: aiContent,
        previousPatientTurn: body,
      })
      .catch((error) => logger.error('Second reader assistant turn failed', error, { patientId: patient.id }));

    // Save outbound message
    await messageRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      content: aiContent,
      channel: 'sms',
      createdAt: new Date(),
    });

    // Send SMS response
    replyHandedOff = true;
    if (await replyAllowedForDemoOrg(patient, from, 'heather_sms_reply')) {
      if (smsCheck) {
        // C27: a first question that cannot be delivered pages at once.
        const reply = aiContent;
        await smsCheck.send(() => smsClient.sendSMS({ to: from, body: reply }));
      } else {
        await smsClient.sendSMS({
          to: from,
          body: aiContent,
        });
      }
    }
    // FEATURE_DISCHARGE_PHOTOS: Heather asked for the papers in words but did
    // not call request_discharge_photo; open the request so the photo (or a
    // "Yes") that follows is matched. Fire-and-forget; never throws.
    if (photoLane) {
      void openRequestIfAskedWithoutTool({ patient, replyText: aiContent, requestToolCalled: photoRequestToolCalled });
    }

    logger.info('SMS conversation completed', {
      patientId: patient.id,
      transcriptId: savedTranscriptId,
    });
    // Close the loop (C5.5): care-loop bookkeeping after EVERY SMS conversation,
    // not only ED ones (the ED pass below is guarded by isEdCadencePatient, and
    // an HF patient can be on the care-loops lane). No-op unless
    // FEATURE_CARE_LOOPS + lane; fire-and-forget; never throws.
    void runCareLoopsPostContact({ patientId: patient.id, transcriptId: savedTranscriptId, channel: 'sms' });
    // ED transitions (FEATURE_ED_TRANSITIONS): the same post-contact pass the
    // voice path runs, after an ED SMS turn. Guarded by isEdCadencePatient so
    // an HF conversation never even loads it; fire-and-forget so a failure can
    // never break the TwiML acknowledgement.
    if (isEdCadencePatient(patient)) {
      void runEdTransitionsPostCall({
        patientId: patient.id,
        transcriptId: savedTranscriptId,
        channel: 'sms',
      }).catch((error) => {
        logger.error('Failed to run the ED transitions post-SMS pass', error, {
          patientId: patient.id,
          transcriptId: savedTranscriptId,
        });
      });

      // ED comprehension (FEATURE_ED_COMPREHENSION): its own pass, because the
      // one above is gated on a flag the wcm-pilot runtime forbids outright.
      // Same guard, same fire-and-forget contract.
      void runComprehensionPostCall({
        patientId: patient.id,
        transcriptId: savedTranscriptId,
      }).catch((error) => {
        logger.error('Failed to run the ED comprehension post-SMS pass', error, {
          patientId: patient.id,
          transcriptId: savedTranscriptId,
        });
      });
      // FEATURE_ED_EPISODE_TRACKING: closure note for human review. Never throws.
      void maybeDraftClosure(patient.id);
    }
    setImmediate(() => emitTranscriptUpdated(savedTranscriptId));

    // Return TwiML acknowledgment
    res.type('text/xml');
    res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  } catch (error) {
    logger.error('Error handling inbound SMS', error);
    const from = typeof req.body?.From === 'string' ? req.body.From : '';
    if (replyPatient && !replyHandedOff && from) {
      const sent = await sendSmsReplyUnavailable(replyPatient, from, smsCheck?.fallbackText() ?? null).catch((fallbackError) => {
        logger.error('Failed to send the fallback text after an SMS reply error', fallbackError, {
          patientId: replyPatient?.id,
        });
        return false;
      });
      if (sent) {
        // The patient has an answer; tell Twilio the webhook was handled.
        res.type('text/xml');
        res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
        return;
      }
    }
    res.status(500).send('Internal Server Error');
  }
});

/**
 * The fixed "couldn't reply" text (lib/sms-reply-fallback.ts), stored in the
 * transcript like any reply and sent under the same demo guard. Ids only in
 * the logs.
 */
async function sendSmsReplyUnavailable(
  patient: { id: string; organizationId?: string | null; language?: string | null },
  to: string,
  /** Symptom check: the fixed line for an open check's state (sibling 2.3, step 6). */
  checkText?: string | null
): Promise<boolean> {
  const text = checkText || smsReplyUnavailableText(patient.language);
  logger.warn('Heather could not reply to a text; sending the fixed fallback', {
    callflowEvent: 'sms.reply_failed_fallback_sent',
    patientId: patient.id,
  });
  await messageRepository
    .create({ patientId: patient.id, direction: 'outbound', content: text, channel: 'sms', createdAt: new Date() })
    .catch((error) => logger.error('Failed to store the fallback text', error, { patientId: patient.id }));
  if (!(await replyAllowedForDemoOrg(patient, to, 'heather_sms_reply_fallback'))) return true;
  await smsClient.sendSMS({ to, body: text });
  return true;
}

/**
 * POST /webhooks/twilio/sms-status
 * Handle SMS delivery status callbacks
 */
router.post('/twilio/sms-status', (req: Request, res: Response) => {
  const { MessageSid, MessageStatus } = req.body;
  logger.info('SMS status update', { sid: MessageSid, status: MessageStatus });
  res.sendStatus(200);
  // FEATURE_PATIENT_SUMMARY: record delivered / undelivered on the summary that
  // carries this SID (forward-only, one writer). Flag off = nothing. Never throws.
  void recordPatientSummaryDelivery(MessageSid, MessageStatus);
});

/**
 * POST /webhooks/twilio/voice-inbound
 * Handle incoming voice calls
 */
router.post('/twilio/voice-inbound', blockPilotPatientInitiatedLiveVoice, async (req: Request, res: Response) => {
  const { From: from, CallSid } = req.body;
  logger.info('Received inbound voice call', { from, callSid: CallSid });

  const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  const checkInPrompt = `${CARE_COMPANION_INTRO_EN} How are you feeling right now?`;
  const twiml = await voiceClient.generateGatherTwiML(
    checkInPrompt,
    `${baseUrl}/webhooks/twilio/voice-process`,
    10
  );

  res.type('text/xml');
  res.send(twiml);
});

/**
 * POST /webhooks/twilio/voice-process
 * Process transcribed speech from voice call
 */
router.post('/twilio/voice-process', blockPilotPatientInitiatedLiveVoice, async (req: Request, res: Response) => {
  try {
    const { From: from, SpeechResult: speechResult, CallSid } = req.body;

    logger.info('Processing voice input', { from, callSid: CallSid, speech: speechResult });

    if (!speechResult) {
      const twiml = await voiceClient.generateSayTwiML(
        "I'm sorry, I didn't catch that. Please call back if you need assistance. Goodbye."
      );
      res.type('text/xml');
      res.send(twiml);
      return;
    }

    // Find or create patient
    const patient = await patientRepository.findOrCreate(from);

    // Save inbound voice message
    await messageRepository.create({
      patientId: patient.id,
      direction: 'inbound',
      content: speechResult,
      channel: 'voice',
      twilioSid: CallSid,
      createdAt: new Date(),
    });

    // Determine the active conversation (reuse latest transcript if available)
    let activeConversationId: string | undefined;
    const existingTranscripts = await transcriptRepository.findByPatientId(patient.id);
    if (existingTranscripts.length > 0) {
      activeConversationId = existingTranscripts[0].conversationId;
    }

    // Get or create conversation
    const { conversationId, messages, transcriptId } = await conversationManager.getConversation(
      patient.id,
      activeConversationId
    );

    let currentMessages = messages;
    if (currentMessages.length === 0) {
      const systemPrompt = buildSystemPromptWithEscalations(OpenAIClient.getSystemPrompt());
      currentMessages = conversationManager.addMessage(currentMessages, 'system', systemPrompt);
    }

    currentMessages = conversationManager.addMessage(currentMessages, 'user', speechResult);
    await maybeCreateListenerEscalation(patient.id, transcriptId, speechResult, 'voice webhook');
    currentMessages = conversationManager.truncateConversation(currentMessages, 20);

    // Get AI response with all function tools
    // Optimized for lower latency: reduced tokens and higher temperature
    // record_coverage_status is withheld off the ED transitions lane (flag-first,
    // so an HF call costs no lookup with FEATURE_ED_TRANSITIONS off).
    const aiResult = await openaiClient.chat({
      feature: 'voice_webhook_reply',
      usageContext: { patientId: patient.id, transcriptId },
      messages: currentMessages,
      temperature: 0.9, // Higher temp = faster generation
      maxTokens: 80, // Shorter responses = lower latency
      tools: filterToolsForPatientLane(
        getPatientFacingAITools(),
        await isEdTransitionsConversation(patient.id)
      ),
      toolChoice: 'auto',
    });

    // Track AI actions for documentation
    const aiActions: string[] = [];
    let aiContent: string;

    // Handle tool calls with a follow-up loop so retrieved knowledge can shape the spoken reply
    if (aiResult.toolCalls && aiResult.toolCalls.length > 0) {
      const escalationContent =
        typeof aiResult.message.content === 'string' ? aiResult.message.content : '';
      const toolResultMap: Record<string, string> = {};

      for (const toolCall of aiResult.toolCalls) {
        let toolArgs: any;
        try {
          toolArgs =
            typeof toolCall.function.arguments === 'string'
              ? JSON.parse(toolCall.function.arguments)
              : toolCall.function.arguments;
        } catch (parseError) {
          if (toolCall.function.name !== 'triage_escalation') {
            throw parseError;
          }
          toolArgs = {};
        }

        if (
          toolCall.function.name === 'create_escalation' ||
          toolCall.function.name === 'escalate_to_care_team'
        ) {
          await processEscalationToolCall(
            patient.id,
            transcriptId,
            toolCall.function.arguments,
            escalationContent,
            { raisedBy: 'heather_tool' }
          );

          conversationManager.markEscalationDetected(conversationId);
          aiActions.push('Created escalation for clinical review');
          toolResultMap[toolCall.id] =
            'Escalation created successfully. The care team will be notified.';
        } else if (toolCall.function.name === 'triage_escalation') {
          const triageResult = await processConversationTriageToolCall({
            patientId: patient.id,
            transcriptId,
            conversationId,
            functionArgs: toolCall.function.arguments,
            aiResponse: escalationContent,
          });
          aiActions.push(`Triage escalation result: ${triageResult.status}`);
          toolResultMap[toolCall.id] = JSON.stringify(triageResult);
        } else if (toolCall.function.name === 'log_daily_weight') {
          await processWeightLogToolCall(patient.id, toolCall.function.arguments);
          aiActions.push(`Logged daily weight: ${toolArgs.weight_lbs} lbs`);
          toolResultMap[toolCall.id] = `Weight logged: ${toolArgs.weight_lbs} lbs.`;
        } else if (toolCall.function.name === 'log_medication_adherence') {
          await processMedicationAdherenceToolCall(patient.id, toolCall.function.arguments);
          aiActions.push(
            `Logged medication adherence for: ${toolArgs.medication_name || 'medication'}`
          );
          toolResultMap[toolCall.id] =
            `Medication adherence logged for ${toolArgs.medication_name || 'medication'}.`;
        } else if (toolCall.function.name === 'query_patient_education') {
          const knowledgeResult = retrievePatientEducation(toolArgs.query);
          aiActions.push('Consulted patient education guidance');
          toolResultMap[toolCall.id] =
            knowledgeResult || 'No specific patient education guidance was found for this query.';
        } else if (toolCall.function.name === 'create_scheduled_appointment') {
          const schedulingResult = await processSchedulingToolCall(
            patient.id,
            transcriptId,
            toolCall.function.arguments,
            escalationContent
          );
          aiActions.push('Recorded scheduling request');
          toolResultMap[toolCall.id] = schedulingResult;
        } else {
          toolResultMap[toolCall.id] = 'Done.';
        }

        await updateInteractionChecklist(transcriptId, toolCall.function.name, toolArgs);
      }

      currentMessages.push({
        role: 'assistant',
        content: aiResult.message.content ?? null,
        tool_calls: aiResult.toolCalls.map((toolCall) => ({
          id: toolCall.id,
          type: 'function' as const,
          function: {
            name: toolCall.function.name,
            arguments:
              typeof toolCall.function.arguments === 'string'
                ? toolCall.function.arguments
                : JSON.stringify(toolCall.function.arguments),
          },
        })),
      } as ChatCompletionMessageParam);

      for (const toolCall of aiResult.toolCalls) {
        currentMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResultMap[toolCall.id] || 'Done.',
        } as ChatCompletionMessageParam);
      }

      const followUpResult = await openaiClient.chat({
        feature: 'voice_webhook_reply',
        usageContext: { patientId: patient.id, transcriptId },
        messages: currentMessages,
        temperature: 0.7,
        maxTokens: 80,
      });

      const followUpContent = followUpResult.message.content;
      aiContent =
        typeof followUpContent === 'string' && followUpContent.length > 0
          ? followUpContent
          : 'I understand. Your care team will be notified.';
    } else {
      const aiContentRaw =
        aiResult.message.content || 'I understand. Your care team will be notified.';
      aiContent =
        typeof aiContentRaw === 'string'
          ? aiContentRaw
          : 'I understand. Your care team will be notified.';
    }

    aiContent = enforcePatientResponseGuardrails({
      response: aiContent,
      language: patient.language?.toLowerCase?.() === 'es' ? 'es' : 'en',
      userMessage: speechResult,
    }).response;

    // Enhance AI response with action metadata if actions were taken
    const enhancedAiContent =
      aiActions.length > 0 ? `${aiContent}\n\n[AI Actions: ${aiActions.join(', ')}]` : aiContent;

    currentMessages = conversationManager.addMessage(
      currentMessages,
      'assistant',
      enhancedAiContent
    );

    // Save conversation
    const savedTranscriptId = await conversationManager.saveConversation(
      patient.id,
      conversationId,
      currentMessages,
      transcriptId,
      undefined,
      'voice'
    );
    setImmediate(() => emitTranscriptUpdated(savedTranscriptId));

    // Save outbound voice message
    await messageRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      content: aiContent,
      channel: 'voice',
      createdAt: new Date(),
    });

    // Generate TwiML response based on escalation state
    const escalationState = conversationManager.getEscalationState(conversationId);

    let twiml: string;

    if (escalationState.detected) {
      // Escalation detected - check if we should continue or end
      if (escalationState.followUpCount >= escalationState.maxFollowUps) {
        // Max follow-ups reached - end call gracefully
        logger.info('Escalation follow-ups complete, ending call', {
          conversationId,
          followUpCount: escalationState.followUpCount,
        });

        const closingLine =
          "I'm going to reach out to your care team now, and they may call you soon. Take care.";
        const finalMessage = `${aiContent} ${closingLine}`;
        twiml = await voiceClient.generateSayTwiML(finalMessage);
        enqueueVoicePatientStatusSummary({
          transcriptId: savedTranscriptId,
          patientId: patient.id,
          callSid: CallSid,
          source: 'twilio_voice_process_escalation_end',
        });
        enqueuePatientMemoryForTranscript({
          transcriptId: savedTranscriptId,
          patientId: patient.id,
          callSid: CallSid,
          source: 'twilio_voice_process_escalation_end',
        });
        void refreshCurrentBillingMonthForPatient(patient.id);

        // Clear escalation state
        conversationManager.clearEscalationState(conversationId);
      } else {
        // Continue conversation for follow-up questions
        conversationManager.incrementEscalationFollowUp(conversationId);

        logger.info('Continuing conversation for escalation follow-up', {
          conversationId,
          followUpCount: escalationState.followUpCount + 1,
        });

        const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
        twiml = await voiceClient.generateGatherTwiML(
          aiContent,
          `${baseUrl}/webhooks/twilio/voice-process`,
          10
        );
      }
    } else {
      // No escalation - continue normal conversation
      const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
      twiml = await voiceClient.generateGatherTwiML(
        aiContent,
        `${baseUrl}/webhooks/twilio/voice-process`,
        10
      );
    }

    res.type('text/xml');
    res.send(twiml);
  } catch (error) {
    logger.error('Error processing voice input', error);
    const errorTwiml = await voiceClient.generateSayTwiML(
      "I'm sorry, there was an error. Please try again later. Goodbye."
    );
    res.type('text/xml');
    res.send(errorTwiml);
  }
});

/**
 * POST /webhooks/twilio/call-status
 * Handle call status callbacks
 */
router.post('/twilio/call-status', (req: Request, res: Response) => {
  const { CallSid, CallStatus } = req.body;
  logger.info('Call status update', { sid: CallSid, status: CallStatus });
  res.sendStatus(200);
});

/**
 * GET/POST /webhooks/twilio/protocol-call
 * Special entry point for protocol-driven calls
 * Supports both GET and POST to handle various Twilio configurations and redirects
 */
const handleProtocolCall = async (req: Request, res: Response) => {
  try {
    // Use optional chaining for body since GET requests don't have a body
    const CallSid = req.body?.CallSid || req.query.CallSid;
    const { patientId, checklistId, protocolId, touchpointPurpose } = req.query;

    logger.info('Protocol call connected', {
      CallSid,
      patientId,
      checklistId,
      protocolId,
      touchpointPurpose,
      method: req.method,
    });

    if (!patientId) {
      logger.error('Missing patientId in protocol call');
      return res.status(400).send('Missing patientId');
    }

    // Link call record to checklist if provided
    if (checklistId) {
      const callRecord = await callRecordRepository.findByCallSid(CallSid);
      if (callRecord) {
        await interactionChecklistRepository.update(checklistId as string, {
          callRecordId: callRecord.id,
        });
      }
    }

    // Redirect to standard outbound flow, passing context
    const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    const redirectUrl = `${baseUrl}/webhooks/twilio/outbound-call-connected?patientId=${patientId}&checklistId=${checklistId || ''}&protocolId=${protocolId || ''}&touchpointPurpose=${touchpointPurpose || ''}&CallSid=${sanitizeCallSid(CallSid)}`;
    res.redirect(redirectUrl);
    return;
  } catch (error) {
    logger.error('Error in protocol call webhook', error);
    const patientId = req.query.patientId || req.body.patientId;
    const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    const redirectUrl = `${baseUrl}/webhooks/twilio/outbound-call-connected?patientId=${patientId}`;
    res.redirect(redirectUrl);
    return;
  }
};

router.get('/twilio/protocol-call', handleProtocolCall);
router.post('/twilio/protocol-call', handleProtocolCall);

/**
 * GET/POST /webhooks/twilio/outbound-call-connected
 * Handle outbound call when patient answers
 * Generate initial AI greeting with patient context
 */
const handleOutboundCallConnected = async (req: Request, res: Response) => {
  try {
    // Use safe parameter extraction to handle duplicate params (which become arrays)
    const params = getUniqueQueryParams(req, [
      'CallSid',
      'patientId',
      'checklistId',
      'touchpointId',
      'touchpointPurpose',
      'protocolId',
    ]);
    const CallSid = params.CallSid || '';
    const patientId = params.patientId || '';
    const checklistId = params.checklistId || '';

    logger.info('Outbound call connected', { CallSid, patientId, checklistId, method: req.method });

    if (!patientId) {
      logger.error('No patientId in outbound call webhook');
      res.type('text/xml');
      res.send(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Error: Patient not found.</Say><Hangup /></Response>'
      );
      return;
    }

    // Update call status to in-progress (if call record exists)
    try {
      await callRecordRepository.updateStatusByCallSid(CallSid, 'in-progress');
    } catch (error) {
      logger.warn('Could not update call status (call record may not exist yet)', {
        CallSid,
        error,
      });
    }

    // Get patient data
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      logger.error('Patient not found', { patientId });
      res.type('text/xml');
      res.send(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Error: Patient not found.</Say><Hangup /></Response>'
      );
      return;
    }

    // Get or create conversation
    let activeConversationId: string | undefined;
    const existingTranscripts = await transcriptRepository.findByPatientId(patientId);
    if (existingTranscripts.length > 0) {
      activeConversationId = existingTranscripts[0].conversationId;
    }

    const conversation = await conversationManager.getConversation(patientId, activeConversationId);

    // Get AI greeting
    const isSpanish = patient.language?.toLowerCase() === 'es';
    const introWithName = patient.firstName
      ? isSpanish
        ? `Hola ${patient.firstName}, soy Heather, su compañera de cuidado de IA de Weill Cornell Medicine.`
        : `Hi ${patient.firstName}, I'm Heather, your AI care companion from Weill Cornell Medicine.`
      : isSpanish
        ? CARE_COMPANION_INTRO_ES
        : CARE_COMPANION_INTRO_EN;

    const greeting = isSpanish
      ? `${introWithName} ¿Cómo se siente hoy?`
      : `${introWithName} How are you feeling right now?`;

    // Generate TwiML with greeting and speech gathering
    const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');

    // Extract optional IDs from query if they exist
    const touchpointId = req.query.touchpointId || req.body.touchpointId;
    const touchpointPurpose = req.query.touchpointPurpose || req.body.touchpointPurpose;
    const protocolId = req.query.protocolId || req.body.protocolId;

    let processUrl = `${baseUrl}/webhooks/twilio/outbound-call-process?patientId=${patientId}&conversationId=${conversation.conversationId}&CallSid=${sanitizeCallSid(CallSid)}`;
    if (checklistId) {
      processUrl += `&checklistId=${checklistId}`;
    }
    if (touchpointId) {
      processUrl += `&touchpointId=${touchpointId}`;
    }
    if (touchpointPurpose) {
      processUrl += `&touchpointPurpose=${touchpointPurpose}`;
    }
    if (protocolId) {
      processUrl += `&protocolId=${protocolId}`;
    }

    const twiml = await voiceClient.generateGatherTwiML(greeting, processUrl, 5);

    res.type('text/xml');
    res.send(twiml);
    return;
  } catch (error) {
    logger.error('Error in outbound call connected webhook', error);
    res.type('text/xml');
    res.send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, we encountered an error. Goodbye.</Say><Hangup /></Response>'
    );
    return;
  }
};

router.get('/twilio/outbound-call-connected', handleOutboundCallConnected);
router.post('/twilio/outbound-call-connected', handleOutboundCallConnected);

/**
 * GET/POST /webhooks/twilio/outbound-call-process
 * Process patient speech responses in outbound call
 * Uses same AI and escalation logic as inbound calls
 */
const handleOutboundCallProcess = async (req: Request, res: Response) => {
  try {
    // Use safe parameter extraction to handle duplicate params (which become arrays)
    const params = getUniqueQueryParams(req, [
      'SpeechResult',
      'CallSid',
      'patientId',
      'conversationId',
      'checklistId',
      'touchpointId',
      'touchpointPurpose',
      'protocolId',
    ]);
    const SpeechResult = params.SpeechResult || '';
    const CallSid = params.CallSid || '';
    const patientId = params.patientId || '';
    const conversationId = params.conversationId || '';
    const checklistId = params.checklistId || '';

    logger.info('Processing outbound call speech', {
      CallSid,
      patientId,
      method: req.method,
      speechLength: SpeechResult?.length,
    });

    if (!SpeechResult) {
      logger.warn('No speech detected in outbound call');
      const retryPrompt = "I didn't catch that. Could you please repeat?";
      const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
      const baseUrl = rawBaseUrl.replace(/\/+$/, '');

      // Preserve context in retry URL using safe parameter extraction
      const params = getUniqueQueryParams(req, [
        'patientId',
        'conversationId',
        'CallSid',
        'checklistId',
        'touchpointId',
        'touchpointPurpose',
        'protocolId',
      ]);
      const processUrl = buildProcessUrl(baseUrl, '/webhooks/twilio/outbound-call-process', params);

      const twiml = await voiceClient.generateGatherTwiML(retryPrompt, processUrl, 5);
      res.type('text/xml');
      res.send(twiml);
      return;
    }

    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      logger.error('Patient not found', { patientId });
      res.type('text/xml');
      res.send(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Error. Goodbye.</Say><Hangup /></Response>'
      );
      return;
    }

    // Get conversation history
    const conversation = await conversationManager.getConversation(patientId, conversationId);

    // Add patient message to conversation
    let messages = conversationManager.addMessage(conversation.messages, 'user', SpeechResult);

    // Build system prompt and add to messages if not already present
    if (messages.length === 0 || messages[0].role !== 'system') {
      const baseSystemPrompt = OpenAIClient.getSystemPrompt();
      const systemPrompt = buildSystemPromptWithEscalations(baseSystemPrompt);
      messages = [{ role: 'system', content: systemPrompt }, ...messages];
    }

    // Get AI response with function calling
    // Optimized for lower latency: reduced tokens and higher temperature
    // record_coverage_status is withheld off the ED transitions lane (flag-first,
    // so an HF call costs no lookup with FEATURE_ED_TRANSITIONS off).
    const response = await openaiClient.chat({
      feature: 'voice_webhook_reply',
      messages,
      tools: filterToolsForPatientLane(
        getPatientFacingAITools(),
        await isEdTransitionsConversation(patientId)
      ),
      temperature: 0.9, // Higher temp = faster generation
      maxTokens: 80, // Shorter responses = lower latency
    });

    // Extract AI message content and ensure it's a string
    const aiMessageContent = response.message.content;
    const aiMessage: string = enforcePatientResponseGuardrails({
      response:
        typeof aiMessageContent === 'string'
          ? aiMessageContent
          : "I understand. Is there anything else you'd like to tell me?",
      language: patient.language?.toLowerCase?.() === 'es' ? 'es' : 'en',
      userMessage: SpeechResult,
    }).response;

    // Add AI response to conversation
    messages = conversationManager.addMessage(messages, 'assistant', aiMessage);

    // Process any tool calls (escalation, weight, medication)
    if (response.toolCalls && response.toolCalls.length > 0) {
      for (const toolCall of response.toolCalls) {
        let toolArgs: any;
        try {
          toolArgs =
            typeof toolCall.function.arguments === 'string'
              ? JSON.parse(toolCall.function.arguments)
              : toolCall.function.arguments;
        } catch (parseError) {
          if (toolCall.function.name !== 'triage_escalation') {
            throw parseError;
          }
          toolArgs = {};
        }

        if (toolCall.function.name === 'create_escalation') {
          await processEscalationToolCall(
            patientId,
            conversation.transcriptId,
            toolCall.function.arguments,
            aiMessage,
            { raisedBy: 'heather_tool' }
          );
          // Increment escalation count in call record
          const callRecord = await callRecordRepository.findByCallSid(CallSid);
          if (callRecord) {
            await callRecordRepository.incrementEscalations(callRecord.id);
          }
        } else if (toolCall.function.name === 'triage_escalation') {
          const triageResult = await processConversationTriageToolCall({
            patientId,
            transcriptId: conversation.transcriptId,
            conversationId,
            functionArgs: toolCall.function.arguments,
            aiResponse: aiMessage,
          });
          if (triageStatusMayHaveEscalation(triageResult.status)) {
            const callRecord = await callRecordRepository.findByCallSid(CallSid);
            if (callRecord) {
              await callRecordRepository.incrementEscalations(callRecord.id);
            }
          }
        } else if (toolCall.function.name === 'log_daily_weight') {
          await processWeightLogToolCall(patientId, toolCall.function.arguments);
        } else if (toolCall.function.name === 'log_medication_adherence') {
          await processMedicationAdherenceToolCall(patientId, toolCall.function.arguments);
        }

        // Update interaction checklist if active
        await updateInteractionChecklist(
          conversation.transcriptId,
          toolCall.function.name,
          toolArgs
        );
      }
    }

    // Determine if conversation should continue
    const shouldEnd =
      aiMessage.toLowerCase().includes('goodbye') ||
      aiMessage.toLowerCase().includes('take care') ||
      messages.length > 20; // Limit conversation length

    if (shouldEnd) {
      // Save transcript
      const transcriptId = await conversationManager.saveConversation(
        patientId,
        conversationId,
        messages,
        conversation.transcriptId,
        undefined,
        'voice'
      );
      setImmediate(() => emitTranscriptUpdated(transcriptId));
      enqueueVoicePatientStatusSummary({
        transcriptId,
        patientId,
        callSid: CallSid,
        source: 'twilio_outbound_call_process_end',
      });
      enqueuePatientMemoryForTranscript({
        transcriptId,
        patientId,
        callSid: CallSid,
        source: 'twilio_outbound_call_process_end',
      });
      void refreshCurrentBillingMonthForPatient(patientId);

      // Link transcript to call record
      const callRecord = await callRecordRepository.findByCallSid(CallSid);
      if (callRecord) {
        await callRecordRepository.linkTranscript(callRecord.id, transcriptId);

        // Link transcript to checklist if active
        if (checklistId) {
          await interactionChecklistRepository.update(checklistId, { transcriptId });
        }
      }

      // Mark interaction checklist as completed
      if (checklistId) {
        await interactionChecklistRepository.setOutcome(checklistId, 'completed', 'call');
      }

      // End call
      const twiml = await voiceClient.generateSayTwiML(aiMessage + ' Goodbye.');
      res.type('text/xml');
      res.send(twiml);
    } else {
      // Save conversation progress
      const savedTranscriptId = await conversationManager.saveConversation(
        patientId,
        conversationId,
        messages,
        conversation.transcriptId,
        undefined,
        'voice'
      );
      setImmediate(() => emitTranscriptUpdated(savedTranscriptId));

      // Continue conversation
      const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
      const baseUrl = rawBaseUrl.replace(/\/+$/, '');

      // Build process URL safely to avoid duplicate parameters
      const params = getUniqueQueryParams(req, [
        'patientId',
        'conversationId',
        'CallSid',
        'checklistId',
        'touchpointId',
        'touchpointPurpose',
        'protocolId',
      ]);
      const processUrl = buildProcessUrl(baseUrl, '/webhooks/twilio/outbound-call-process', params);

      const twiml = await voiceClient.generateGatherTwiML(aiMessage, processUrl, 5);
      res.type('text/xml');
      res.send(twiml);
      return;
    }
  } catch (error) {
    logger.error('Error processing outbound call speech', error);
    res.type('text/xml');
    res.send(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, we encountered an error. Goodbye.</Say><Hangup /></Response>'
    );
    return;
  }
};

router.get('/twilio/outbound-call-process', handleOutboundCallProcess);
router.post('/twilio/outbound-call-process', handleOutboundCallProcess);

/**
 * POST /webhooks/twilio/outbound-call-status
 * Handle status updates for outbound calls
 */
// Twilio sends AnsweredBy (AMD) in a separate callback from the final CallStatus.
// Track AMD results per CallSid so we can use them when the terminal status arrives.
const amdResults = new Map<string, string>();
// ED pilot program (R2 P1-4): the ED voicemail plan the machine-answer redirect
// already resolved, so the terminal status pass reuses it with no new read.
// Per process, like amdResults; a miss falls back to one lookup with the patient.
const edVoicemailPlans = new Map<string, EdVoicemailPlan | null>();

/** The terminal-status lookup when the redirect pass did not run in this process. Never throws. */
async function resolveEdVoicemailPlanForTerminalStatus(
  callSid: string,
  patientId: string | null
): Promise<EdVoicemailPlan | null> {
  if (!isEdSafetyOpsEnabled()) return null;
  const patient = patientId ? await patientRepository.findById(patientId).catch(() => undefined) : undefined;
  return resolveEdVoicemailPlan({ callSid, patient: patient ?? null });
}

/**
 * Twilio `<Stream statusCallback>` (FEATURE_VOICE_STREAM_RESUME adds it to the
 * TwiML): stream-started / stream-stopped / stream-error for each media stream.
 * A stream-error is what a dropped call looks like from Twilio's side, so it is
 * logged at error level on the call's own log context. Log-only; always 204.
 */
router.post('/twilio/stream-status', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const sessionId = str(req.query.sessionId);
  const callSid = str(body.CallSid);
  const streamEvent = str(body.StreamEvent);
  try {
    await withVoiceCallLogs({ sessionId, callSid }, () => {
      const details = {
        callflowEvent: streamEvent === 'stream-error' ? 'voice.stream.twilio_error' : 'voice.stream.twilio_status',
        streamEvent,
        streamSid: str(body.StreamSid),
        streamError: str(body.StreamError),
        timestamp: str(body.Timestamp),
      };
      if (streamEvent === 'stream-error') {
        logger.error('Twilio reported a media stream error', undefined, details);
      } else {
        logger.info('Twilio media stream status', details);
      }
    });
  } catch (error) {
    logger.error('Failed to log Twilio stream status', error, { sessionId, callSid });
  }
  res.status(204).end();
});

/**
 * Twilio Debugger webhook (Console → Monitor → Debugger → Webhook, pointed at
 * {BASE_URL}/webhooks/twilio/debugger). Every Twilio alert lands in our logs;
 * media-stream alerts (319xx, e.g. 31903 "Connection Broken Pipe" on the Oct 14
 * dropped call, 31921 that fired 17 times in September unseen) are logged at
 * error level with the call they belong to. Log-only; always 204.
 */
router.post('/twilio/debugger', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let payload: Record<string, unknown> = {};
  try {
    payload = typeof body.Payload === 'string' ? (JSON.parse(body.Payload) as Record<string, unknown>) : {};
  } catch {
    payload = {};
  }
  const errorCode = payload.error_code !== undefined ? String(payload.error_code) : undefined;
  const resourceSid = typeof payload.resource_sid === 'string' ? payload.resource_sid : undefined;
  const callSid = resourceSid?.startsWith('CA') ? resourceSid : undefined;
  const isStreamAlert = Boolean(errorCode && /^319\d\d$/.test(errorCode));
  try {
    await withVoiceCallLogs({ callSid }, () => {
      const details = {
        callflowEvent: isStreamAlert ? 'voice.stream.twilio_alert' : 'twilio.debugger.alert',
        alertSid: typeof body.Sid === 'string' ? body.Sid : undefined,
        level: typeof body.Level === 'string' ? body.Level : undefined,
        errorCode,
        resourceSid,
        moreInfo: errorCode ? `https://www.twilio.com/docs/errors/${errorCode}` : undefined,
      };
      if (isStreamAlert || body.Level === 'Error') {
        logger.error('Twilio debugger alert', undefined, details);
      } else {
        logger.warn('Twilio debugger alert', details);
      }
    });
  } catch (error) {
    logger.error('Failed to log Twilio debugger alert', error, { errorCode, resourceSid });
  }
  res.status(204).end();
});

router.post('/twilio/outbound-call-status', async (req: Request, res: Response) => {
  const { CallSid, CallStatus, CallDuration, AnsweredBy } = req.body;
  const dialedTo = typeof req.body?.To === 'string' ? req.body.To : null;

  try {
    await withVoiceCallLogs({ callSid: CallSid }, async () => {
    logger.info('Outbound call status update', { CallStatus, CallDuration, AnsweredBy });
    let loggedAmdSkip = false;
    const logAmdSkip = (decision: AmdSkipDecision) => {
      const fields = amdSkippedLogData(decision, dialedTo);
      if (!fields || loggedAmdSkip) return;
      loggedAmdSkip = true;
      logger.info('Answering-machine detection skipped', fields);
    };

    // Store AMD result if present (may arrive before or after the terminal status)
    if (AnsweredBy) {
      amdResults.set(CallSid, AnsweredBy);
      // Auto-clean after 5 minutes to prevent memory leak
      setTimeout(() => amdResults.delete(CallSid), 5 * 60 * 1000);
    }

    // Map Twilio status to our enum
    const statusMap: {
      [key: string]:
        | 'queued'
        | 'ringing'
        | 'in-progress'
        | 'completed'
        | 'failed'
        | 'busy'
        | 'no-answer';
    } = {
      initiated: 'queued',
      queued: 'queued',
      ringing: 'ringing',
      'in-progress': 'in-progress',
      completed: 'completed',
      failed: 'failed',
      busy: 'busy',
      'no-answer': 'no-answer',
      canceled: 'failed',
    };

    const mappedStatus = statusMap[CallStatus];
    const machineDetected = isMachineAnsweredBy(AnsweredBy);
    if (machineDetected && !voicemailRedirectedCalls.has(CallSid)) {
      const isTerminalStatus =
        mappedStatus === 'completed' ||
        mappedStatus === 'failed' ||
        mappedStatus === 'busy' ||
        mappedStatus === 'no-answer';

      if (!isTerminalStatus) {
        voicemailRedirectedCalls.add(CallSid);
        setTimeout(() => voicemailRedirectedCalls.delete(CallSid), 10 * 60 * 1000);

        try {
          const session = await streamingSessionRepository.findByCallSid(CallSid);
          const callRecord = await callRecordRepository.findByCallSid(CallSid);

          // BLOCK 8 (2026-08-18): never talk over a human who is already talking.
          //
          // We dial with asyncAmd, so Twilio connects the call FIRST and delivers
          // AnsweredBy later, mid-conversation. AMD is probabilistic and mis-fires
          // on exactly the callers this pilot has most of — someone elderly who
          // picks up and says a slow "Hello?... hello?" reads as a machine greeting.
          // When that late verdict arrived, this branch called updateCall() and
          // replaced a live conversation with "Sorry I missed you, I'll try you
          // again soon" while the patient was mid-sentence (observed on the Aug 14
          // ED demo).
          //
          // A recorded turn is positive proof a human engaged, and it always
          // outranks a probabilistic classifier. Twilio's AMD is still preferred
          // over any homegrown silence heuristic for deciding whether to LEAVE a
          // voicemail — it just may not overrule evidence of a real conversation.
          // Nurse line (FEATURE_NURSE_LIVE_CALLS): a nurse already talking to the
          // patient is the same proof a person answered, so a late machine verdict
          // is ignored; while the nurses are still ringing they are stopped and
          // voicemail proceeds as usual. Flag first ('none' with the switch off).
          const nurseLineVerdict = await onMachineAnswer(CallSid);
          if (nurseLineVerdict === 'connected') {
            logger.warn('Ignoring machine AMD verdict — a nurse is on the call', {
              callflowEvent: 'voice.amd.classified',
              callSid: CallSid,
              answeredBy: AnsweredBy,
              classification: 'human',
              basis: 'nurse_line_connected',
            });
            voicemailRedirectedCalls.delete(CallSid);
            res.sendStatus(200);
            return;
          }

          const turnsSoFar = session?.totalTurns ?? 0;
          if (turnsSoFar > 0) {
            logger.warn('Ignoring machine AMD verdict — conversation already under way', {
              callflowEvent: 'voice.amd.classified',
              callSid: CallSid,
              answeredBy: AnsweredBy,
              classification: 'human',
              basis: 'conversation_turns_recorded',
              turns: turnsSoFar,
              patientId: session?.patientId ?? callRecord?.patientId,
            });
            voicemailRedirectedCalls.delete(CallSid);
            res.sendStatus(200);
            return;
          }

          const patientId = session?.patientId ?? callRecord?.patientId;
          const patient = patientId ? await patientRepository.findById(patientId) : undefined;
          // Allowlisted test numbers, and marked test patients when
          // AMD_SKIP_TEST_PATIENTS is on, stay on Heather's stream. The dial
          // path omits AMD; this is the backstop when a machine verdict still
          // arrives (AMD left on, or Twilio reports one anyway).
          const amdSkip = await shouldSkipAmdForPatient(dialedTo, patient ?? null);
          if (
            !shouldTreatMachineAsVoicemail({
              answeredBy: AnsweredBy,
              totalTurns: turnsSoFar,
              amdSkip,
            })
          ) {
            logAmdSkip(amdSkip);
            voicemailRedirectedCalls.delete(CallSid);
          } else {
            // ED pilot program (F17, 6.6.4, behind ED_SAFETY_OPS): the call variant
            // is looked up BEFORE the redirect (call record -> checklist ->
            // touchpoint). In-ED: hang up, no message. At home: L22, then L23.
            // Null (switch off, not ED, wound care): today's voicemail, exactly.
            const edVoicemail = await resolveEdVoicemailPlan({
              callSid: CallSid,
              callRecordId: callRecord?.id ?? null,
              patient: patient ?? null,
            });
            edVoicemailPlans.set(CallSid, edVoicemail);
            setTimeout(() => edVoicemailPlans.delete(CallSid), 10 * 60 * 1000);
            logger.info('Machine answer confirmed; redirecting to voicemail', {
              callflowEvent: 'voice.amd.classified',
              callSid: CallSid,
              answeredBy: AnsweredBy,
              classification: 'machine',
              basis: 'twilio_amd',
              turns: turnsSoFar,
              patientId,
            });
            const voicemailTwiml = edVoicemail
              ? await buildEdVoicemailTwimlFor(edVoicemail, patient?.language === 'es' ? 'es' : 'en')
              : buildVoicemailTwiml({
                  action: resolveVoicemailAction(process.env.TWILIO_VOICEMAIL_ACTION),
                  callbackNumber: process.env.TWILIO_PHONE_FROM ?? null,
                  language: patient?.language === 'es' ? 'es' : 'en',
                  // B2C patients (owned by an org) get the MedComm/individual message;
                  // pilot patients keep the WCM-approved clinical message unchanged.
                  audience: patient?.organizationId ? 'individual' : 'clinical',
                });

            await voiceClient.updateCall(CallSid, voicemailTwiml);
            if (edVoicemail?.kind === 'at_home' && patient) {
              // L23, once per retry episode; it also stops the retry ladder's own
              // missed-call text from going out a second time.
              void sendEdMissedCallText(edVoicemail, patient, {
                sendSMS: (to, body) => smsClient.sendSMS({ to, body }),
              });
            }
            logger.info('Redirected machine-answered call into voicemail flow', {
              callSid: CallSid,
              answeredBy: AnsweredBy,
              patientId,
            });
          }
        } catch (voicemailError) {
          logger.warn('Failed to redirect machine-answered call into voicemail flow', {
            callSid: CallSid,
            answeredBy: AnsweredBy,
            error: voicemailError instanceof Error ? voicemailError.message : 'Unknown error',
          });
        }
      }
    }

    if (!mappedStatus) {
      // AMD-only callback (no CallStatus) -- just store the result and return
      logger.info('AMD-only callback, stored result', { AnsweredBy });
      res.sendStatus(200);
      return;
    }

    const duration = CallDuration ? parseInt(CallDuration, 10) : undefined;

    // A machine/voicemail answer must NEVER count as a reached, completed
    // conversation. Twilio marks the leg "completed" once our voicemail message
    // finishes playing, which the contact-status math would otherwise read as
    // "Reached". Override it to a failed (not-reached) status at the source so
    // the call record, retry ladder, and dashboard all treat it as unreachable.
    const amdForCall = amdResults.get(CallSid) || AnsweredBy;
    // BLOCK 8: the same evidence rule as the redirect above. A call that recorded
    // conversation turns was answered by a person, whatever AMD decided — without
    // this, a false 'machine' verdict marks a real conversation voicemail/failed,
    // which then feeds the retry ladder and the "Reached" math and calls a patient
    // we just finished talking to.
    const amdSessionForTurns = await streamingSessionRepository.findByCallSid(CallSid);
    const hadConversation = (amdSessionForTurns?.totalTurns ?? 0) > 0;
    // Number allowlist needs no patient read. The test-patient opt-in loads
    // the row only when a machine verdict is actually in play.
    let statusAmdSkip = shouldSkipAmd({ toNumber: dialedTo, patient: null });
    if (!statusAmdSkip.skip && isMachineAnsweredBy(amdForCall) && amdSkipTestPatientsEnabled()) {
      const patientId = amdSessionForTurns?.patientId;
      const patient = patientId ? await patientRepository.findById(patientId) : undefined;
      statusAmdSkip = await shouldSkipAmdForPatient(dialedTo, patient ?? null);
    }
    if (statusAmdSkip.skip && isMachineAnsweredBy(amdForCall)) logAmdSkip(statusAmdSkip);
    const voicemailAnswered = shouldTreatMachineAsVoicemail({
      answeredBy: amdForCall,
      totalTurns: hadConversation ? amdSessionForTurns?.totalTurns ?? 1 : 0,
      amdSkip: statusAmdSkip,
    });
    if (isMachineAnsweredBy(amdForCall) && hadConversation) {
      logger.warn('AMD said machine but the call recorded conversation turns; treating as human', {
        callflowEvent: 'voice.amd.classified',
        callSid: CallSid,
        answeredBy: amdForCall,
        classification: 'human',
        basis: 'conversation_turns_recorded',
        turns: amdSessionForTurns?.totalTurns ?? 0,
      });
    }
    const effectiveStatus =
      voicemailAnswered && mappedStatus === 'completed' ? 'failed' : mappedStatus;

    // Realtime sessions exist before Twilio dials. When no media WebSocket ever
    // starts (no-answer/busy/provider failure), the status callback is the only
    // component that can make that session terminal. Persist the truthful
    // outcome so the protocol test lab does not poll `connecting` forever.
    const terminalStatuses = ['completed', 'no-answer', 'busy', 'failed', 'canceled'];
    // ED pilot program (F17, behind ED_SAFETY_OPS): a machine on the RA-started
    // in-ED session reads as not reached (no voicemail was left), and the RA
    // retries: no automatic retry, no missed-call text. Null otherwise.
    // R2 P1-4: reuse the plan the redirect resolved; on a miss, pass the
    // patient so a lane the pure row check rules out costs no further read.
    const edInEdNoAnswer =
      voicemailAnswered && terminalStatuses.includes(mappedStatus)
        ? (edVoicemailPlans.has(CallSid)
            ? edVoicemailPlans.get(CallSid) ?? null
            : await resolveEdVoicemailPlanForTerminalStatus(CallSid, amdSessionForTurns?.patientId ?? null)
          )?.kind === 'in_ed'
        : false;
    if (terminalStatuses.includes(mappedStatus)) {
      const streamingSession = await streamingSessionRepository.findByCallSid(CallSid);
      const statusCallbackOwnsOutcome = voicemailAnswered || mappedStatus !== 'completed';
      if (streamingSession && !streamingSession.endReason && statusCallbackOwnsOutcome) {
        const sessionStatus = edInEdNoAnswer
          ? 'no-answer'
          : voicemailAnswered
          ? 'voicemail'
          : mappedStatus === 'no-answer'
            ? 'no-answer'
            : mappedStatus;
        const endReason = edInEdNoAnswer
          ? 'no_contact'
          : voicemailAnswered
          ? 'voicemail'
          : mappedStatus === 'no-answer' || mappedStatus === 'busy'
            ? 'no_contact'
            : mappedStatus === 'failed'
              ? 'provider_failure'
              : 'no_contact';
        await streamingSessionRepository.update(streamingSession.id, {
          status: sessionStatus,
          endedAt: new Date(),
          endReason,
          endDetail: `Twilio terminal status: ${CallStatus}`,
        });
      }
    }

    // Update call record
    const callRecord = await callRecordRepository.updateStatusByCallSid(
      CallSid,
      effectiveStatus,
      duration
    );

    // Nurse line (FEATURE_NURSE_LIVE_CALLS): the patient's call is over, so any
    // nurse still ringing stops. Flag first; never throws, never awaited.
    if (terminalStatuses.includes(mappedStatus)) void onPatientCallEnded(CallSid);

    // Only act on TERMINAL statuses -- ignore intermediate ones (queued, ringing, in-progress)
    if (callRecord && terminalStatuses.includes(mappedStatus)) {
      // Contact-outcome log: record every terminal call attempt (local time it was
      // placed + outcome) so the reasoner can learn THIS patient's own pickup
      // pattern over time. Best-effort — never blocks the webhook.
      try {
        const { appendContactEvent } = await import(
          '../../../../packages/scheduler/src/contact-outcome-log'
        );
        const placedAt = callRecord.createdAt ? new Date(callRecord.createdAt) : new Date();
        const attemptOutcome = voicemailAnswered
          ? 'voicemail'
          : mappedStatus === 'completed'
            ? 'reached'
            : mappedStatus === 'no-answer'
              ? 'no_answer'
              : mappedStatus === 'busy'
                ? 'busy'
                : mappedStatus === 'failed'
                  ? 'failed'
                  : '';
        const hh = String(placedAt.getHours()).padStart(2, '0');
        const mm = String(placedAt.getMinutes()).padStart(2, '0');
        await appendContactEvent({
          at: placedAt,
          patientId: callRecord.patientId,
          event: 'attempt',
          localTime: `${hh}:${mm}`,
          outcome: attemptOutcome,
        });
      } catch (logErr) {
        logger.warn('contact-outcome log failed (non-fatal)', {
          error: logErr instanceof Error ? logErr.message : String(logErr),
        });
      }

      const checklist = await interactionChecklistRepository.findByCallRecordId(callRecord.id);
      if (checklist && checklist.scheduledTouchpointId) {
        let outcome: string = 'completed';

        // Check for voicemail -- from this callback or a previous AMD callback
        const storedAmd = amdResults.get(CallSid) || AnsweredBy;
        amdResults.delete(CallSid); // clean up
        logger.info('Terminal call status received', {
          mappedStatus,
          storedAmd,
          outcome: 'pending',
        });
        if (isMachineAnsweredBy(storedAmd) && !statusAmdSkip.skip) {
          // ED pilot program (F17): the in-ED session left no message.
          outcome = edInEdNoAnswer ? 'no_answer' : 'voicemail';
        } else if (mappedStatus === 'busy') {
          outcome = 'busy';
        } else if (mappedStatus === 'no-answer') {
          outcome = 'no_answer';
        } else if (mappedStatus === 'failed') {
          outcome = 'failed';
        }

        logger.info('Final call outcome determined', { outcome, mappedStatus, storedAmd });
        voicemailRedirectedCalls.delete(CallSid);
        await interactionChecklistRepository.setOutcome(checklist.id, outcome as any, 'call');

        // Advance the protocol. If the call did not reach the patient (including
        // voicemail), run the adaptive retry ladder (default benchmark: re-dial
        // on a 10/20/60-min back-off for 4 total tries, then raise an
        // unsuccessful-contact escalation). Otherwise continue the sequence
        // normally. The failed touchpoint's outcome is already recorded above,
        // so the ladder counts it as a completed attempt.
        if (checklist.patientProtocolId) {
          try {
            const { isNotReachedOutcome, handleCallAttemptOutcome } = await import(
              '../../../../packages/scheduler/src/call-retry'
            );
            if (edInEdNoAnswer) {
              // ED pilot program (F17): the RA is with the patient and retries;
              // no automatic retry and no missed-call text for the in-ED session.
              logger.info('In-ED session reached a machine: no retry, no text (the RA retries)', {
                callflowEvent: 'ed_voicemail.in_ed_no_answer',
                callSid: CallSid,
                scheduledTouchpointId: checklist.scheduledTouchpointId,
              });
            } else if (isNotReachedOutcome(outcome)) {
              await handleCallAttemptOutcome({
                patientProtocolId: checklist.patientProtocolId,
                scheduledTouchpointId: checklist.scheduledTouchpointId,
                outcome,
              });
            } else {
              const { continueProtocolSequence } = await import(
                '../../../../packages/scheduler/src/protocol-executor'
              );
              await continueProtocolSequence(checklist.patientProtocolId, outcome);
            }
          } catch (seqError) {
            logger.error('Error continuing protocol sequence', {
              patientProtocolId: checklist.patientProtocolId,
              error: seqError,
            });
          }
        }

        // ED pilot program (6.6.10, D14, behind ED_SAFETY_OPS): the Day 7 call
        // completed, or was missed twice -> one study_wrap_up task for the RA.
        // Fire-and-forget; never throws.
        // R2 P2-20: the checklist items gate it first (pure), so an HF call reads nothing for it.
        void maybeCreateStudyWrapUp({
          scheduledTouchpointId: checklist.scheduledTouchpointId,
          outcome,
          expectedItems: checklist.expectedItems,
        });

        // CC-15: refresh the patient's learned outreach rubric (best time /
        // channel / approach) off this terminal outcome. Gated inside by
        // FEATURE_CALL_RUBRICS; fire-and-forget so the webhook stays fast.
        try {
          const { maybeRefreshCallRubric } = await import(
            '../../../../packages/scheduler/src/call-rubric-engine'
          );
          void maybeRefreshCallRubric(checklist.patientId);
        } catch (rubricError) {
          logger.warn('Call rubric refresh dispatch failed', { error: rubricError });
        }

        if (checklist.patientProtocolId) {
          try {
            const { patientProtocolRepository } = await import(
              '../../../../packages/storage/src/repositories/patient-protocol-repository'
            );
            const protocolData = await patientProtocolRepository.findWithTemplate(
              checklist.patientProtocolId
            );

            if (
              protocolData &&
              canGenerateTcmOutreachDocumentation({
                template: protocolData.template,
                outcome,
                status: 'completed',
              })
            ) {
              await generateAndPersistTcmOutreachDocumentation({
                patientProtocolId: checklist.patientProtocolId,
                scheduledTouchpointId: checklist.scheduledTouchpointId,
                checklistId: checklist.id,
                executedAt: callRecord.completedAt || new Date(),
                outcome: outcome as 'no_answer' | 'busy' | 'failed' | 'voicemail',
              });
            }
          } catch (tcmNoteError) {
            logger.error('Failed to generate deterministic TCM outreach note', {
              callSid: CallSid,
              checklistId: checklist.id,
              error: tcmNoteError,
            });
          }
        }
      }
    }

    // ── Symptom Detection + Escalation SMS (for completed symptom follow-up calls) ──
    // Skip voicemail legs — there is no patient conversation to analyze.
    if (mappedStatus === 'completed' && !voicemailAnswered && callRecord) {
      try {
        const checklist = await interactionChecklistRepository.findByCallRecordId(callRecord.id);
        if (checklist && checklist.patientProtocolId) {
          // Load protocol template to check for symptomDetection rules
          const { protocolTemplateRepository } = await import(
            '../../../../packages/storage/src/repositories/protocol-template-repository'
          );
          const { patientProtocolRepository } = await import(
            '../../../../packages/storage/src/repositories/patient-protocol-repository'
          );
          const { userRepository } = await import(
            '../../../../packages/storage/src/repositories/user-repository'
          );
          const { checkAndEscalateSymptoms } = await import(
            '../../../../packages/triage/src/symptom-escalation'
          );

          const patientProtocol = await patientProtocolRepository.findById(
            checklist.patientProtocolId
          );
          if (patientProtocol) {
            const template = await protocolTemplateRepository.findById(patientProtocol.templateId);
            const escalationRules = (template?.escalationRules ||
              {}) as import('../../../../packages/storage/src/schema').EscalationRules;

            if (escalationRules.symptomDetection) {
              const patient = await patientRepository.findById(checklist.patientId);
              // Load assigned user for recipient resolution
              let assignedByUser = null;
              if (patientProtocol.assignedBy) {
                assignedByUser = await userRepository.findById(patientProtocol.assignedBy);
              }
              // Build transcript text from transcript messages
              let transcriptText = '';
              let transcriptMessages: unknown = null;
              if (checklist.transcriptId) {
                const transcript = await transcriptRepository.findById(checklist.transcriptId);
                if (transcript?.messages) {
                  transcriptMessages = transcript.messages;
                  transcriptText = (
                    transcript.messages as Array<{ role?: string; content?: string }>
                  )
                    .map((m) => m.content || '')
                    .join(' ');
                }
              }

              if (patient) {
                // Create SMS sender using the existing SMS client
                let sendSMS: ((to: string, body: string) => Promise<{ sid?: string }>) | undefined;
                try {
                  const smsClient = createSMSClient();
                  sendSMS = async (to: string, body: string) => {
                    // Demo-org dial guard. Throwing is the seam's existing
                    // failure path: checkAndEscalateSymptoms catches it and
                    // records the escalation_event as 'failed'.
                    //
                    // SAFETY PATH: bounded to 300 ms and resolving to ALLOW on
                    // timeout, so a slow database can never delay or drop a
                    // symptom escalation SMS.
                    const guard = await assertAutomatedContactAllowedForSafetyPath({
                      patientId: patient.id,
                      organizationId: patient.organizationId,
                      to,
                    });
                    if (!guard.allowed) {
                      logger.warn('Symptom escalation SMS blocked by the demo dial guard', {
                        patientId: patient.id,
                        reason: guard.reason,
                      });
                      throw new Error(`demo_dial_guard:${guard.reason}`);
                    }
                    const result = await smsClient.sendSMS({ to, body });
                    return { sid: result.sid };
                  };
                } catch {
                  logger.warn(
                    'SMS client not available for symptom escalation — events will be logged only'
                  );
                }

                // FEATURE_SYMPTOM_CHECK (dark): null with the flag off, so the scan is today's.
                const symptomCheckScan = await symptomCheckChecklistScan({
                  patient,
                  messages: transcriptMessages,
                  transcriptId: checklist.transcriptId,
                  callStartedAt: callRecord.createdAt,
                });
                await checkAndEscalateSymptoms({
                  ...(symptomCheckScan ? { symptomCheck: symptomCheckScan } : {}),
                  checklist,
                  escalationRules,
                  patient,
                  transcriptText,
                  assignedByUser: assignedByUser
                    ? {
                        id: assignedByUser.id,
                        name: assignedByUser.name,
                        email: assignedByUser.email,
                      }
                    : null,
                  sendSMS,
                });
              }
            }
          }
        }
      } catch (symptomError) {
        logger.error('Error running symptom escalation check', {
          error: symptomError,
          callSid: CallSid,
        });
      }
    }

    // Generate generic "attempted outreach" note for failed/no-answer/busy calls.
    // TCM protocol calls use deterministic touchpoint documentation above instead.
    if (['no-answer', 'busy', 'failed'].includes(mappedStatus)) {
      try {
        // Get the call record to find the patient
        const callRecord = await callRecordRepository.findByCallSid(CallSid);
        if (callRecord?.patientId) {
          const checklist = await interactionChecklistRepository.findByCallRecordId(callRecord.id);
          if (checklist?.patientProtocolId) {
            const { patientProtocolRepository } = await import(
              '../../../../packages/storage/src/repositories/patient-protocol-repository'
            );
            const protocolData = await patientProtocolRepository.findWithTemplate(
              checklist.patientProtocolId
            );
            if (
              protocolData &&
              canGenerateTcmOutreachDocumentation({
                template: protocolData.template,
                outcome: checklist.outcome,
                status: 'completed',
              })
            ) {
              logger.info('Skipping generic attempted outreach note for TCM touchpoint', {
                callSid: CallSid,
                checklistId: checklist.id,
                patientProtocolId: checklist.patientProtocolId,
              });
              res.sendStatus(200);
              return;
            }
          }

          const patient = await patientRepository.findById(callRecord.patientId);
          if (patient) {
            logger.info('Generating attempted outreach note', {
              callSid: CallSid,
              patientId: callRecord.patientId,
              status: mappedStatus,
            });

            // Create a minimal transcript for the "no contact" note
            const attemptedTranscript = {
              id: '',
              patientId: callRecord.patientId,
              conversationId: CallSid,
              messages: [],
              channel: 'voice',
              startedAt: callRecord.createdAt || new Date(),
              updatedAt: new Date(),
              createdByUserId: null,
              visitorId: null,
              experience: null,
              termsAcceptedAt: null,
              termsVersion: null,
              systemPatientPrompt: null,
              assistantPrompt: null,
              configVersion: null,
              gitSha: null,
            };

            const note = await generateCareManagementNote({
              patient,
              transcript: attemptedTranscript,
              channel: 'voice',
              outcome: 'no-contact',
              noContactReason: mappedStatus as 'no-answer' | 'busy' | 'failed',
              startedAt: callRecord.createdAt || new Date(),
              endedAt: new Date(),
              careManagerName: 'Heather (AI Care Companion)',
            });

            await aiInteractionRepository.create({
              patientId: callRecord.patientId,
              interactionType: 'care_mgmt_followup',
              channel: 'voice',
              status: 'patient_unreachable',
              summary: note,
              clinicalFlags: null,
              sentiment: null,
              startedAt: callRecord.createdAt || new Date(),
              endedAt: new Date(),
            });

            logger.info('Attempted outreach note saved', {
              callSid: CallSid,
              patientId: callRecord.patientId,
            });
          }
        }
      } catch (noteError) {
        logger.error('Failed to generate attempted outreach note', noteError, {
          callSid: CallSid,
        });
        // Don't fail the webhook - the status update succeeded
      }
    }

    res.sendStatus(200);
    });
  } catch (error) {
    await withVoiceCallLogs({ callSid: CallSid }, () => {
      logger.error('Error handling outbound call status', error);
    });
    res.sendStatus(500);
  }
});

/** A 40-minute call is about 10 MB of mono mp3; dual-channel doubles it. */
const MAX_RECORDING_BYTES = 100 * 1024 * 1024;
const RECORDING_FETCH_TIMEOUT_MS = 120_000;

/**
 * POST /webhooks/twilio/recording-status
 *
 * Twilio invokes this when a call recording finishes (or `absent` if no
 * audio was captured). We download the mp3 with Twilio Basic auth, upload
 * it to Vercel Blob, and update the call_recordings row keyed by CallSid.
 */
router.post('/twilio/recording-status', async (req: Request, res: Response) => {
  // Respond 200 quickly so Twilio doesn't retry on slow Blob uploads;
  // we'll continue processing in the background.
  res.sendStatus(200);

  try {
    const {
      CallSid,
      RecordingSid,
      RecordingUrl,
      RecordingStatus,
      RecordingDuration,
      RecordingChannels,
    } = req.body || {};

    await withVoiceCallLogs({ callSid: CallSid }, async () => {
    logger.info('🎙️ Twilio recording status callback', {
      RecordingSid,
      RecordingStatus,
      RecordingDuration,
      RecordingChannels,
    });

    if (!CallSid || typeof CallSid !== 'string') {
      logger.warn('recording-status callback missing CallSid', { body: req.body });
      return;
    }

    const durationSec = RecordingDuration
      ? parseInt(String(RecordingDuration), 10)
      : undefined;
    const channels = RecordingChannels
      ? parseInt(String(RecordingChannels), 10)
      : undefined;

    if (RecordingStatus === 'absent' || !RecordingUrl) {
      logger.info('Recording absent — marking row', { CallSid });
      await callRecordingRepository.updateByCallSid(CallSid, {
        status: 'absent',
        twilioRecordingSid: RecordingSid || null,
        durationSec: durationSec ?? null,
        channels: channels ?? null,
      });
      return;
    }

    // Twilio's RecordingUrl returns WAV by default; appending .mp3 returns mp3.
    const mp3Url = `${String(RecordingUrl).replace(/\.(mp3|wav)$/i, '')}.mp3`;

    // Security review 2026-11-16: RecordingUrl comes from the request body, and
    // this route used to send the account's Basic auth to whatever URL it
    // named. fetchTwilioMediaSafely fetches only this account's own
    // https://api.twilio.com/2010-04-01/Accounts/<sid>/ path, checks that
    // BEFORE attaching credentials, and never forwards them on a redirect.
    const dlStart = Date.now();
    let buffer: Buffer;
    try {
      ({ buffer } = await fetchTwilioMediaSafely(mp3Url, {
        maxBytes: MAX_RECORDING_BYTES,
        timeoutMs: RECORDING_FETCH_TIMEOUT_MS,
      }));
    } catch (error) {
      const reason = error instanceof MediaFetchError ? error.code : 'fetch_failed';
      if (reason === 'not_configured') {
        logger.error('Cannot download Twilio recording: missing Twilio credentials');
      } else {
        logger.error('Failed to download Twilio recording mp3', {
          callflowEvent:
            reason === 'untrusted_host' ? 'recording.untrusted_url_refused' : 'recording.download_failed',
          CallSid,
          reason,
        });
      }
      await callRecordingRepository.updateByCallSid(CallSid, {
        status: 'failed',
        twilioRecordingSid: RecordingSid || null,
      });
      return;
    }
    const downloadMs = Date.now() - dlStart;

    logger.info('⬇️  Downloaded Twilio recording mp3', {
      CallSid,
      sizeBytes: buffer.length,
      downloadMs,
    });

    const filename = `call-recording-${CallSid}-${RecordingSid || Date.now()}.mp3`;
    const useBlob =
      !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.VERCEL;

    let blobUrl: string | null = null;

    if (useBlob) {
      // Nov 17, 2026: private, played only through the audited proxy (was
      // `access: 'public'` at a predictable path). If the store refuses
      // private files, the row points at Twilio's own copy instead — never a
      // public file. The locator is never logged.
      blobUrl = await storePrivateAudio({
        pathname: `call-recordings/${filename}`,
        buffer,
        contentType: 'audio/mpeg',
        twilioRecordingSid: typeof RecordingSid === 'string' ? RecordingSid : null,
      });
      logger.info('✅ Stored call recording privately', {
        CallSid,
        storage: blobUrl.startsWith(TWILIO_RECORDING_PREFIX) ? 'twilio' : 'private_blob',
        sizeBytes: buffer.length,
      });
    } else {
      // Local fallback stays off the static web surface; only the authenticated
      // playback proxy resolves this internal locator.
      const fs = await import('fs');
      const pathMod = await import('path');
      const dir = pathMod.join(process.cwd(), 'tmp', 'recordings');
      await fs.promises.mkdir(dir, { recursive: true });
      const fullPath = pathMod.join(dir, filename);
      await fs.promises.writeFile(fullPath, buffer);
      // The file only exists on THIS machine, so the URL must point at the
      // host Twilio reached (ngrok/localhost) — never BASE_URL, which may be
      // the Vercel deployment where tmp/ doesn't exist. (Stored-but-dead URLs
      // from the old BASE_URL behavior broke dashboard playback.)
      const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
      const reqHost = req.get('host');
      const baseUrl = reqHost
        ? `${forwardedProto || req.protocol}://${reqHost}`
        : 'http://localhost:3000';
      blobUrl = `${baseUrl}/recordings/${filename}`;
      logger.info('💾 Saved call recording to local tmp/recordings', {
        CallSid,
        path: fullPath,
        url: blobUrl,
      });
    }

    await callRecordingRepository.updateByCallSid(CallSid, {
      status: 'stored',
      twilioRecordingSid: RecordingSid || null,
      blobUrl,
      durationSec: durationSec ?? null,
      sizeBytes: buffer.length,
      channels: channels ?? null,
    });
    });
  } catch (error) {
    await withVoiceCallLogs({ callSid: req.body?.CallSid }, () => {
      logger.error('Error handling recording-status webhook', error);
    });
    try {
      const callSid = req.body?.CallSid;
      if (callSid) {
        await callRecordingRepository.updateByCallSid(callSid, {
          status: 'failed',
        });
      }
    } catch {
      // Swallow secondary failure.
    }
  }
});

export { router as webhookRoutes };
