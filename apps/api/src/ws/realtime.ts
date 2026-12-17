/**
 * Realtime Voice WebSocket Server
 * Handles Twilio Media Streams and OpenAI Realtime API integration
 */

import WebSocket, { WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { createLogger, runWithLogContext } from '../../../../packages/common/src/logger';
import { caseContextForModel } from '../lib/paper-facts/read';
import type { DischargePaperFacts } from '../../../../packages/triage/src/paper-facts/types';
import { runWithVoiceCallContext } from '../lib/voice-log-context';
import { RealtimeTranscriptCorrelation } from '../lib/realtime-transcript-correlation';
import { buildReconnectResumeContext } from '../lib/realtime-reconnect-resume';
import {
  buildStreamResumeDirective,
  isVoiceStreamResumeEnabled,
  streamResumeGraceMs,
  twilioMediaGapMs,
  voiceStreamRegistry,
} from '../lib/voice-stream-resume';
import {
  OpenAIRealtimeClient,
  createRealtimeClient,
} from '../../../../packages/transport/src/realtime-client';
import {
  buildTranscriptionHint,
  edLaneHintOption,
  type TranscriptionHint,
} from '../asr/transcription-hint';
import {
  decidePhoneTranscriptPhantom,
  echoTranscriptShape,
  isEchoDropReason,
  isEdEchoGuardActive,
  readAssistantLine,
  readPaperWarnings,
} from '../asr/echo-transcript-guard';
import { detectDevModeTrigger } from '../asr/dev-mode-trigger';
import { isFeatureEnabled } from '../lib/feature-flags';
import { NURSE_LINE_FALLBACK_OPENING } from '../lib/nurse-line/twiml';
import {
  loadUpcomingAppointments,
  formatUpcomingAppointmentsBlock,
  voiceAppointmentsBlockOptions,
} from '../lib/appointments-context';
import { DEV_INSPECT_TOOL, VOICE_DEV_MODE_DIRECTIVE } from '../lib/voice-dev-mode';
import type { VoiceInputClient } from '../asr/voice-input-client';
import { getRealtimeModelForSession, shouldUseRealtimeV2 } from '../lib/realtime-flags';
import {
  shouldManuallyCreateResponseForReason,
  type VoicePipeline,
} from '../lib/voice-pipeline-flags';
import { buildRealtimeTurnDetectionConfig } from '../lib/realtime-turn-detection';
import {
  buildNoiseGuardCallSummary,
  isNoiseBlip,
  isReplyToBlip,
  isVoiceNoiseGuardForCall,
  NOISE_FRAGMENT_PROMPT_BLOCK,
  NOISE_GUARD_SUMMARY_EVENT,
  playedMsForTruncate,
} from '../lib/voice-noise-guard';
import { runPostCallEval } from '../evals/post-call-eval';
import { globalMetrics } from '../metrics/latency';
import {
  resolveRealtimeVoiceConfig,
  type OpenAIRealtimeAudioFormat,
  type OpenAIRealtimeVoice,
  type RealtimeVoiceProvider,
} from '../../../../packages/transport/src';
import { v4 as uuidv4 } from 'uuid';
import {
  HFPromptBuilder,
  appendCaseContextHistoryFields,
  extractDateOfBirthFromCaseContext,
  patientRowFieldsForPromptContext,
  type PatientContext,
  type ToolInstructionName,
} from '../../../../packages/models/src/prompt-builder';
import {
  CARE_COMPANION_OUTBOUND_OPENING_EN,
  CARE_COMPANION_RETURNING_OPENING_EN,
  buildRecentContactBlock,
} from '../../../../packages/models/src/language-guidelines';
import { ASRAdapter } from '../asr/adapter';
import { TurnManager } from '../turn/manager';
import { TTSStreamer } from '../tts/streamer';
import {
  isSilentFunctionResultFollowUp,
  canRetrySilentFunctionResultFollowUp,
  shouldRunSilentTurnFallback,
} from './phase-handoff';
import { assistantSpokenFarewell, LLMStreamRouter, withoutPaperFactsForLog } from '../llm/streamRouter';
import { attachCallTaskTracker } from '../lib/call-tasks/tracker';
import { attachRecordingDisclosureTracker, recordingDisclosureForCall } from '../lib/recording-disclosure';
import { hfEdPortBlocks, isHfEdPortsForCall, withHfCareTeamOpening } from '../lib/hf-ed-ports';
import {
  withRecordingDisclosurePrompt,
  type DisclosureLanguage,
} from '../../../../packages/triage/src/recording-disclosure';
import { attachCallHintTracker, endCallHintsForSession } from '../lib/call-hints/tracker';
import {
  attachCallThinkingTracker,
  endCallThinking,
  noteCallThinkingTranscript,
  recordCallThinkingNudge,
  recordCallThinkingPrompt,
} from '../lib/call-thinking/recorder';
import { endSymptomChecksForConversation } from '../lib/symptom-check/sweep';
import {
  checkSymptomRealtimeTools,
  observeForListener,
  policyOptionsFor,
  symptomCheckAssessAnswers,
  resolveVoiceSymptomCheck,
  startVoiceSymptomCheck,
  type VoiceCheckInputs,
  type VoiceSymptomCheck,
} from '../lib/symptom-check/voice';
import {
  applySymptomCheckListenerPrompt,
  applySymptomCheckPrompt,
  type PolicyOptions,
} from '../../../../packages/triage/src/symptom-check/prompt';
import {
  isDischargePhotosEnabled,
  isLiveCallEnabled as isDischargePhotosLiveCallEnabled,
} from '../../../../packages/triage/src/discharge-photos/eligibility';
import {
  SPEAK_GRACE_MS as DISCHARGE_PHOTO_SPEAK_GRACE_MS,
  STALLED_NUDGE_QUIET_MS as DISCHARGE_PHOTO_STALLED_NUDGE_QUIET_MS,
  type LiveNotice as DischargePhotoLiveNotice,
} from '../../../../packages/triage/src/discharge-photos/types';
import { loadDischargePhotoConversationContext } from '../lib/discharge-photos/context';
import { DISCHARGE_PHOTO_TOOL_NAMES } from '../../../../packages/triage/src/discharge-photos/tool-schemas';
import {
  applyInCallTextToDirectives,
  SEND_TEXT_MESSAGE_TOOL_NAME,
} from '../../../../packages/triage/src/in-call-text/core';
import { isInCallTextEnabled } from '../../../../packages/triage/src/in-call-text/settings';
import { createInCallTextPorts, InCallTextSession, startInCallTextForCall } from '../lib/in-call-text';
import { testerCoachingBlockForCall } from '../lib/tester/coaching';
import { createDischargePhotoWatch, type DischargePhotoWatch } from '../lib/discharge-photos/live-session';
import { type CallAgenda, buildAgendaCoverageLead, buildCallAgenda } from '../lib/voice-stage-context';
import { isWoundCareVoiceCall } from '../lib/wound-care/agenda';
import { applyEdCallAgenda } from '../lib/ed-call-agenda';
import { edCallGoalsFromGuidance } from '../lib/ed-call-goals';
import { toolRunsChestCheck } from '../lib/ed-knowledge/prompt';
import { isTextsOnlyContactPreferencesTool } from '../../../../packages/triage/src/contact-preferences-tool';
import { teachBackV3SchemaOnCall } from '../lib/teach-back-v3/schema-on-call';
import {
  EscalationListenerAgent,
  type EscalationEvaluationResult,
} from '../llm/escalation-listener';
import { BackgroundActionAgent } from '../llm/background-action-agent';
import {
  realtimeUsageStatus,
  recordLlmUsage,
  usageFromRealtime,
} from '../../../../packages/models/src/llm-usage';
import {
  buildCallCapGoodbyeInstruction,
  CALL_CAP_GOODBYE_RETRY_MS,
  computeCallCapSchedule,
  getVoiceMaxCallSeconds,
} from '../../../../packages/common/src/call-length-cap';
import type {
  TwilioMediaStreamMessage,
  TwilioMediaStart,
  TwilioMediaPayload,
  TwilioMediaStop,
  TwilioMediaOutbound,
  TwilioClearOutbound,
  TwilioMarkOutbound,
} from '../../../../packages/common/src/realtime-types';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { CallProvenanceRecorder, isCallProvenanceEnabled } from '../lib/call-provenance';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import { devPatientTestingRepository } from '../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import type { Patient } from '../../../../packages/storage/src/db';
import { generateCareManagementNote } from '../llm/care-documentation';
import { refreshCurrentBillingMonthForPatient } from '../lib/ccm-billing';
import { enqueueSdohCapture } from '../../../../packages/triage/src/sdoh-code-capture-runner';
import { enqueuePatientSummary } from '../lib/patient-summary/worker';
import { runCareLoopsPostContact } from '../lib/care-loops/post-contact';
import {
  fetchHfProfile,
  extractHfProfileContext,
  fetchPatientMedicationsDetailed,
  formatDetailedMedications,
  mergePatientMedications,
  type HfProfileContextData,
} from '../lib/hf-profile-context';
import {
  buildCallVariantBlock,
  buildPerClassMedProbingBlock,
  daysSinceDischarge,
  isCallVariantModulesEnabled,
} from '../lib/call-variant-modules';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import {
  registerLiveVoiceSnapshotProvider,
  type LiveVoiceSessionSnapshot,
} from '../lib/live-monitoring';
import {
  buildRealtimeAutoInstructions,
  buildRealtimeAutoVoiceConfigSet,
  isDischargePhotoVoiceCall,
  resolveVoiceProtocol,
  ED_CONVERSATION_STARTED_DIRECTIVE,
  ED_IDENTITY_GATE_OPENING,
  INITIAL_VOICE_PHASE,
  type VoiceProtocol,
  type VoiceEscalationMode,
  type VoiceConversationPhase,
  type VoicePhaseConfigSet,
} from '../lib/voice-phase-config';
import { resolveCaregiverPrimaryForSession, type CaregiverPrimaryContext } from '../lib/caregiver-primary-context';
import { isCallZeroVariant, buildCallZeroScript, ED_INTRO_VARIANT, WOUND_CARE_VARIANT } from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import {
  loadEscalationDestinationLabelForPatient,
  buildEscalationDestinationBlock,
  mentionsEscalationDestination,
  type DestinationLabel,
} from '../../../../packages/triage/src/escalation-destination-label';
import { resolveInboundCaller } from '../../../../packages/storage/src/lib/inbound-caller-resolution';
import { runEdNeedsAssessment } from '../../../../packages/scheduler/src/ed-cadence-scheduler';
import { runEdTransitionsPostCall } from '../lib/ed-transitions-post-call';
import { runComprehensionPostCall } from '../lib/teach-back-post-call';
import { maybeDraftClosure } from '../lib/ed-episode/loader';
import { readContactTimingPrefs } from '../../../../packages/scheduler/src/scheduling-preferences';
import {
  detectCarrierScreeningPrompt,
  buildScreeningOneShotInstruction,
  SCREENING_DETECTION_MAX_USER_TURNS,
} from '../lib/carrier-call-screening';
import { buildEdDischargeContextForPatient } from '../lib/ed-discharge-context';
import type { EdDischargeContext, EdSinceLastCall } from '../lib/ed-discharge-protocol.draft';
import { buildEdVisitDateBlock, shiftNotesToSimulatedDays } from '../lib/ed-call-time';
import { minimalWhereToGoInputs, numbersEntriesFor, type EdWhereToGoInputs } from '../lib/where-to-go';
import { assistantTurnsForAudit, auditUnlistedNumbers } from '../lib/where-to-go/audit';
import { isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';

/**
 * ED_WHERE_TO_GO (WS-B): the where-to-go inputs this call's alert paths and
 * post-call number audit read. ED calls only, never a wound care call (it has
 * no numbers block); the context builder's inputs, or the chart-only minimum
 * when they did not resolve, so 911 and Poison Control are always allowed.
 */
function edWhereToGoForSession(
  voiceProtocol: string | undefined,
  callVariant: string | undefined,
  edDischarge: { whereToGo?: EdWhereToGoInputs; woundCare?: unknown; context?: Parameters<typeof minimalWhereToGoInputs>[0] } | undefined
): EdWhereToGoInputs | undefined {
  if (voiceProtocol !== 'ed_discharge' || !isEdWhereToGoEnabled()) return undefined;
  if (callVariant === WOUND_CARE_VARIANT && edDischarge?.woundCare && isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) {
    return undefined;
  }
  return edDischarge?.whereToGo ?? minimalWhereToGoInputs(edDischarge?.context);
}

/**
 * FEATURE_SYMPTOM_CHECK (dark): resolved before the call's tools are built,
 * so check_symptom rides from the first turn. Undefined with the flag off (no
 * I/O), so the tools and the enrichment are exactly today's.
 */
function resolveCallSymptomCheck(i: {
  patient: Patient | null | undefined;
  voiceProtocol: string | undefined;
  callVariant: string | undefined;
  studio: boolean;
  edDischarge: { edKnowledge?: { conditionIds?: readonly string[] }; context?: { warningSymptoms?: string[] } } | undefined;
  whereToGo: EdWhereToGoInputs | undefined;
}): ReturnType<typeof resolveVoiceSymptomCheck> {
  return resolveVoiceSymptomCheck({
    patient: i.patient,
    voiceProtocol: i.voiceProtocol,
    callVariant: i.callVariant,
    surface: i.studio ? 'studio' : 'voice_realtime',
    edConditionIds: i.edDischarge?.edKnowledge?.conditionIds,
    warningSigns: i.edDischarge?.context?.warningSymptoms,
    whereToGo: i.whereToGo,
  });
}

/** The enrichment fragment: no key with the flag off. */
function symptomCheckEnrichment(
  plan: Awaited<ReturnType<typeof resolveVoiceSymptomCheck>>,
  phaseConfig: VoicePhaseConfigSet,
  destinationLabel: DestinationLabel | undefined
): { symptomCheck?: VoiceCheckInputs } {
  if (!plan) return {};
  const names = new Set([...phaseConfig.greeting.realtimeTools, ...phaseConfig.assessment.realtimeTools].map((t) => t.name));
  return {
    symptomCheck: {
      ...plan.inputs,
      checkTools: ['check_symptom', 'assess_ed_symptom'].filter((n) => names.has(n)),
      destinationLabel: destinationLabel ? destinationLabel.commitmentEn?.trim() || destinationLabel.en : null,
    },
  };
}
import {
  buildEdDischargeStagePrompt,
  buildEdDispositionLockBlock,
  buildEdIntroStagePrompt,
  buildEdOpeningLine,
  buildEdTeachBackSessionStagePrompt,
  type EdDispositionLevel,
} from '../lib/ed-discharge-protocol.draft';
import {
  resolveHeatherEscalationMode,
  resolveOpenAIRealtimeNoiseReduction,
  type OpenAIRealtimeNoiseReduction,
} from '../lib/heather-production-config';
import type { LiveSessionDirectives } from '../voice/live-session-directives';
import {
  buildCallerFirstSessionBlock,
  isAwaitingCallerFirstTurn,
  isGreetingAlreadySpoken,
  isValidCallerFirstUtterance,
  resolveStreamVoiceGreetingMode,
  type VoiceGreetingMode,
} from '../lib/voice-greeting-mode';
import {
  getVoiceBargeInMinSpeechMs,
  getVoiceTurnSilenceMs,
  getVoiceVadThreshold,
  isIdentityGateEnabled,
  isIdentityGateEnabledForCall,
  PRE_PLAYBACK_BARGE_IN_MIN_SPEECH_MS,
} from '../../../../packages/common/src/voice-vad-config';
import { isClinicalStudioPatient } from '../../../../packages/storage/src/lib/clinical-studio-patient';
import { ensureAssessmentWeightContext } from '../lib/voice-weight-context';
import {
  inferVoiceCallEndReason,
  streamingStatusForEndReason,
  type VoiceCallEndReason,
} from '../lib/voice-call-end-reason';
import type { WeightSnapshot } from '../../../../packages/triage/src/weight-log-evaluation';
import { enqueueConversationSafetyAudit } from '../../../../packages/triage/src/conversation-safety-audit';
import { buildOutreachTimingPromptBlock } from '../../../../packages/scheduler/src/outreach-time-offer';
import { buildOpenEscalationsBlock } from '../../../../packages/triage/src/open-escalations-block';
import {
  buildCallAttemptMemory,
  buildOpeningInstruction,
} from '../../../../packages/triage/src/call-attempt-memory';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import {
  buildCurrentClockPromptBlock,
  buildNextScheduledCallPromptBlock,
} from '../../../../packages/triage/src/call-attempt-memory';
import { callRubricRepository } from '../../../../packages/storage/src/repositories/call-rubric-repository';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../packages/storage/src/lib/local-time';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import type { StructuredCallSummary } from '../../../../packages/storage/src/types/call-summary';
import {
  detectEmergencyReferral,
  EMERGENCY_REFERRAL_PROMPT_TYPE,
  patientTurnMayReportEmergency,
} from '../../../../packages/triage/src/emergency-referral-detection';
import {
  REFERRAL_EVIDENCE_TURN_WINDOW,
  buildUnsupportedReferralReason,
  patientWordsSupportEmergency,
} from '../../../../packages/triage/src/emergency-referral-evidence';
import { TRIAGE_IN_ED_PROMPT_BLOCK, TRIAGE_LIVE_PROMPT_BLOCK, withTriageDecisionTool } from '../../../../packages/triage/src/triage-decision/tool';
import { isTriageDecisionLiveForCall, isTriageInEdRuleForCall } from '../lib/triage-decision/activation';
import { triageDecisionMode, triageLiveToolWaitMs } from '../lib/triage-decision/settings';
import {
  ED_DESTINATION_FIDELITY_RULE,
  buildEmergencyInstructionSettledBlock,
  isEdEmergencyLimitsEnabled,
  type EmergencyReply,
} from '../../../../packages/triage/src/emergency-instruction-limit';
import {
  processEscalationToolCall,
  retryEscalationToolCallOnce,
  runWithDevPatientClock,
} from '../../../../packages/triage/src/escalation-detector';
import { enqueuePatientStatusSummary } from '../../../../packages/triage/src/patient-status-summary';
import { getSecondReaderRunner } from '../../../../packages/triage/src/second-reader-runner';
import { loadCareLoopConversationContext } from '../../../../packages/triage/src/care-loop-tools';
import {
  buildPatientMemoryAgenda,
  enqueuePatientMemoryV2,
} from '../../../../packages/triage/src/patient-memory-v2';
import {
  isLastCallSummaryEnabled,
  writeLastCallSummary,
} from '../../../../packages/triage/src/last-call-summary';

const logger = createLogger('realtime-ws');
const audioTraceEnabled = () => process.env.VOICE_AUDIO_TRACE === '1';
const realtimeDirectAudioForwardEnabled = () =>
  process.env.VOICE_REALTIME_DIRECT_AUDIO_FORWARD !== 'false';
// Outbound greeting mode is caller_first by default; this flag is no longer used for mode selection.
const bargeInEnabled = process.env.VOICE_BARGE_IN_ENABLED !== 'false';
/**
 * BLOCK 9: hard ceiling between "goodbye scheduled" and the WS closing when the
 * final Twilio mark-ack never arrives. The block's budget is 1.5s AFTER the
 * farewell finishes playing; this timer starts when the end is scheduled (audio
 * may still be draining), so it allows the goodbye's own playback plus that
 * margin. Only the pathological case reaches it — the mark-ack path is faster.
 */
const CONVERSATION_END_WATCHDOG_MS = (() => {
  const raw = parseInt(process.env.VOICE_END_WATCHDOG_MS || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 8000;
})();
/**
 * After Heather's summary and goodbye, how long the line may stay silent before
 * she hangs up (llmRouter.canCloseOnFarewellSilence decides whether it is her
 * closing goodbye). The prompt already says "if the line is quiet, wait and then
 * end", but end_conversation needs a patient reply, so a silent line stayed open.
 * While a response or playback is still in flight the check re-runs every
 * FAREWELL_SILENCE_RECHECK_MS, up to FAREWELL_SILENCE_MAX_RECHECKS times.
 * VOICE_FAREWELL_SILENCE_CLOSE_MS=0 turns it off.
 */
const FAREWELL_SILENCE_CLOSE_MS = (() => {
  const raw = parseInt(process.env.VOICE_FAREWELL_SILENCE_CLOSE_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 7000;
})();
const FAREWELL_SILENCE_RECHECK_MS = 1000;
const FAREWELL_SILENCE_MAX_RECHECKS = 15;
/**
 * Stalled reply (2026-09-29, ED test call): OpenAI started a reply, sent its
 * first word of text, and then no audio arrived for 15.7 s until the patient
 * said "What?" (usage showed 127 audio tokens generated, none delivered). Every
 * other reply's first audio lands 0.5 to 1.9 s after response.created. If a
 * reply has produced no audio and no tool call after VOICE_STALLED_RESPONSE_MS,
 * it is cancelled and asked for again once, with a one-turn directive to say it
 * from the start. At most STALLED_RESPONSE_MAX_RETRIES per call. 0 = off.
 */
const STALLED_RESPONSE_MS = (() => {
  const raw = parseInt(process.env.VOICE_STALLED_RESPONSE_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000;
})();
const STALLED_RESPONSE_MAX_RETRIES = 3;
const STALLED_RESPONSE_DIRECTIVE =
  'Your last reply did not reach the patient; they heard nothing. Say it again now, from the start, briefly.';
const bargeInMinSpeechMs = getVoiceBargeInMinSpeechMs();
// Window after Heather's audio drains during which incoming patient speech is
// treated as normal listening (the start of their answer) rather than a
// barge-in. This protects the brief gap BETWEEN her sentences/questions: when
// she pauses between one question and the next, the patient often begins
// answering in that gap, and without this grace that speech would cancel the
// not-yet-audible next question. Widened 400→600ms to cover the natural
// inter-question pause so answers don't clip the following question. Tune via
// VOICE_PLAYBACK_TAIL_GRACE_MS.
const playbackTailGraceMs = (() => {
  const configured = parseInt(process.env.VOICE_PLAYBACK_TAIL_GRACE_MS || '600', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 600;
})();
// How early a QUEUED post-tool continuation may start generating before the prior
// turn's audio finishes playing out to Twilio. The model's generate→synthesize
// latency (~600-900ms) overlaps this audio tail, so the next question's first
// audio lands right as the current audio ends instead of after a gap. Bounded
// so we never start so early that the two would audibly overlap.
//
// DEFAULT OFF (0): this touches the real-time turn state machine, so it's
// opt-in. Set VOICE_GENERATE_AHEAD_MS to a value like 700 to enable the
// gap-trimming behavior once verified on a live call.
const generateAheadMs = (() => {
  const configured = parseInt(process.env.VOICE_GENERATE_AHEAD_MS || '0', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 0;
})();
// Hold applied before a post-tool continuation is requested, giving the caller a
// beat to resume speaking before Heather comes back. This existed pre-
// GPT-Realtime-2 and was removed when the model started emitting its own spoken
// preambles ("let me note that...") that bridged the gap. Those preambles were a
// debugging aid — they made stalls audible — and the prompt now forbids them
// (see the TOOL USAGE header in prompt-builder), so the hold does that work again.
// Tune via VOICE_POST_TOOL_HOLD_MS; set 0 to disable.
const postToolHoldMs = (() => {
  const configured = parseInt(process.env.VOICE_POST_TOOL_HOLD_MS || '800', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 800;
})();
// Turn-level dead-air watchdog. Armed when a tool result goes back to the model,
// disarmed as soon as any response is created. If it fires, the turn parked with
// nothing scheduled to speak — the failure mode observed on 2026-07-31, where a
// tool completion belonged to a response that had already been superseded, so
// every continuation branch declined and the call sat silent for 30s. Must stay
// comfortably longer than postToolHoldMs. Tune via VOICE_POST_TOOL_WATCHDOG_MS;
// set 0 to disable.
const postToolWatchdogMs = (() => {
  const configured = parseInt(process.env.VOICE_POST_TOOL_WATCHDOG_MS || '2500', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 2500;
})();
// Gap between watchdog re-checks once the first one found the turn busy. Shorter
// than the initial wait so recovery is prompt after a long legitimate playback.
const postToolWatchdogRecheckMs = (() => {
  const configured = parseInt(process.env.VOICE_POST_TOOL_WATCHDOG_RECHECK_MS || '1000', 10);
  return Number.isFinite(configured) && configured > 0 ? configured : 1000;
})();
// Ceiling on re-checks so a genuinely long assistant turn cannot loop forever.
// 2500ms + 20 x 1000ms ≈ 22s, longer than any single spoken response.
const postToolWatchdogMaxAttempts = (() => {
  const configured = parseInt(process.env.VOICE_POST_TOOL_WATCHDOG_MAX_ATTEMPTS || '20', 10);
  return Number.isFinite(configured) && configured > 0 ? configured : 20;
})();
// Whether contingent 9-1-1 guidance ("if your breathing gets much worse, call
// 9-1-1") also pages the care team. Off by default: that sentence is part of
// several approved coaching scripts, so paging on it would fire on routine calls
// and train the team to ignore emergency pages. Set
// VOICE_911_ESCALATION_INCLUDE_CONDITIONAL=true to page on those too.
const emergencyReferralIncludesConditional =
  process.env.VOICE_911_ESCALATION_INCLUDE_CONDITIONAL === 'true';
// P0-9b (ED lane): one-shot directive for the reply after a cut-off opening.
// The ED prompt also carries "do not greet again" once any turn exists, so this
// says explicitly that it wins for this one reply.
const ED_OPENING_REDELIVERY_DIRECTIVE =
  'Your opening was cut off. Start again from the beginning with your full opening — who you are and why you are calling — once, then continue. This overrides the instruction not to greet again, for this one reply only.';
// P1-5 (ED lane): after Heather ends a turn with a statement and no tool call
// (Linda, Sept 28: "Got it." then 17.4 s of silence), how long the patient may
// stay silent before one continuation reply is requested, and what it says. A
// follow-up question about what they just said counts as the next question
// (Oct 15, 2026: "I'm not feeling well" must be explored, not skipped).
const ED_STALLED_TURN_NUDGE_MS = 5000;
const ED_STALLED_TURN_NUDGE_DIRECTIVE =
  'Continue: ask your next question. If you do not yet understand what they just told you, ask about that first; otherwise go on to the next item. If everything has been covered, ask whether they have any other questions.';
// After an OpenAI reconnect: how long to wait for the caller to speak first
// before Heather picks the call back up, how often to re-check while her old
// audio is still draining, and how many re-checks before standing down.
const RECONNECT_RESUME_DELAY_MS = 1500;
const RECONNECT_RESUME_RECHECK_MS = 500;
const RECONNECT_RESUME_MAX_ATTEMPTS = 20;
// How long log_teach_back_result waits for the patient's answer to finish
// transcribing before the restatement check runs. 0 = do not wait.
const teachBackTranscriptWaitMsConfig = (() => {
  const configured = parseInt(process.env.VOICE_TEACHBACK_TRANSCRIPT_WAIT_MS || '1500', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 1500;
})();
// Closing lines that are not caught by the farewell matcher but still end the call.
const ED_STALLED_TURN_CLOSING_RE =
  /\b(?:bye|let you go|you(?:'|’)re all set|we(?:'|’)re all (?:set|done)|that(?:'|’)s everything|feel better|have a (?:good|great|nice|restful)\b)/i;
// Delay between swapping the caller-first spoken-greeting prompt (session.update)
// and requesting the greeting response (response.create), so OpenAI Realtime
// applies the new prompt before generating — otherwise the greeting can generate
// against the stale "wait for caller" prompt and come back empty (silence).
const CALLER_FIRST_GREETING_RESPONSE_DELAY_MS = (() => {
  const configured = parseInt(process.env.VOICE_CALLER_FIRST_GREETING_DELAY_MS || '150', 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : 150;
})();
// Hard ceiling on how long a single tool call may block the assistant turn.
// If the underlying handler (DB query, RAG, etc.) hangs past this, we fall back
// to an error result so the agent never freezes silently mid-call.
const toolCallTimeoutMs = (() => {
  const configured = parseInt(process.env.VOICE_TOOL_CALL_TIMEOUT_MS || '6000', 10);
  return Number.isFinite(configured) && configured >= 1000 ? configured : 6000;
})();

const TOOL_TIMEOUT_SENTINEL = Symbol('tool_call_timeout');

function runToolWithTimeout<T>(
  toolPromise: Promise<T>,
  timeoutMs: number
): Promise<T | typeof TOOL_TIMEOUT_SENTINEL> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(TOOL_TIMEOUT_SENTINEL), timeoutMs);
    toolPromise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        // Surface as a regular rejection by wrapping; we still want the caller
        // to see the error rather than treat it as a timeout.
        resolve(Promise.reject(error) as unknown as T);
      });
  });
}

const lowInformationTranscriptTokens = new Set([
  'ah',
  'ahem',
  'cough',
  'eh',
  'hah',
  'hello',
  'hem',
  'hey',
  'hi',
  'hm',
  'hmm',
  'huh',
  'ja',
  'mhm',
  'mm',
  'mmm',
  'mmmm',
  'oh',
  'ok',
  'okay',
  'ugh',
  'uh',
  'uhh',
  'um',
  'umm',
  'yo',
]);

const isLowInformationTranscript = (transcript: string): boolean => {
  const normalized = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return true;
  }

  if (normalized.length > 12) {
    return false;
  }

  return normalized.split(' ').every((token) => lowInformationTranscriptTokens.has(token));
};

function transcriptHasPatientTurn(messages: unknown): boolean {
  return Array.isArray(messages)
    ? messages.some(
        (message) =>
          message &&
          typeof message === 'object' &&
          'role' in message &&
          (message as { role?: unknown }).role === 'user'
      )
    : false;
}

/** Block 18: what an unresolved inbound caller is told — org destination + office number. */
async function buildInboundFallbackDetails(): Promise<{ destinationLabel: string; officePhone: string | null }> {
  try {
    const { resolveEscalationDestinationLabel } = await import(
      '../../../../packages/triage/src/escalation-destination-label'
    );
    const { getPilotOrgSlug } = await import('../lib/feature-flags');
    const { systemSettingsRepository } = await import(
      '../../../../packages/storage/src/repositories/system-settings-repository'
    );
    const label = resolveEscalationDestinationLabel({ orgSlug: getPilotOrgSlug() }).en;
    const officePhone = (await systemSettingsRepository.getEdFollowUpOfficePhone().catch(() => null)) || null;
    return { destinationLabel: label, officePhone };
  } catch {
    return { destinationLabel: 'your care team', officePhone: null };
  }
}

export function buildPromptWithCallState(options: {
  greetingAlreadySpoken: boolean;
  awaitingCallerFirstTurn: boolean;
  direction?: 'inbound' | 'outbound';
  patientDetails?: Patient;
  isReturningCheckIn?: boolean;
  /** Block 18: how the inbound caller id resolved. */
  inboundResolution?: 'single' | 'none' | 'multiple';
  inboundFallback?: { destinationLabel: string; officePhone: string | null };
  /** P0-3: the lane, resolved BEFORE this runs, so an ED call gets no CTP opening. */
  protocol?: VoiceProtocol;
}): string | undefined {
  let promptWithCallState = options.greetingAlreadySpoken
    ? `=== CALL STATE ===
The patient has already heard your introduction and first question before the realtime session connected.
Do not repeat the greeting.
Acknowledge the patient's answer briefly, then continue the Heather 2 check-in agenda conversationally.`
    : options.awaitingCallerFirstTurn
      ? buildCallerFirstSessionBlock('en', {
          isReturningCheckIn: options.isReturningCheckIn,
          // Block 13: the screening announcement names the patient by first name.
          patientFirstName: options.patientDetails?.firstName ?? null,
          ...(options.protocol === 'ed_discharge' ? { protocol: 'ed_discharge' as const } : {}),
        })
      : undefined;

  if (options.direction === 'inbound' && !options.patientDetails) {
    // Block 18: zero OR multiple matches → polite fallback that names the real
    // destination and the office number. No lookup-by-name over the phone (that
    // would mean confirming a stranger's PHI), no transfer.
    const dest = options.inboundFallback?.destinationLabel ?? 'your care team';
    const office = options.inboundFallback?.officePhone
      ? ` You can reach them directly at ${options.inboundFallback.officePhone.replace(/\D/g, '').split('').join(' ')}.`
      : '';
    const why =
      options.inboundResolution === 'multiple'
        ? "This number is on file for more than one person, so you cannot tell who is calling."
        : "This number is not on file.";
    const unknownCallerInstructions = `=== UNKNOWN CALLER (INBOUND) ===
${why} You do not know who this is and must not guess.
- Introduce yourself: "Hi, this is Heather, the care companion. I'm not able to match this number to a patient, so I can't discuss any medical details on this call."
- Say who to reach instead: "For anything about your care, please contact ${dest}.${office}"
- If they describe an emergency (chest pain, trouble breathing, fainting, confusion, choking), give the 9-1-1 instruction exactly as in the immediate criteria — that applies to anyone.
- Do NOT ask for a name and date of birth to look them up, do NOT confirm or deny that anyone is a patient, and do NOT transfer. Wrap up politely and call end_conversation.`;
    promptWithCallState = promptWithCallState
      ? `${promptWithCallState}\n\n${unknownCallerInstructions}`
      : unknownCallerInstructions;
  } else if (options.direction === 'inbound' && options.patientDetails) {
    // Greeting-precedence guard (paired with deferring enrichment behind the
    // inbound greeting turn). The memory agenda instructs Heather to check active
    // concerns; without this guard a known inbound caller can be met with a
    // symptom question and no greeting. Phrased to hold whether or not the
    // greeting has already been spoken by the time this enriched prompt applies.
    // Block 18: a lightweight CALLBACK session — the patient called Heather back.
    // Identity gate first (unchanged), then the callback opening; protocol
    // context and escalation rules are the same as any call. The care-team
    // summary must say it was inbound.
    const inboundGreetingGuard = `=== INBOUND CALLBACK (MANDATORY) ===
This is an inbound call the patient placed to YOU — they called Heather's number back. First run the identity check as usual (name and date of birth; no PHI before it passes). Once verified, open with exactly: "Hi, this is Heather — you called me back. What can I help with?" and let THEM set the agenda. Do not open with a symptom, weight or assessment question, and do not run the full scheduled check-in unless they want it; if they raise something clinical, the usual escalation rules apply exactly as on any call. In send_care_team_summary, state that this was an INBOUND call from the patient and what they called about.`;
    promptWithCallState = promptWithCallState
      ? `${promptWithCallState}\n\n${inboundGreetingGuard}`
      : inboundGreetingGuard;
  }

  return promptWithCallState;
}

function buildRealtimeVoicePatientContext(
  patientDetails: Patient,
  options?: {
    memoryContext?: string;
    hfContext?: HfProfileContextData | null;
    medicationsTableMeds?: string[];
    medicationsDetailed?: PatientContext['medicationsDetailed'];
    lastCallSummary?: string;
    lastCallSummaryStructured?: StructuredCallSummary | null;
    /** Short re-entry vs full introduction, by the gap since the last call. */
    openingInstruction?: string;
  }
): PatientContext {
  const historyParts: string[] = [];
  let caseContextMeds: string[] = [];
  let caseContextRaw: string | undefined;
  let dateOfBirth: string | undefined;

  // Bounded continuity note from the previous call, surfaced up front so Heather can
  // acknowledge prior contact instead of denying it. Context only — never chart truth.
  // Shared with the dev test lab's next-call preview so the two cannot drift.
  if (options?.lastCallSummary?.trim()) {
    historyParts.push(
      buildRecentContactBlock(options.lastCallSummary, 'en', options.lastCallSummaryStructured)
    );
  }

  // How to open THIS call. A patient who spoke to Heather ten minutes ago must
  // not be introduced to her from scratch; one who last spoke days ago should be.
  if (options?.openingInstruction?.trim()) {
    historyParts.push(options.openingInstruction.trim());
  }

  if (patientDetails.caseContext) {
    try {
      const caseContext = JSON.parse(patientDetails.caseContext);
      caseContextRaw = JSON.stringify(caseContextForModel(caseContext), null, 2);
      caseContextMeds = caseContext.medications || [];
      dateOfBirth = extractDateOfBirthFromCaseContext(caseContext);
      if (caseContext.backgroundInfo) historyParts.push(caseContext.backgroundInfo);
      if (caseContext.socialContext)
        historyParts.push(`Social context: ${caseContext.socialContext}`);
      if (caseContext.familyInfo) historyParts.push(`Family: ${caseContext.familyInfo}`);
      if (caseContext.emotionalState)
        historyParts.push(`Emotional state: ${caseContext.emotionalState}`);
      if (caseContext.caseManagerNotes)
        historyParts.push(`Case manager notes: ${caseContext.caseManagerNotes}`);
      if (caseContext.diseasePhase) historyParts.push(`Disease phase: ${caseContext.diseasePhase}`);
      if (caseContext.ejectionFraction)
        historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
      if (caseContext.keyConcerns?.length)
        historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
      if (caseContext.recentHospitalizations?.length) {
        const hospInfo = caseContext.recentHospitalizations
          .map((h: any) => `${h.date}: ${h.reason}`)
          .join('; ');
        historyParts.push(`Recent hospitalizations: ${hospInfo}`);
      }
      appendCaseContextHistoryFields(caseContext as Record<string, unknown>, historyParts);
    } catch (e) {
      logger.warn('Failed to parse patient case context for realtime voice', {
        patientId: patientDetails.id,
        error: (e as Error).message,
      });
    }
  }

  const hfContext = options?.hfContext ?? null;
  const medications = mergePatientMedications(
    patientDetails,
    options?.medicationsTableMeds || [],
    caseContextMeds,
    hfContext?.medications || []
  );

  if (hfContext?.clinicalSummary) {
    historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
  }
  if (hfContext?.briefNarrative) {
    historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
  }

  return {
    firstName: patientDetails.firstName || undefined,
    lastName: patientDetails.lastName || undefined,
    dateOfBirth,
    age: hfContext?.age,
    medications,
    medicationsDetailed: options?.medicationsDetailed,
    history: historyParts.join('\n\n') || 'No detailed history provided',
    condition: 'heart failure',
    patientMemoryContext: options?.memoryContext,
    rawDocument: caseContextRaw,
    hfClinicalSummary: hfContext?.clinicalSummary,
    hfSocialDeterminants: hfContext?.socialDeterminants,
    hfDischargeInstructions: hfContext?.dischargeInstructions,
    hfBriefNarrative: hfContext?.briefNarrative,
    hfFullProfileText: hfContext?.fullProfileText,
    ...patientRowFieldsForPromptContext(patientDetails),
  };
}

const VERIFICATION_CALL_OPENING_EN =
  "Hi, this is Heather. I'm calling to verify your identity. Can you tell me your name and date of birth, please?";

/**
 * ED-discharge lane bootstrap (P0-3, Sept 28): what Heather speaks from before
 * enrichment lands, built from ED pieces only — never the HF lean prompt (it
 * was the HF prompt plus an "ignore the heart-failure framing" override, so
 * the transcript's stored prompt and the first words could still be HF).
 * The opening follows the variant:
 *   - in-ED teach-back session (identity confirmed in person): the ED
 *     teach-back GREETING stage;
 *   - at-home call with the identity gate on: the PHI-free gate opening (no
 *     emergency department, hospital visit, diagnosis or name before identity
 *     passes) — the same line the enriched gate prompt uses;
 *   - in-ED intro (FEATURE_ED_TRANSITIONS) with the gate off: the intro
 *     GREETING stage;
 *   - wound care call with the gate off: a neutral exact opening (the
 *     bootstrap cannot know whether the wound inputs will resolve);
 *   - at-home call with the gate off: the at-home GREETING stage and its exact
 *     opening line, "it's Heather again" once a voice call is on file.
 * Every one of them says Heather is an AI care companion (Oct 14, 2026).
 */
function buildEdBootstrapPrompt(options: {
  greetingAlreadySpoken: boolean;
  awaitingCallerFirstTurn: boolean;
  isVerificationCall?: boolean;
  callVariant?: string;
  identityGateActive?: boolean;
  patientFirstName?: string | null;
  isReturningCheckIn?: boolean;
  /** An earlier ED call is on file: "since we last talked" ('in_ed': "since we talked in the emergency department"). */
  sinceLastCall?: EdSinceLastCall;
}): string {
  const inEd = options.callVariant === 'teach_back';
  const phiFree = !inEd && options.identityGateActive === true;
  const edIntro = options.callVariant === ED_INTRO_VARIANT && isFeatureEnabled('FEATURE_ED_TRANSITIONS');
  const woundCall = options.callVariant === WOUND_CARE_VARIANT;
  const returning = options.isReturningCheckIn === true;
  const context = {
    patientFirstName: options.patientFirstName?.trim() || undefined,
    ...(returning ? { returningCaller: true } : {}),
    ...(options.sinceLastCall ? { sinceLastCall: options.sinceLastCall } : {}),
  };
  const lead = inEd
    ? buildEdTeachBackSessionStagePrompt({ phase: 'greeting', language: 'en', context })
    : phiFree
      ? [
          "You are Heather, an AI care companion calling on behalf of the patient's care team.",
          '',
          'GREETING — identity first:',
          "- Until the person's full name and date of birth are confirmed, say nothing about why you are calling beyond a follow-up call from their care team: no visit, place of care, condition, medicine, appointment, or anyone's name.",
        ].join('\n')
      : edIntro
        ? buildEdIntroStagePrompt({ phase: 'greeting', language: 'en', context })
        : woundCall
          ? [
              "You are Heather, an AI care companion calling on behalf of the patient's care team.",
              '',
              'GREETING — say who you are, that you are an AI, and who you are calling for. Do NOT ask for their name or date of birth. No clinical questions in the greeting.',
            ].join('\n')
          : buildEdDischargeStagePrompt({ phase: 'greeting', language: 'en', context });
  const edLean = [
    lead,
    '',
    'Keep every turn short: one or two sentences, one question at a time, then stop and let them answer.',
    inEd
      ? 'If they say they have a serious symptom right now, tell them to tell their nurse or doctor right away; the team member is nearby.'
      : 'If they describe an emergency (chest pain, trouble breathing, fainting, confusion), tell them to hang up and call nine-one-one now.',
    'Your full instructions for this call arrive in a moment. Until then, greet and wait; do not start any clinical questions.',
  ].join('\n');

  if (options.greetingAlreadySpoken) {
    return [
      edLean,
      'The patient already heard your introduction and opening question before this realtime session connected.',
      'Do not repeat the greeting.',
      'Treat the first thing the patient says as their answer to that opening question unless the audio clearly indicates otherwise.',
      'Acknowledge the patient briefly and continue with one short follow-up question.',
    ].join('\n\n');
  }

  const exactOpening = options.isVerificationCall
    ? VERIFICATION_CALL_OPENING_EN
    : phiFree
      ? ED_IDENTITY_GATE_OPENING.en
      : inEd || edIntro
        ? undefined
        : buildEdOpeningLine('en', {
            firstName: options.patientFirstName,
            returning,
            purpose: woundCall ? 'neutral' : 'at_home',
            ...(options.sinceLastCall ? { sinceLastCall: options.sinceLastCall } : {}),
          });

  if (options.awaitingCallerFirstTurn) {
    return [
      edLean,
      'The patient is answering the phone. Do not speak until they say something first (often "hello" or "hi").',
      exactOpening
        ? `On your first reply after they speak, use this exact opening, then wait for their answer:\n\n"${exactOpening}"`
        : 'On your first reply after they speak, open with the GREETING above, once, then wait for their answer.',
      'Speak naturally and keep it brief.',
    ].join('\n\n');
  }

  return [
    edLean,
    exactOpening ? `Start with this exact opening: "${exactOpening}"` : 'Start with the GREETING above, once.',
    'Speak naturally, keep it brief, then stop. Do not add "if not..." or offer to call back until the patient answers.',
  ].join('\n\n');
}

/**
 * Nurse line fallback (FEATURE_NURSE_LIVE_CALLS): the patient heard "connecting
 * you with your nurse" and waited on hold; no nurse joined, so Heather takes the
 * call. Her first words acknowledge the wait, then her normal opening follows.
 */
export function withNurseFallbackOpening(prompt: string): string {
  return [
    prompt,
    [
      'NURSE LINE: this patient just waited on hold for a nurse, and no nurse was free.',
      `Your very first words, before your opening, are exactly: "${NURSE_LINE_FALLBACK_OPENING}"`,
      'Then continue with your opening as above. Do not promise that a nurse will call back.',
    ].join('\n'),
  ].join('\n\n');
}

// Exported (pure) so ed-live-prompt-no-hf.test.ts can render what ships before enrichment.
export const buildBootstrapPrompt = (options: {
  greetingAlreadySpoken: boolean;
  awaitingCallerFirstTurn: boolean;
  isReturningCheckIn?: boolean;
  isVerificationCall?: boolean;
  voiceProtocol?: VoiceProtocol;
  /** ED lane only (ignored on HF): selects the in-ED vs at-home opening. */
  callVariant?: string;
  /** ED lane only: the identity gate applies to this call (at-home opening must be PHI-free). */
  identityGateActive?: boolean;
  /** ED lane only: first name for the in-ED teach-back greeting (identity confirmed in person). */
  patientFirstName?: string | null;
  /** ED lane only: an earlier ED call is on file ("since we last talked"). */
  sinceLastCall?: EdSinceLastCall;
  /**
   * Nurse line (FEATURE_NURSE_LIVE_CALLS): the patient waited on hold for a
   * nurse and none joined. Absent/false = the prompt is byte-identical.
   */
  nurseFallback?: boolean;
}): string => {
  if (options.nurseFallback) {
    return withNurseFallbackOpening(buildBootstrapPrompt({ ...options, nurseFallback: false }));
  }
  // ED-discharge lane: a first-class ED bootstrap (see buildEdBootstrapPrompt).
  // On a caller-first call the patient's "hello" beats enrichment, so Heather
  // greets from THIS prompt. HF below is unchanged.
  if (options.voiceProtocol === 'ed_discharge') {
    return buildEdBootstrapPrompt(options);
  }

  const leanPrompt = HFPromptBuilder.buildLeanVoice({
    language: 'en',
    includeTools: false,
  });

  if (options.greetingAlreadySpoken) {
    return [
      leanPrompt,
      'The patient already heard your introduction and opening question before this realtime session connected.',
      'Do not repeat the greeting.',
      'Treat the first thing the patient says as their answer to that opening question unless the audio clearly indicates otherwise.',
      'Acknowledge the patient briefly and continue with one short follow-up question.',
    ].join('\n\n');
  }

  // The bootstrap prompt is what Heather actually speaks from on a caller-first
  // call, because the patient's "hello" usually beats enrichment. It therefore
  // has to know whether this is a first call, or a returning patient still gets
  // the full introduction no matter what the enriched config says later.
  let opening = options.isReturningCheckIn
    ? CARE_COMPANION_RETURNING_OPENING_EN
    : CARE_COMPANION_OUTBOUND_OPENING_EN;

  // Override opening for verification calls (demo purposes)
  if (options.isVerificationCall) {
    opening = VERIFICATION_CALL_OPENING_EN;
  }

  const returningNote = options.isReturningCheckIn
    ? '\n\nYou have spoken with this patient before. Do NOT give the full first-call introduction.'
    : '';

  if (options.awaitingCallerFirstTurn) {
    return [
      leanPrompt,
      'The patient is answering the phone. Do not speak until they say something first (often "hello" or "hi").',
      'On your first reply after they speak, use this exact opening, then wait for their answer:',
      `"${opening}"${returningNote}`,
      'Speak naturally and keep it brief.',
    ].join('\n\n');
  }

  return [
    leanPrompt,
    `Start with this exact opening: "${opening}"${returningNote}`,
    'Speak naturally, keep it brief, then stop. Do not add "if not..." or offer to call back until the patient answers.',
  ].join('\n\n');
};

type VoiceProtocolSource = 'record' | 'default';

/**
 * P0-3 (L6): which lane a session runs after an enrichment is applied. The
 * first lane resolved from the patient record wins; a defaulted 'hf' (no
 * patient row, or a missing field) never locks or overwrites the call. A
 * record-resolved disagreement keeps the first lane and is reported as a
 * mismatch. Exported for ed-live-prompt-no-hf.test.ts.
 */
export function resolveSessionVoiceLane(
  current: { protocol?: VoiceProtocol; source?: VoiceProtocolSource },
  incoming: { protocol?: VoiceProtocol; source?: VoiceProtocolSource }
): { protocol: VoiceProtocol; source: VoiceProtocolSource; mismatch: boolean } {
  if (current.source === 'record' && current.protocol) {
    return {
      protocol: current.protocol,
      source: 'record',
      mismatch:
        incoming.source === 'record' &&
        incoming.protocol !== undefined &&
        incoming.protocol !== current.protocol,
    };
  }
  if (incoming.source === 'record' && incoming.protocol) {
    return { protocol: incoming.protocol, source: 'record', mismatch: false };
  }
  return { protocol: incoming.protocol ?? current.protocol ?? 'hf', source: 'default', mismatch: false };
}

function isRealtimeAutoPipeline(voicePipeline: VoicePipeline): boolean {
  return voicePipeline === 'realtime-auto';
}

interface StreamingSessionState {
  id: string;
  callSid: string;
  streamSid: string;
  twilioWs: WebSocket;
  /**
   * The voice-input client driving STT/turn-detection: an
   * {@link OpenAIRealtimeClient} (realtime WS), typed as
   * {@link VoiceInputClient}. Named `openaiClient` for historical continuity.
   */
  openaiClient: VoiceInputClient;
  asrAdapter: ASRAdapter;
  turnManager: TurnManager;
  ttsStreamer: TTSStreamer;
  llmRouter: LLMStreamRouter;
  escalationListener: EscalationListenerAgent;
  backgroundAgent: BackgroundActionAgent;
  voiceProvider: RealtimeVoiceProvider;
  /**
   * Which voice pipeline this call runs on, resolved once at session creation.
   * Threaded into turn_metrics so the A/B latency comparison is queryable.
   */
  voicePipeline: VoicePipeline;
  /** Realtime model id for this call, for usage pricing (LLM cost plan 0.3). */
  realtimeModel?: string;
  openaiVoice?: OpenAIRealtimeVoice;
  openaiOutputAudioFormat?: OpenAIRealtimeAudioFormat;
  patientId?: string;
  transcriptId?: string;
  /** The TwiML stream's callVariant (teach_back, wound_care, ...). Read at call end by the patient summary. */
  callVariant?: string;
  /** Per-call provenance (0126): model, prompt hashes, release, switches. Record-only. */
  provenance?: CallProvenanceRecorder;
  isActive: boolean;
  stopRequested?: boolean;
  /** Normalized reason retained across stop/close/error events; first terminal cause wins. */
  endReason?: VoiceCallEndReason;
  endDetail?: string;
  /**
   * Count of OpenAI reconnects used this session. A bounded, re-arming counter
   * (not a one-shot flag) so a *second* mid-call OpenAI drop still triggers a
   * reconnect instead of silent dead air with no wrap-up.
   */
  openaiReconnectCount: number;
  closeAfterAudioDone?: boolean;
  pendingConversationEnd?: boolean;
  /**
   * BLOCK 9: fail-safe timer that closes the call after the goodbye even if the
   * final Twilio mark-ack never arrives. See scheduleConversationEnd.
   */
  conversationEndWatchdog?: NodeJS.Timeout;
  /** When the goodbye was scheduled, for the end-to-hangup latency log. */
  conversationEndScheduledAt?: number;
  scheduleEndAfterPlayback?: boolean;
  currentResponseId?: string;
  interruptedResponseId?: string;
  lastAssistantItemId?: string;
  pendingMarkNames: string[];
  pendingMarkMetadata: Map<
    string,
    {
      responseId?: string;
      itemId?: string;
      durationMs: number;
      sentAtMs?: number;
      chunkNumber?: number;
      bytes?: number;
      queueDepthAfterSend?: number;
    }
  >;
  outboundAudioQueue: Array<{
    responseId?: string;
    itemId?: string;
    payload: string;
    bytes: number;
  }>;
  outboundAudioRemainder: {
    responseId?: string;
    itemId?: string;
    buffer: Buffer;
  };
  outboundAudioChunkCount: number;
  interruptionCount: number;
  lastClearAt?: number;
  latestMediaTimestamp: number;
  responseStartTimestampTwilio?: number;
  audioPlaybackMs: number;
  audioSentMs: number;
  audioTraceLastInboundMediaAt?: number;
  audioTraceLastOpenAiAudioDeltaAt?: number;
  audioTraceLastTwilioMediaSendAt?: number;
  playbackTimer?: NodeJS.Timeout;
  /** Periodic WS ping to keep the Twilio media-stream connection alive. */
  keepAliveTimer?: NodeJS.Timeout;
  /**
   * FEATURE_VOICE_STREAM_RESUME: the Twilio media socket broke mid-call and the
   * session is held (grace timer) for Twilio's <Connect action> to reconnect.
   */
  awaitingStreamResume?: boolean;
  streamResumeGraceTimer?: NodeJS.Timeout;
  streamResumeCount?: number;
  /** What the patient missed when the stream broke; feeds the resume directive. */
  streamBreak?: { at: number; code: number; reason?: string; unheardMs: number; lastAssistantText?: string };
  /** Wall time of the last inbound Twilio media frame (one arrives every 20 ms). */
  lastInboundMediaAt?: number;
  mediaGapLoggedAt?: number;
  mediaWatchdogTimer?: NodeJS.Timeout;
  pendingResponseDone?: {
    responseId: string;
    status: string;
  };
  synthResponsesInFlight: Set<string>;
  bargeInActive: boolean;
  /** Blocks new assistant turns until the interrupting user utterance is committed. */
  postBargeInListeningLockout: boolean;
  playbackStartedAt?: number;
  /**
   * Diagnostic throttle for the "playback progress blocked" log. Each Twilio
   * mark-ack calls onPlaybackProgress; while a long turn's audio drains this is
   * normal (the queue is still shrinking), so we only want to log when playback
   * has genuinely stalled — not once per chunk. Tracks the queue depth + time of
   * the last emitted blocked-log so we can suppress while forward progress is
   * being made.
   */
  lastPlaybackBlockedLogQueueLen?: number;
  lastPlaybackBlockedLogAt?: number;
  startedAt: Date;
  pendingInboundAudio: string[];
  realtimeReady: boolean;
  transcriptCreationPromise?: Promise<string>;
  lastSpeechStoppedAt?: number;
  lastTranscriptCompleteAt?: number;
  transcriptCorrelation: RealtimeTranscriptCorrelation;
  lastResponseRequestedAt?: number;
  currentResponseCreatedAt?: number;
  currentFirstTokenAt?: number;
  currentResponseReason?: string;
  startupGreetingResponseId?: string;
  responseCreatePending: boolean;
  queuedResponseReason?: string;
  /** toolChoice to apply when the queued response is finally flushed (e.g. speech-only handoff). */
  queuedResponseToolChoice?: 'auto' | 'none' | 'required';
  suppressedResponseIds: Set<string>;
  completedToolResponseIds: Set<string>;
  /** Per-response tool-call count, used for the tool_parallelism_count metric. */
  toolCallCountByResponseId?: Map<string, number>;
  inputSpeechActive: boolean;
  pendingInterruptedToolResponseId?: string;
  pendingInterruptedToolCallCount: number;
  enrichmentPromise?: Promise<SessionEnrichmentData>;
  enrichmentApplied?: boolean;
  retryCancelledResponseReasonOnEmptyTranscript?: string;
  pendingCancelledResponseRetryReason?: string;
  promptPhase: VoiceConversationPhase;
  phaseConfig?: VoicePhaseConfigSet;
  /**
   * Which clinical protocol this session's prompts run ('hf' default).
   * Read by buildLiveSessionDirectives: the realtime-auto branch rebuilds its
   * instructions from the HF body every session.update, and without this it
   * would overwrite the ED phase config on the first turn — which is exactly
   * the bug that made ED patients hear HF prompts on the phone.
   */
  voiceProtocol?: VoiceProtocol;
  /**
   * P0-3: 'record' once the lane was resolved from the patient row (session
   * start, or the first enrichment that found the patient); 'default' while it
   * is only the 'hf' fallback. A record lane is never overwritten.
   */
  voiceProtocolSource?: VoiceProtocolSource;
  pendingBargeInTimer?: NodeJS.Timeout;
  speechStartedAt?: number;
  pendingGreetingTextInjection?: string;
  greetingMode: VoiceGreetingMode;
  awaitingCallerFirstTurn: boolean;
  /** Call direction, needed to sequence the clinical agenda behind the inbound greeting. */
  direction: 'inbound' | 'outbound';
  /**
   * True from the patient's second voice check-in onward. Set during enrichment
   * and kept here so per-turn instruction rebuilds keep using the short returning
   * opening instead of falling back to the full first-call introduction.
   */
  isReturningCheckIn?: boolean;
  /** Set once a create_escalation tool call succeeds this session. */
  escalationCreated?: boolean;
  /** Set when one of those succeeded at level 'emergency'. */
  emergencyEscalationCreated?: boolean;
  /** One-shot guard for the 9-1-1 safety-net escalation. */
  emergencyReferralEscalated?: boolean;
  /** The 9-1-1 safety net raised its non-paging review alert (Heather said 9-1-1, the patient's words showed no sign). */
  emergencyReferralReviewRaised?: boolean;
  /** TRIAGE_DECISION_MODE=live: this call runs the triage decision (set once, after enrichment). */
  triageDecisionLive?: boolean;
  triageDecisionChecked?: boolean;
  /** Nov 25, 2026: the in-ED session's rule for a symptom they came in with (isTriageInEdRuleForCall). */
  triageInEdRule?: boolean;
  /** Voice noise guard (lib/voice-noise-guard.ts): the bridge owns interruption on this call. */
  noiseGuard?: boolean;
  noiseGuardChecked?: boolean;
  /** The current patient speech started while Heather was talking or about to. */
  speechStartedDuringAssistantOutput?: boolean;
  /** When the last blip (a short sound over Heather) stopped; a reply OpenAI makes for it is cancelled. */
  noiseBlipAt?: number;
  /** Blip input items: their late transcripts never flush Heather's audio. */
  noiseBlipItemIds?: Set<string>;
  /** Replies cancelled because they answered a blip (their done event is ignored). */
  noiseBlipCancelledIds?: Set<string>;
  noiseGuardStats?: { blips: number; blipRepliesCancelled: number; bargeIns: number; transcriptFlushesSkipped: number };
  /** FEATURE_SYMPTOM_CHECK (dark): this call's symptom check; never set with the flag off. */
  symptomCheck?: VoiceSymptomCheck | null;
  symptomCheckStarting?: boolean;
  /** FEATURE_SYMPTOM_CHECK (dark): the policy and line fixes for this call's prompt; absent = today's prompt. */
  symptomCheckPrompt?: PolicyOptions | null;
  /** RECORDING_DISCLOSURE_ORG_SLUGS: set only for a recorded call in a listed org. Absent = today's prompts. */
  recordingDisclosure?: { language: DisclosureLanguage } | null;
  /** /try coached re-call (FEATURE_TESTER_REPLY_RETRY): the tester's corrections, appended to every prompt. */
  testerCoaching?: string;
  /**
   * HF_ED_PORTS: an HF call in a listed org gets the ED ports (A3 "your care
   * team" opening, A4 nudges, A5 the settled 9-1-1 line, A6 listening rules).
   * Absent = today's call.
   */
  hfEdPorts?: boolean;
  /**
   * Day-0 in-ED teach-back session (ED protocol + callVariant 'teach_back'),
   * kept from enrichment so the 9-1-1 safety net can tell taught return
   * precautions from an instruction to call now.
   */
  edTeachBackSession?: boolean;
  /**
   * P0-9 late-transcript guard: the user input item of the last speech_stopped,
   * and the user item (plus the response id) a server-VAD response was created
   * to answer. That item's completed transcript arriving after first audio is
   * the same turn, late — not a new interruption.
   */
  lastSpeechStoppedItemId?: string;
  responseAnswersUserItemId?: string;
  responseAnswersUserItemResponseId?: string;
  /**
   * P0-9b (ED lane): the first response created this session — Heather's
   * opening — and the once-per-call re-delivery state when a barge-in cut it
   * off: 'armed' (directive pushed, next reply not created yet), then
   * 'delivering' (next reply created; the directive clears when it completes).
   */
  openingResponseId?: string;
  edOpeningRedelivery?: 'armed' | 'delivering';
  /**
   * P1-5 (ED lane) stalled-turn nudge: tool-call count of the last completed
   * response (read at playback drain), the silence timer armed after a turn
   * that ended with a statement, when it was armed, and whether the nudge's
   * own reply is still to be finalized (at most one nudge per stall).
   */
  lastDoneResponseToolCalls?: { responseId: string; count: number };
  edStalledTurnNudgeTimer?: NodeJS.Timeout;
  edStalledTurnNudgeArmedAt?: number;
  edStalledTurnNudgeInFlight?: boolean;
  /** Stalled-reply watchdog (STALLED_RESPONSE_MS): timer, the reply it watches, retries used. */
  stalledResponseTimer?: NodeJS.Timeout;
  stalledResponseId?: string;
  stalledResponseRetries?: number;
  /** Call-length cap (LLM cost plan 1.7, packages/common/src/call-length-cap.ts). */
  callCapGoodbyeTimer?: NodeJS.Timeout;
  callCapBackstopTimer?: NodeJS.Timeout;
  /** When the cap goodbye was requested; the next response created is the goodbye. */
  callCapGoodbyeRequestedAt?: number;
  /** The goodbye's response id; when it completes, the call ends. */
  callCapGoodbyeResponseId?: string;
  /** Patient language from session enrichment, for the cap goodbye ('en' until known). */
  callLanguage?: 'en' | 'es';
  /** Hang up after a silent line follows Heather's goodbye (FAREWELL_SILENCE_CLOSE_MS). */
  farewellSilenceTimer?: NodeJS.Timeout;
  farewellSilenceArmedAt?: number;
  farewellSilenceRechecks?: number;
  /** Pick-up-where-we-left-off check after an OpenAI reconnect. */
  reconnectResumeTimer?: NodeJS.Timeout;
  reconnectResumeArmedAt?: number;
  reconnectResumeAttempt?: number;
  /**
   * P1-1 (at-home ED calls only): set when Heather's own create_escalation
   * succeeded at urgent or emergency; from then on the ED instructions carry
   * the disposition lock (buildEdDispositionLockBlock). Highest level wins.
   */
  edDispositionLockLevel?: EdDispositionLevel;
  /**
   * Developer debugging mode (FEATURE_VOICE_DEV_MODE). Toggled on/off when the
   * developer speaks the override phrase; while true, Heather advertises the
   * dev_inspect tool and answers debugging questions with grounded data. Never
   * set unless the flag is on, so a real patient call can never enter it.
   */
  devModeActive?: boolean;
  /**
   * Set after the first assistant turn following a successful escalation, i.e.
   * once the "alerting your care team" acknowledgement has been spoken. Drives a
   * deterministic suppression directive so Heather stops repeating "alerting my
   * care team now" on every later turn (soft prompt guidance alone did not hold).
   */
  escalationAcknowledged?: boolean;
  /**
   * No-input safety net for caller-first mode: if the patient never speaks a
   * clearly-transcribed utterance, deliver the opening greeting anyway so the
   * call doesn't sit in mutual dead air. Cleared the moment the patient speaks.
   */
  callerFirstFallbackTimer?: NodeJS.Timeout;
  /** Set after a tool returns; cleared once the follow-up reply is spoken. */
  toolFollowUpDirective?: string;
  /**
   * Turn-level dead-air watchdog, armed whenever a tool result is handed back to
   * the model. Every "continue the turn" branch is keyed on the tool completion
   * still belonging to a tracked response; a response that was superseded before
   * it announced its tool call belongs to none of them, so the turn silently
   * parks in IDLE and the caller hears nothing until they speak first (observed
   * 2026-07-31: 30s of dead air after log_medication_adherence). This fires only
   * when the session is genuinely idle and nothing else is going to speak.
   */
  postToolDeadAirTimer?: NodeJS.Timeout;
  /** Reason label for the armed watchdog, used for logging when it fires. */
  postToolDeadAirReason?: string;
  /** How many times the watchdog has re-armed on a busy turn this cycle. */
  postToolDeadAirAttempt?: number;
  /** Playback progress fingerprint from the previous check, to tell advancing playback from frozen. */
  postToolDeadAirPlaybackSignature?: string;
  /** One-shot guard for a silent post-tool (`function_result:*`) follow-up turn. */
  functionResultSpeechRetryUsed?: boolean;
  /** Stamped once per turn when playback first drains; measures the mark round-trip gap. */
  playbackDoneAt?: number;
  /** Per-response flag: did the in-flight response produce any spoken audio (vs. tool-only/silent)? */
  currentResponseProducedAudio?: boolean;
  /**
   * Identity gate (WCM compliance): PHI is withheld from the prompt until the
   * caller's name + DOB are confirmed. Flipped true on the router's
   * `identity_verified` event, which then re-pushes the session config WITH the
   * patient summary. See verify_patient_identity tool + applyLiveSessionConfig.
   */
  identityVerified?: boolean;
  /** How many times verify_patient_identity has come back unverified. */
  identityAttempts?: number;
  /** Compact verified-only patient context for the stable realtime-auto prompt. */
  realtimeAutoCompactPatientSummary?: string;
  realtimeAutoCallGuidance?: string;
  realtimeAutoSafeSessionInstructions?: string;
  /** Block 11: set when this call was placed to a primary-contact caregiver. */
  caregiverPrimary?: CaregiverPrimaryContext;
  /** Block 13: patient first name for the call-screening announcement (pre-identity exception). */
  patientFirstName?: string | null;
  /** Block 13: set once a carrier/device screening prompt was detected on this call. */
  screeningEncounteredAt?: number;
  /** Rendered call-variant module + per-class med probing blocks (doc 11 PR-3, verified-only). */
  realtimeAutoSessionModules?: string;
  /** PHI-free modules (protocol variant, timing benchmark) — never identity-gated. */
  realtimeAutoPublicModules?: string;
  /** Block 15 label ("Jeanette and Kay, your care managers") — the ack dedupe matches on it. */
  escalationDestinationLabel?: DestinationLabel;
  /** Patient currently attached to the transcript row (2.4) — null-until-resolved for inbound. */
  transcriptPatientId?: string;
  /** Verified-only assessment weight context, loaded from weight_logs for natural comparison. */
  assessmentWeightPromptBlock?: string;
  cachedWeightSnapshot?: WeightSnapshot | null;
  /** True only for a dev protocol-test call that explicitly opted into time travel. */
  useDevPatientClock?: boolean;
  heatherEscalationMode: VoiceEscalationMode;
  inputNoiseReduction: OpenAIRealtimeNoiseReduction;
  /**
   * In-call texting (IN_CALL_TEXT, on for the demo and Clinical Studio orgs):
   * set once the phone on the line is known; unset = today's tools and prompt.
   */
  inCallText?: InCallTextSession;
  /** The once-per-call check has started (never re-run, whatever it decided). */
  inCallTextChecked?: boolean;
  /**
   * FEATURE_DISCHARGE_PHOTOS (dark, plan 3.8). All optional and unset when the
   * feature is off. `dischargePhotosLane` is sticky once true (a failed
   * deferred lookup never switches it off). The block and the notice render in
   * currentContext behind the identity gate; the watcher owns the block once
   * it has written it (`dischargePhotoBlockFromWatch`).
   */
  dischargePhotosLane?: boolean;
  /** The streaming_sessions row was marked (once: lane on AND identity verified). */
  dischargePhotosLaneMarked?: boolean;
  dischargePhotoBlock?: string;
  dischargePhotoBlockFromWatch?: boolean;
  dischargePhotoNotice?: DischargePhotoLiveNotice;
  dischargePhotoWatch?: DischargePhotoWatch;
  /** A request_discharge_photo on this call is open and no notice has arrived yet. */
  dischargePhotoRequestedAt?: number;
  /** trySpeak's 1.5 s grace timer, and its one re-check after playback drains. */
  dischargePhotoSpeakTimer?: NodeJS.Timeout;
  dischargePhotoSpeakArmedAt?: number;
  dischargePhotoSpeakRetry?: boolean;
}

interface SessionEnrichmentData {
  patientId?: string;
  patientContextForPrompt?: PatientContext;
  patientContextForRouter?: {
    patientId: string;
    language?: string;
    caseContext?: string;
    firstName?: string;
    lastName?: string;
  };
  phaseConfig: VoicePhaseConfigSet;
  /** Protocol the phaseConfig was built for; threads onto sessionState. */
  voiceProtocol?: VoiceProtocol;
  /** P0-3: 'record' when voiceProtocol came from a patient row, else 'default'. */
  voiceProtocolSource?: VoiceProtocolSource;
  /**
   * Day-0 in-ED teach-back session (ED protocol + callVariant 'teach_back'):
   * the RA enrolled the patient in person seconds ago and started this call
   * from the enrollment screen, so the name/DOB identity gate is skipped for
   * THIS session only. Day-2/7 at-home calls and every HF call keep the gate.
   */
  edTeachBackSession?: boolean;
  /** ED_WHERE_TO_GO (WS-B): this call's where-to-go inputs (ED context builder). */
  edWhereToGo?: EdWhereToGoInputs;
  /**
   * PAPER_FACTS (program decision W3-5): the checked paper facts the ED context
   * already holds, handed to the router so lookup_medicine reads nothing more.
   * Absent on non-ED calls and charts without paper facts.
   */
  edPaperFacts?: DischargePaperFacts;
  /** FEATURE_SYMPTOM_CHECK (dark): absent with the flag off. */
  symptomCheck?: VoiceCheckInputs;
  /**
   * A Clinical Studio review call. The "patient" is a synthetic scenario row
   * in the clinical-studio org and the person on the line is the reviewer who
   * just tapped "Call me as this patient" while authenticated in the studio.
   * There is no PHI to protect and nobody whose identity could be confirmed —
   * the row's name is the SCENARIO TITLE ("Quiet call — nothing is wrong"),
   * so the gate cannot be satisfied at all: two failed attempts lock out and
   * force-end the call. Skipped for THIS session only; every real patient
   * call, in every org, keeps the gate.
   */
  clinicalStudioSession?: boolean;
  heatherEscalationMode: VoiceEscalationMode;
  realtimeAutoCallGuidance?: string;
  realtimeAutoSafeSessionInstructions?: string;
  /** Block 11: set when this call was placed to a primary-contact caregiver. */
  caregiverPrimary?: CaregiverPrimaryContext;
  /** Block 13: patient first name for the call-screening announcement. */
  patientFirstName?: string | null;
  /** Rendered call-variant module + per-class med probing blocks (doc 11 PR-3). */
  realtimeAutoSessionModules?: string;
  /** PHI-free modules (protocol variant, timing benchmark) — never identity-gated. */
  realtimeAutoPublicModules?: string;
  /**
   * HF_ED_PORTS (Dec 15, 2026): "now" for the HF compact patient summary, set only
   * on an HF call in a listed organization (the test patient's simulated clock).
   */
  hfPromptNow?: Date;
  /** Block 15 label — threaded onto sessionState for the ack dedupe. */
  escalationDestinationLabel?: DestinationLabel;
  /** Language pin + vocabulary bias forwarded to input audio transcription. */
  transcriptionHint?: TranscriptionHint;
  loadAssessmentWeightContext?: boolean;
  deferredContextPromise?: Promise<SessionEnrichmentData | undefined>;
  /** True from the patient's second voice check-in onward; drives the short returning opening. */
  isReturningCheckIn?: boolean;
  /**
   * Protocol checklist for this call. The phone path never initialized this, so
   * `topicStatuses` stayed empty and the end_conversation protocol-completion
   * gate could never be satisfied (pre-resolved topics were web-only).
   */
  callAgenda?: CallAgenda;
  /** FEATURE_DISCHARGE_PHOTOS: the call is on the photo voice lane (undefined when off). */
  dischargePhotosLane?: boolean;
  /** FEATURE_DISCHARGE_PHOTOS: the standing block from enrichment (undefined when off). */
  dischargePhotoBlock?: string;
}

type PhaseConfigMetrics = Record<
  VoiceConversationPhase,
  { promptLength: number; toolCount: number }
>;

// Global instance for accessing the realtime server from other modules
let globalRealtimeVoiceServer: RealtimeVoiceServer | null = null;

export function setGlobalRealtimeVoiceServer(server: RealtimeVoiceServer): void {
  globalRealtimeVoiceServer = server;
}

export function getGlobalRealtimeVoiceServer(): RealtimeVoiceServer | null {
  return globalRealtimeVoiceServer;
}

export class RealtimeVoiceServer {
  private wss: WebSocketServer;
  private sessions: Map<string, StreamingSessionState> = new Map();
  private lastSessionEndedAtMs: number | null = null;
  // In-memory context for calls (e.g., verification calls) that need custom behavior
  // without schema changes. Maps sessionId -> callType. Cleaned up when session ends.
  private callTypeContext: Map<string, string> = new Map();
  // When true, the server is shutting down: reject new calls but let in-flight
  // calls finish (see drain()). Prevents a deploy/restart from connecting a
  // brand-new caller to a process that is about to be killed.
  private draining = false;

  constructor() {
    // Use noServer mode - we'll manually handle upgrade events
    this.wss = new WebSocketServer({
      noServer: true,
    });

    logger.info('🎙️  Realtime Voice WebSocket Server initialized', {
      path: '/ws/voice',
    });

    // Let the admin live-monitoring endpoint see in-flight calls (exact
    // transcript link + current phase) without knowing about this instance.
    registerLiveVoiceSnapshotProvider(() => this.getLiveVoiceSessionSnapshots());

    this.setupHandlers();
  }

  /** Lightweight view of in-flight calls for the live monitoring endpoint. */
  getLiveVoiceSessionSnapshots(): LiveVoiceSessionSnapshot[] {
    return Array.from(this.sessions.values()).map((sessionState) => ({
      sessionId: sessionState.id,
      transcriptId: sessionState.transcriptId ?? null,
      patientId: sessionState.patientId ?? null,
      phase: sessionState.promptPhase ?? null,
      startedAt: sessionState.startedAt,
    }));
  }

  /**
   * FEATURE_DISCHARGE_PHOTOS in-process fast path: tell the discharge-photo
   * watcher of every live session in this process with this patient to poll
   * now. Returns how many sessions it reached. server.ts registers it through
   * setDischargePhotoLiveDelivery; the worker never imports this file.
   */
  deliverDischargePhotoUpdate(patientId: string): number {
    if (!patientId) return 0;
    let reached = 0;
    for (const sessionState of this.sessions.values()) {
      const watch = sessionState.dischargePhotoWatch;
      if (!watch || !sessionState.isActive || sessionState.patientId !== patientId) continue;
      reached += 1;
      void watch.pollNow();
    }
    return reached;
  }

  /** Set call type context (e.g., 'verification') for a session before it connects. */
  setCallTypeContext(sessionId: string, callType: string): void {
    this.callTypeContext.set(sessionId, callType);
  }

  /** Get call type context for a session. */
  getCallTypeContext(sessionId: string): string | undefined {
    return this.callTypeContext.get(sessionId);
  }

  /** Clear call type context when the session ends. */
  private clearCallTypeContext(sessionId: string): void {
    this.callTypeContext.delete(sessionId);
  }

  // Handle WebSocket upgrade manually (called from server.ts upgrade event)
  handleUpgrade(request: IncomingMessage, socket: any, head: Buffer) {
    logger.info('Voice WebSocket upgrade', {
      url: request.url,
    });

    // Refuse new calls while draining. Twilio will get a closed socket and the
    // call simply won't connect to this dying instance (Twilio may retry to a
    // healthy replica). Far better than connecting then dropping ~2s later.
    if (this.draining) {
      logger.warn('Rejecting new voice WebSocket during shutdown drain', {
        url: request.url,
      });
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        ws.close(1013, 'Server shutting down');
      });
      return;
    }

    // Perform the upgrade
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
  }

  private setupHandlers() {
    this.wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
      const rawUrl = req.url || '';
      logger.info('Incoming Twilio WebSocket connection request', {
        rawUrl,
        headers: {
          host: req.headers.host,
          'user-agent': req.headers['user-agent'],
        },
      });

      let url: URL;
      try {
        url = new URL(rawUrl || '', `http://${req.headers.host}`);
      } catch (parseError) {
        logger.error('Failed to parse Twilio WebSocket URL', parseError, { rawUrl });
        ws.close(1002, 'Invalid URL');
        return;
      }
      const sessionId = url.searchParams.get('sessionId');

      if (!sessionId) {
        logger.warn('Missing sessionId in URL, waiting for start event parameters', { rawUrl });
      } else {
        logger.info('New Twilio Media Stream connection', { sessionId });
      }

      try {
        await this.handleTwilioConnection(ws, sessionId);
      } catch (error) {
        logger.error('Error handling Twilio connection', error, { sessionId });
        ws.close(1011, 'Internal server error');
      }
    });

    this.wss.on('error', (error: Error) => {
      logger.error('WebSocket server error', error);
    });
  }

  private runInVoiceCallLogContext<T>(
    activeSessionId: string | null,
    activeSessionState: StreamingSessionState | null,
    fn: () => T
  ): T {
    if (activeSessionState) {
      return runWithVoiceCallContext(
        { sessionId: activeSessionState.id, callSid: activeSessionState.callSid },
        fn
      );
    }
    if (activeSessionId) {
      return runWithVoiceCallContext({ sessionId: activeSessionId }, fn);
    }
    return runWithLogContext({ channel: 'voice' }, fn);
  }

  private async handleTwilioConnection(twilioWs: WebSocket, initialSessionId: string | null) {
    let sessionState: StreamingSessionState | null = null;
    let sessionId = initialSessionId;

    twilioWs.on('message', async (data: WebSocket.Data) => {
      const handleMessage = async () => {
        try {
          const message = JSON.parse(data.toString()) as TwilioMediaStreamMessage;

          // A socket replaced by a stream resume can still deliver late frames;
          // only the session's current socket speaks for the call.
          if (message.event !== 'start' && sessionState && sessionState.twilioWs !== twilioWs) {
            logger.debug('Ignoring Twilio message on a replaced socket', { event: message.event });
            return;
          }

          switch (message.event) {
            case 'start':
              // Check for sessionId in custom parameters if missing
              if (!sessionId && message.start.customParameters?.sessionId) {
                sessionId = message.start.customParameters.sessionId;
                logger.info('Found sessionId in start parameters', { sessionId });
              }

              if (!sessionId) {
                logger.error('Missing sessionId in both URL and Start parameters');
                twilioWs.close(1008, 'Missing sessionId');
                return;
              }

              if ((message.start.customParameters as any)?.resume === '1') {
                const resumed = this.resumeTwilioStream(twilioWs, sessionId, message);
                if (!resumed) {
                  // Nothing to resume (the call ended meanwhile): close this
                  // stream; Twilio asks again and gets a hangup.
                  twilioWs.close(1000, 'resume_unavailable');
                  return;
                }
                sessionState = resumed;
                break;
              }
              sessionState = await this.handleStreamStart(twilioWs, sessionId, message);
              break;

            case 'media':
              if (sessionState) {
                await this.handleMediaPayload(sessionState, message);
              }
              break;

            case 'stop':
              if (sessionState) {
                await this.handleStreamStop(sessionState, message);
              }
              break;

            case 'mark':
              if (sessionState) {
                const markMetadata = sessionState.pendingMarkMetadata.get(message.mark.name);
                const markAckAtMs = Date.now();
                if (markMetadata) {
                  sessionState.pendingMarkMetadata.delete(message.mark.name);
                  if (!sessionState.bargeInActive) {
                    sessionState.audioPlaybackMs += markMetadata.durationMs;
                  }
                }
                sessionState.pendingMarkNames = sessionState.pendingMarkNames.filter(
                  (name) => name !== message.mark.name
                );
                logger.debug('Twilio mark received', {
                  sessionId: sessionState.id,
                  streamSid: sessionState.streamSid,
                  name: message.mark.name,
                  pendingMarks: sessionState.pendingMarkNames.length,
                  outboundAudioChunkCount: sessionState.outboundAudioChunkCount,
                  audioPlaybackMs: sessionState.audioPlaybackMs,
                  msSinceClear: sessionState.lastClearAt
                    ? Date.now() - sessionState.lastClearAt
                    : undefined,
                });
                if (audioTraceEnabled()) {
                  logger.info('VOICE_AUDIO_TRACE mark_ack', {
                    trace: 'audio',
                    bridge: 'production',
                    event: 'twilio_mark_ack',
                    sessionId: sessionState.id,
                    callSid: sessionState.callSid,
                    streamSid: sessionState.streamSid,
                    name: message.mark.name,
                    responseId: markMetadata?.responseId,
                    itemId: markMetadata?.itemId,
                    chunkNumber: markMetadata?.chunkNumber,
                    bytes: markMetadata?.bytes,
                    durationMs: markMetadata?.durationMs,
                    markAckMs: markMetadata?.sentAtMs
                      ? markAckAtMs - markMetadata.sentAtMs
                      : undefined,
                    queueDepthAfterSend: markMetadata?.queueDepthAfterSend,
                    pendingMarks: sessionState.pendingMarkNames.length,
                    audioSentMs: sessionState.audioSentMs,
                    audioPlaybackMs: sessionState.audioPlaybackMs,
                    twilioTimestampMs: sessionState.latestMediaTimestamp,
                  });
                }
                this.onPlaybackProgress(sessionState);
              } else {
                logger.debug('Twilio mark received before session ready', {
                  name: message.mark.name,
                });
              }
              break;

            default:
              logger.debug('Unknown Twilio event', { event: (message as any).event });
          }
        } catch (error) {
          logger.error('Error processing Twilio message', error);
        }
      };

      await this.runInVoiceCallLogContext(sessionId, sessionState, handleMessage);
    });

    twilioWs.on('close', (code: number, reasonBuffer: Buffer) => {
      this.runInVoiceCallLogContext(sessionId, sessionState, () => {
        const reason = reasonBuffer?.length ? reasonBuffer.toString() : undefined;
        this.handleTwilioSocketClosed(twilioWs, sessionState, code, reason);
      });
    });

    twilioWs.on('error', (error: Error) => {
      this.runInVoiceCallLogContext(sessionId, sessionState, () => {
        this.handleTwilioSocketError(twilioWs, sessionState, error);
      });
    });
  }

  private handleTwilioSocketClosed(
    twilioWs: WebSocket,
    sessionState: StreamingSessionState | null,
    code: number,
    reason?: string
  ) {
    logger.warn('Twilio WebSocket closed', {
      code,
      reason,
      wasClean: code === 1000,
    });
    if (!sessionState) return;
    if (sessionState.twilioWs !== twilioWs) {
      // The Oct 14 shape: we learn the old leg died after Twilio already
      // reconnected on a new one. The call lives on the new socket.
      logger.info('Replaced Twilio socket closed after a stream resume; the call continues', {
        callflowEvent: 'voice.stream.stale_socket_closed',
        sessionId: sessionState.id,
        code,
      });
      return;
    }
    if (this.shouldAwaitStreamResume(sessionState)) {
      this.beginStreamResumeGrace(sessionState, code, reason);
      return;
    }
    if (!sessionState.endReason) {
      sessionState.endReason = inferVoiceCallEndReason({
        hasPatientTurn: transcriptHasPatientTurn(sessionState.llmRouter.getHistory()),
        transportFailed: code !== 1000,
      });
      sessionState.endDetail = reason || `twilio_ws_close_${code}`;
    }
    void this.cleanupSession(sessionState);
  }

  private handleTwilioSocketError(
    twilioWs: WebSocket,
    sessionState: StreamingSessionState | null,
    error: Error
  ) {
    logger.error('Twilio WebSocket error', error);
    if (!sessionState || sessionState.twilioWs !== twilioWs) return;
    if (this.shouldAwaitStreamResume(sessionState)) {
      this.beginStreamResumeGrace(sessionState, 1006, error.message);
      return;
    }
    sessionState.endReason = 'transport_failure';
    sessionState.endDetail = error.message;
    void this.cleanupSession(sessionState);
  }

  /**
   * A close we did not ask for, with no Twilio `stop` frame (a patient hang-up
   * always sends one), on a live session: the stream broke. Hold the session.
   */
  private shouldAwaitStreamResume(sessionState: StreamingSessionState): boolean {
    return (
      isVoiceStreamResumeEnabled() &&
      sessionState.isActive &&
      !sessionState.stopRequested &&
      !voiceStreamRegistry.get(sessionState.id)?.serverEnded
    );
  }

  /** Record what the patient missed and stop talking into a dead line. */
  private captureStreamBreak(sessionState: StreamingSessionState, code: number, reason?: string) {
    const lastAssistantText = [...sessionState.llmRouter.getHistory()]
      .reverse()
      .find((turn) => turn.role === 'assistant')?.content;
    sessionState.streamBreak = {
      at: Date.now(),
      code,
      reason,
      unheardMs: Math.max(0, (sessionState.audioSentMs ?? 0) - (sessionState.audioPlaybackMs ?? 0)),
      lastAssistantText,
    };
    voiceStreamRegistry.markBroken(sessionState.id);
    this.resetPlaybackState(sessionState);
    if (sessionState.currentResponseId) {
      sessionState.synthResponsesInFlight.delete(sessionState.currentResponseId);
      sessionState.openaiClient.cancelResponse();
    }
  }

  private beginStreamResumeGrace(sessionState: StreamingSessionState, code: number, reason?: string) {
    if (sessionState.awaitingStreamResume) return;
    sessionState.awaitingStreamResume = true;
    this.captureStreamBreak(sessionState, code, reason);
    const graceMs = streamResumeGraceMs();
    logger.warn('Twilio media stream broke mid-call; holding the session for a resume', {
      callflowEvent: 'voice.stream.broken',
      sessionId: sessionState.id,
      code,
      reason,
      graceMs,
      unheardMs: sessionState.streamBreak?.unheardMs,
      resumeCount: sessionState.streamResumeCount ?? 0,
    });
    if (sessionState.streamResumeGraceTimer) clearTimeout(sessionState.streamResumeGraceTimer);
    sessionState.streamResumeGraceTimer = setTimeout(() => {
      this.runInVoiceCallLogContext(sessionState.id, sessionState, () => {
        sessionState.streamResumeGraceTimer = undefined;
        if (!sessionState.awaitingStreamResume || !sessionState.isActive) return;
        logger.error('Twilio media stream never resumed; ending the session', undefined, {
          callflowEvent: 'voice.stream.resume_timeout',
          sessionId: sessionState.id,
          code,
          graceMs,
        });
        sessionState.endReason = 'transport_failure';
        sessionState.endDetail = `twilio_stream_broken_no_resume:${code}`;
        void this.cleanupSession(sessionState);
      });
    }, graceMs);
  }

  /**
   * Bind a fresh Twilio stream (`resume=1`, from <Connect action>) to the live
   * session. The OpenAI session, transcript, agenda and teach-back state are
   * untouched; only the phone leg is new. Returns null when there is nothing
   * to resume.
   */
  private resumeTwilioStream(
    twilioWs: WebSocket,
    sessionId: string,
    message: TwilioMediaStart
  ): StreamingSessionState | null {
    const existing = this.sessions.get(sessionId);
    if (
      !isVoiceStreamResumeEnabled() ||
      !existing ||
      !existing.isActive ||
      existing.stopRequested ||
      voiceStreamRegistry.get(sessionId)?.serverEnded
    ) {
      logger.warn('Twilio stream resume requested but the session cannot be resumed', {
        callflowEvent: 'voice.stream.resume_refused',
        sessionId,
        hasSession: !!existing,
        isActive: existing?.isActive,
      });
      return null;
    }

    return this.runInVoiceCallLogContext(sessionId, existing, () => {
      // We often learn of the break only now (the old leg can look open for
      // a while), so capture it here if the close never reached us.
      if (!existing.awaitingStreamResume) this.captureStreamBreak(existing, 1006, 'superseded_by_resume');
      if (existing.streamResumeGraceTimer) {
        clearTimeout(existing.streamResumeGraceTimer);
        existing.streamResumeGraceTimer = undefined;
      }

      const previousSocket = existing.twilioWs;
      const previousStreamSid = existing.streamSid;
      existing.twilioWs = twilioWs;
      existing.streamSid = message.start.streamSid;
      // Twilio's media timestamps restart on a new stream.
      existing.latestMediaTimestamp = 0;
      existing.responseStartTimestampTwilio = undefined;
      existing.lastInboundMediaAt = Date.now();
      existing.mediaGapLoggedAt = undefined;
      existing.awaitingStreamResume = false;
      existing.streamResumeCount = (existing.streamResumeCount ?? 0) + 1;
      voiceStreamRegistry.markResumed(sessionId);
      if (previousSocket && previousSocket !== twilioWs) {
        try {
          previousSocket.terminate();
        } catch {
          // Already gone.
        }
      }

      // The caller's half-finished words died with the old leg.
      this.clearPendingBargeInTimer(existing);
      existing.inputSpeechActive = false;
      existing.speechStartedAt = undefined;
      // The marks for the lost audio will never be acked: finish Heather's
      // turn the way a drained playback does (it is already reset), then make
      // sure the turn is not left mid-flight.
      void this.onPlaybackProgress(existing)
        .catch((error) => logger.error('Playback drain after stream resume failed', error, { sessionId }))
        .finally(() => {
          const turnState = existing.turnManager.getState();
          if (
            turnState === 'LISTENING' ||
            turnState === 'THINKING' ||
            (turnState === 'SPEAKING' && !existing.currentResponseId)
          ) {
            existing.turnManager.transitionTo('IDLE');
          }
        });

      const brokenForMs = existing.streamBreak ? Date.now() - existing.streamBreak.at : undefined;
      existing.openaiClient.sendSystemTextMessage?.(
        buildStreamResumeDirective({
          language: existing.callLanguage,
          unheardMs: existing.streamBreak?.unheardMs ?? 0,
          lastAssistantText: existing.streamBreak?.lastAssistantText,
        })
      );
      recordCallThinkingNudge(existing.id, 'stream_resume');
      logger.warn('Twilio media stream resumed on a new stream; the call continues', {
        callflowEvent: 'voice.stream.resumed',
        sessionId,
        resumeCount: existing.streamResumeCount,
        brokenForMs,
        unheardMs: existing.streamBreak?.unheardMs,
        previousStreamSid,
        streamSid: existing.streamSid,
      });

      // Same pickup rule as an OpenAI reconnect: Heather speaks first unless
      // the caller does.
      this.clearReconnectResumeTimer(existing);
      existing.reconnectResumeArmedAt = Date.now();
      existing.reconnectResumeAttempt = 0;
      existing.reconnectResumeTimer = setTimeout(
        () => this.evaluateReconnectResume(existing),
        RECONNECT_RESUME_DELAY_MS
      );
      return existing;
    });
  }

  /** A deliberate end: record it so the <Connect action> request hangs up. */
  private closeTwilioStreamOnPurpose(sessionState: StreamingSessionState, code: number, reason: string) {
    voiceStreamRegistry.markServerEnded(sessionState.id, code, reason);
    if (sessionState.twilioWs && sessionState.twilioWs.readyState === sessionState.twilioWs.OPEN) {
      sessionState.twilioWs.close(code, reason);
    }
  }

  /**
   * Twilio sends an inbound frame every 20 ms, silence included. A long gap on
   * an open socket means a dead leg (our edge held one open for 18 s on Oct
   * 14). Flag on: terminate it so the resume path runs now. Flag off: log only.
   */
  private startTwilioMediaWatchdog(sessionState: StreamingSessionState) {
    if (sessionState.mediaWatchdogTimer) clearInterval(sessionState.mediaWatchdogTimer);
    const gapMs = twilioMediaGapMs();
    sessionState.mediaWatchdogTimer = setInterval(
      () => this.runInVoiceCallLogContext(sessionState.id, sessionState, () => this.checkTwilioMediaGap(sessionState, gapMs)),
      1000
    );
  }

  private checkTwilioMediaGap(sessionState: StreamingSessionState, gapMs: number, now: number = Date.now()) {
    if (!sessionState.isActive || sessionState.awaitingStreamResume || !sessionState.lastInboundMediaAt) return;
    const ws = sessionState.twilioWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const gap = now - sessionState.lastInboundMediaAt;
    if (gap < gapMs) return;
    if (!isVoiceStreamResumeEnabled()) {
      if (!sessionState.mediaGapLoggedAt || now - sessionState.mediaGapLoggedAt >= 30_000) {
        sessionState.mediaGapLoggedAt = now;
        logger.warn('No inbound audio from Twilio on an open media socket', {
          callflowEvent: 'voice.transport.media_gap',
          sessionId: sessionState.id,
          gapMs: gap,
          thresholdMs: gapMs,
          action: 'log_only',
        });
      }
      return;
    }
    logger.warn('No inbound audio from Twilio; treating the media stream as broken', {
      callflowEvent: 'voice.transport.media_gap',
      sessionId: sessionState.id,
      gapMs: gap,
      thresholdMs: gapMs,
      action: 'terminate',
    });
    // terminate() emits 'close' (1006) → handleTwilioSocketClosed → grace.
    try {
      ws.terminate();
    } catch {
      this.beginStreamResumeGrace(sessionState, 1006, 'media_gap');
    }
  }

  private async handleStreamStart(
    twilioWs: WebSocket,
    sessionId: string,
    message: TwilioMediaStart
  ): Promise<StreamingSessionState> {
    const { streamSid, callSid } = message.start;
    const initiatedBy =
      (message.start.customParameters as any)?.initiatedBy ||
      (message.start.customParameters as any)?.initiator ||
      undefined;
    const callGuidanceRaw =
      (message.start.customParameters as any)?.callGuidance ||
      (message.start.customParameters as any)?.guidance ||
      undefined;
    const callGuidance = typeof callGuidanceRaw === 'string' ? callGuidanceRaw.trim() : '';
    const callVariantRaw = (message.start.customParameters as any)?.callVariant;
    const callVariant =
      typeof callVariantRaw === 'string' && callVariantRaw.trim()
        ? callVariantRaw.trim()
        : undefined;
    const useDevPatientClock =
      (message.start.customParameters as any)?.useDevPatientClock === 'true';
    const callerPhoneRaw = (message.start.customParameters as any)?.callerPhone;
    const callerPhone =
      typeof callerPhoneRaw === 'string' && callerPhoneRaw.trim()
        ? callerPhoneRaw.trim()
        : undefined;
    const directionRaw = (message.start.customParameters as any)?.direction;
    const direction: 'inbound' | 'outbound' = directionRaw === 'inbound' ? 'inbound' : 'outbound';
    // Identity gate by direction: only a call that SAYS it is outbound (the
    // placed-call TwiML always does) skips it; a missing parameter keeps it on.
    const identityGateDirection: 'inbound' | 'outbound' =
      directionRaw === 'outbound' ? 'outbound' : 'inbound';
    // Nurse line: no nurse joined during the hold, so Heather takes this call.
    const nurseFallback = (message.start.customParameters as any)?.nurseFallback === 'true';
    const greetingModeRaw = (message.start.customParameters as any)?.greetingMode;
    const greetingMode = resolveStreamVoiceGreetingMode({
      explicitMode: greetingModeRaw,
      direction,
    });
    const greetingAlreadySpoken = isGreetingAlreadySpoken(greetingMode);
    const awaitingCallerFirstTurn = isAwaitingCallerFirstTurn(greetingMode);

    logger.info('📞 Media stream started', {
      sessionId,
      streamSid,
      callSid,
      tracks: message.start.tracks,
      encoding: message.start.mediaFormat.encoding,
      sampleRate: message.start.mediaFormat.sampleRate,
      initiatedBy: typeof initiatedBy === 'string' ? initiatedBy : undefined,
      hasCallGuidance: !!callGuidance,
      callerPhone,
      greetingMode,
      useDevPatientClock,
      // Logged because its absence was unprovable: Day 0 and Day 3 checkpoints
      // both ran a generic check-in instead of their variant module, and nothing
      // recorded whether callVariant reached the session at all. The stored
      // transcript prompt is the bootstrap prompt, identical on every call, so it
      // could not answer the question either.
      callVariant: typeof callVariant === 'string' ? callVariant : undefined,
      callVariantModulesEnabled: isCallVariantModulesEnabled(),
    });

    // Get session from database
    const session = await streamingSessionRepository.findById(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found in database`);
    }

    await streamingSessionRepository.update(sessionId, { callSid, status: 'active' });

    // Block 2.5 (CTP #3): this value IS how long the patient may pause before
    // Heather starts talking. Nadine, Aug 21: "I think Heather sometimes fills
    // in the space." 300ms is far below a heart-failure patient catching their
    // breath mid-sentence. Barge-in is unaffected — they can still cut her off.
    const silenceDurationMs = getVoiceTurnSilenceMs();
    const vadThreshold = getVoiceVadThreshold();

    const heatherEscalationModeOverrideRaw = (message.start.customParameters as any)
      ?.heatherEscalationMode;
    const noiseReductionOverrideRaw = (message.start.customParameters as any)?.noiseReduction;
    const heatherEscalationMode = resolveHeatherEscalationMode({
      perSessionOverride:
        typeof heatherEscalationModeOverrideRaw === 'string'
          ? heatherEscalationModeOverrideRaw
          : undefined,
    });
    const inputNoiseReduction = resolveOpenAIRealtimeNoiseReduction({
      perSessionOverride:
        typeof noiseReductionOverrideRaw === 'string' ? noiseReductionOverrideRaw : undefined,
    });

    const enrichmentPromise = this.buildSessionEnrichment(
      sessionId,
      session.patientId,
      callGuidance,
      greetingAlreadySpoken,
      awaitingCallerFirstTurn,
      callerPhone,
      direction,
      heatherEscalationMode,
      callVariant,
      useDevPatientClock
    );
    // Attach a handler immediately so a rejection here can never surface as an
    // unhandledRejection and crash the Node process mid-call. Downstream code
    // still awaits `enrichmentPromise` and observes the original error via
    // its own try/catch blocks.
    enrichmentPromise.catch((error) => {
      logger.error('Session enrichment failed (handled early to prevent process crash)', error, {
        sessionId,
        patientId: session.patientId,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    });
    const initialPhase = this.getInitialPhase(greetingAlreadySpoken);
    // Resolved BEFORE the bootstrap prompt, not left to enrichment. On a
    // caller-first call the patient says "hello" within a second or two and
    // Heather answers from the bootstrap prompt, which used to hard-code the
    // full first-call opening — so on 2026-07-31 a Day 3 checkpoint with three
    // prior transcripts still got the whole introduction even though enrichment
    // correctly computed isReturningCheckIn=true a moment later. One indexed
    // count, and caller-first is waiting on the patient anyway.
    const bootstrapIsReturningCheckIn = await this.resolveReturningCheckIn(session.patientId);
    const isVerificationCall = this.getCallTypeContext(sessionId) === 'verification';
    // Resolve the voice protocol BEFORE the bootstrap prompt (same reason as
    // isReturningCheckIn above): on a caller-first call the patient's "hello"
    // beats enrichment, so the bootstrap prompt is what Heather greets from — and
    // it was hard-coded to the HF identity, so an ED-discharge patient heard the
    // heart-failure greeting. Best-effort: any failure leaves the safe 'hf'.
    let bootstrapVoiceProtocol: VoiceProtocol = 'hf';
    // P0-3: the ED bootstrap's opening follows the variant and, at home, the
    // identity gate (PHI-free until verified). Ignored on HF.
    let bootstrapPatientFirstName: string | null = null;
    let bootstrapIdentityGateActive = isIdentityGateEnabledForCall(identityGateDirection);
    let bootstrapVoiceProtocolSource: VoiceProtocolSource = 'default';
    let bootstrapOrganizationId: string | null = null;
    let bootstrapPatientLanguage: string | null = null;
    try {
      if (session.patientId) {
        const routePatient = await patientRepository.findById(session.patientId);
        bootstrapOrganizationId = routePatient?.organizationId ?? null;
        bootstrapPatientLanguage = routePatient?.language ?? null;
        bootstrapVoiceProtocol = resolveVoiceProtocol(routePatient?.conditionRoute);
        if (routePatient) bootstrapVoiceProtocolSource = 'record';
        bootstrapPatientFirstName = routePatient?.firstName ?? null;
        if (isClinicalStudioPatient(routePatient)) bootstrapIdentityGateActive = false;
      }
    } catch (error) {
      logger.warn('Could not resolve bootstrap voice protocol; defaulting to hf', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Nov 4, 2026: after an earlier call, open "since we last talked" (or "since we talked in the
    // emergency department" when that call was the in-ED session), not "since your visit".
    const bootstrapSinceLastCall =
      bootstrapIsReturningCheckIn && bootstrapVoiceProtocol === 'ed_discharge'
        ? await this.resolveSinceLastAtHomeCall(session.patientId)
        : null;
    const bootstrapPromptBase = buildBootstrapPrompt({
      greetingAlreadySpoken,
      awaitingCallerFirstTurn,
      isReturningCheckIn: bootstrapIsReturningCheckIn,
      ...(bootstrapSinceLastCall ? { sinceLastCall: bootstrapSinceLastCall } : {}),
      isVerificationCall,
      voiceProtocol: bootstrapVoiceProtocol,
      callVariant,
      identityGateActive: bootstrapIdentityGateActive,
      patientFirstName: bootstrapPatientFirstName,
      ...(nurseFallback ? { nurseFallback: true } : {}),
    });
    // Recording disclosure (demo orgs first): null for every other org, and
    // then the bootstrap is byte-identical. Never throws.
    const recordingDisclosure = await recordingDisclosureForCall({
      organizationId: bootstrapOrganizationId,
      language: bootstrapPatientLanguage,
      direction,
    });
    // HF_ED_PORTS A3 (Dec 16, 2026): an HF call in a listed org (the /try and
    // Clinical Studio test patients) opens with "your care team", not the CTP
    // care managers' names. Switch first; every other call is byte-identical.
    const hfEdPorts =
      bootstrapVoiceProtocol !== 'ed_discharge' &&
      (await isHfEdPortsForCall({ patientId: session.patientId, organizationId: bootstrapOrganizationId }));
    const bootstrapPromptOpened = hfEdPorts ? withHfCareTeamOpening(bootstrapPromptBase) : bootstrapPromptBase;
    const bootstrapPromptDisclosed = withRecordingDisclosurePrompt(bootstrapPromptOpened, recordingDisclosure, 'opening');
    // /try coached re-call (FEATURE_TESTER_REPLY_RETRY): the tester's corrections.
    // Switch first; null for every other call, and then the bootstrap is byte-identical.
    const testerCoaching = await testerCoachingBlockForCall({ sessionId, patientId: session.patientId });
    const bootstrapPrompt = testerCoaching ? `${bootstrapPromptDisclosed}\n\n${testerCoaching}` : bootstrapPromptDisclosed;

    const v2OverrideRaw = (message.start.customParameters as any)?.realtimeV2;
    const realtimeV2Enabled = shouldUseRealtimeV2({
      perSessionOverride: typeof v2OverrideRaw === 'string' ? v2OverrideRaw : undefined,
      sessionId,
    });
    const realtimeModel = getRealtimeModelForSession({
      perSessionOverride: typeof v2OverrideRaw === 'string' ? v2OverrideRaw : undefined,
      sessionId,
    });
    const voicePipeline = 'realtime-auto' as VoicePipeline;
    const voiceConfig = resolveRealtimeVoiceConfig('twilio', 'en', {
      // The realtime-auto experiment intentionally stays closest to the native
      // Realtime connection/session/audio path.
      // Docs: https://developers.openai.com/api/docs/guides/realtime
      provider: isRealtimeAutoPipeline(voicePipeline) ? 'openai' : undefined,
    });
    globalMetrics.tagSession(sessionId, {
      realtime_model: realtimeModel,
      realtime_v2: realtimeV2Enabled,
      voice_provider: voiceConfig.provider,
      voice_pipeline: voicePipeline,
      heather_runtime: 'realtime_2',
      heather_escalation_mode: heatherEscalationMode,
      input_noise_reduction: inputNoiseReduction,
      transport: 'twilio',
    });
    logger.info('Resolved voice pipeline for session', {
      sessionId,
      voicePipeline,
      heatherProductionRuntime: 'realtime_2',
      heatherEscalationMode,
      inputNoiseReduction,
      forceDirectRealtimeTransport: isRealtimeAutoPipeline(voicePipeline),
      source: 'heather-2-production',
    });
    logger.info('Resolved realtime voice configuration', {
      sessionId,
      configuredProvider: isRealtimeAutoPipeline(voicePipeline)
        ? 'openai (realtime-auto)'
        : process.env.REALTIME_VOICE_PROVIDER || 'openai',
      resolvedProvider: voiceConfig.provider,
      greetingMode,
      greetingModeSource:
        typeof greetingModeRaw === 'string' &&
        ['static', 'dynamic', 'caller_first'].includes(greetingModeRaw)
          ? 'stream-parameter'
          : 'inferred',
      awaitingCallerFirstTurn,
    });

    // Transcription starts pinned to a default
    // English clinical hint (never per-utterance auto-detect, which drifts into
    // random languages on noisy telephony audio); session enrichment re-pins it
    // to the patient's preferred language via updateSession.
    // WS-G: the ED lane's hint carries no heart failure words and no name
    // (VOICE_ECHO_TRANSCRIPT_GUARD=off restores the old hint for ED).
    const initialTranscriptionHint = buildTranscriptionHint(edLaneHintOption(bootstrapVoiceProtocol));
    const openaiClient: VoiceInputClient = createRealtimeClient(bootstrapPrompt, [], {
      model: realtimeModel,
      modalities: voiceConfig.openai.modalities,
      voice: voiceConfig.openai.voice,
      outputAudioFormat: voiceConfig.openai.outputAudioFormat,
      inputNoiseReduction,
      transcriptionLanguage: initialTranscriptionHint.language,
      transcriptionPrompt: initialTranscriptionHint.prompt,
      ...(isRealtimeAutoPipeline(voicePipeline)
        ? { inputAudioTranscriptionModel: 'gpt-4o-transcribe' as const }
        : {}),
      forceDirectRealtimeTransport: isRealtimeAutoPipeline(voicePipeline),
      turnDetection: buildRealtimeTurnDetectionConfig(
        voicePipeline,
        vadThreshold,
        silenceDurationMs
      ),
    });

    // Initialize ASR adapter
    const asrAdapter = new ASRAdapter({
      endpointingSilenceMs: silenceDurationMs,
    });

    // Initialize Turn Manager
    const turnManager = new TurnManager(sessionId);

    // Initialize TTS Streamer
    const ttsStreamer = new TTSStreamer(sessionId, {
      targetChunkMs: parseInt(process.env.TTS_CHUNK_MS || '200'),
    });

    // Initialize LLM Router with only patientId available synchronously.
    const llmRouter = new LLMStreamRouter(
      sessionId,
      session.patientId ? { patientId: session.patientId } : null,
      bootstrapPrompt,
      {
        asyncToolPersistence: true,
        detailedEscalationResults: heatherEscalationMode === 'assistant_tools',
        useDevPatientClock,
      }
    );
    // Follow-up calls Heather places skip the name + date-of-birth gate; the
    // router keeps its own copy of the flag, which gates leaving the greeting.
    if (isIdentityGateEnabled() && !isIdentityGateEnabledForCall(identityGateDirection)) {
      llmRouter.markIdentityExempt('outbound_follow_up');
    }
    // HF_ED_PORTS A5: the router reads the patient's replies to the 9-1-1 line.
    if (hfEdPorts) llmRouter.setHfEmergencyLimits(true);
    // Live task checklist (FEATURE_CALL_TASK_CHECKLIST): flag-first, listen-only.
    attachCallTaskTracker(llmRouter, { sessionId, channel: 'voice' });
    if (recordingDisclosure) attachRecordingDisclosureTracker(llmRouter, { sessionId, patientId: session.patientId });
    // Live call hints (FEATURE_LIVE_CALL_HINTS): flag-first, listen-only, in memory.
    attachCallHintTracker(llmRouter, { sessionId, channel: 'voice', patientId: session.patientId });
    // What steered Heather (FEATURE_CALL_THINKING): flag-first, listen-only; records the opening prompt.
    attachCallThinkingTracker(llmRouter, { sessionId, channel: 'voice', patientId: session.patientId, openingPrompt: bootstrapPrompt });
    const escalationListener = new EscalationListenerAgent(sessionId, {
      patientId: session.patientId || undefined,
    });
    const backgroundAgent = new BackgroundActionAgent(sessionId, {
      patientId: session.patientId || undefined,
      // Skip the session-end fallback summary when Heather already sent one.
      careTeamSummarySentByTool: () => llmRouter.hasCareTeamSummaryBeenSent(),
    });

    // Create session state
    const sessionState: StreamingSessionState = {
      ...(recordingDisclosure ? { recordingDisclosure } : {}),
      ...(testerCoaching ? { testerCoaching } : {}),
      ...(hfEdPorts ? { hfEdPorts: true } : {}),
      id: sessionId,
      callSid,
      streamSid,
      twilioWs,
      openaiClient,
      asrAdapter,
      turnManager,
      ttsStreamer,
      llmRouter,
      escalationListener,
      backgroundAgent,
      voiceProvider: voiceConfig.provider,
      voicePipeline,
      realtimeModel,
      openaiVoice: voiceConfig.openai.voice,
      openaiOutputAudioFormat: voiceConfig.openai.outputAudioFormat,
      patientId: session.patientId || undefined,
      callVariant: typeof callVariant === 'string' ? callVariant : undefined,
      voiceProtocol: bootstrapVoiceProtocol,
      voiceProtocolSource: bootstrapVoiceProtocolSource,
      isActive: true,
      stopRequested: false,
      openaiReconnectCount: 0,
      latestMediaTimestamp: 0,
      audioPlaybackMs: 0,
      audioSentMs: 0,
      pendingMarkNames: [],
      pendingMarkMetadata: new Map(),
      outboundAudioQueue: [],
      outboundAudioRemainder: {
        buffer: Buffer.alloc(0),
      },
      outboundAudioChunkCount: 0,
      interruptionCount: 0,
      pendingResponseDone: undefined,
      synthResponsesInFlight: new Set<string>(),
      bargeInActive: false,
      postBargeInListeningLockout: false,
      startedAt: new Date(),
      pendingInboundAudio: [],
      realtimeReady: false,
      lastSpeechStoppedAt: undefined,
      lastTranscriptCompleteAt: undefined,
      transcriptCorrelation: new RealtimeTranscriptCorrelation(),
      lastResponseRequestedAt: undefined,
      currentResponseCreatedAt: undefined,
      currentFirstTokenAt: undefined,
      currentResponseReason: undefined,
      startupGreetingResponseId: undefined,
      enrichmentPromise,
      enrichmentApplied: false,
      responseCreatePending: false,
      queuedResponseReason: undefined,
      suppressedResponseIds: new Set(),
      completedToolResponseIds: new Set(),
      toolCallCountByResponseId: new Map(),
      inputSpeechActive: false,
      pendingInterruptedToolResponseId: undefined,
      pendingInterruptedToolCallCount: 0,
      retryCancelledResponseReasonOnEmptyTranscript: undefined,
      pendingCancelledResponseRetryReason: undefined,
      promptPhase: initialPhase,
      heatherEscalationMode,
      inputNoiseReduction,
      phaseConfig: undefined,
      pendingBargeInTimer: undefined,
      speechStartedAt: undefined,
      greetingMode,
      awaitingCallerFirstTurn,
      direction,
      // Identity ("MFA") gate: start unverified so PHI is withheld until name+DOB
      // clear. When the gate is disabled (VOICE_IDENTITY_GATE_DISABLED=true), or
      // on an outbound follow-up call (VOICE_IDENTITY_GATE_OUTBOUND unset), the
      // call starts already-verified and the gate never engages.
      identityVerified: !isIdentityGateEnabledForCall(identityGateDirection),
      identityAttempts: 0,
      realtimeAutoCallGuidance: undefined,
      realtimeAutoSafeSessionInstructions: undefined,
      realtimeAutoSessionModules: undefined,
      useDevPatientClock,
    };

    // Store session
    this.sessions.set(sessionId, sessionState);
    // FEATURE_DISCHARGE_PHOTOS (dark): the live-call watcher. Flag-first; it
    // stays idle until enrichment puts the call on the lane and identity is
    // verified. Off = no watcher, no listener, no timer.
    if (isDischargePhotosEnabled() && isDischargePhotosLiveCallEnabled()) {
      sessionState.dischargePhotoWatch = this.createDischargePhotoWatchForSession(sessionState);
      sessionState.dischargePhotoWatch.start();
    }

    // Keep the Twilio media-stream socket alive with periodic WS pings. Without
    // this the connection can be torn down at the transport layer during quiet
    // gaps or processing stalls — observed live as abnormal close code 1006
    // (wasClean=false) ~12-14s after a turn, which drops the call
    // mid-conversation with no graceful stop. Cleared in cleanupSession.
    this.startTwilioKeepAlive(sessionState);
    // FEATURE_VOICE_STREAM_RESUME bookkeeping: always registered (cheap), so
    // the <Connect action> route can tell a deliberate end from a broken line.
    voiceStreamRegistry.register(sessionState.id);
    sessionState.lastInboundMediaAt = Date.now();
    this.startTwilioMediaWatchdog(sessionState);

    // Hard cap on call length: goodbye one minute before, backstop close just
    // before, Twilio timeLimit at the cap. Cleared in cleanupSession.
    this.startCallLengthCap(sessionState);

    // Setup event handlers
    this.setupOpenAIHandlers(sessionState);
    this.setupASRHandlers(sessionState);
    this.setupTurnManagerHandlers(sessionState);
    this.setupTTSHandlers(sessionState);
    this.setupLLMHandlers(sessionState);
    this.setupEscalationListenerHandlers(sessionState);

    void this.bootstrapRealtimeSession(sessionState, greetingAlreadySpoken);

    return sessionState;
  }

  private async bootstrapRealtimeSession(
    sessionState: StreamingSessionState,
    greetingAlreadySpoken: boolean
  ): Promise<void> {
    const { openaiClient, id: sessionId } = sessionState;

    try {
      logger.info('🔌 Attempting to connect to OpenAI Realtime API', {
        sessionId,
        hasApiKey: !!process.env.OPENAI_API_KEY,
        promptStrategy: 'bootstrap-then-enrich',
      });

      await openaiClient.connect();

      sessionState.realtimeReady = true;
      logger.info('✅ OpenAI Realtime API connected for session', { sessionId });
      this.flushBufferedInboundAudio(sessionState);

      // Flush deferred greeting text injection now that OpenAI WS is open
      if (sessionState.pendingGreetingTextInjection) {
        openaiClient.sendAssistantTextMessage(sessionState.pendingGreetingTextInjection);
        sessionState.pendingGreetingTextInjection = undefined;
      }

      if (!greetingAlreadySpoken && !sessionState.awaitingCallerFirstTurn) {
        this.requestResponse(sessionState, 'initial_greeting');
      } else if (sessionState.awaitingCallerFirstTurn) {
        if (isRealtimeAutoPipeline(sessionState.voicePipeline)) {
          logger.info('Realtime-auto caller-first greeting is model-owned; not arming fallback', {
            sessionId,
            pipeline: sessionState.voicePipeline,
          });
          return;
        }
        // Caller-first mode: stay quiet until the patient speaks, but arm a
        // no-input safety net so we don't sit in mutual dead air if they wait
        // for us (typical on outbound calls) or their greeting never transcribes.
        this.armCallerFirstFallbackTimer(sessionState);
      }

      // On inbound calls Heather owns the opening turn (dynamic greeting). Applying
      // the clinical/memory enrichment eagerly here races the greeting: when the
      // caller is a known patient the memory agenda ("check each active concern")
      // can land before the greeting generates, so Heather's first words become a
      // symptom question with no greeting / "how are you" (P0 inbound context gap).
      // Defer enrichment to the existing "apply before first user response" path
      // (see conversation.item.input_audio_transcription.completed handler) so the
      // greeting turn always fires under the lean bootstrap prompt first.
      const deferEnrichmentBehindInboundGreeting =
        sessionState.direction === 'inbound' &&
        !greetingAlreadySpoken &&
        !sessionState.awaitingCallerFirstTurn;

      if (
        sessionState.enrichmentPromise &&
        !sessionState.enrichmentApplied &&
        !deferEnrichmentBehindInboundGreeting
      ) {
        void sessionState.enrichmentPromise
          .then(async (enrichment) => {
            if (
              !sessionState.isActive ||
              sessionState.stopRequested ||
              sessionState.enrichmentApplied
            ) {
              return;
            }

            await this.applySessionEnrichment(sessionState, enrichment);
          })
          .catch((error) => {
            logger.error('Failed to build background session enrichment', error, {
              sessionId,
            });
          });
      } else if (deferEnrichmentBehindInboundGreeting) {
        logger.info('Deferring clinical enrichment behind inbound greeting turn', {
          sessionId,
          greetingMode: sessionState.greetingMode,
        });
      }

      // --- LATENCY OPTIMIZATION: Deferred transcript creation (fire-and-forget) ---
      // Transcript isn't needed until the first user turn completes, so don't block
      // the greeting. Created for EVERY session — with patientId null when the
      // caller is not yet resolved (2.4) — so no call goes unrecorded.
      void this.ensureTranscript(sessionState, sessionState.patientId);
    } catch (error) {
      logger.error('❌ Failed to connect to OpenAI Realtime API', error, {
        sessionId,
        errorMessage: (error as Error).message,
        errorStack: (error as Error).stack,
      });

      // Update session to fallback mode
      await streamingSessionRepository.update(sessionId, {
        status: 'fallback_mode',
        errorCount: 1,
        endReason: 'provider_failure',
        endDetail: error instanceof Error ? error.message : 'Realtime bootstrap failed',
      });

      sessionState.endReason = 'provider_failure';
      sessionState.endDetail =
        error instanceof Error ? error.message : 'Realtime bootstrap failed';

      this.closeTwilioStreamOnPurpose(sessionState, 1011, 'Realtime bootstrap failed');
      void this.cleanupSession(sessionState);
    }
  }

  private async buildSessionEnrichment(
    sessionId: string,
    patientId: string | null,
    callGuidance: string,
    greetingAlreadySpoken: boolean,
    awaitingCallerFirstTurn: boolean,
    callerPhone?: string,
    direction?: 'inbound' | 'outbound',
    heatherEscalationMode: VoiceEscalationMode = 'triage_tool',
    callVariant?: string,
    useDevPatientClock = false
  ): Promise<SessionEnrichmentData> {
    const enrichmentStart = Date.now();
    let patientLookupMs = 0;
    let resolvedPatientId = patientId ?? null;
    const initialLookupStart = Date.now();
    let patientDetails = resolvedPatientId
      ? await patientRepository.findById(resolvedPatientId)
      : undefined;
    patientLookupMs += Date.now() - initialLookupStart;

    // Block 18 (2026-08-18): an inbound caller is resolved by exact E.164-
    // normalized match against ACTIVE patients — one of single | none |
    // multiple — instead of a bare first-row phone lookup. The outcome shapes
    // the session below (callback session vs polite fallback).
    let inboundResolution: 'single' | 'none' | 'multiple' | undefined;
    if (!patientDetails && callerPhone) {
      const phoneLookupStart = Date.now();
      const resolution = await resolveInboundCaller(callerPhone);
      inboundResolution = resolution.outcome;
      patientDetails = resolution.patient ?? undefined;
      patientLookupMs += Date.now() - phoneLookupStart;
      resolvedPatientId = patientDetails?.id ?? null;

      if (resolvedPatientId) {
        try {
          await streamingSessionRepository.update(sessionId, { patientId: resolvedPatientId });
        } catch (error) {
          logger.warn('Failed to attach patient to streaming session during enrichment', {
            sessionId,
            patientId: resolvedPatientId,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
    }

    let fullPatientContext: PatientContext | undefined;
    let patientContextForRouter: SessionEnrichmentData['patientContextForRouter'];
    let isReturningCheckIn = false;
    // Patient's clock (2026-08-20): resolved once and shared by the current-
    // time block, the last-call timestamps, and the med-walk day.
    let patientTimeZone = DEFAULT_PATIENT_TIMEZONE;

    if (patientDetails) {
      // Same resolver the bootstrap prompt used, so the two paths cannot disagree
      // about whether this is a first call — they did under the old row-count
      // check, which is how a returning patient still heard the full intro.
      isReturningCheckIn = await this.resolveReturningCheckIn(patientDetails.id);
      patientContextForRouter = {
        patientId: patientDetails.id,
        language: patientDetails.language ?? undefined,
        caseContext: patientDetails.caseContext ?? undefined,
        firstName: patientDetails.firstName ?? undefined,
        lastName: patientDetails.lastName ?? undefined,
      };

      // Bounded last-call continuity note, folded into the lean prompt so Heather has
      // it from her first words. One indexed read; flag-gated and off by default.
      let lastCallSummary: string | undefined;
      let lastCallSummaryStructured: StructuredCallSummary | null = null;
      /** Short re-entry vs full introduction, chosen by the gap since the last call. */
      let openingInstruction: string | undefined;
      patientTimeZone = await this.resolvePatientTimeZone(patientDetails.id);
      // 3.1 (2026-08-20): the med walk needs medicationsDetailed on the FAST
      // path too — it only loaded in deferred enrichment before, so the block
      // was absent until the mid-call rebuild (if it happened at all). One
      // indexed query, started here so it runs alongside the summary reads.
      const fastMedicationsDetailedPromise = fetchPatientMedicationsDetailed(
        patientDetails.id
      ).catch((error) => {
        logger.warn('Failed to load detailed medications on the fast path', {
          patientId: patientDetails.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
      if (isLastCallSummaryEnabled()) {
        try {
          // Every note from today plus the day being rolled forward, not just the
          // single latest — a callback the patient asked for a few minutes ago is
          // the same day's conversation and must not restart it. The protocol read
          // rides along so "Day 2 · Call 2" matches the schedule's numbering; both
          // go out together to keep this one round-trip on the model's wait path.
          const [summaryRows, activeProtocols, patientEscalations] = await Promise.all([
            patientCallSummaryRepository.listByPatientId(patientDetails.id, 12),
            patientProtocolRepository
              .findActiveByPatientId(patientDetails.id)
              .catch(() => [] as Array<{ startDate?: Date | string | null }>),
            // Alerts raised on those calls. Without these a concern could be
            // raised, paged, and then absent from the very next conversation.
            escalationRepository
              .findByPatientId(patientDetails.id)
              .catch(() => [] as Array<{ transcriptId?: string | null }>),
          ]);
          // Day numbers count from the CARE protocol, never the ad-hoc one:
          // ad-hoc starts whenever the first one-off call was booked, so
          // counting from it puts today's call on some unrelated day. These rows
          // carry no template, so the care protocol is identified as the
          // earliest-starting one — ad-hoc is always created after enrolment.
          const careProtocol = [...(activeProtocols ?? [])].sort(
            (a, b) =>
              new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
          )[0];
          const memory = buildCallAttemptMemory({
            rows: summaryRows,
            protocolStartDate: careProtocol?.startDate ?? null,
            timeZone: patientTimeZone,
            escalations: patientEscalations as Array<{
              transcriptId?: string | null;
              level?: string | null;
              promptType?: string | null;
              reason?: string | null;
            }>,
          });
          lastCallSummary = memory?.text ?? undefined;
          lastCallSummaryStructured = memory?.structured ?? null;
          openingInstruction = buildOpeningInstruction(memory) ?? undefined;
        } catch (error) {
          logger.warn('Failed to load last-call summary for realtime voice', {
            patientId: patientDetails.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      fullPatientContext = buildRealtimeVoicePatientContext(patientDetails, {
        lastCallSummary,
        lastCallSummaryStructured,
        openingInstruction,
        medicationsDetailed: await fastMedicationsDetailedPromise,
      });

      logger.info('Built fast patient context for realtime voice', {
        patientId: patientDetails.id,
        medicationCount: fullPatientContext.medications?.length || 0,
        historyLength: fullPatientContext.history?.length || 0,
      });
    }

    // Block 18: for an unresolved inbound caller the fallback names the org's
    // escalation destination + office number (no PHI — nothing patient-specific).
    const inboundFallback =
      direction === 'inbound' && !patientDetails
        ? await buildInboundFallbackDetails()
        : undefined;
    // ED pilot: resolve the protocol from the patient's conditionRoute and, when
    // this is an ED call, load the discharge facts + diagnosis module inputs.
    // resolveVoiceProtocol returns 'hf' for everyone until
    // ED_DISCHARGE_PROTOCOL_ENABLED is on, so this is inert by default.
    // Resolved BEFORE the call-state block (P0-3): its caller-first opening
    // follows the lane. The deferred path reuses this promptWithCallState.
    const voiceProtocol = resolveVoiceProtocol(patientDetails?.conditionRoute);
    const promptWithCallState = buildPromptWithCallState({
      greetingAlreadySpoken,
      awaitingCallerFirstTurn,
      direction,
      patientDetails,
      isReturningCheckIn,
      inboundResolution,
      inboundFallback,
      protocol: voiceProtocol,
    });

    const edDischarge = await this.withSinceLastCall(
      voiceProtocol === 'ed_discharge' && patientDetails?.id
        ? await buildEdDischargeContextForPatient(patientDetails.id)
        : undefined,
      isReturningCheckIn ? patientDetails?.id : undefined
    );

    // Block 11: was this call placed to a primary-contact caregiver? The session
    // row (set by the dial chokepoint) is the source of truth.
    const caregiverPrimary = await resolveCaregiverPrimaryForSession(sessionId, patientDetails);

    // Block 12: Call 0 renders its script from the patient's current contact
    // prefs (skips anything already recorded). It rides the safe session
    // context so the live rebuild keeps it after the caller speaks.
    const callZeroScript = isCallZeroVariant(callVariant)
      ? buildCallZeroScript('en', {
          existingPrefs: readContactTimingPrefs(patientDetails?.caseContext ?? null),
        })
      : undefined;
    // Block 15: name the real escalation destination for this patient.
    const escalationDestinationLabel = patientDetails?.id
      ? await loadEscalationDestinationLabelForPatient(patientDetails.id)
      : undefined;
    // P0-3 (ed-live-prompt-no-hf.test.ts covers this AND the deferred path —
    // they have drifted before): on the ED lane the block drops its CTP lines
    // (Kay / Jeanette) and, because an ED label names the emergency department,
    // waits behind the identity gate in the session modules below.
    const edLane = voiceProtocol === 'ed_discharge';
    const destinationBlock = escalationDestinationLabel
      ? edLane
        ? buildEscalationDestinationBlock('en', escalationDestinationLabel, {
            protocol: 'ed_discharge',
            ...(isEdWhereToGoEnabled() ? { whereToGo: true } : {}),
          })
        : buildEscalationDestinationBlock('en', escalationDestinationLabel)
      : undefined;
    const safeSessionInstructionsWithCallZero =
      [promptWithCallState, callZeroScript, edLane ? undefined : destinationBlock]
        .filter(Boolean)
        .join('\n\n') || undefined;

    // Oct 15, 2026: the at-home ED composite renders the touchpoint goals; HF
    // guidance on an ED call is dropped whole (ed-call-goals.ts). Logged once
    // here, marker name only, never the text.
    if (voiceProtocol === 'ed_discharge') {
      const edGoals = edCallGoalsFromGuidance(callGuidance);
      if (edGoals.droppedFor) {
        logger.warn('voice.ed.call_guidance_dropped', { sessionId, marker: edGoals.droppedFor });
      }
    }

    // Close the loop (FEATURE_CARE_LOOPS, dark): null unless the patient is on
    // the care-loops lane; flag-first, so a flag-off call does no lookup.
    const careLoopContext = await loadCareLoopConversationContext(resolvedPatientId, {
      channel: 'voice',
      language: patientDetails?.language,
      timeZone: patientTimeZone,
    });
    // FEATURE_DISCHARGE_PHOTOS (dark): flag-first, so a flag-off call awaits
    // nothing and every key below stays undefined. A call that can never carry
    // the lane (in-ED, wound care, caregiver, studio) does no lookup either.
    const photoContext =
      isDischargePhotosEnabled() &&
      isDischargePhotoVoiceCall({
        protocol: voiceProtocol,
        callVariant,
        woundCall: isWoundCareVoiceCall(callVariant, edDischarge?.woundCare),
        caregiverPrimary: Boolean(caregiverPrimary),
        clinicalStudio: isClinicalStudioPatient(patientDetails),
      })
        ? await loadDischargePhotoConversationContext(resolvedPatientId, {
            channel: 'voice',
            language: patientDetails?.language,
            timeZone: patientTimeZone,
          })
        : null;
    const dischargePhotosLane = photoContext !== null;
    const symptomCheckPlan = await resolveCallSymptomCheck({
      patient: patientDetails,
      voiceProtocol,
      callVariant,
      studio: isClinicalStudioPatient(patientDetails),
      edDischarge,
      whereToGo: edWhereToGoForSession(voiceProtocol, callVariant, edDischarge),
    });
    const phaseConfig = buildRealtimeAutoVoiceConfigSet({
      language: 'en',
      patientContext: fullPatientContext,
      callGuidance,
      safeSessionInstructions: promptWithCallState,
      patientCaseContext: patientDetails?.caseContext ?? null,
      skipIdentityGate: isClinicalStudioPatient(patientDetails),
      escalationDestinationLabel,
      caregiverPrimary,
      escalationMode: heatherEscalationMode,
      waitForCallerFirst: awaitingCallerFirstTurn,
      toolSet: 'heather_2',
      toolDescriptionProfile: 'heather_2',
      callVariant,
      isReturningCheckIn,
      protocol: voiceProtocol,
      edDischargeContext: edDischarge?.context,
      edDiagnosis: edDischarge?.diagnosis,
      edGenericModule: edDischarge?.genericModule,
      edKnowledge: edDischarge?.edKnowledge,
      edTeachBackV2: edDischarge?.teachBackV2,
      edTeachBackV3: edDischarge?.teachBackV3,
      edWhereToGo: edDischarge?.whereToGo,
      edTransitionsLane: edDischarge?.onTransitionsLane,
      purpose: edDischarge?.touchpointPurpose,
      patientAgeYears: edDischarge?.patientAgeYears,
      teachBackHistory: edDischarge?.teachBackHistory,
      careLoopsLane: Boolean(careLoopContext),
      woundCare: edDischarge?.woundCare,
      ...(dischargePhotosLane ? { dischargePhotosLane: true } : {}),
      ...(symptomCheckPlan
        ? {
            symptomCheckTools: checkSymptomRealtimeTools(symptomCheckPlan),
            symptomCheckAssessAnswers: symptomCheckAssessAnswers(symptomCheckPlan),
          }
        : {}),
    });

    // Doc 11 PR-3: render the variant module + per-class med probing once and
    // keep them on the session so per-turn instruction rebuilds retain them.
    // The outreach-timing reference rides along unconditionally (it is not part
    // of the variant experiment) so Heather can offer a concrete window whenever
    // a callback or a scheduled text comes up.
    // resolve_escalation needs ids, and nothing else in the prompt carries them.
    const openEscalationsBlock = resolvedPatientId
      ? await buildOpenEscalationsBlock(resolvedPatientId, 'en')
      : undefined;

    // Split by whether the block contains PATIENT DATA, not by convenience.
    //
    // Everything used to go in one bucket that applyLiveSessionConfig withholds
    // until identityVerified. The identity gate exists to keep PHI from the model
    // before the caller is confirmed — but a call-variant module is protocol
    // structure ("confirm zone knowledge using the overnight weight-gain
    // scenario") and the timing benchmark is a population average, neither of
    // which is PHI. Withholding them meant that on 2026-07-31 the Day 0 and Day 3
    // checkpoints ran a generic check-in: Heather never called
    // verify_patient_identity, so identityVerified stayed false and their modules
    // were never in the prompt at all.
    // Nov 4, 2026: an ED simulated-time test call runs on the simulated clock.
    // HF_ED_PORTS (Dec 15, 2026): so does an HF call in a listed organization (the
    // /try and Clinical Studio test patients), which also carries the earlier-call
    // notes below. Every other HF call is unchanged.
    const hfEdPorts =
      !edLane && resolvedPatientId
        ? await isHfEdPortsForCall({ patientId: resolvedPatientId, organizationId: patientDetails?.organizationId })
        : false;
    const edClockNow = edLane || hfEdPorts ? await this.edCallNow(resolvedPatientId) : new Date();
    const realtimeAutoPublicModules =
      [
        // The call's actual clock, present from the first turn (2026-08-20).
        buildCurrentClockPromptBlock(edClockNow, patientTimeZone),
        // P0-3: pre-identity on ED, so the ED wording names no discharge.
        edLane
          ? buildOutreachTimingPromptBlock(edClockNow, 'en', { protocol: 'ed_discharge' })
          : buildOutreachTimingPromptBlock(hfEdPorts ? edClockNow : new Date(), 'en'),
        // P0-3: the variant modules are HF content (the 'teach_back' key is
        // shared with the ED in-ED session), so never on the ED lane — mirrors
        // voice-phase-config's variantBlocks. Covered with the deferred path by
        // ed-live-prompt-no-hf.test.ts.
        ...(isCallVariantModulesEnabled() && !edLane
          ? [buildCallVariantBlock({ variant: callVariant, language: 'en' })]
          : []),
      ]
        .filter(Boolean)
        .join('\n\n') || undefined;

    // These name the patient's own medications, flagged concerns, and — with
    // FEATURE_APPOINTMENTS_CONTEXT on — the providers and locations of their
    // upcoming appointments, so they stay behind the identity gate.
    // 3.2: patient-local early-window day, with protocol-day fallback.
    const medWalkProtocolDay = edLane
      ? undefined // the med walk never renders on ED (below)
      : resolvedPatientId
      ? await this.resolveMedWalkProtocolDay(
          resolvedPatientId,
          fullPatientContext?.dischargeDate,
          patientTimeZone,
          hfEdPorts ? edClockNow : undefined
        )
      : daysSinceDischarge(fullPatientContext?.dischargeDate);
    // Next scheduled call, so Heather can tell the patient when it is and offer
    // to move it to a time that suits them (identity-gated: it is their schedule).
    const nextCallBlock = resolvedPatientId
      ? await this.buildNextScheduledCallBlock(resolvedPatientId, patientTimeZone, edClockNow)
      : null;
    // Upcoming-appointments block (loop nudge / coordinator availability probe).
    // Built here on the async path because buildRealtimeVoicePatientContext is a
    // sync builder from the patient row and cannot do the calendar read — without
    // this the block never reached a voice call (upcomingAppointmentsBlock was
    // always undefined here). Flag-gated inside formatUpcomingAppointmentsBlock.
    // P0-4 step 4: lane options (HF unchanged; ED a plain list, no probe; the
    // in-ED teach-back none). ed-live-prompt-no-hf.test.ts covers both paths.
    const appointmentsBlockOptions = voiceAppointmentsBlockOptions({
      protocol: voiceProtocol,
      edTeachBackSession: edLane && callVariant === 'teach_back',
    });
    const upcomingAppointmentsBlock =
      resolvedPatientId && appointmentsBlockOptions
        ? formatUpcomingAppointmentsBlock(
            await loadUpcomingAppointments(resolvedPatientId).catch(() => []),
            'en',
            appointmentsBlockOptions
          )
        : undefined;
    // Nov 4, 2026: what was said on earlier calls, for ED. The HF phone prompt
    // never printed the history it was folded into (buildCompactPatientSummary);
    // HF_ED_PORTS (Dec 15, 2026) carries it here, with the opening line, for the
    // listed organizations.
    const edRecentContactBlock =
      (edLane || hfEdPorts) && resolvedPatientId
        ? await this.buildEdRecentContactBlock(resolvedPatientId, patientTimeZone, { withOpening: hfEdPorts })
        : undefined;
    // Nov 4, 2026: the visit (= enrollment) date and which day after it today is.
    const edVisitBlock =
      edLane && resolvedPatientId
        ? await this.buildEdVisitBlock(resolvedPatientId, patientDetails?.dischargeDate, patientTimeZone, edClockNow, callVariant === 'teach_back')
        : undefined;
    const realtimeAutoSessionModules =
      [
        edVisitBlock,
        edRecentContactBlock,
        openEscalationsBlock,
        // P0-3: the ED destination block rides here, behind the identity gate.
        edLane ? destinationBlock : undefined,
        upcomingAppointmentsBlock,
        // Close the loop (FEATURE_CARE_LOOPS, dark): what is done and what we
        // still need, for care-loops lane patients only. Identity-gated here
        // (it names the patient's own plan), never in the opening prompt.
        careLoopContext?.promptBlock,
        // 3.1 (2026-08-20): the med walk renders on every HF phone call — no
        // flag. Only buildCallVariantBlock stays behind the variant flag.
        // P0-3: never on ED — the ED phase config carries its own medication
        // rules (ed-live-prompt-no-hf.test.ts covers both paths).
        edLane
          ? undefined
          : buildPerClassMedProbingBlock(
              fullPatientContext?.medicationsDetailed,
              'en',
              medWalkProtocolDay
            ),
        nextCallBlock,
      ]
        .filter(Boolean)
        .join('\n\n') || undefined;

    // Pin the transcription language to the patient's preferred language (and
    // bias toward clinical vocabulary) so input transcripts stop drifting into
    // auto-detected wrong languages on noisy telephony audio. For unknown
    // callers this still pins English + the clinical domain, which matches the
    // call's actual language until identity is established.
    const transcriptionHint = buildTranscriptionHint({
      language: patientDetails?.language,
      firstName: patientDetails?.firstName,
      lastName: patientDetails?.lastName,
      medications: fullPatientContext?.medications,
      ...edLaneHintOption(voiceProtocol),
    });

    const deferredContextPromise =
      resolvedPatientId && patientDetails
        ? this.buildDeferredSessionEnrichment({
            sessionId,
            patientId: resolvedPatientId,
            patientDetails,
            patientContextForRouter: patientContextForRouter!,
            callGuidance,
            promptWithCallState,
            awaitingCallerFirstTurn,
            heatherEscalationMode,
            callVariant,
            isReturningCheckIn,
            useDevPatientClock,
            ...(dischargePhotosLane ? { dischargePhotosLaneOn: true } : {}),
          })
        : undefined;

    const enrichment = {
      patientId: resolvedPatientId ?? undefined,
      patientContextForPrompt: fullPatientContext,
      patientContextForRouter,
      phaseConfig,
      voiceProtocol,
      voiceProtocolSource: (patientDetails ? 'record' : 'default') as VoiceProtocolSource,
      edTeachBackSession: voiceProtocol === 'ed_discharge' && callVariant === 'teach_back',
      edWhereToGo: edWhereToGoForSession(voiceProtocol, callVariant, edDischarge),
      ...(edDischarge?.context.paperFacts ? { edPaperFacts: edDischarge.context.paperFacts.facts } : {}),
      clinicalStudioSession: isClinicalStudioPatient(patientDetails),
      heatherEscalationMode,
      realtimeAutoCallGuidance: callGuidance || undefined,
      realtimeAutoSafeSessionInstructions: safeSessionInstructionsWithCallZero,
      caregiverPrimary,
      patientFirstName: patientDetails?.firstName ?? null,
      realtimeAutoSessionModules,
      realtimeAutoPublicModules,
      ...(hfEdPorts ? { hfPromptNow: edClockNow } : {}),
      escalationDestinationLabel,
      transcriptionHint,
      loadAssessmentWeightContext: false,
      deferredContextPromise,
      isReturningCheckIn,
      dischargePhotosLane: dischargePhotosLane ? true : undefined,
      dischargePhotoBlock: dischargePhotosLane && photoContext?.promptBlock ? photoContext.promptBlock : undefined,
      ...symptomCheckEnrichment(symptomCheckPlan, phaseConfig, escalationDestinationLabel),
    };
    const initialPhase = this.getInitialPhase(greetingAlreadySpoken);

    logger.info('Built session enrichment', {
      sessionId,
      patientId: resolvedPatientId ?? undefined,
      totalMs: Date.now() - enrichmentStart,
      patientLookupMs,
      configMetrics: this.getPhaseConfigMetrics(phaseConfig),
      hasPatientContext: !!fullPatientContext,
      hasCallGuidance: !!callGuidance,
      initialPhase,
      heatherProductionRuntime: 'realtime_2',
      heatherEscalationMode,
    });

    return enrichment;
  }

  private async buildDeferredSessionEnrichment(options: {
    sessionId: string;
    patientId: string;
    patientDetails: Patient;
    patientContextForRouter: NonNullable<SessionEnrichmentData['patientContextForRouter']>;
    callGuidance: string;
    promptWithCallState?: string;
    awaitingCallerFirstTurn: boolean;
    heatherEscalationMode: VoiceEscalationMode;
    callVariant?: string;
    isReturningCheckIn: boolean;
    useDevPatientClock: boolean;
    /** FEATURE_DISCHARGE_PHOTOS: the fast path already turned the lane on (sticky). */
    dischargePhotosLaneOn?: boolean;
  }): Promise<SessionEnrichmentData | undefined> {
    const enrichmentStart = Date.now();
    const [memoryPromptState, hfProfile, medicationsDetailed] = await Promise.all([
      buildPatientMemoryAgenda(options.patientId, {
        useDevPatientClock: options.useDevPatientClock,
      }).catch((error) => {
        logger.error(
          'Failed to load Memory V2 agenda during deferred session enrichment; continuing without it',
          error,
          {
            sessionId: options.sessionId,
            patientId: options.patientId,
          }
        );
        return {
          now: new Date().toISOString(),
          criticalContext: '',
          availableTopics: [],
          loops: [],
          concerns: [],
        };
      }),
      fetchHfProfile(options.patientId).catch((error) => {
        logger.error(
          'Failed to load HF profile during deferred session enrichment; continuing without it',
          error,
          {
            sessionId: options.sessionId,
            patientId: options.patientId,
          }
        );
        return null;
      }),
      fetchPatientMedicationsDetailed(options.patientId).catch((error) => {
        logger.error(
          'Failed to load detailed patient medications during deferred session enrichment; continuing without them',
          error,
          {
            sessionId: options.sessionId,
            patientId: options.patientId,
          }
        );
        return [];
      }),
    ]);
    const medsTableMeds = formatDetailedMedications(medicationsDetailed);

    const hfContext = hfProfile
      ? extractHfProfileContext(hfProfile, { caseContext: options.patientDetails?.caseContext ?? null })
      : null;
    const fullPatientContext = buildRealtimeVoicePatientContext(options.patientDetails, {
      memoryContext: memoryPromptState.criticalContext,
      hfContext,
      medicationsTableMeds: medsTableMeds,
      medicationsDetailed,
    });

    // ED pilot — same resolution as the fast path above, so a call enriched on
    // the deferred path renders the identical ED protocol.
    const voiceProtocol = resolveVoiceProtocol(options.patientDetails?.conditionRoute);
    const edDischarge = await this.withSinceLastCall(
      voiceProtocol === 'ed_discharge'
        ? await buildEdDischargeContextForPatient(options.patientId)
        : undefined,
      options.isReturningCheckIn ? options.patientId : undefined
    );

    const caregiverPrimary = await resolveCaregiverPrimaryForSession(
      options.sessionId,
      options.patientDetails
    );

    const deferredCallZeroScript = isCallZeroVariant(options.callVariant)
      ? buildCallZeroScript('en', {
          existingPrefs: readContactTimingPrefs(options.patientDetails?.caseContext ?? null),
        })
      : undefined;
    const deferredDestinationLabel = await loadEscalationDestinationLabelForPatient(options.patientId);
    // P0-3: same lane rule as the fast path (ed-live-prompt-no-hf.test.ts
    // renders both): ED drops the CTP lines and gates the block on identity.
    const edLane = voiceProtocol === 'ed_discharge';
    const deferredDestinationBlock = edLane
      ? buildEscalationDestinationBlock('en', deferredDestinationLabel, {
          protocol: 'ed_discharge',
          ...(isEdWhereToGoEnabled() ? { whereToGo: true } : {}),
        })
      : buildEscalationDestinationBlock('en', deferredDestinationLabel);
    const deferredSafeWithCallZero =
      [options.promptWithCallState, deferredCallZeroScript, edLane ? undefined : deferredDestinationBlock]
        .filter(Boolean)
        .join('\n\n') || undefined;

    const careLoopContext = await loadCareLoopConversationContext(options.patientId, {
      channel: 'voice',
      language: options.patientDetails?.language,
    });
    // Resolved before the config call (it used to come after): only the
    // timing moves, the value is the same.
    const deferredPatientTimeZone = await this.resolvePatientTimeZone(options.patientId);
    // FEATURE_DISCHARGE_PHOTOS (dark): same rule as the fast path.
    const deferredPhotoContext =
      isDischargePhotosEnabled() &&
      isDischargePhotoVoiceCall({
        protocol: voiceProtocol,
        callVariant: options.callVariant,
        woundCall: isWoundCareVoiceCall(options.callVariant, edDischarge?.woundCare),
        caregiverPrimary: Boolean(caregiverPrimary),
        clinicalStudio: isClinicalStudioPatient(options.patientDetails),
      })
        ? await loadDischargePhotoConversationContext(options.patientId, {
            channel: 'voice',
            language: options.patientDetails?.language,
            timeZone: deferredPatientTimeZone,
          })
        : null;
    // Sticky (plan 3.8 step 1): a failed deferred read never drops the photo
    // tools from a session whose lane is already on.
    const deferredDischargePhotosLane =
      deferredPhotoContext !== null ||
      options.dischargePhotosLaneOn === true ||
      this.sessions.get(options.sessionId)?.dischargePhotosLane === true;
    const deferredSymptomCheckPlan = await resolveCallSymptomCheck({
      patient: options.patientDetails,
      voiceProtocol,
      callVariant: options.callVariant,
      studio: isClinicalStudioPatient(options.patientDetails),
      edDischarge,
      whereToGo: edWhereToGoForSession(voiceProtocol, options.callVariant, edDischarge),
    });
    const phaseConfig = buildRealtimeAutoVoiceConfigSet({
      language: 'en',
      patientContext: fullPatientContext,
      callGuidance: options.callGuidance,
      safeSessionInstructions: options.promptWithCallState,
      patientCaseContext: options.patientDetails?.caseContext ?? null,
      skipIdentityGate: isClinicalStudioPatient(options.patientDetails),
      escalationDestinationLabel: deferredDestinationLabel,
      caregiverPrimary,
      escalationMode: options.heatherEscalationMode,
      waitForCallerFirst: options.awaitingCallerFirstTurn,
      toolSet: 'heather_2',
      toolDescriptionProfile: 'heather_2',
      callVariant: options.callVariant,
      isReturningCheckIn: options.isReturningCheckIn,
      protocol: voiceProtocol,
      edDischargeContext: edDischarge?.context,
      edDiagnosis: edDischarge?.diagnosis,
      edGenericModule: edDischarge?.genericModule,
      edKnowledge: edDischarge?.edKnowledge,
      edTeachBackV2: edDischarge?.teachBackV2,
      edTeachBackV3: edDischarge?.teachBackV3,
      edWhereToGo: edDischarge?.whereToGo,
      edTransitionsLane: edDischarge?.onTransitionsLane,
      purpose: edDischarge?.touchpointPurpose,
      patientAgeYears: edDischarge?.patientAgeYears,
      teachBackHistory: edDischarge?.teachBackHistory,
      careLoopsLane: Boolean(careLoopContext),
      woundCare: edDischarge?.woundCare,
      ...(deferredDischargePhotosLane ? { dischargePhotosLane: true } : {}),
      ...(deferredSymptomCheckPlan
        ? {
            symptomCheckTools: checkSymptomRealtimeTools(deferredSymptomCheckPlan),
            symptomCheckAssessAnswers: symptomCheckAssessAnswers(deferredSymptomCheckPlan),
          }
        : {}),
    });

    // Mirrors the fast-path composition above: timing reference always, variant
    // modules only behind their flag.
    // Same PHI split as the fast path above.
    // HF_ED_PORTS (Dec 15, 2026): same rule as the fast path.
    const deferredHfEdPorts = edLane
      ? false
      : await isHfEdPortsForCall({
          patientId: options.patientId,
          organizationId: options.patientDetails?.organizationId,
        });
    const deferredEdClockNow = edLane || deferredHfEdPorts
      ? await this.edCallNow(options.patientId)
      : new Date();
    const realtimeAutoPublicModules =
      [
        buildCurrentClockPromptBlock(deferredEdClockNow, deferredPatientTimeZone),
        // P0-3: same ED wording as the fast path.
        edLane
          ? buildOutreachTimingPromptBlock(deferredEdClockNow, 'en', { protocol: 'ed_discharge' })
          : buildOutreachTimingPromptBlock(deferredHfEdPorts ? deferredEdClockNow : new Date(), 'en'),
        // P0-3: HF variant modules never on ED (same as the fast path).
        ...(isCallVariantModulesEnabled() && !edLane
          ? [buildCallVariantBlock({ variant: options.callVariant, language: 'en' })]
          : []),
      ]
        .filter(Boolean)
        .join('\n\n') || undefined;

    // 3.1 (2026-08-20): compose ALL session modules here, matching the fast
    // path — the deferred rebuild used to overwrite realtimeAutoSessionModules
    // with the med block alone, dropping open escalations and upcoming
    // appointments from the live prompt.
    const deferredOpenEscalationsBlock = await buildOpenEscalationsBlock(
      options.patientId,
      'en'
    ).catch(() => undefined);
    const deferredMedWalkProtocolDay = edLane
      ? undefined // the med walk never renders on ED (below)
      : await this.resolveMedWalkProtocolDay(
          options.patientId,
          fullPatientContext.dischargeDate,
          deferredPatientTimeZone,
          deferredHfEdPorts ? deferredEdClockNow : undefined
        );
    const deferredNextCallBlock = await this.buildNextScheduledCallBlock(
      options.patientId,
      deferredPatientTimeZone,
      deferredEdClockNow
    );
    // Same appointment block as the fast path above — built here so the deferred
    // rebuild does not drop it (fullPatientContext.upcomingAppointmentsBlock is
    // never set by the sync context builder).
    // P0-4 step 4: same lane options as the fast path.
    const deferredAppointmentsBlockOptions = voiceAppointmentsBlockOptions({
      protocol: voiceProtocol,
      edTeachBackSession: edLane && options.callVariant === 'teach_back',
    });
    const deferredUpcomingAppointmentsBlock =
      options.patientId && deferredAppointmentsBlockOptions
        ? formatUpcomingAppointmentsBlock(
            await loadUpcomingAppointments(options.patientId).catch(() => []),
            'en',
            deferredAppointmentsBlockOptions
          )
        : undefined;
    // Nov 4, 2026: same recent-contact block as the fast path, so the rebuild keeps it.
    const deferredEdRecentContactBlock = edLane || deferredHfEdPorts
      ? await this.buildEdRecentContactBlock(options.patientId, deferredPatientTimeZone, {
          withOpening: deferredHfEdPorts,
        })
      : undefined;
    const deferredEdVisitBlock = edLane
      ? await this.buildEdVisitBlock(
          options.patientId,
          options.patientDetails?.dischargeDate,
          deferredPatientTimeZone,
          deferredEdClockNow,
          options.callVariant === 'teach_back'
        )
      : undefined;
    const realtimeAutoSessionModules =
      [
        deferredEdVisitBlock,
        deferredEdRecentContactBlock,
        deferredOpenEscalationsBlock,
        // P0-3: the ED destination block rides here, behind the identity gate.
        edLane ? deferredDestinationBlock : undefined,
        deferredUpcomingAppointmentsBlock,
        // Close the loop (dark): same block as the fast path.
        careLoopContext?.promptBlock,
        // P0-3: no HF med walk on ED (same as the fast path).
        edLane
          ? undefined
          : buildPerClassMedProbingBlock(
              fullPatientContext.medicationsDetailed,
              'en',
              deferredMedWalkProtocolDay
            ),
        deferredNextCallBlock,
      ]
        .filter(Boolean)
        .join('\n\n') || undefined;

    const transcriptionHint = buildTranscriptionHint({
      language: options.patientDetails.language,
      firstName: options.patientDetails.firstName,
      lastName: options.patientDetails.lastName,
      medications: fullPatientContext.medications,
      ...edLaneHintOption(voiceProtocol),
    });

    logger.info('Built deferred session enrichment', {
      sessionId: options.sessionId,
      patientId: options.patientId,
      totalMs: Date.now() - enrichmentStart,
      memoryTopicCount: memoryPromptState.availableTopics.length,
      medicationCount: fullPatientContext.medications?.length || 0,
      historyLength: fullPatientContext.history?.length || 0,
      hasHfProfile: !!hfContext,
    });

    return {
      patientId: options.patientId,
      patientContextForPrompt: fullPatientContext,
      patientContextForRouter: options.patientContextForRouter,
      phaseConfig,
      voiceProtocol,
      voiceProtocolSource: 'record',
      edTeachBackSession: voiceProtocol === 'ed_discharge' && options.callVariant === 'teach_back',
      edWhereToGo: edWhereToGoForSession(voiceProtocol, options.callVariant, edDischarge),
      ...(edDischarge?.context.paperFacts ? { edPaperFacts: edDischarge.context.paperFacts.facts } : {}),
      clinicalStudioSession: isClinicalStudioPatient(options.patientDetails),
      heatherEscalationMode: options.heatherEscalationMode,
      realtimeAutoCallGuidance: options.callGuidance || undefined,
      realtimeAutoSafeSessionInstructions: deferredSafeWithCallZero,
      caregiverPrimary,
      patientFirstName: options.patientDetails?.firstName ?? null,
      realtimeAutoSessionModules,
      realtimeAutoPublicModules,
      ...(deferredHfEdPorts ? { hfPromptNow: deferredEdClockNow } : {}),
      escalationDestinationLabel: deferredDestinationLabel,
      transcriptionHint,
      // A wound care call never asks for a daily weight (FEATURE_WOUND_CARE_PROTOCOL).
      loadAssessmentWeightContext: !isWoundCareVoiceCall(options.callVariant, edDischarge?.woundCare),
      // ED calls (wound care included) have no weight or fluid and salt topic.
      callAgenda: applyEdCallAgenda(
        await buildCallAgenda(options.patientId, options.patientDetails.language === 'es' ? 'es' : 'en'),
        voiceProtocol === 'ed_discharge' && Boolean(edDischarge?.context)
      ),
      dischargePhotosLane: deferredDischargePhotosLane ? true : undefined,
      dischargePhotoBlock:
        deferredDischargePhotosLane && deferredPhotoContext?.promptBlock ? deferredPhotoContext.promptBlock : undefined,
      ...symptomCheckEnrichment(deferredSymptomCheckPlan, phaseConfig, deferredDestinationLabel),
    };
  }

  private async applySessionEnrichment(
    sessionState: StreamingSessionState,
    enrichment: SessionEnrichmentData
  ): Promise<void> {
    const applyStart = Date.now();
    const { llmRouter, escalationListener, id: sessionId } = sessionState;
    const initialPhase = sessionState.promptPhase;

    sessionState.phaseConfig = enrichment.phaseConfig;
    // Never downgrade the protocol resolved at session creation: a partial
    // re-enrichment without voiceProtocol must not reset an ed_discharge session
    // back to 'hf'. P0-3: the first RECORD-resolved lane wins; a defaulted 'hf'
    // (enrichment found no patient row) never overwrites or locks it.
    const lane = resolveSessionVoiceLane(
      { protocol: sessionState.voiceProtocol, source: sessionState.voiceProtocolSource },
      { protocol: enrichment.voiceProtocol, source: enrichment.voiceProtocolSource }
    );
    if (lane.mismatch) {
      logger.error('Enrichment resolved a different voice lane than the session; keeping the first', undefined, {
        callflowEvent: 'voice.protocol.mismatch',
        sessionId: sessionState.id,
        patientId: sessionState.patientId ?? null,
        enrichmentPatientId: enrichment.patientId ?? null,
        keptProtocol: lane.protocol,
        enrichmentProtocol: enrichment.voiceProtocol ?? null,
      });
    }
    sessionState.voiceProtocol = lane.protocol;
    sessionState.voiceProtocolSource = lane.source;
    // R2 P1-5: the router decides ED-only tool paths from this, without a read.
    sessionState.llmRouter.setVoiceLane(lane.protocol);
    sessionState.edTeachBackSession = sessionState.edTeachBackSession || enrichment.edTeachBackSession === true;
    if (sessionState.edTeachBackSession) {
      // The 9-1-1-tier end_conversation refusal must say "tell your nurse",
      // not "hang up and call 9-1-1", while the patient is still in the ED.
      sessionState.llmRouter.markInEdSession();
    }
    // Oct 15, 2026: the chest check runs exactly when the assess_ed_symptom tool
    // this call registers carries the chest fields (the config builder adds them
    // only on at-home ED calls in assistant_tools mode).
    sessionState.llmRouter.setEdChestCheck(
      sessionState.voiceProtocol === 'ed_discharge' &&
        enrichment.phaseConfig.assessment.realtimeTools.some((tool) => toolRunsChestCheck(tool))
    );
    // R2 P2-13: an ED check-in registers record_contact_preferences with texts
    // only; the router then passes only texts on (as SMS does).
    sessionState.llmRouter.setContactPreferencesTextsOnly(
      sessionState.voiceProtocol === 'ed_discharge' &&
        enrichment.phaseConfig.assessment.realtimeTools.some((tool) => isTextsOnlyContactPreferencesTool(tool))
    );
    // R2 P2-27: teach-back results follow the log_teach_back_result schema this
    // call registered (pure read of the lists above; HF calls carry none, so
    // nothing is set and the router keeps today's rule).
    const teachBackV3Schema = teachBackV3SchemaOnCall(
      Object.values(enrichment.phaseConfig).map((phase) => phase?.realtimeTools)
    );
    if (teachBackV3Schema !== undefined) sessionState.llmRouter.setTeachBackV3Schema(teachBackV3Schema);
    // ED_WHERE_TO_GO (WS-B): the alert paths and the post-call number audit
    // read these synchronously from the router.
    sessionState.llmRouter.setEdWhereToGo(
      sessionState.voiceProtocol === 'ed_discharge' ? enrichment.edWhereToGo : undefined
    );
    // PAPER_FACTS (program decision W3-5): lookup_medicine's ED behavior (the
    // tolerant lookup, other names, the patient's own papers first) on the ED lane
    // only, with no read at lookup time; every other call keeps origin's lookup.
    sessionState.llmRouter.setEdMedicineLookup(
      sessionState.voiceProtocol === 'ed_discharge' ? { paperFacts: enrichment.edPaperFacts ?? null } : undefined
    );
    if (enrichment.edTeachBackSession && !sessionState.identityVerified) {
      // Variant-scoped, not a global toggle: the RA is standing next to the
      // patient they just enrolled and initiated this call themselves.
      sessionState.identityVerified = true;
      logger.info('Identity gate skipped for the in-ED teach-back session', {
        callflowEvent: 'voice.identity.skipped',
        identity_mode: 'ra_present_in_ed',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
      });
    }
    if (enrichment.clinicalStudioSession && !sessionState.identityVerified) {
      // Patient-scoped, not a global toggle: VOICE_IDENTITY_GATE_DISABLED is a
      // WCM pilot-contract violation (pilot-runtime.ts), so the studio must be
      // exempted here rather than by turning the gate off for everyone.
      sessionState.identityVerified = true;
      // The router keeps its OWN copy, which gates stage advancement — without
      // this the call clears the prompt but stays stuck in greeting.
      llmRouter?.markIdentityExempt('clinical_studio_review');
      logger.info('Identity gate skipped for the Clinical Studio review call', {
        callflowEvent: 'voice.identity.skipped',
        identity_mode: 'clinical_studio_review',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
      });
    }
    sessionState.heatherEscalationMode = enrichment.heatherEscalationMode;
    sessionState.promptPhase = initialPhase;

    if (enrichment.patientId) {
      sessionState.patientId = enrichment.patientId;
      escalationListener.setPatientContext(enrichment.patientId);
      sessionState.backgroundAgent.setPatientId(enrichment.patientId);
    }

    // FEATURE_SYMPTOM_CHECK (dark): enrichment carries inputs only with the flag on.
    if (enrichment.symptomCheck) {
      sessionState.symptomCheckPrompt = policyOptionsFor(enrichment.symptomCheck);
      const promptLane = enrichment.symptomCheck.lane;
      escalationListener.setPromptRewrite((prompt) => applySymptomCheckListenerPrompt(prompt, promptLane));
    }
    if (enrichment.symptomCheck && !sessionState.symptomCheck && !sessionState.symptomCheckStarting) {
      this.startSymptomCheck(sessionState, enrichment.symptomCheck);
    }

    if (enrichment.patientContextForRouter) {
      llmRouter.setPatientContext(
        enrichment.patientContextForRouter,
        enrichment.patientContextForPrompt
      );
    }

    if (enrichment.callAgenda) {
      llmRouter.initializeCallAgenda(enrichment.callAgenda);
    }

    sessionState.realtimeAutoCompactPatientSummary = enrichment.patientContextForPrompt
      ? HFPromptBuilder.buildCompactPatientSummary(enrichment.patientContextForPrompt, 'en', enrichment.hfPromptNow)
      : undefined;
    sessionState.realtimeAutoCallGuidance = enrichment.realtimeAutoCallGuidance;
    sessionState.realtimeAutoSafeSessionInstructions =
      enrichment.realtimeAutoSafeSessionInstructions;
    sessionState.caregiverPrimary = enrichment.caregiverPrimary;
    sessionState.patientFirstName = enrichment.patientFirstName ?? sessionState.patientFirstName;
    if (enrichment.isReturningCheckIn !== undefined) {
      sessionState.isReturningCheckIn = enrichment.isReturningCheckIn;
    }
    if (enrichment.realtimeAutoSessionModules !== undefined) {
      sessionState.realtimeAutoSessionModules = enrichment.realtimeAutoSessionModules;
    }
    if (enrichment.realtimeAutoPublicModules !== undefined) {
      sessionState.realtimeAutoPublicModules = enrichment.realtimeAutoPublicModules;
    }
    if (enrichment.escalationDestinationLabel !== undefined) {
      sessionState.escalationDestinationLabel = enrichment.escalationDestinationLabel;
    }
    // FEATURE_DISCHARGE_PHOTOS (dark): the lane is sticky once on; the block is
    // copied only until the live watcher has written its own. Only the
    // realtime-auto pipeline renders the block and the live notice, so any
    // other pipeline gets no lane (and no row mark).
    if (enrichment.dischargePhotosLane && isRealtimeAutoPipeline(sessionState.voicePipeline)) {
      const laneWasOff = sessionState.dischargePhotosLane !== true;
      sessionState.dischargePhotosLane = true;
      if (enrichment.dischargePhotoBlock !== undefined && !sessionState.dischargePhotoBlockFromWatch) {
        sessionState.dischargePhotoBlock = enrichment.dischargePhotoBlock;
      }
      if (laneWasOff) {
        void sessionState.dischargePhotoWatch?.pollNow();
      }
      this.maybeMarkDischargePhotosLane(sessionState);
    }

    // 2.4: attach the transcript to the patient whenever enrichment resolved
    // one — independent of the weight-context flag, so inbound sessions whose
    // caller resolves late still get their record linked.
    if (enrichment.patientId) {
      await this.ensureTranscript(sessionState, enrichment.patientId);
      if (enrichment.loadAssessmentWeightContext) {
        try {
          await ensureAssessmentWeightContext(sessionState, sessionState.llmRouter, 'en');
        } catch (error) {
          logger.error('Failed to cache assessment weight context', error, {
            sessionId,
            patientId: enrichment.patientId,
          });
        }
      }
    }

    if (enrichment.transcriptionHint) {
      sessionState.callLanguage = enrichment.transcriptionHint.language;
      // Pin input transcription to the patient's language + clinical vocabulary.
      sessionState.openaiClient.updateSession({
        transcriptionLanguage: enrichment.transcriptionHint.language,
        transcriptionPrompt: enrichment.transcriptionHint.prompt,
      });
      logger.info('Applied transcription hint from session enrichment', {
        sessionId,
        transcriptionLanguage: enrichment.transcriptionHint.language,
        transcriptionPromptLength: enrichment.transcriptionHint.prompt.length,
      });
    }

    this.syncEscalationStateIntoRouter(sessionState, 'session_enrichment');
    this.applyLiveSessionConfig(sessionState, 'session_enrichment');
    this.startInCallText(sessionState);
    this.startTriageDecision(sessionState);
    this.startVoiceNoiseGuard(sessionState);

    logger.info('📨 Applied session enrichment', {
      sessionId,
      applyMs: Date.now() - applyStart,
      configMetrics: this.getPhaseConfigMetrics(enrichment.phaseConfig),
      activePromptLength: enrichment.phaseConfig[initialPhase].systemPrompt.length,
      activeToolCount: enrichment.phaseConfig[initialPhase].realtimeTools.length,
      patientId: enrichment.patientId,
      hadPatientContext: !!enrichment.patientContextForPrompt,
    });

    sessionState.enrichmentApplied = true;

    if (enrichment.deferredContextPromise) {
      void enrichment.deferredContextPromise
        .then(async (deferredEnrichment) => {
          if (!deferredEnrichment || !sessionState.isActive || sessionState.stopRequested) {
            return;
          }

          await this.applySessionEnrichment(sessionState, deferredEnrichment);
        })
        .catch((error) => {
          logger.error('Failed to apply deferred session enrichment', error, {
            sessionId,
            patientId: enrichment.patientId,
          });
        });
    }
  }

  private syncEscalationStateIntoRouter(sessionState: StreamingSessionState, trigger: string) {
    const state = sessionState.escalationListener.getState();
    sessionState.llmRouter.syncEscalationState({
      detected: state.detected,
      // Only an emergency waives the rest of the check-in. A moderate or urgent
      // alert is handled and then the agenda continues.
      emergencyDetected: state.level === 'emergency',
      followUpCount: state.followUpCount,
      maxFollowUps: state.maxFollowUps,
    });

    logger.info('Synced escalation listener state into router', {
      sessionId: sessionState.id,
      trigger,
      detected: state.detected,
      followUpCount: state.followUpCount,
      maxFollowUps: state.maxFollowUps,
      escalationId: state.escalationId,
    });
  }

  /**
   * Assemble the live prompt-shaping directives for the active phase: the
   * fully-composed system instructions, the active tool set, and the resolved
   * reasoning effort. applyLiveSessionConfig calls through here.
   */
  private buildLiveSessionDirectives(
    sessionState: StreamingSessionState
  ): LiveSessionDirectives | undefined {
    if (!sessionState.phaseConfig) {
      return undefined;
    }

    const activeConfig = sessionState.phaseConfig.greeting;
    // Identity gate (WCM compliance): while the caller is unverified, swap the
    // greeting's PHI-bearing prompt for the PHI-free challenge variant so no
    // name/DOB/medication can reach the model. Greeting→assessment is itself
    // gated on identityVerified, so the session can never advance into a
    // PHI-bearing phase before this flag flips — gating greeting is sufficient.
    const escalationDirective = sessionState.escalationListener.getPromptDirective();
    const callerFirstBlock = sessionState.awaitingCallerFirstTurn
      ? `\n\n${buildCallerFirstSessionBlock('en', {
          isReturningCheckIn: sessionState.isReturningCheckIn,
          patientFirstName: sessionState.patientFirstName ?? null,
          // P0-3: the ED lane scripts no CTP opening (ed-live-prompt-no-hf.test.ts).
          ...(sessionState.voiceProtocol === 'ed_discharge' ? { protocol: 'ed_discharge' as const } : {}),
        })}`
      : '';

    // VOICE_IDENTITY_GATE_DISABLED=true: no call is gated, so the model is not
    // offered verify_patient_identity at all. Its schema tells Heather to collect
    // a full name and date of birth, which is the very ask the switch turns off
    // (Royi, 2026-09-30).
    const gateTools = isIdentityGateEnabled()
      ? activeConfig.realtimeTools
      : activeConfig.realtimeTools.filter((tool) => tool.name !== 'verify_patient_identity');
    // FEATURE_SYMPTOM_CHECK (dark): create_escalation gains floorSign while the check runs.
    const realtimeTools = sessionState.symptomCheck ? sessionState.symptomCheck.decorateTools(gateTools) : gateTools;

    if (isRealtimeAutoPipeline(sessionState.voicePipeline)) {
      // Developer mode (FEATURE_VOICE_DEV_MODE + spoken override): advertise the
      // dev_inspect tool and inject the developer directive, ONLY while active.
      const devModeOn =
        !!sessionState.devModeActive && isFeatureEnabled('FEATURE_VOICE_DEV_MODE');
      const autoTools = devModeOn ? [...realtimeTools, DEV_INSPECT_TOOL] : realtimeTools;
      const devDirectiveSuffix = devModeOn ? `\n\n${VOICE_DEV_MODE_DIRECTIVE}` : '';
      const stageContext = sessionState.llmRouter.getStageContext();
      // The ordered "still to cover" list is HF check-in content: an ED call has
      // its own stage order, and an inbound call lets the patient set the agenda.
      const contextLead = buildAgendaCoverageLead(stageContext, {
        includeRemainingOrder:
          sessionState.voiceProtocol !== 'ed_discharge' && sessionState.direction !== 'inbound',
        // HF_ED_PORTS A6: HF calls in a listed org explore first too.
        exploreFirst: sessionState.voiceProtocol === 'ed_discharge' || sessionState.hfEdPorts === true,
      });
      const currentContext = [
        contextLead,
        // Daily-weight follow-through is HF care-plan content; an ED discharge
        // call has no weight protocol to follow through on.
        sessionState.identityVerified && sessionState.voiceProtocol !== 'ed_discharge'
          ? sessionState.assessmentWeightPromptBlock?.trim()
          : undefined,
        callerFirstBlock.trim(),
        sessionState.toolFollowUpDirective?.trim(),
        // FEATURE_SYMPTOM_CHECK (dark): a held one-turn nudge; undefined otherwise.
        sessionState.symptomCheck?.directive(),
        // FEATURE_DISCHARGE_PHOTOS (dark): both undefined when the feature is
        // off. Behind the identity gate; the notice also waits out an urgent
        // symptom (escalation detected or an emergency flag).
        sessionState.identityVerified ? sessionState.dischargePhotoBlock?.trim() : undefined,
        sessionState.identityVerified && !this.isDischargePhotoEscalationActive(sessionState)
          ? sessionState.dischargePhotoNotice?.text
          : undefined,
        sessionState.escalationAcknowledged
          ? 'You have already told the patient their care team is being alerted about this concern. Do NOT say you are alerting or notifying the care team again, and do not repeat phrases like "alerting my care team now". If the patient explicitly asks, you may confirm once that the team has been alerted; otherwise keep going without re-announcing the alert.'
          : undefined,
      ]
        .filter(Boolean)
        .join('\n');
      // ED pilot: use the phase config's ED prompt INSTEAD of rebuilding the
      // HF body. This rebuild runs on every session.update, so without this
      // branch it overwrote the ED phase config on the first turn and every ED
      // patient heard the heart-failure protocol on the phone — with the flag
      // on and the code current. The identity gate stays PHI-free exactly as
      // on HF; dynamic per-turn context (agenda state, caller-first, tool
      // follow-ups, escalation directives) rides along identically.
      if (sessionState.voiceProtocol === 'ed_discharge') {
        const edBase =
          !sessionState.identityVerified && activeConfig.identityGatePrompt
            ? activeConfig.identityGatePrompt
            : activeConfig.systemPrompt;
        const edExtras = [
          // Once any turn exists, forbid re-greeting: setup-time response
          // requests re-ran the composite's greeting stage otherwise (three
          // greetings before the patient's first word on the first live call).
          sessionState.llmRouter.getSummary().totalTurns > 0
            ? ED_CONVERSATION_STARTED_DIRECTIVE
            : undefined,
          // Call-state block (greeting mode, direction) — PHI-safe by design;
          // the HF rebuild carries it and ED was dropping it.
          sessionState.realtimeAutoSafeSessionInstructions,
          currentContext,
          sessionState.realtimeAutoPublicModules,
          sessionState.identityVerified ? sessionState.realtimeAutoSessionModules : undefined,
          // P1-1: after Heather's own urgent/emergency escalation on an
          // at-home call, keep the rest of the call consistent with the advice.
          sessionState.edDispositionLockLevel
            ? buildEdDispositionLockBlock({ level: sessionState.edDispositionLockLevel })
            : undefined,
          // 2026-11-22 (ED at-home, ED_EMERGENCY_LIMITS): send the patient to the
          // place the list names, and once the 9-1-1 line is settled (already
          // called, or declined twice) stop repeating it. Runtime blocks: the
          // static prompts and the shared emergency script are untouched.
          ...this.edEmergencyLimitBlocks(sessionState),
          // Triage decision live for this call: the tool decides (after identity only).
          sessionState.triageDecisionLive && sessionState.identityVerified ? TRIAGE_LIVE_PROMPT_BLOCK : undefined,
          // In-ED session of a triage-decision org: a symptom they came in with is not an emergency.
          sessionState.triageInEdRule ? TRIAGE_IN_ED_PROMPT_BLOCK : undefined,
        ]
          .filter(Boolean)
          .join('\n\n');
        const edInstructions = edExtras ? `${edBase}\n\n${edExtras}` : edBase;
        return {
          instructions:
            (escalationDirective
              ? `${edInstructions}\n\n${escalationDirective}`
              : edInstructions) + devDirectiveSuffix,
          tools: autoTools,
          reasoningEffort: escalationDirective ? 'high' : activeConfig.reasoningEffort,
          voiceStyle: activeConfig.voiceStyle,
          hasEscalationDirective: !!escalationDirective,
        };
      }

      const instructions = buildRealtimeAutoInstructions({
        language: 'en',
        identityVerified: !!sessionState.identityVerified,
        compactPatientSummary: sessionState.identityVerified
          ? sessionState.realtimeAutoCompactPatientSummary
          : undefined,
        currentContext,
        callGuidance: sessionState.identityVerified
          ? sessionState.realtimeAutoCallGuidance
          : undefined,
        // PHI-free modules (protocol variant + timing benchmark) ride regardless
        // of the identity gate; only the patient-data ones wait for verification.
        // Gating both is what silently dropped the Day 0 / Day 3 protocol modules
        // on calls where verify_patient_identity never ran.
        sessionInstructions:
          [
            sessionState.realtimeAutoPublicModules,
            sessionState.identityVerified ? sessionState.realtimeAutoSessionModules : undefined,
          ]
            .filter(Boolean)
            .join('\n\n') || undefined,
        safeSessionInstructions: sessionState.realtimeAutoSafeSessionInstructions,
        caregiverPrimary: sessionState.caregiverPrimary,
        waitForCallerFirst: sessionState.awaitingCallerFirstTurn,
        conversationStarted: sessionState.llmRouter.getSummary().totalTurns > 0,
        availableToolNames: this.getRealtimeAutoPromptToolNames(autoTools),
        escalationMode: sessionState.heatherEscalationMode,
      });
      // HF_ED_PORTS A5 + A6: the listening rules, and the settled 9-1-1 block
      // once the patient answered it. Absent = today's instructions.
      const hfPortText = sessionState.hfEdPorts
        ? hfEdPortBlocks({
            identityVerified: sessionState.identityVerified === true,
            settled: this.emergencyInstructionSettled(sessionState),
          }).join('\n\n')
        : '';
      const hfInstructions = hfPortText ? `${instructions}\n\n${hfPortText}` : instructions;

      return {
        instructions:
          (escalationDirective
            ? `${hfInstructions}\n\n${escalationDirective}`
            : hfInstructions) + devDirectiveSuffix,
        tools: autoTools,
        reasoningEffort: escalationDirective ? 'high' : activeConfig.reasoningEffort,
        voiceStyle: activeConfig.voiceStyle,
        hasEscalationDirective: !!escalationDirective,
      };
    }

    const basePrompt =
      !sessionState.identityVerified && activeConfig.identityGatePrompt
        ? activeConfig.identityGatePrompt
        : activeConfig.systemPrompt;
    const assessmentWeightBlock =
      sessionState.identityVerified && sessionState.assessmentWeightPromptBlock
        ? `\n\n${sessionState.assessmentWeightPromptBlock}`
        : '';
    const symptomCheckDirective = sessionState.symptomCheck?.directive();
    const symptomCheckBlock = symptomCheckDirective ? `\n\n${symptomCheckDirective}` : '';
    const instructions = escalationDirective
      ? `${basePrompt}${assessmentWeightBlock}${callerFirstBlock}${sessionState.toolFollowUpDirective ? `\n\n${sessionState.toolFollowUpDirective}` : ''}${symptomCheckBlock}\n\n${escalationDirective}`
      : `${basePrompt}${assessmentWeightBlock}${callerFirstBlock}${sessionState.toolFollowUpDirective ? `\n\n${sessionState.toolFollowUpDirective}` : ''}${symptomCheckBlock}`;

    // Escalations always force the highest reasoning we have available, regardless of phase.
    const reasoningEffort = escalationDirective ? 'high' : activeConfig.reasoningEffort;

    return {
      instructions,
      tools: realtimeTools,
      reasoningEffort,
      voiceStyle: activeConfig.voiceStyle,
      hasEscalationDirective: !!escalationDirective,
    };
  }

  private getRealtimeAutoPromptToolNames(
    tools: VoicePhaseConfigSet['greeting']['realtimeTools']
  ): ToolInstructionName[] {
    const renderable = new Set<ToolInstructionName>([
      'verify_patient_identity',
      'create_escalation',
      'create_scheduled_appointment',
      'log_daily_weight',
      'log_medication_adherence',
      'query_patient_education',
      'query_clinical_knowledge',
      'get_patient_context',
      'get_patient_memory_topic',
      'select_motivational_strategy',
      'build_motivational_question',
      'send_care_team_summary',
      'end_conversation',
    ]);
    return tools
      .map((tool) => tool.name)
      .filter((name): name is ToolInstructionName => renderable.has(name as ToolInstructionName));
  }

  /**
   * In-call texting (IN_CALL_TEXT): once per call, after enrichment, look up
   * the phone on the line and, when the call qualifies, register
   * send_text_message and push the session again. Switch first, so a switched
   * off deploy does no I/O. Never throws, never delays the call.
   */
  private startInCallText(sessionState: StreamingSessionState): void {
    if (!isInCallTextEnabled()) return;
    if (sessionState.inCallText || sessionState.inCallTextChecked) return;
    if (!sessionState.patientId || !sessionState.callSid) return;
    sessionState.inCallTextChecked = true;
    void startInCallTextForCall(
      {
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        callSid: sessionState.callSid,
        caregiverPrimary: Boolean(sessionState.caregiverPrimary),
        isIdentityVerified: () => sessionState.identityVerified === true,
        allowedNumbers: () => {
          const inputs = sessionState.llmRouter.getEdWhereToGo();
          if (!inputs || !isEdWhereToGoEnabled()) return [];
          return numbersEntriesFor(inputs, sessionState.inCallText?.language ?? 'en', 'sms');
        },
      },
      createInCallTextPorts()
    )
      .then(({ session }) => {
        if (!session || !sessionState.isActive || this.sessions.get(sessionState.id) !== sessionState) return;
        // A later enrichment may have found that a caregiver is the one on the line.
        if (sessionState.caregiverPrimary) return;
        sessionState.inCallText = session;
        sessionState.llmRouter.setInCallText(session);
        this.applyLiveSessionConfig(sessionState, 'in_call_text');
      })
      .catch((error) => {
        logger.warn('In-call texting could not start', {
          callflowEvent: 'in_call_text.start_failed',
          sessionId: sessionState.id,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      });
  }

  /**
   * Triage decision (TRIAGE_DECISION_MODE=live): once per call, after
   * enrichment, decide whether this call runs it (ED at-home phone calls in the
   * listed organizations). When it does, the router routes assess_ed_symptom to
   * the decision and the session is pushed again with the baseline fields and
   * the rule. Mode first: anything but "live" does no lookup. Never throws.
   */
  /**
   * Voice noise guard (lib/voice-noise-guard.ts): resolved once per call after
   * enrichment, realtime-auto phone calls only. On = the next live config push
   * turns interrupt_response off and the bridge owns interruption.
   */
  private startVoiceNoiseGuard(sessionState: StreamingSessionState): void {
    if (sessionState.noiseGuard || sessionState.noiseGuardChecked) return;
    if (!isRealtimeAutoPipeline(sessionState.voicePipeline) || !sessionState.patientId) return;
    sessionState.noiseGuardChecked = true;
    void isVoiceNoiseGuardForCall({ patientId: sessionState.patientId })
      .then((on) => {
        if (!on || !sessionState.isActive || this.sessions.get(sessionState.id) !== sessionState) return;
        sessionState.noiseGuard = true;
        sessionState.llmRouter.setNoiseGuard(true);
        logger.info('Voice noise guard is on for this call', {
          callflowEvent: 'voice.noise_guard.on',
          sessionId: sessionState.id,
          patientId: sessionState.patientId,
          bargeInMinSpeechMs,
        });
        this.applyLiveSessionConfig(sessionState, 'voice_noise_guard');
      })
      .catch(() => undefined);
  }

  private noiseGuardStats(sessionState: StreamingSessionState) {
    return (sessionState.noiseGuardStats ??= { blips: 0, blipRepliesCancelled: 0, bargeIns: 0, transcriptFlushesSkipped: 0 });
  }

  private startTriageDecision(sessionState: StreamingSessionState): void {
    if (triageDecisionMode() !== 'live') return;
    if (sessionState.triageDecisionLive || sessionState.triageDecisionChecked) return;
    if (!sessionState.patientId) return;
    sessionState.triageDecisionChecked = true;
    if (sessionState.edTeachBackSession === true) {
      // The in-ED session never runs the live decision; its own rule instead.
      void isTriageInEdRuleForCall({
        patientId: sessionState.patientId,
        edLane: sessionState.voiceProtocol === 'ed_discharge',
        inEdSession: true,
        woundCare: sessionState.callVariant === 'wound_care',
        symptomCheckActive: Boolean(sessionState.symptomCheck),
      })
        .then((on) => {
          if (!on || !sessionState.isActive || this.sessions.get(sessionState.id) !== sessionState) return;
          sessionState.triageInEdRule = true;
          sessionState.llmRouter.setTriageInEdRule(true);
          logger.info('In-ED symptom rule is on for this call', {
            callflowEvent: 'triage_decision.in_ed_rule_for_call',
            sessionId: sessionState.id,
            patientId: sessionState.patientId,
          });
          this.applyLiveSessionConfig(sessionState, 'triage_in_ed_rule');
        })
        .catch(() => undefined);
      return;
    }
    void isTriageDecisionLiveForCall({
      patientId: sessionState.patientId,
      edLane: sessionState.voiceProtocol === 'ed_discharge',
      // The in-ED session returned above.
      inEdSession: false,
      woundCare: sessionState.callVariant === 'wound_care',
      symptomCheckActive: Boolean(sessionState.symptomCheck),
    })
      .then((live) => {
        if (!live || !sessionState.isActive || this.sessions.get(sessionState.id) !== sessionState) return;
        sessionState.triageDecisionLive = true;
        sessionState.llmRouter.setTriageDecisionLive(true);
        logger.info('Triage decision is live for this call', {
          callflowEvent: 'triage_decision.live_for_call',
          sessionId: sessionState.id,
          patientId: sessionState.patientId,
        });
        this.applyLiveSessionConfig(sessionState, 'triage_decision_live');
      })
      .catch(() => undefined);
  }

  private applyLiveSessionConfig(sessionState: StreamingSessionState, trigger: string) {
    const builtBase = this.buildLiveSessionDirectives(sessionState);
    // HF_ED_PORTS A3: "your care team" in the opening (absent = today's instructions).
    const built =
      builtBase && sessionState.hfEdPorts
        ? { ...builtBase, instructions: withHfCareTeamOpening(builtBase.instructions) }
        : builtBase;
    // FEATURE_SYMPTOM_CHECK (dark): the policy block and the line fixes; absent = today's instructions.
    const withSymptomCheck =
      built && sessionState.symptomCheckPrompt
        ? { ...built, instructions: applySymptomCheckPrompt(built.instructions, sessionState.symptomCheckPrompt) }
        : built;
    // In-call texting: the tool, and after identity the texting block (absent = today's).
    const withInCallText =
      withSymptomCheck && sessionState.inCallText
        ? applyInCallTextToDirectives(withSymptomCheck, {
            identityVerified: sessionState.identityVerified === true,
            language: sessionState.inCallText.language,
          })
        : withSymptomCheck;
    // Triage decision live for this call: the baseline fields on assess_ed_symptom (absent = today's tools).
    const withTriageDecision =
      withInCallText && sessionState.triageDecisionLive
        ? { ...withInCallText, tools: withTriageDecisionTool(withInCallText.tools) }
        : withInCallText;
    // Recording disclosure (demo orgs first): absent = today's instructions.
    const withDisclosure =
      withTriageDecision && sessionState.recordingDisclosure
        ? {
            ...withTriageDecision,
            instructions: withRecordingDisclosurePrompt(
              withTriageDecision.instructions,
              sessionState.recordingDisclosure,
              'session'
            ),
          }
        : withTriageDecision;
    // Voice noise guard (layer 3): a fragment is not an answer (absent = today's instructions).
    const withNoiseGuard =
      withDisclosure && sessionState.noiseGuard
        ? { ...withDisclosure, instructions: `${withDisclosure.instructions}

${NOISE_FRAGMENT_PROMPT_BLOCK}` }
        : withDisclosure;
    // /try coached re-call: the tester's corrections, last (absent = today's instructions).
    const directives =
      withNoiseGuard && sessionState.testerCoaching
        ? { ...withNoiseGuard, instructions: `${withNoiseGuard.instructions}\n\n${sessionState.testerCoaching}` }
        : withNoiseGuard;
    if (!directives) {
      return;
    }

    const activeConfig = sessionState.phaseConfig!.greeting;
    const { instructions, tools, reasoningEffort, voiceStyle, hasEscalationDirective } = directives;

    // Block 2.5 (CTP #3): this value IS how long the patient may pause before
    // Heather starts talking. Nadine, Aug 21: "I think Heather sometimes fills
    // in the space." 300ms is far below a heart-failure patient catching their
    // breath mid-sentence. Barge-in is unaffected — they can still cut her off.
    const silenceDurationMs = getVoiceTurnSilenceMs();
    const vadThreshold = getVoiceVadThreshold();

    sessionState.openaiClient.updateSession({
      instructions,
      tools,
      reasoningEffort,
      voiceStyle,
      inputNoiseReduction: sessionState.inputNoiseReduction,
      turnDetection: buildRealtimeTurnDetectionConfig(
        sessionState.voicePipeline,
        vadThreshold,
        silenceDurationMs,
        { serverOwnsInterruption: sessionState.noiseGuard === true }
      ),
    });
    sessionState.llmRouter.setPromptPhase(sessionState.promptPhase);

    // FEATURE_DISCHARGE_PHOTOS (dark): tell the watcher whether the push that
    // just went out actually carried the live notice (same rule as the
    // currentContext entry in buildLiveSessionDirectives). A notice counts as
    // spoken only by a reply created after it was really in the instructions.
    if (sessionState.dischargePhotoWatch && sessionState.dischargePhotoNotice) {
      sessionState.dischargePhotoWatch.onNoticeRendered(
        isRealtimeAutoPipeline(sessionState.voicePipeline) &&
          sessionState.identityVerified === true &&
          !this.isDischargePhotoEscalationActive(sessionState)
      );
    }

    logger.info('Applied live realtime session config', {
      callflowEvent: 'voice.session_config.applied',
      sessionId: sessionState.id,
      trigger,
      promptVersion: 'realtime-auto-v1',
      promptLength: instructions.length,
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name),
      hasEscalationDirective,
      reasoningEffort,
      // True when an active escalation forced reasoningEffort up to 'high' (adds
      // first-token latency). Surfaced so we can quantify the cost of the flip.
      escalationForcedHigh: hasEscalationDirective && activeConfig.reasoningEffort !== 'high',
      voiceStyleMood: voiceStyle.mood,
      inputNoiseReduction: sessionState.inputNoiseReduction,
      realtimeAutoCreateResponse: isRealtimeAutoPipeline(sessionState.voicePipeline),
      realtimeAutoInterruptResponse: isRealtimeAutoPipeline(sessionState.voicePipeline),
    });

    // Per-call provenance (Nov 17, 2026): which model, prompt (hash only),
    // release and switches this call ran. Record-only, fire-and-forget; never
    // affects the call.
    this.noteCallProvenance(sessionState, trigger, instructions, tools);
    // What steered Heather (FEATURE_CALL_THINKING): record-only, never affects the call.
    recordCallThinkingPrompt(sessionState.id, trigger, instructions, tools.map((tool) => tool.name));
  }

  private noteCallProvenance(
    sessionState: StreamingSessionState,
    trigger: string,
    instructions: string,
    tools: Array<{ name: string; description?: string; parameters?: unknown }>
  ): void {
    try {
      if (!isCallProvenanceEnabled()) return;
      if (!sessionState.provenance) {
        const client = sessionState.openaiClient as unknown as {
          getSessionIdentity?: () => { model: string; voice: string | null; transcriptionModel: string | null };
        };
        sessionState.provenance = new CallProvenanceRecorder(
          sessionState.id,
          {
            channel: 'phone',
            pipeline: sessionState.voicePipeline,
            callVariant: sessionState.callVariant ?? null,
            voiceProtocol: sessionState.voiceProtocol ?? null,
            identity: client.getSessionIdentity?.() ?? null,
          },
          (id, record) => streamingSessionRepository.setProvenance(id, record)
        );
      }
      sessionState.provenance.noteConfig({
        trigger,
        instructions,
        tools,
        callVariant: sessionState.callVariant ?? null,
        voiceProtocol: sessionState.voiceProtocol ?? null,
      });
    } catch (error) {
      logger.warn('Call provenance skipped (the call is unaffected)', {
        sessionId: sessionState.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  /** Number of completed user turns so far on this call (Block 13 uses it to bound screening detection). */
  private countUserTurns(sessionState: StreamingSessionState): number {
    try {
      return sessionState.llmRouter
        .getFormattedHistory()
        .filter((turn) => turn.role === 'user').length;
    } catch {
      return 0;
    }
  }

  private startCallLengthCap(sessionState: StreamingSessionState): void {
    const capSeconds = getVoiceMaxCallSeconds();
    const { goodbyeAtMs, backstopAtMs } = computeCallCapSchedule(
      sessionState.startedAt.getTime(),
      capSeconds
    );
    const now = Date.now();
    sessionState.callCapGoodbyeTimer = setTimeout(
      () => this.tryCallCapGoodbye(sessionState, capSeconds),
      Math.max(0, goodbyeAtMs - now)
    );
    sessionState.callCapGoodbyeTimer.unref?.();
    sessionState.callCapBackstopTimer = setTimeout(() => {
      sessionState.callCapBackstopTimer = undefined;
      if (!sessionState.isActive || sessionState.stopRequested || sessionState.pendingConversationEnd) {
        return;
      }
      logger.warn('Call-length cap reached before the goodbye finished; ending the call', {
        callflowEvent: 'voice.end.call_cap_backstop',
        sessionId: sessionState.id,
        capSeconds,
      });
      this.scheduleConversationEnd(sessionState, 'call_length_cap_backstop');
    }, Math.max(0, backstopAtMs - now));
    sessionState.callCapBackstopTimer.unref?.();
  }

  /**
   * One minute before the cap: once the line is idle (patient not speaking,
   * nothing playing or pending), pin one turn to the fixed goodbye. The next
   * completed response ends the call (response_done). Busy line = re-check
   * shortly; the backstop closes the call if it never gets a turn.
   */
  private tryCallCapGoodbye(sessionState: StreamingSessionState, capSeconds: number): void {
    sessionState.callCapGoodbyeTimer = undefined;
    if (
      !sessionState.isActive ||
      sessionState.stopRequested ||
      sessionState.pendingConversationEnd ||
      sessionState.scheduleEndAfterPlayback ||
      sessionState.awaitingCallerFirstTurn
    ) {
      return;
    }
    const busy =
      sessionState.inputSpeechActive ||
      sessionState.responseCreatePending ||
      Boolean(sessionState.currentResponseId) ||
      this.hasPendingPlayback(sessionState);
    if (busy) {
      sessionState.callCapGoodbyeTimer = setTimeout(
        () => this.tryCallCapGoodbye(sessionState, capSeconds),
        CALL_CAP_GOODBYE_RETRY_MS
      );
      sessionState.callCapGoodbyeTimer.unref?.();
      return;
    }
    sessionState.callCapGoodbyeRequestedAt = Date.now();
    logger.info('Call-length cap: Heather says goodbye', {
      callflowEvent: 'voice.call_cap.goodbye',
      sessionId: sessionState.id,
      capSeconds,
      language: sessionState.callLanguage ?? 'en',
    });
    this.requestResponse(sessionState, 'call_length_cap_goodbye', {
      toolChoice: 'none',
      instructions: buildCallCapGoodbyeInstruction(sessionState.callLanguage ?? 'en'),
    });
  }

  private clearCallLengthCap(sessionState: StreamingSessionState): void {
    if (sessionState.callCapGoodbyeTimer) {
      clearTimeout(sessionState.callCapGoodbyeTimer);
      sessionState.callCapGoodbyeTimer = undefined;
    }
    if (sessionState.callCapBackstopTimer) {
      clearTimeout(sessionState.callCapBackstopTimer);
      sessionState.callCapBackstopTimer = undefined;
    }
  }

  private scheduleConversationEnd(sessionState: StreamingSessionState, trigger: string): void {
    if (
      !sessionState.isActive ||
      sessionState.stopRequested ||
      sessionState.pendingConversationEnd
    ) {
      return;
    }

    sessionState.pendingConversationEnd = true;
    sessionState.scheduleEndAfterPlayback = false;
    sessionState.endReason = 'completed';
    sessionState.endDetail = trigger;
    sessionState.conversationEndScheduledAt = Date.now();
    logger.info('Scheduling conversation end', {
      callflowEvent: 'voice.end.scheduled',
      sessionId: sessionState.id,
      trigger,
    });

    // BLOCK 9 (2026-08-18): the close is driven by onPlaybackProgress, which
    // only runs on Twilio mark-acks, and hasPendingPlayback() stays true while
    // pendingMarkNames is non-empty. If Twilio never acks the final mark — the
    // observed dead air at wrap-up on the Aug 14 demo — nothing re-triggers the
    // handler and the call sits open with both sides silent until something
    // else tears it down.
    //
    // This is the fail-safe, not the normal path: the mark-ack route still wins
    // whenever it works, and the watchdog is cleared the moment it does. The
    // budget is the goodbye's remaining audio plus a small margin; once it
    // expires the patient has heard the farewell and there is nothing left to
    // say, so closing is strictly better than holding an open line.
    this.clearConversationEndWatchdog(sessionState);
    sessionState.conversationEndWatchdog = setTimeout(() => {
      if (!sessionState.isActive || !sessionState.pendingConversationEnd) return;
      logger.warn('Farewell playback never drained; closing on the watchdog', {
        callflowEvent: 'voice.end.watchdog_fired',
        sessionId: sessionState.id,
        trigger,
        pendingMarks: sessionState.pendingMarkNames.length,
        queuedChunks: sessionState.outboundAudioQueue.length,
        msSinceScheduled: Date.now() - (sessionState.conversationEndScheduledAt ?? Date.now()),
      });
      // Drop the playback bookkeeping that is keeping hasPendingPlayback() true,
      // then run the normal close path so session bookkeeping is identical.
      sessionState.pendingMarkNames = [];
      sessionState.outboundAudioQueue = [];
      void this.onPlaybackProgress(sessionState);
    }, CONVERSATION_END_WATCHDOG_MS);

    void this.onPlaybackProgress(sessionState);
  }

  private clearConversationEndWatchdog(sessionState: StreamingSessionState): void {
    if (sessionState.conversationEndWatchdog) {
      clearTimeout(sessionState.conversationEndWatchdog);
      sessionState.conversationEndWatchdog = undefined;
    }
  }

  /**
   * FEATURE_SYMPTOM_CHECK (dark): this call's symptom check (lib/symptom-check/
   * voice.ts). Listen-only on the router and the listener; it can only shape
   * the next reply (a held one-turn nudge) and the call's emergency flags.
   */
  private startSymptomCheck(sessionState: StreamingSessionState, inputs: VoiceCheckInputs): void {
    sessionState.symptomCheckStarting = true;
    void startVoiceSymptomCheck(inputs, {
      sessionId: sessionState.id,
      mode: sessionState.heatherEscalationMode,
      router: sessionState.llmRouter,
      listener: sessionState.heatherEscalationMode === 'assistant_tools' ? null : sessionState.escalationListener,
      transcriptId: () => sessionState.transcriptId,
      identityVerified: () => sessionState.identityVerified === true,
      history: () => sessionState.llmRouter.getFormattedHistory(),
      refresh: () => {
        if (sessionState.isActive) this.applyLiveSessionConfig(sessionState, 'symptom_check_nudge');
      },
      onEscalation: (level) => {
        // The check's page counts for the 9-1-1 safety net like any other row.
        sessionState.escalationCreated = true;
        if (level === 'emergency') sessionState.emergencyEscalationCreated = true;
      },
      busy: () => this.isDischargePhotoEscalationActive(sessionState),
    })
      .then((check) => {
        sessionState.symptomCheck = check;
        if (!check) return;
        if (!sessionState.isActive) check.stop();
        sessionState.llmRouter.setSymptomCheck(check.routerHooks());
        // The floorSign field (and a check open from earlier) ride the session from now on.
        if (sessionState.isActive) this.applyLiveSessionConfig(sessionState, 'symptom_check_started');
      })
      .catch(() => undefined)
      .finally(() => {
        sessionState.symptomCheckStarting = false;
      });
  }

  private async runEscalationListenerGate(
    sessionState: StreamingSessionState,
    transcript: string
  ): Promise<void> {
    // Jev second reader (SECOND_READER_MODE, default off): an independent read of
    // the patient turn in BOTH escalation modes. Fire-and-forget; never awaited.
    void getSecondReaderRunner()
      .observePatientTurn({
        patientId: sessionState.patientId,
        transcriptId: sessionState.transcriptId,
        channel: 'voice',
        promptPhase: sessionState.promptPhase,
        latestTurn: transcript,
        recentTurns: sessionState.llmRouter
          .getFormattedHistory()
          .filter((turn): turn is { role: 'user' | 'assistant'; content: string } => turn.role !== 'system')
          .slice(-5, -1),
        livePatientTurns: sessionState.llmRouter
          .getFormattedHistory()
          .filter((turn) => turn.role === 'user')
          .map((turn) => turn.content),
        hasActiveEscalation:
          sessionState.escalationListener.getState().detected || sessionState.escalationCreated === true,
      })
      .catch((error) => logger.error('Second reader patient turn failed', error, { sessionId: sessionState.id }));

    // FEATURE_SYMPTOM_CHECK (dark): the observer, fire-and-forget in every mode.
    const symptomCheck = sessionState.symptomCheck;
    let symptomCheckTurn: ReturnType<typeof observeForListener> | undefined;
    if (symptomCheck) {
      if (sessionState.heatherEscalationMode === 'assistant_tools') void symptomCheck.observeTurn(transcript).catch(() => undefined);
      else symptomCheckTurn = observeForListener(symptomCheck, transcript);
    }

    // In the production assistant-tools mode, Heather owns both the response and
    // escalation decision. The server neither injects a listener turn nor ends
    // the call from transcript text; it only executes Heather's explicit tools.
    if (sessionState.heatherEscalationMode === 'assistant_tools') {
      return;
    }

    if (sessionState.escalationListener.getState().detected) {
      this.requestResponse(sessionState, 'listener_escalation_followup');
      return;
    }

    // Start the main agent immediately; run escalation detection in parallel and
    // hand off before playback if a concern is found (see maybeHandleLateEscalationResolution).
    this.requestResponse(sessionState, 'user_turn_complete');

    // FEATURE_SYMPTOM_CHECK (dark): with a symptom check on the call, the
    // listener waits (bounded) for the observer so its regex net reads the turn
    // without the checked mentions; otherwise exactly today's call.
    const evaluate = (view: Awaited<ReturnType<typeof observeForListener>> | null) =>
      sessionState.escalationListener.evaluateUserTurn({
        transcript,
        conversationHistory: sessionState.llmRouter.getFormattedHistory(),
        promptPhase: sessionState.promptPhase,
        ...(view?.netTranscript !== undefined ? { netTranscript: view.netTranscript } : {}),
        ...(view?.symptomCheckGate ? { symptomCheckGate: view.symptomCheckGate } : {}),
      });
    // The listener runs even if the observer fails (R2 P2-21).
    void (symptomCheckTurn ? symptomCheckTurn.then(evaluate, () => evaluate(null)) : evaluate(null))
      .then(async (evaluation) => {
        if (!evaluation.shouldEscalate) {
          return;
        }

        this.syncEscalationStateIntoRouter(sessionState, 'listener_escalation_detected');
        this.applyLiveSessionConfig(sessionState, 'listener_escalation_detected');
        await this.maybeHandleLateEscalationResolution(sessionState, evaluation);
      })
      .catch((error) => {
        logger.error('Escalation listener evaluation failed', error, {
          sessionId: sessionState.id,
        });
      });
  }

  private async maybeHandleLateEscalationResolution(
    sessionState: StreamingSessionState,
    evaluation: EscalationEvaluationResult
  ) {
    if (!sessionState.isActive || sessionState.stopRequested || !evaluation.shouldEscalate) {
      return;
    }

    this.syncEscalationStateIntoRouter(sessionState, 'late_listener_resolution');
    this.applyLiveSessionConfig(sessionState, 'late_listener_resolution');

    if (!sessionState.currentResponseId && !this.hasPendingPlayback(sessionState)) {
      this.requestResponse(sessionState, 'late_listener_escalation');
      return;
    }

    if (!this.hasAudibleAssistantOutput(sessionState)) {
      this.cancelAssistantResponseBeforePlayback(sessionState, 'late_listener_escalation');
      this.requestResponse(sessionState, 'late_listener_escalation');
      return;
    }

    logger.warn(
      'Late escalation detected after assistant audio started; preserving current response',
      {
        callflowEvent: 'voice.escalation.late_detected',
        sessionId: sessionState.id,
        responseId: sessionState.currentResponseId,
        evaluationSource: evaluation.source,
        escalationId: evaluation.escalationId,
      }
    );
  }

  private cancelAssistantResponseBeforePlayback(
    sessionState: StreamingSessionState,
    reason: string
  ) {
    const cancelledResponseId = sessionState.currentResponseId;
    if (!cancelledResponseId) {
      return;
    }

    sessionState.pendingResponseDone = undefined;
    sessionState.currentResponseId = undefined;
    sessionState.currentResponseReason = undefined;
    sessionState.currentResponseCreatedAt = undefined;
    sessionState.currentFirstTokenAt = undefined;
    sessionState.responseCreatePending = false;
    sessionState.queuedResponseReason = undefined;
    sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;
    sessionState.pendingCancelledResponseRetryReason = undefined;

    sessionState.synthResponsesInFlight.delete(cancelledResponseId);
    sessionState.openaiClient.cancelResponse();
    sessionState.ttsStreamer.cancel();
    this.resetPlaybackState(sessionState);
    this.releaseStartupGreetingResponseLock(sessionState, cancelledResponseId, reason);

    logger.info('Cancelled assistant response before playback for escalation handoff', {
      sessionId: sessionState.id,
      reason,
      responseId: cancelledResponseId,
    });
  }

  private requestResponse(
    sessionState: StreamingSessionState,
    reason: string,
    options?: {
      toolChoice?: 'auto' | 'none' | 'required';
      allowDuringPlaybackTail?: boolean;
      /**
       * Per-response instructions override, pinned for this one turn (e.g. the
       * deterministic hard dead-air fallback line). Routed through the realtime
       * path only — the tts cascade is bypassed for a guaranteed spoken line.
       */
      instructions?: string;
    }
  ) {
    // Any response request — queued flush, normal turn, or the watchdog's own
    // recovery — means the turn is moving again, so the dead-air net stands down.
    this.clearPostToolDeadAirWatchdog(sessionState);

    if (!sessionState.isActive || sessionState.stopRequested) {
      logger.info('Skipping response request after session stop', {
        sessionId: sessionState.id,
        reason,
        isActive: sessionState.isActive,
        stopRequested: sessionState.stopRequested,
      });
      return;
    }

    if (sessionState.awaitingStreamResume) {
      // Nothing said now would reach the patient; the resume asks Heather to
      // pick the call back up once the stream is back.
      logger.info('Skipping response request while the phone stream is reconnecting', {
        sessionId: sessionState.id,
        reason,
      });
      return;
    }

    if (sessionState.awaitingCallerFirstTurn) {
      logger.info('Skipping response request until patient speaks first', {
        sessionId: sessionState.id,
        reason,
      });
      return;
    }

    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) {
      logger.info('Skipping response request while call is ending', {
        sessionId: sessionState.id,
        reason,
        pendingConversationEnd: sessionState.pendingConversationEnd,
        scheduleEndAfterPlayback: sessionState.scheduleEndAfterPlayback,
      });
      return;
    }

    if (!shouldManuallyCreateResponseForReason(sessionState.voicePipeline, reason)) {
      sessionState.currentResponseReason = 'server_vad_auto:user_turn_complete';
      logger.info('Skipping manual response.create for realtime-auto patient turn', {
        callflowEvent: 'voice.response.auto_expected',
        sessionId: sessionState.id,
        pipeline: sessionState.voicePipeline,
        reason,
        createResponse: true,
        interruptResponse: true,
        docs: 'https://developers.openai.com/api/reference/resources/realtime/client-events#response-create',
      });
      return;
    }

    // In server VAD mode the Realtime service creates normal patient-turn
    // responses automatically, but function-call outputs are conversation items
    // that still need one explicit follow-up response.create to speak the result.
    // Docs: https://developers.openai.com/api/reference/resources/realtime/client-events#response-create

    if (!sessionState.openaiClient.isActive()) {
      this.queueResponseRequest(
        sessionState,
        reason,
        'realtime_client_inactive',
        options?.toolChoice
      );
      return;
    }

    if (sessionState.inputSpeechActive) {
      this.queueResponseRequest(sessionState, reason, 'caller_speaking', options?.toolChoice);
      return;
    }

    if (sessionState.postBargeInListeningLockout) {
      this.queueResponseRequest(sessionState, reason, 'post_barge_in_lockout', options?.toolChoice);
      return;
    }

    if (sessionState.pendingInterruptedToolCallCount > 0) {
      this.queueResponseRequest(
        sessionState,
        reason,
        'pending_interrupted_tool_call',
        options?.toolChoice
      );
      return;
    }

    // Generate-ahead: a queued post-tool continuation may start while the prior
    // turn's audio tail is still draining (see canGenerateAheadForQueued
    // continuation). In that case skip ONLY the playback-pending part of the gate
    // — every other guard (input speech, post-barge-in, interrupted tools, an
    // already-active/pending response) was checked above and still applies.
    const playbackTailBypass =
      options?.allowDuringPlaybackTail && this.canGenerateAheadForQueuedContinuation(sessionState);

    if (!playbackTailBypass && !this.canCreateResponseNow(sessionState)) {
      this.queueResponseRequest(
        sessionState,
        reason,
        'assistant_response_busy',
        options?.toolChoice
      );
      return;
    }

    sessionState.lastResponseRequestedAt = Date.now();
    sessionState.currentResponseReason = reason;
    sessionState.currentResponseCreatedAt = undefined;
    sessionState.currentFirstTokenAt = undefined;
    sessionState.responseCreatePending = true;

    // Per-turn createResponse options shared across every dispatch path below.
    const createResponseOptions =
      options?.toolChoice || options?.instructions
        ? {
            ...(options?.toolChoice ? { toolChoice: options.toolChoice } : {}),
            ...(options?.instructions ? { instructions: options.instructions } : {}),
          }
        : undefined;

    sessionState.openaiClient.createResponse(createResponseOptions);
    recordCallThinkingNudge(sessionState.id, reason, options?.instructions);

    this.logResponseRequested(sessionState, reason, options);
  }

  private logResponseRequested(
    sessionState: StreamingSessionState,
    reason: string,
    options?: { toolChoice?: 'auto' | 'none' | 'required'; instructions?: string }
  ): void {
    logger.info('Requested assistant response', {
      callflowEvent: 'voice.response.requested',
      sessionId: sessionState.id,
      pipeline: sessionState.voicePipeline,
      reason,
      manualPostToolResponse: reason.startsWith('function_result:'),
      toolChoice: options?.toolChoice,
      sinceSpeechStoppedMs: sessionState.lastSpeechStoppedAt
        ? (sessionState.lastResponseRequestedAt ?? Date.now()) - sessionState.lastSpeechStoppedAt
        : undefined,
      sinceTranscriptCompleteMs: sessionState.lastTranscriptCompleteAt
        ? (sessionState.lastResponseRequestedAt ?? Date.now()) -
          sessionState.lastTranscriptCompleteAt
        : undefined,
    });
  }

  private isStartupGreetingResponse(
    sessionState: StreamingSessionState,
    responseId?: string
  ): boolean {
    return !!responseId && responseId === sessionState.startupGreetingResponseId;
  }

  private releaseStartupGreetingResponseLock(
    sessionState: StreamingSessionState,
    responseId: string | undefined,
    trigger: string
  ): boolean {
    if (!this.isStartupGreetingResponse(sessionState, responseId)) {
      return false;
    }

    if (responseId === sessionState.currentResponseId) {
      sessionState.currentResponseId = undefined;
    }
    if (responseId === sessionState.pendingResponseDone?.responseId) {
      sessionState.pendingResponseDone = undefined;
    }
    if (responseId === sessionState.startupGreetingResponseId) {
      sessionState.startupGreetingResponseId = undefined;
    }

    sessionState.currentResponseReason = undefined;
    sessionState.currentResponseCreatedAt = undefined;
    sessionState.currentFirstTokenAt = undefined;
    sessionState.responseStartTimestampTwilio = undefined;
    sessionState.lastAssistantItemId = undefined;

    logger.info('Released startup greeting response lock', {
      sessionId: sessionState.id,
      responseId,
      trigger,
    });

    return true;
  }

  private clearPendingBargeInTimer(sessionState: StreamingSessionState) {
    if (sessionState.pendingBargeInTimer) {
      clearTimeout(sessionState.pendingBargeInTimer);
      sessionState.pendingBargeInTimer = undefined;
    }
  }

  private armBargeInDebounceTimer(
    sessionState: StreamingSessionState,
    holdMs: number,
    mode: 'audible' | 'pre_playback',
    onConfirmed: () => void
  ) {
    this.clearPendingBargeInTimer(sessionState);

    if (holdMs <= 0) {
      onConfirmed();
      return;
    }

    sessionState.pendingBargeInTimer = setTimeout(() => {
      sessionState.pendingBargeInTimer = undefined;

      if (!sessionState.isActive || sessionState.stopRequested || !sessionState.inputSpeechActive) {
        logger.info('Skipping debounced barge-in after speech ended', {
          sessionId: sessionState.id,
          holdMs,
          mode,
          isActive: sessionState.isActive,
          stopRequested: sessionState.stopRequested,
          inputSpeechActive: sessionState.inputSpeechActive,
        });
        return;
      }

      onConfirmed();
    }, holdMs);

    logger.info('Armed barge-in debounce timer', {
      sessionId: sessionState.id,
      holdMs,
      mode,
    });
  }

  private clearCallerFirstFallbackTimer(sessionState: StreamingSessionState) {
    if (sessionState.callerFirstFallbackTimer) {
      clearTimeout(sessionState.callerFirstFallbackTimer);
      sessionState.callerFirstFallbackTimer = undefined;
    }
  }

  /**
   * Realtime-auto caller-first: server VAD creating a response IS the caller
   * speaking first; the model owns the greeting. Sept 29 (session 782fe78a):
   * the caller's "Hello." finished transcribing while that greeting was already
   * playing and was dropped as noise, so `awaitingCallerFirstTurn` stayed set
   * and the full prompt (chart, protocol) was held until the NEXT transcript,
   * after the server had already started the reply to it on the bare bootstrap
   * prompt: "we'll wait a moment for the next instructions". The greeting still
   * runs on the bootstrap prompt (a session.update does not change a response
   * in flight); every reply after it gets the full prompt.
   */
  private beginModelOwnedCallerFirstConversation(
    sessionState: StreamingSessionState,
    responseId: string
  ) {
    if (
      !sessionState.awaitingCallerFirstTurn ||
      !isRealtimeAutoPipeline(sessionState.voicePipeline) ||
      sessionState.currentResponseReason !== 'server_vad_auto:user_turn_complete'
    ) {
      return;
    }

    sessionState.awaitingCallerFirstTurn = false;
    this.clearCallerFirstFallbackTimer(sessionState);
    logger.info('Caller spoke first; model greeting started, applying full prompt now', {
      callflowEvent: 'voice.caller_first.greeting_started',
      sessionId: sessionState.id,
      responseId,
      enrichmentApplied: !!sessionState.enrichmentApplied,
    });

    if (sessionState.enrichmentApplied || !sessionState.enrichmentPromise) return;
    void sessionState.enrichmentPromise
      .then(async (enrichment) => {
        if (!sessionState.isActive || sessionState.stopRequested || sessionState.enrichmentApplied) {
          return;
        }
        await this.applySessionEnrichment(sessionState, enrichment);
      })
      .catch((error) => {
        logger.error('Failed to apply session enrichment after caller-first greeting', error, {
          sessionId: sessionState.id,
        });
      });
  }

  /**
   * Arm a no-input safety net for caller-first mode. On an outbound call the
   * patient often waits for the caller to speak first, so without this both
   * sides sit in silence forever. If no clearly-transcribed patient utterance
   * clears `awaitingCallerFirstTurn` within the window, deliver the opening
   * greeting anyway. If the patient happens to be mid-utterance when the timer
   * fires, defer briefly rather than talk over them.
   */
  private armCallerFirstFallbackTimer(sessionState: StreamingSessionState) {
    if (!sessionState.awaitingCallerFirstTurn) {
      return;
    }
    this.clearCallerFirstFallbackTimer(sessionState);

    const delayMs = parseInt(process.env.VOICE_CALLER_FIRST_FALLBACK_MS || '2500', 10);

    sessionState.callerFirstFallbackTimer = setTimeout(() => {
      sessionState.callerFirstFallbackTimer = undefined;

      if (
        !sessionState.isActive ||
        sessionState.stopRequested ||
        !sessionState.awaitingCallerFirstTurn
      ) {
        return;
      }

      // The patient is speaking right now — don't talk over their "hello".
      // Re-arm a short follow-up; their transcript will normally clear the flag
      // first, but if it turns out to be noise we still recover from dead air.
      if (sessionState.inputSpeechActive) {
        logger.info('Caller-first fallback deferred; patient is speaking', {
          sessionId: sessionState.id,
        });
        sessionState.callerFirstFallbackTimer = setTimeout(() => {
          sessionState.callerFirstFallbackTimer = undefined;
          if (
            sessionState.isActive &&
            !sessionState.stopRequested &&
            sessionState.awaitingCallerFirstTurn &&
            !sessionState.inputSpeechActive
          ) {
            this.deliverCallerFirstFallbackGreeting(sessionState);
          }
        }, 1500);
        return;
      }

      this.deliverCallerFirstFallbackGreeting(sessionState);
    }, delayMs);

    logger.info('Armed caller-first no-input fallback timer', {
      sessionId: sessionState.id,
      delayMs,
    });
  }

  private deliverCallerFirstFallbackGreeting(sessionState: StreamingSessionState) {
    sessionState.awaitingCallerFirstTurn = false;
    // Drop the "do NOT speak until the patient talks" instruction before forcing
    // a greeting. Clearing awaitingCallerFirstTurn drops the APPENDED caller-first
    // block, but the greeting systemPrompt itself was built with
    // waitForCallerFirst=true and still bakes in "Do NOT speak until they say
    // something first" — which makes the forced response come back empty (the
    // dead-air bug). Swap the greeting prompt to its spoken variant (no wait
    // directive) so Heather actually delivers the opening line.
    const greetingConfig = sessionState.phaseConfig?.greeting;
    const swappedToSpokenGreeting = !!greetingConfig?.callerFirstSpokenPrompt;
    if (greetingConfig?.callerFirstSpokenPrompt) {
      greetingConfig.systemPrompt = greetingConfig.callerFirstSpokenPrompt;
      greetingConfig.callerFirstSpokenPrompt = undefined;
    }
    // Mirror the swap for the identity-gate prompt: while the caller is still
    // unverified, buildLiveSessionDirectives serves identityGatePrompt, so it
    // must also drop the caller-first wait directive or the forced greeting comes
    // back silent. Swap to the spoken gate variant (still PHI-free).
    if (greetingConfig?.identityGateSpokenPrompt) {
      greetingConfig.identityGatePrompt = greetingConfig.identityGateSpokenPrompt;
      greetingConfig.identityGateSpokenPrompt = undefined;
    }
    // Refresh live instructions so the swapped-in spoken greeting prompt is sent.
    // No-op if enrichment/phaseConfig isn't ready yet, in which case the bootstrap
    // prompt's opening instruction still applies.
    this.applyLiveSessionConfig(sessionState, 'caller_first_no_input_fallback');
    logger.info('Caller-first no-input fallback fired; delivering opening greeting', {
      sessionId: sessionState.id,
      swappedToSpokenGreeting,
    });
    // The session.update above (the spoken-greeting prompt swap) and a
    // response.create are otherwise sent in the same tick. OpenAI Realtime can
    // process response.create before the session.update is applied, so the
    // greeting would generate against the STALE "do NOT speak until the patient
    // talks" prompt and come back empty (total silence). Defer the response a
    // beat so the swapped prompt is applied first. Only matters when we actually
    // swapped the prompt; otherwise fire immediately.
    if (swappedToSpokenGreeting) {
      setTimeout(() => {
        if (!sessionState.isActive || sessionState.stopRequested) {
          return;
        }
        // If the patient started speaking in the meantime, let their turn drive
        // the response instead of forcing the greeting on top of them.
        if (sessionState.inputSpeechActive) {
          logger.info('Skipping deferred caller-first greeting; patient is speaking', {
            sessionId: sessionState.id,
          });
          return;
        }
        this.requestResponse(sessionState, 'initial_greeting_caller_first_fallback');
      }, CALLER_FIRST_GREETING_RESPONSE_DELAY_MS);
      return;
    }
    this.requestResponse(sessionState, 'initial_greeting_caller_first_fallback');
  }

  private engagePostBargeInLockout(sessionState: StreamingSessionState) {
    if (sessionState.postBargeInListeningLockout) {
      return;
    }

    sessionState.postBargeInListeningLockout = true;
    logger.info('Post-barge-in listening lockout engaged', {
      sessionId: sessionState.id,
    });
  }

  private releasePostBargeInLockout(sessionState: StreamingSessionState, trigger: string) {
    if (!sessionState.postBargeInListeningLockout) {
      return;
    }

    sessionState.postBargeInListeningLockout = false;
    logger.info('Post-barge-in listening lockout released', {
      sessionId: sessionState.id,
      trigger,
    });
  }

  private clearActiveResponseTracking(
    sessionState: StreamingSessionState,
    cancelledResponseId?: string
  ) {
    if (
      cancelledResponseId &&
      sessionState.currentResponseId &&
      sessionState.currentResponseId !== cancelledResponseId
    ) {
      return;
    }

    sessionState.currentResponseId = undefined;
    sessionState.currentResponseReason = undefined;
    sessionState.currentResponseCreatedAt = undefined;
    sessionState.currentFirstTokenAt = undefined;
    sessionState.responseCreatePending = false;
  }

  private isAssistantInPlaybackTailGrace(sessionState: StreamingSessionState): boolean {
    if (
      playbackTailGraceMs <= 0 ||
      !sessionState.pendingResponseDone ||
      !!sessionState.currentResponseId ||
      sessionState.outboundAudioQueue.length > 0 ||
      sessionState.outboundAudioRemainder.buffer.length > 0 ||
      sessionState.synthResponsesInFlight.size > 0 ||
      sessionState.ttsStreamer.getIsPlaying()
    ) {
      return false;
    }

    const remainingPlaybackMs = Math.max(
      0,
      sessionState.audioSentMs - sessionState.audioPlaybackMs
    );
    return remainingPlaybackMs > 0 && remainingPlaybackMs <= playbackTailGraceMs;
  }

  /**
   * True when a QUEUED assistant response (a post-tool continuation) may start
   * generating NOW even though the prior turn's audio is still draining to
   * Twilio, because only that audio tail is left and it's within the
   * generate-ahead window. Starting here lets the next question's generation +
   * synthesis overlap the remaining playback, so its audio lands right as the
   * current audio ends — no mid-conversation dead air.
   *
   * Safety: only when nothing else blocks a response (no current/ pending
   * response, no synth in flight, no active input speech, not in barge-in), so
   * the early start can never collide with another response or talk over the
   * patient. The remaining audio keeps playing on its own; we are only
   * pre-warming the LLM, not cancelling the tail.
   */
  private canGenerateAheadForQueuedContinuation(sessionState: StreamingSessionState): boolean {
    // pendingResponseDone is EXPECTED here — it's the just-finished turn whose
    // audio tail is still draining. We deliberately allow it (that's the whole
    // point: start the next turn while that tail plays out). currentResponseId /
    // responseCreatePending / synthInFlight would mean a response is still being
    // generated or synthesized, which we must NOT race.
    if (
      generateAheadMs <= 0 ||
      !sessionState.queuedResponseReason ||
      sessionState.currentResponseId ||
      sessionState.responseCreatePending ||
      sessionState.synthResponsesInFlight.size > 0 ||
      sessionState.inputSpeechActive ||
      sessionState.postBargeInListeningLockout ||
      sessionState.pendingInterruptedToolCallCount > 0
    ) {
      return false;
    }

    // Only fire for a post-tool continuation — the gap-prone case. Other queued
    // reasons (caller spoke, client reconnect, etc.) keep the normal full-drain
    // behavior.
    if (!sessionState.queuedResponseReason.startsWith('function_result:')) {
      return false;
    }

    const remainingPlaybackMs = Math.max(
      0,
      sessionState.audioSentMs - sessionState.audioPlaybackMs
    );
    return remainingPlaybackMs > 0 && remainingPlaybackMs <= generateAheadMs;
  }

  private triggerAudibleBargeIn(
    sessionState: StreamingSessionState,
    deps: {
      openaiClient: VoiceInputClient;
      turnManager: TurnManager;
      ttsStreamer: TTSStreamer;
      syncPendingInterruptedToolTracking: () => void;
    }
  ) {
    const {
      openaiClient,
      turnManager,
      ttsStreamer,
      syncPendingInterruptedToolTracking,
    } = deps;
    const sessionId = sessionState.id;
    // Voice noise guard: what the caller heard of her item, read before the
    // playback state is reset below.
    const truncateItemId = sessionState.noiseGuard ? sessionState.lastAssistantItemId : undefined;
    const truncatePlayedMs = sessionState.noiseGuard
      ? playedMsForTruncate({
          latestMediaTimestamp: sessionState.latestMediaTimestamp,
          responseStartTimestampTwilio: sessionState.responseStartTimestampTwilio,
        })
      : null;

    sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;
    sessionState.pendingCancelledResponseRetryReason = undefined;
    sessionState.interruptionCount += 1;
    sessionState.bargeInActive = true;
    this.engagePostBargeInLockout(sessionState);

    const cancelledResponseId = sessionState.currentResponseId;
    this.maybeArmEdOpeningRedelivery(
      sessionState,
      cancelledResponseId ?? sessionState.pendingResponseDone?.responseId,
      'audible_barge_in'
    );

    logger.info('🚨 BARGE-IN DETECTED', {
      callflowEvent: 'voice.barge_in.detected',
      sessionId,
      streamSid: sessionState.streamSid,
      interruptionCount: sessionState.interruptionCount,
      cancelledResponseId,
      lastAssistantItemId: sessionState.lastAssistantItemId,
      pendingMarks: sessionState.pendingMarkNames.length,
      outboundAudioChunkCount: sessionState.outboundAudioChunkCount,
      audioPlaybackMs: sessionState.audioPlaybackMs,
      latestMediaTimestamp: sessionState.latestMediaTimestamp,
      responseStartTimestampTwilio: sessionState.responseStartTimestampTwilio,
      speechDurationMs: sessionState.speechStartedAt
        ? Date.now() - sessionState.speechStartedAt
        : undefined,
    });

    sessionState.pendingInterruptedToolResponseId = cancelledResponseId;
    sessionState.pendingResponseDone = undefined;
    this.clearActiveResponseTracking(sessionState, cancelledResponseId);
    syncPendingInterruptedToolTracking();

    this.clearTwilioBuffer(sessionState);
    ttsStreamer.cancel();
    this.resetPlaybackState(sessionState);
    if (cancelledResponseId) {
      sessionState.synthResponsesInFlight.delete(cancelledResponseId);
    }
    if (cancelledResponseId && !isRealtimeAutoPipeline(sessionState.voicePipeline)) {
      openaiClient.cancelResponse();
      logger.info('Sent OpenAI cancel after barge-in', {
        sessionId,
        interruptionCount: sessionState.interruptionCount,
        currentResponseId: cancelledResponseId,
      });
    } else if (cancelledResponseId && sessionState.noiseGuard) {
      // Voice noise guard: OpenAI no longer stops her on its own, so the
      // bridge does, after the debounce, and trims her item to what was heard.
      openaiClient.cancelResponse();
      if (truncateItemId && truncatePlayedMs !== null) {
        openaiClient.truncateResponse(truncateItemId, 0, truncatePlayedMs);
      }
      this.noiseGuardStats(sessionState).bargeIns += 1;
      logger.info('Noise guard barge-in: cancelled and truncated after sustained speech', {
        callflowEvent: 'voice.noise_guard.barge_in',
        sessionId,
        interruptionCount: sessionState.interruptionCount,
        currentResponseId: cancelledResponseId,
        truncatePlayedMs,
      });
    } else if (cancelledResponseId) {
      logger.info('Realtime-auto barge-in: model owns interruption; Twilio buffer cleared', {
        sessionId,
        interruptionCount: sessionState.interruptionCount,
        currentResponseId: cancelledResponseId,
      });
    } else {
      logger.info('Skipped OpenAI cancel after barge-in because no response is active', {
        sessionId,
        interruptionCount: sessionState.interruptionCount,
      });
    }
    this.releaseStartupGreetingResponseLock(sessionState, cancelledResponseId, 'audible_barge_in');

    if (turnManager.getState() === 'SPEAKING') {
      turnManager.onBargeIn();
    } else {
      turnManager.transitionTo('LISTENING');
    }
  }

  private triggerPrePlaybackBargeIn(
    sessionState: StreamingSessionState,
    deps: {
      openaiClient: VoiceInputClient;
      turnManager: TurnManager;
      ttsStreamer: TTSStreamer;
      syncPendingInterruptedToolTracking: () => void;
    }
  ) {
    const {
      openaiClient,
      turnManager,
      ttsStreamer,
      syncPendingInterruptedToolTracking,
    } = deps;

    sessionState.bargeInActive = true;
    this.engagePostBargeInLockout(sessionState);

    const cancelledResponseId = sessionState.currentResponseId;
    const responseReason = sessionState.currentResponseReason;
    this.maybeArmEdOpeningRedelivery(
      sessionState,
      cancelledResponseId ?? sessionState.pendingResponseDone?.responseId,
      'pre_playback_barge_in'
    );
    sessionState.pendingInterruptedToolResponseId = cancelledResponseId;
    sessionState.pendingResponseDone = undefined;
    this.clearActiveResponseTracking(sessionState, cancelledResponseId);
    syncPendingInterruptedToolTracking();

    logger.info('Handling user speech before assistant playback', {
      sessionId: sessionState.id,
      cancelledResponseId,
      responseReason,
    });

    this.clearTwilioBuffer(sessionState);
    if (cancelledResponseId) {
      sessionState.synthResponsesInFlight.delete(cancelledResponseId);
      if (isRealtimeAutoPipeline(sessionState.voicePipeline) && sessionState.noiseGuard) {
        openaiClient.cancelResponse();
        this.noiseGuardStats(sessionState).bargeIns += 1;
        logger.info('Noise guard pre-playback barge-in: cancelled after sustained speech', {
          callflowEvent: 'voice.noise_guard.barge_in_pre_playback',
          sessionId: sessionState.id,
          cancelledResponseId,
        });
      } else if (isRealtimeAutoPipeline(sessionState.voicePipeline)) {
        logger.info('Realtime-auto pre-playback barge-in: model owns interruption', {
          sessionId: sessionState.id,
          cancelledResponseId,
        });
      } else {
        openaiClient.cancelResponse();
        logger.info('Sent OpenAI cancel after pre-playback barge-in', {
          sessionId: sessionState.id,
          cancelledResponseId,
        });
      }
    } else {
      logger.info(
        'Skipped OpenAI cancel after pre-playback barge-in because no response is active',
        {
          sessionId: sessionState.id,
          responseReason,
        }
      );
    }

    this.releaseStartupGreetingResponseLock(
      sessionState,
      cancelledResponseId,
      'speech_started_before_playback'
    );

    ttsStreamer.cancel();
    this.resetPlaybackState(sessionState);

    if (turnManager.getState() === 'SPEAKING') {
      turnManager.onBargeIn();
    } else {
      turnManager.transitionTo('LISTENING');
    }
  }

  private supersedeAssistantOutputForCompletedTranscript(
    sessionState: StreamingSessionState,
    deps: {
      openaiClient: VoiceInputClient;
      turnManager: TurnManager;
      ttsStreamer: TTSStreamer;
      syncPendingInterruptedToolTracking: () => void;
      transcript: string;
      /** OpenAI user input item id of this completed transcript (P0-9). */
      itemId?: string;
    }
  ): boolean {
    if (!this.isAssistantOutputActive(sessionState)) {
      return false;
    }

    // Voice noise guard: a blip (a short sound over Heather) was already judged
    // not to be an interruption; its late transcript must not flush her audio.
    if (sessionState.noiseGuard && deps.itemId && sessionState.noiseBlipItemIds?.has(deps.itemId)) {
      this.noiseGuardStats(sessionState).transcriptFlushesSkipped += 1;
      logger.info('Noise guard: blip transcript does not supersede Heather', {
        callflowEvent: 'voice.noise_guard.blip_transcript_kept_playing',
        sessionId: sessionState.id,
        itemId: deps.itemId,
        transcriptLength: deps.transcript.length,
      });
      return false;
    }

    // A completed transcript should only supersede assistant output the caller
    // could plausibly be hearing. Pre-playback turns are handled by the
    // speech_started debounce path instead; canceling them here turns valid
    // follow-ups into silence before synthesis/playback can begin.
    if (!this.hasAudibleAssistantOutput(sessionState)) {
      logger.info('Ignoring completed transcript supersede for pre-playback assistant response', {
        sessionId: sessionState.id,
        currentResponseId: sessionState.currentResponseId,
        pendingResponseDone: sessionState.pendingResponseDone?.responseId,
        turnState: sessionState.turnManager.getState(),
        ttsPlaying: sessionState.ttsStreamer.getIsPlaying(),
        pendingMarks: sessionState.pendingMarkNames.length,
        outboundAudioChunkCount: sessionState.outboundAudioChunkCount,
        audioSentMs: sessionState.audioSentMs,
        audioPlaybackMs: sessionState.audioPlaybackMs,
      });
      return false;
    }

    // P0-9 (ED lane): server VAD already created the response to this user
    // item and its first audio is playing; the item's completed transcript
    // simply landed 40-160 ms later (Sept 28, session 9eef6725). That is the
    // same turn, not an interruption — flushing Twilio here deleted the start
    // of the correct reply. A transcript for a newer item still supersedes.
    // VOICE_SAME_TURN_LATE_TRANSCRIPT_GUARD=false restores the old behavior.
    const audibleResponseId = sessionState.currentResponseId ?? sessionState.pendingResponseDone?.responseId;
    const edLateTranscriptGuard =
      sessionState.voiceProtocol === 'ed_discharge' &&
      (process.env.VOICE_SAME_TURN_LATE_TRANSCRIPT_GUARD ?? '').trim().toLowerCase() !== 'false';
    if (
      edLateTranscriptGuard &&
      deps.itemId !== undefined &&
      deps.itemId === sessionState.responseAnswersUserItemId &&
      audibleResponseId === sessionState.responseAnswersUserItemResponseId
    ) {
      const now = Date.now();
      logger.info('Completed transcript belongs to the turn already being answered; not superseding', {
        callflowEvent: 'voice.transcript.same_turn_late',
        sessionId: sessionState.id,
        responseId: audibleResponseId,
        itemId: deps.itemId,
        msAfterFirstAudio: sessionState.playbackStartedAt ? now - sessionState.playbackStartedAt : undefined,
        msAfterResponseCreated: sessionState.currentResponseCreatedAt
          ? now - sessionState.currentResponseCreatedAt
          : undefined,
        msAfterSpeechStopped: sessionState.lastSpeechStoppedAt
          ? now - sessionState.lastSpeechStoppedAt
          : undefined,
        pendingMarks: sessionState.pendingMarkNames.length,
        ttsPlaying: sessionState.ttsStreamer.getIsPlaying(),
      });
      return false;
    }

    // Sept 29 (session 05977a0a): the same race, further back. "I have it at
    // home" finished transcribing 18 s late, while Heather was playing her reply
    // to the patient's NEXT utterance. It flushed 19 s of that reply and nothing
    // followed. An item committed before the audible response was created was
    // already in the model's input, so its transcript is never an interruption.
    if (
      edLateTranscriptGuard &&
      sessionState.transcriptCorrelation?.itemCommittedBeforeResponse(deps.itemId, audibleResponseId) ===
        true
    ) {
      logger.info('Completed transcript is for an item the model already heard; not superseding', {
        callflowEvent: 'voice.transcript.stale_item_late',
        sessionId: sessionState.id,
        responseId: audibleResponseId,
        itemId: deps.itemId,
        msAfterFirstAudio: sessionState.playbackStartedAt
          ? Date.now() - sessionState.playbackStartedAt
          : undefined,
        pendingMarks: sessionState.pendingMarkNames.length,
      });
      return false;
    }

    const {
      openaiClient,
      turnManager,
      ttsStreamer,
      syncPendingInterruptedToolTracking,
      transcript,
    } = deps;
    const supersededResponseId = sessionState.currentResponseId;
    const previousQueuedReason = sessionState.queuedResponseReason;
    this.maybeArmEdOpeningRedelivery(
      sessionState,
      supersededResponseId ?? sessionState.pendingResponseDone?.responseId,
      'transcript_supersede'
    );

    sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;
    sessionState.pendingCancelledResponseRetryReason = undefined;
    sessionState.queuedResponseReason = undefined;
    sessionState.interruptionCount += 1;
    sessionState.bargeInActive = true;
    sessionState.pendingInterruptedToolResponseId = supersededResponseId;
    sessionState.pendingResponseDone = undefined;
    syncPendingInterruptedToolTracking();

    logger.info('Superseding assistant output after completed user transcript', {
      sessionId: sessionState.id,
      streamSid: sessionState.streamSid,
      transcriptLength: transcript.length,
      currentResponseId: sessionState.currentResponseId,
      supersededResponseId,
      lastAssistantItemId: sessionState.lastAssistantItemId,
      pendingMarks: sessionState.pendingMarkNames.length,
      outboundAudioChunkCount: sessionState.outboundAudioChunkCount,
      queuedResponseReason: previousQueuedReason,
      turnState: turnManager.getState(),
      ttsPlaying: ttsStreamer.getIsPlaying(),
    });

    this.clearTwilioBuffer(sessionState);
    ttsStreamer.cancel();
    this.resetPlaybackState(sessionState);

    const cancelledResponseId = sessionState.currentResponseId;
    this.clearActiveResponseTracking(sessionState, cancelledResponseId);
    if (cancelledResponseId) {
      sessionState.synthResponsesInFlight.delete(cancelledResponseId);
    }
    if (cancelledResponseId && !isRealtimeAutoPipeline(sessionState.voicePipeline)) {
      openaiClient.cancelResponse();
      logger.info('Sent OpenAI cancel after completed transcript superseded assistant output', {
        sessionId: sessionState.id,
        cancelledResponseId,
        supersededResponseId,
      });
    } else if (cancelledResponseId) {
      logger.info('Realtime-auto transcript supersede: model owns interruption', {
        sessionId: sessionState.id,
        cancelledResponseId,
        supersededResponseId,
      });
    } else {
      logger.info(
        'Skipped OpenAI cancel after completed transcript supersede because no response is active',
        {
          sessionId: sessionState.id,
          supersededResponseId,
        }
      );
    }
    this.releaseStartupGreetingResponseLock(
      sessionState,
      cancelledResponseId,
      'completed_transcript_supersede'
    );

    if (turnManager.getState() === 'SPEAKING') {
      turnManager.onBargeIn();
    } else {
      turnManager.transitionTo('LISTENING');
    }

    return true;
  }

  private canCreateResponseNow(sessionState: StreamingSessionState): boolean {
    return (
      !sessionState.inputSpeechActive &&
      !sessionState.postBargeInListeningLockout &&
      !sessionState.responseCreatePending &&
      !sessionState.currentResponseId &&
      !sessionState.pendingResponseDone &&
      sessionState.pendingInterruptedToolCallCount === 0 &&
      !this.hasPendingPlayback(sessionState)
    );
  }

  private queueResponseRequest(
    sessionState: StreamingSessionState,
    reason: string,
    blockedBy:
      | 'assistant_response_busy'
      | 'realtime_client_inactive'
      | 'caller_speaking'
      | 'pending_interrupted_tool_call'
      | 'post_barge_in_lockout',
    toolChoice?: 'auto' | 'none' | 'required'
  ) {
    const previousReason = sessionState.queuedResponseReason;
    sessionState.queuedResponseReason = reason;
    sessionState.queuedResponseToolChoice = toolChoice;

    logger.info('Queued assistant response request', {
      sessionId: sessionState.id,
      reason,
      previousReason,
      blockedBy,
      inputSpeechActive: sessionState.inputSpeechActive,
      responseCreatePending: sessionState.responseCreatePending,
      currentResponseId: sessionState.currentResponseId,
      pendingResponseDone: !!sessionState.pendingResponseDone,
      pendingInterruptedToolCallCount: sessionState.pendingInterruptedToolCallCount,
      hasPendingPlayback: this.hasPendingPlayback(sessionState),
    });
  }

  private maybeFlushQueuedResponseRequest(sessionState: StreamingSessionState, trigger: string) {
    if (!sessionState.queuedResponseReason) {
      return;
    }

    if (!sessionState.openaiClient.isActive()) {
      logger.info('Queued assistant response still waiting for realtime connection', {
        sessionId: sessionState.id,
        trigger,
        reason: sessionState.queuedResponseReason,
      });
      return;
    }

    // Normally a queued response waits for the prior turn to fully finish. But a
    // post-tool continuation may start a touch early — while only the audio tail
    // is still draining — so its generation overlaps the tail and there's no gap.
    const generateAhead = this.canGenerateAheadForQueuedContinuation(sessionState);

    if (!generateAhead && !this.canCreateResponseNow(sessionState)) {
      logger.info('Queued assistant response still blocked', {
        sessionId: sessionState.id,
        trigger,
        reason: sessionState.queuedResponseReason,
        inputSpeechActive: sessionState.inputSpeechActive,
        responseCreatePending: sessionState.responseCreatePending,
        currentResponseId: sessionState.currentResponseId,
        pendingResponseDone: !!sessionState.pendingResponseDone,
        pendingInterruptedToolCallCount: sessionState.pendingInterruptedToolCallCount,
        hasPendingPlayback: this.hasPendingPlayback(sessionState),
      });
      return;
    }

    const queuedReason = sessionState.queuedResponseReason;
    const queuedToolChoice = sessionState.queuedResponseToolChoice;
    sessionState.queuedResponseReason = undefined;
    sessionState.queuedResponseToolChoice = undefined;

    logger.info('Flushing queued assistant response request', {
      sessionId: sessionState.id,
      trigger,
      reason: queuedReason,
      toolChoice: queuedToolChoice,
      generateAhead,
      remainingPlaybackMs: generateAhead
        ? Math.max(0, sessionState.audioSentMs - sessionState.audioPlaybackMs)
        : undefined,
    });

    this.requestResponse(sessionState, queuedReason, {
      toolChoice: queuedToolChoice,
      allowDuringPlaybackTail: generateAhead,
    });
  }

  private isSuppressedResponse(sessionState: StreamingSessionState, responseId?: string): boolean {
    return !!responseId && sessionState.suppressedResponseIds.has(responseId);
  }

  private clearInterruptedResponse(sessionState: StreamingSessionState, responseId?: string): void {
    if (!responseId || responseId === sessionState.interruptedResponseId) {
      sessionState.interruptedResponseId = undefined;
    }
  }

  private finalizeStalePendingResponseBeforeNewResponse(
    sessionState: StreamingSessionState,
    newResponseId: string
  ): void {
    const pending = sessionState.pendingResponseDone;
    if (!pending || pending.responseId === newResponseId || sessionState.currentResponseId) {
      return;
    }

    logger.info('Finalizing stale pending assistant turn before accepting new response', {
      sessionId: sessionState.id,
      pendingResponseId: pending.responseId,
      newResponseId,
      queuedResponseReason: sessionState.queuedResponseReason,
      pendingMarks: sessionState.pendingMarkNames.length,
      synthResponsesInFlight: sessionState.synthResponsesInFlight.size,
    });

    void this.finalizeAssistantTurn(sessionState).catch((error) => {
      logger.error('Failed to finalize stale pending assistant turn', error, {
        sessionId: sessionState.id,
        pendingResponseId: pending.responseId,
        newResponseId,
      });
    });
  }

  private getInitialPhase(_greetingAlreadySpoken: boolean): VoiceConversationPhase {
    return INITIAL_VOICE_PHASE;
  }

  private getPhaseConfigMetrics(phaseConfig: VoicePhaseConfigSet): PhaseConfigMetrics {
    return {
      greeting: {
        promptLength: phaseConfig.greeting.systemPrompt.length,
        toolCount: phaseConfig.greeting.realtimeTools.length,
      },
      assessment: {
        promptLength: phaseConfig.assessment.systemPrompt.length,
        toolCount: phaseConfig.assessment.realtimeTools.length,
      },
      behavioral: {
        promptLength: phaseConfig.behavioral.systemPrompt.length,
        toolCount: phaseConfig.behavioral.realtimeTools.length,
      },
      coaching: {
        promptLength: phaseConfig.coaching.systemPrompt.length,
        toolCount: phaseConfig.coaching.realtimeTools.length,
      },
      wrap_up: {
        promptLength: phaseConfig.wrap_up.systemPrompt.length,
        toolCount: phaseConfig.wrap_up.realtimeTools.length,
      },
    };
  }

  private scheduleToolFollowUpDirective(
    sessionState: StreamingSessionState,
    functionName: string,
    _result: unknown
  ) {
    logger.debug('Heather 2 post-tool server follow-up directive disabled', {
      sessionId: sessionState.id,
      functionName,
    });
  }

  /**
   * P1-1 (Sept 28): Heather's own create_escalation succeeded. On an AT-HOME ED
   * call at urgent or emergency, record the level and push the disposition lock
   * into the live instructions. Never the in-ED teach-back session, never HF,
   * and never from the 9-1-1 safety net or the escalation listener (they do not
   * come through this tool result).
   */
  private maybeLockEdDisposition(sessionState: StreamingSessionState, rawArgs: unknown, result?: unknown): void {
    if (sessionState.voiceProtocol !== 'ed_discharge' || sessionState.edTeachBackSession) {
      return;
    }
    // R1 final L-07 (ED_WHERE_TO_GO): lock only when the patient was sent to
    // the ED or 911 now (the tool result says the routine agenda is over), never
    // for an alert that leaves the call going (a refill, the office, their doctor).
    if (isEdWhereToGoEnabled()) {
      const guidance = (result as { followUpGuidance?: { continueNormalAgenda?: unknown } } | null | undefined)?.followUpGuidance;
      if (!guidance || guidance.continueNormalAgenda !== false) return;
    }
    let level: unknown;
    try {
      const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
      level = (args as { level?: unknown } | null | undefined)?.level;
    } catch {
      return;
    }
    if (level !== 'urgent' && level !== 'emergency') {
      return;
    }
    if (sessionState.edDispositionLockLevel === 'emergency' || sessionState.edDispositionLockLevel === level) {
      return;
    }
    sessionState.edDispositionLockLevel = level;
    logger.info('ED disposition lock engaged after an escalation', {
      callflowEvent: 'voice.ed.disposition_lock',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      level,
    });
    this.applyLiveSessionConfig(sessionState, 'ed_disposition_lock');
  }

  private clearToolFollowUpDirective(sessionState: StreamingSessionState, trigger: string) {
    if (!sessionState.toolFollowUpDirective) {
      return;
    }
    sessionState.toolFollowUpDirective = undefined;
    this.applyLiveSessionConfig(sessionState, trigger);
  }

  /**
   * Arm the post-tool dead-air watchdog. Called for every tool result handed back
   * to the model, including the branches that deliberately decline to continue the
   * turn — those branches are correct when something else will speak, and this is
   * the net for when nothing does. Disarmed by clearPostToolDeadAirWatchdog as
   * soon as a response is created, so the normal path never reaches the timer.
   */
  private armPostToolDeadAirWatchdog(
    sessionState: StreamingSessionState,
    reason: string,
    attempt = 0
  ) {
    if (postToolWatchdogMs <= 0 || !sessionState.isActive || sessionState.stopRequested) {
      return;
    }

    if (sessionState.postToolDeadAirTimer) {
      clearTimeout(sessionState.postToolDeadAirTimer);
    }

    if (attempt === 0) {
      sessionState.postToolDeadAirPlaybackSignature = undefined;
    }

    sessionState.postToolDeadAirReason = reason;
    sessionState.postToolDeadAirAttempt = attempt;
    sessionState.postToolDeadAirTimer = setTimeout(
      () => this.evaluatePostToolDeadAir(sessionState),
      attempt === 0 ? postToolWatchdogMs : postToolWatchdogRecheckMs
    );
  }

  /**
   * One watchdog check. Re-arms while the turn is legitimately busy rather than
   * standing down, because the first version of this bailed out silently on the
   * first blocked check and so never recovered the 2026-07-31 17:56 stall — and
   * left no log saying why. Every decision here is logged.
   */
  private evaluatePostToolDeadAir(sessionState: StreamingSessionState) {
    sessionState.postToolDeadAirTimer = undefined;
    const armedReason = sessionState.postToolDeadAirReason ?? 'unknown';
    const attempt = sessionState.postToolDeadAirAttempt ?? 0;

    const stand = (why: string) => {
      logger.debug('Post-tool dead-air watchdog standing down', {
        sessionId: sessionState.id,
        armedReason,
        attempt,
        why,
      });
      sessionState.postToolDeadAirReason = undefined;
      sessionState.postToolDeadAirAttempt = undefined;
      sessionState.postToolDeadAirPlaybackSignature = undefined;
    };

    if (!sessionState.isActive || sessionState.stopRequested) return stand('session_stopped');
    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) {
      return stand('conversation_ending');
    }

    // Playback that is still ADVANCING means Heather is genuinely mid-sentence.
    // Playback that is pending but frozen is itself the stall, so compare a
    // progress signature against the previous check instead of blocking outright.
    const playbackSignature = `${sessionState.pendingMarkNames.length}:${sessionState.outboundAudioChunkCount}:${sessionState.outboundAudioQueue.length}`;
    const playbackPending = this.hasPendingPlayback(sessionState);
    const playbackAdvancing =
      playbackPending && playbackSignature !== sessionState.postToolDeadAirPlaybackSignature;
    sessionState.postToolDeadAirPlaybackSignature = playbackSignature;

    const blockers: string[] = [];
    if (sessionState.currentResponseId) blockers.push('response_generating');
    if (sessionState.responseCreatePending) blockers.push('response_create_pending');
    if (sessionState.inputSpeechActive) blockers.push('caller_speaking');
    if (sessionState.pendingInterruptedToolCallCount > 0) blockers.push('interrupted_tool_pending');
    if (playbackAdvancing) blockers.push('playback_advancing');

    // A queued continuation that never flushed is a stall wearing a disguise —
    // nudge the flush rather than treating the queue as proof of health.
    if (sessionState.queuedResponseReason) {
      this.maybeFlushQueuedResponseRequest(sessionState, 'post_tool_dead_air_watchdog');
      // Flushed: requestResponse asked for the continuation, so the turn is
      // moving. Its clearPostToolDeadAirWatchdog was a no-op (this check had
      // already taken the timer), so stand down here. Re-arming instead fired a
      // SECOND continuation once the first finished playing (Sept 29, session
      // 05977a0a: Heather re-taught the same return precautions twice).
      if (!sessionState.queuedResponseReason) return stand('queued_response_flushed');
      blockers.push('response_queued');
    }

    if (blockers.length > 0) {
      if (attempt >= postToolWatchdogMaxAttempts) {
        logger.warn('Post-tool dead-air watchdog gave up while turn stayed busy', {
          callflowEvent: 'voice.tool.dead_air_gave_up',
          sessionId: sessionState.id,
          armedReason,
          attempt,
          blockers,
          turnState: sessionState.turnManager.getState(),
        });
        return stand('max_attempts');
      }
      this.armPostToolDeadAirWatchdog(sessionState, armedReason, attempt + 1);
      return;
    }

    logger.warn('Post-tool dead air detected; recovering the turn', {
      callflowEvent: 'voice.tool.dead_air_recovered',
      sessionId: sessionState.id,
      armedReason,
      attempt,
      playbackPending,
      turnState: sessionState.turnManager.getState(),
    });

    sessionState.postToolDeadAirReason = undefined;
    sessionState.postToolDeadAirAttempt = undefined;
    sessionState.postToolDeadAirPlaybackSignature = undefined;
    this.requestResponse(sessionState, `post_tool_dead_air:${armedReason}`);
  }

  /**
   * Safety net: page the care team whenever Heather tells a patient to call 9-1-1
   * or get to an ER now, whether or not she also called create_escalation.
   *
   * Fires at most once per call. If she DID raise her own emergency escalation for
   * the same episode, that one stands and this stays quiet — the point is to close
   * the gap where an emergency instruction is spoken and nothing is paged, not to
   * double-page a correctly handled emergency.
   */
  private async ensureEmergencyReferralEscalation(
    sessionState: StreamingSessionState,
    assistantText: string | undefined
  ) {
    if (sessionState.emergencyReferralEscalated || !sessionState.patientId) return;

    // Every lane: a 9-1-1 sentence phrased as teaching ("chest pain means call
    // 911", "for any of those, call 9-1-1") is teaching unless the patient's
    // last turn may describe something happening now. ED lane also reads
    // teach-back questions and carried conditions as teaching.
    // VOICE_911_SAFETY_NET_TEACHING_AWARE=false restores the sentence-only
    // detector for every lane.
    const teachingAware =
      (process.env.VOICE_911_SAFETY_NET_TEACHING_AWARE ?? '').trim().toLowerCase() !== 'false';
    const edLane = sessionState.voiceProtocol === 'ed_discharge';
    let detection;
    if (teachingAware) {
      const exchange = this.latestPatientExchange(sessionState);
      const context = {
        patientReportedEmergency: patientTurnMayReportEmergency(
          exchange.patientTurn,
          exchange.priorAssistantTurn,
          // ED lane (WS-C, switch-gated inside): the one-pass warning-signs questions.
          ...(edLane ? [{ edLane: true }] : [])
        ),
      };
      detection = detectEmergencyReferral(
        assistantText,
        edLane
          ? { lane: 'ed_discharge', inEdSession: sessionState.edTeachBackSession === true, context }
          : { context }
      );
    } else {
      detection = detectEmergencyReferral(assistantText);
    }
    if (!detection.detected) return;

    // In-ED teach-back: the patient is standing in the emergency department and
    // Heather is teaching return precautions. Taught / conditional 9-1-1 never
    // pages here (not even with VOICE_911_ESCALATION_INCLUDE_CONDITIONAL); an
    // IMMEDIATE instruction is not conditional and still pages below.
    if (teachingAware && edLane && detection.conditional && sessionState.edTeachBackSession) {
      logger.info('In-ED teach-back taught 9-1-1 guidance (not escalated)', {
        callflowEvent: 'voice.emergency_referral.in_ed_teaching',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
      });
      return;
    }

    // Contingent advice ("if your breathing gets much worse, call 9-1-1") appears
    // verbatim in approved coaching scripts, so it is logged but not paged unless
    // explicitly opted in.
    if (detection.conditional && !emergencyReferralIncludesConditional) {
      logger.info('Heather gave conditional 9-1-1 guidance (not escalated)', {
        callflowEvent: 'voice.emergency_referral.conditional',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        sentence: detection.sentence,
      });
      return;
    }

    if (sessionState.emergencyEscalationCreated) {
      // Claim the one-shot: the instruction is covered, later turns stay quiet too.
      sessionState.emergencyReferralEscalated = true;
      logger.info('9-1-1 instruction already covered by an emergency escalation', {
        callflowEvent: 'voice.emergency_referral.already_escalated',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        sentence: detection.sentence,
      });
      return;
    }

    // 2026-11-22: the alert level rests on the PATIENT's words, not on Heather's
    // sentence. An emergency needs a recent patient turn carrying an emergency
    // sign; without one the care team gets a non-paging review alert that says
    // so (see emergency-referral-evidence.ts). A later, supported instruction on
    // the same call still pages: the review has its own one-shot.
    // VOICE_911_SAFETY_NET_PATIENT_RECHECK=false restores the sentence-only page.
    const patientRecheck =
      (process.env.VOICE_911_SAFETY_NET_PATIENT_RECHECK ?? '').trim().toLowerCase() !== 'false';
    const evidence = patientRecheck
      ? patientWordsSupportEmergency(this.recentPatientTurns(sessionState))
      : null;

    if (evidence && !evidence.supported) {
      if (sessionState.emergencyReferralReviewRaised) return;
      sessionState.emergencyReferralReviewRaised = true;
      logger.warn('Heather gave a 9-1-1 instruction the patient\'s words do not support; raising a review alert', {
        callflowEvent: 'voice.emergency_referral.unsupported',
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
        conditional: detection.conditional,
        sentence: detection.sentence,
      });
      try {
        const reviewId = await this.raiseEmergencyReferralEscalation(
          sessionState,
          {
            promptType: EMERGENCY_REFERRAL_PROMPT_TYPE,
            level: 'urgent',
            reason: buildUnsupportedReferralReason(detection.sentence),
            patientMessage: '',
          },
          assistantText ?? ''
        );
        sessionState.symptomCheck?.noteEscalation(reviewId, 'urgent');
      } catch (error) {
        logger.error('Failed to raise 9-1-1 review alert', error, {
          sessionId: sessionState.id,
          patientId: sessionState.patientId,
        });
      }
      return;
    }

    // Claim the one-shot before awaiting so overlapping turns cannot both page.
    sessionState.emergencyReferralEscalated = true;

    logger.warn('Heather directed the patient to emergency services; raising escalation', {
      callflowEvent: 'voice.emergency_referral.escalated',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      conditional: detection.conditional,
      sentence: detection.sentence,
      evidenceSource: evidence?.source ?? 'recheck_off',
      evidenceSign: evidence?.sign ?? null,
    });

    try {
      const referralEscalationId = await this.raiseEmergencyReferralEscalation(
        sessionState,
        {
          promptType: EMERGENCY_REFERRAL_PROMPT_TYPE,
          level: 'emergency',
          reason: `Heather instructed the patient to call 9-1-1 or go to the emergency room: "${detection.sentence}"`,
          // "Patient said" on the page is the patient's own turn, never Heather's sentence.
          patientMessage: evidence?.turn ? evidence.turn.slice(0, 400) : detection.sentence ?? '',
        },
        assistantText ?? ''
      );
      // FEATURE_SYMPTOM_CHECK (dark): an open check ends RED with this row (one episode, one page).
      sessionState.symptomCheck?.noteEscalation(referralEscalationId, 'emergency');
    } catch (error) {
      // Leave the one-shot claimed: a retry loop on a paging failure would be worse
      // than one missed duplicate. The warn above already records the instruction.
      logger.error('Failed to raise 9-1-1 safety-net escalation', error, {
        sessionId: sessionState.id,
        patientId: sessionState.patientId,
      });
    }
  }

  /**
   * ED at-home runtime blocks (emergency-instruction-limit.ts). Empty for the
   * in-ED session, wound care and the switch off, and before the caller's
   * identity is confirmed: the blocks name the emergency department, which an
   * unverified caller must never hear (same rule as realtimeAutoSessionModules).
   */
  private edEmergencyLimitBlocks(sessionState: StreamingSessionState): string[] {
    if (!sessionState.identityVerified) return [];
    if (sessionState.edTeachBackSession || sessionState.callVariant === 'wound_care' || !isEdEmergencyLimitsEnabled()) {
      return [];
    }
    const settled = this.emergencyInstructionSettled(sessionState);
    return [
      ED_DESTINATION_FIDELITY_RULE,
      ...(settled ? [buildEmergencyInstructionSettledBlock(settled)] : []),
    ];
  }

  /** How the patient answered the 9-1-1 line on this call (the router decides), or null. Never throws. */
  private emergencyInstructionSettled(sessionState: StreamingSessionState): EmergencyReply | null {
    try {
      return sessionState.llmRouter?.getEmergencyInstructionSettled?.() ?? null;
    } catch {
      return null;
    }
  }

  /** The ED nudges (A4 for HF): every ED call, and an HF call with the ED ports. */
  private edNudgesApply(sessionState: StreamingSessionState): boolean {
    return sessionState.voiceProtocol === 'ed_discharge' || sessionState.hfEdPorts === true;
  }

  /** The one writer of the 9-1-1 safety net's alert (tests replace it; a time-travel call uses the simulated clock). */
  private async raiseEmergencyReferralEscalation(
    sessionState: StreamingSessionState,
    args: { promptType: string; level: 'emergency' | 'urgent'; reason: string; patientMessage: string },
    assistantText: string
  ): Promise<string | null> {
    const referralPatientId = sessionState.patientId as string;
    const raise = () =>
      processEscalationToolCall(referralPatientId, sessionState.transcriptId, args, assistantText, {
        raisedBy: args.level === 'emergency' ? 'speech_net' : 'speech_net_review',
      });
    return sessionState.useDevPatientClock ? runWithDevPatientClock(raise) : raise();
  }

  /** The patient's latest turns on this call, oldest first (read by the 9-1-1 safety net's recheck). */
  private recentPatientTurns(sessionState: StreamingSessionState): string[] {
    let history: Array<{ role: string; content: string }> = [];
    try {
      history = sessionState.llmRouter?.getHistory?.() ?? [];
    } catch {
      history = [];
    }
    return history
      .filter((turn) => turn.role === 'user')
      .map((turn) => String(turn.content ?? ''))
      .filter((text) => text.trim().length > 0)
      .slice(-REFERRAL_EVIDENCE_TURN_WINDOW);
  }

  /**
   * The patient's latest turn and the Heather turn just before it (what she
   * asked). Read by the 9-1-1 safety net: "Chest pain." answering "What would
   * make you call 911?" is a recitation, not a report.
   */
  private latestPatientExchange(sessionState: StreamingSessionState): {
    patientTurn: string | null;
    priorAssistantTurn: string | null;
  } {
    let history: Array<{ role: string; content: string }> = [];
    try {
      history = sessionState.llmRouter?.getHistory?.() ?? [];
    } catch {
      history = [];
    }
    let index = history.length - 1;
    while (index >= 0 && history[index].role !== 'user') index -= 1;
    if (index < 0) return { patientTurn: null, priorAssistantTurn: null };
    const patientTurn = String(history[index].content ?? '');
    for (let prior = index - 1; prior >= 0; prior -= 1) {
      const turn = history[prior];
      if (turn.role === 'user') break;
      if (turn.role === 'assistant' && String(turn.content ?? '').trim()) {
        return { patientTurn, priorAssistantTurn: String(turn.content) };
      }
    }
    return { patientTurn, priorAssistantTurn: null };
  }

  /**
   * P0-9b (ED lane): a barge-in or supersede that cuts off Heather's OPENING
   * (the first response of the call) leaves the patient not knowing who is
   * calling or why — James, Sept 28: his pickup "Hello" barged in 2.4 s into
   * the greeting and Heather went straight to "How are you feeling since you
   * got home?". Barge-in fires on VAD before any transcript, so "don't cancel"
   * cannot be decided in time; instead the NEXT reply re-delivers the full
   * opening once. Rides the existing one-shot directive slot
   * (toolFollowUpDirective), which clears after that reply is spoken.
   * VOICE_ED_GREETING_REDELIVER=false turns it off. HF calls get it only with
   * the ED ports (HF_ED_PORTS A4).
   */
  private maybeArmEdOpeningRedelivery(
    sessionState: StreamingSessionState,
    interruptedResponseId: string | undefined,
    trigger: string
  ) {
    if (!this.edNudgesApply(sessionState)) return;
    if ((process.env.VOICE_ED_GREETING_REDELIVER ?? '').trim().toLowerCase() === 'false') return;
    // Once per call; a static (pre-spoken) greeting is not a model opening.
    if (sessionState.edOpeningRedelivery || sessionState.greetingMode === 'static') return;
    if (!interruptedResponseId || interruptedResponseId !== sessionState.openingResponseId) return;
    // Another one-shot directive already owns the next reply; do not overwrite it.
    if (sessionState.toolFollowUpDirective) return;

    sessionState.edOpeningRedelivery = 'armed';
    sessionState.toolFollowUpDirective = ED_OPENING_REDELIVERY_DIRECTIVE;
    logger.info('ED opening was cut off; next reply re-delivers the full opening once', {
      callflowEvent: 'voice.ed.opening_redelivery_armed',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      responseId: interruptedResponseId,
      trigger,
    });
    this.applyLiveSessionConfig(sessionState, 'ed_opening_redelivery');
  }

  /**
   * P1-5 (ED lane): Linda's call, Sept 28 — after "Yes." the model's whole
   * reply was "Got it." (completed, no question, no tool) and the turn went
   * idle for 17.4 s; the post-tool dead-air watchdog only arms after a tool
   * call. Armed at playback drain when an ED response ended with a statement,
   * asked nothing and called no tool; if the patient stays silent for
   * ED_STALLED_TURN_NUDGE_MS, one continuation reply is requested. Never after
   * a closing/farewell or an emergency, at most once per stall.
   * VOICE_ED_STALLED_TURN_NUDGE=false turns it off. HF calls get it only with
   * the ED ports (HF_ED_PORTS A4).
   */
  private maybeArmEdStalledTurnNudge(
    sessionState: StreamingSessionState,
    finalized: { responseId: string; status: string } | undefined
  ) {
    if (!this.edNudgesApply(sessionState)) return;
    if ((process.env.VOICE_ED_STALLED_TURN_NUDGE ?? '').trim().toLowerCase() === 'false') return;
    if (sessionState.edStalledTurnNudgeTimer) {
      clearTimeout(sessionState.edStalledTurnNudgeTimer);
      sessionState.edStalledTurnNudgeTimer = undefined;
    }
    // The nudge's own reply: never nudge twice for one stall.
    if (sessionState.edStalledTurnNudgeInFlight) {
      sessionState.edStalledTurnNudgeInFlight = false;
      return;
    }
    // FEATURE_DISCHARGE_PHOTOS: quiet while the patient sends the photo this
    // call asked for (until a notice arrives, at most 3 minutes).
    if (
      sessionState.dischargePhotoRequestedAt !== undefined &&
      Date.now() - sessionState.dischargePhotoRequestedAt < DISCHARGE_PHOTO_STALLED_NUDGE_QUIET_MS
    ) {
      return;
    }
    if (!finalized || finalized.status !== 'completed') return;
    const toolCalls = sessionState.lastDoneResponseToolCalls;
    if (!toolCalls || toolCalls.responseId !== finalized.responseId || toolCalls.count > 0) return;
    if (
      !sessionState.isActive ||
      sessionState.stopRequested ||
      sessionState.pendingConversationEnd ||
      sessionState.scheduleEndAfterPlayback ||
      sessionState.awaitingCallerFirstTurn ||
      sessionState.devModeActive ||
      sessionState.emergencyEscalationCreated ||
      sessionState.emergencyReferralEscalated ||
      sessionState.escalationListener?.getState?.().detected
    ) {
      return;
    }
    const history = sessionState.llmRouter.getHistory();
    const last = history[history.length - 1];
    const lastText = last?.role === 'assistant' ? String(last.content ?? '').trim() : '';
    if (
      !lastText ||
      lastText.includes('?') ||
      assistantSpokenFarewell(lastText) ||
      ED_STALLED_TURN_CLOSING_RE.test(lastText)
    ) {
      return;
    }

    sessionState.edStalledTurnNudgeArmedAt = Date.now();
    sessionState.edStalledTurnNudgeTimer = setTimeout(
      () => this.evaluateEdStalledTurnNudge(sessionState),
      ED_STALLED_TURN_NUDGE_MS
    );
  }

  private evaluateEdStalledTurnNudge(sessionState: StreamingSessionState) {
    sessionState.edStalledTurnNudgeTimer = undefined;
    const armedAt = sessionState.edStalledTurnNudgeArmedAt ?? 0;
    const standDown = (why: string) => {
      logger.debug('ED stalled-turn nudge standing down', {
        sessionId: sessionState.id,
        why,
      });
    };

    if (!sessionState.isActive || sessionState.stopRequested) return standDown('session_stopped');
    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) {
      return standDown('conversation_ending');
    }
    if (
      sessionState.inputSpeechActive ||
      sessionState.speechStartedAt !== undefined ||
      (sessionState.lastSpeechStoppedAt ?? 0) >= armedAt ||
      (sessionState.lastTranscriptCompleteAt ?? 0) >= armedAt
    ) {
      return standDown('caller_spoke');
    }
    if (
      sessionState.currentResponseId ||
      sessionState.responseCreatePending ||
      sessionState.pendingResponseDone ||
      sessionState.queuedResponseReason ||
      sessionState.postToolDeadAirTimer ||
      sessionState.pendingInterruptedToolCallCount > 0 ||
      sessionState.postBargeInListeningLockout ||
      this.hasPendingPlayback(sessionState)
    ) {
      return standDown('turn_busy');
    }
    if (sessionState.toolFollowUpDirective) return standDown('directive_pending');

    sessionState.edStalledTurnNudgeInFlight = true;
    sessionState.toolFollowUpDirective = ED_STALLED_TURN_NUDGE_DIRECTIVE;
    logger.info('ED turn stalled after a statement; asking Heather to continue', {
      callflowEvent: 'voice.ed.stalled_turn_nudge',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      silentMs: Date.now() - armedAt,
    });
    this.applyLiveSessionConfig(sessionState, 'ed_stalled_turn_nudge');
    this.requestResponse(sessionState, 'ed_stalled_turn_nudge');
  }

  // ------------------------------------------------------------------------
  // FEATURE_DISCHARGE_PHOTOS (dark, plan 3.8 steps 6-11). Nothing below runs
  // unless handleStreamStart created a watcher (flag + live-call setting on).
  // ------------------------------------------------------------------------

  /** The adapter the live watcher sees: reads and writes this session only. */
  private createDischargePhotoWatchForSession(sessionState: StreamingSessionState): DischargePhotoWatch {
    return createDischargePhotoWatch({
      sessionId: sessionState.id,
      getPatientId: () => sessionState.patientId ?? null,
      isActive: () => sessionState.isActive && !sessionState.stopRequested,
      isIdentityVerified: () => sessionState.identityVerified === true,
      isLaneOn: () => sessionState.dischargePhotosLane === true,
      isEscalationActive: () => this.isDischargePhotoEscalationActive(sessionState),
      getBlock: () => sessionState.dischargePhotoBlock,
      setBlock: (text) => {
        sessionState.dischargePhotoBlock = text;
        sessionState.dischargePhotoBlockFromWatch = true;
      },
      setNotice: (notice) => {
        sessionState.dischargePhotoNotice = notice;
        // A notice arrived: the stalled-turn nudge may run again.
        if (notice) sessionState.dischargePhotoRequestedAt = undefined;
      },
      applyConfig: (trigger) => this.applyLiveSessionConfig(sessionState, trigger),
      trySpeak: () => this.tryDischargePhotoSpeak(sessionState),
      now: () => Date.now(),
    });
  }

  /** An urgent symptom is being handled: the listener detected one, or an emergency flag is set. */
  private isDischargePhotoEscalationActive(sessionState: StreamingSessionState): boolean {
    return Boolean(
      sessionState.escalationListener?.getState?.().detected ||
        sessionState.emergencyEscalationCreated ||
        sessionState.emergencyReferralEscalated
    );
  }

  /** Why Heather must not speak up for a notice right now (null = she may). */
  /**
   * FEATURE_DISCHARGE_PHOTOS: mark the streaming_sessions row (sessionState.id
   * is its primary key, the id findActiveForPatient returns) so the worker
   * defers news to this call. Only once BOTH the lane is on (realtime-auto)
   * AND identity is verified: before verification the call cannot render a
   * notice, so the worker must text instead. Once per session,
   * fire-and-forget, ids only in the log.
   */
  private maybeMarkDischargePhotosLane(sessionState: StreamingSessionState): void {
    if (sessionState.dischargePhotosLaneMarked) return;
    if (sessionState.dischargePhotosLane !== true || sessionState.identityVerified !== true) return;
    if (!isRealtimeAutoPipeline(sessionState.voicePipeline)) return;
    sessionState.dischargePhotosLaneMarked = true;
    const streamingSessionId = sessionState.id;
    const patientId = sessionState.patientId;
    try {
      void streamingSessionRepository.markDischargePhotosLane(streamingSessionId).catch((error: unknown) => {
        logger.warn('Discharge photo lane mark failed', {
          callflowEvent: 'discharge_photos.lane_mark_failed',
          sessionId: streamingSessionId,
          patientId,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      });
    } catch (error) {
      logger.warn('Discharge photo lane mark failed', {
        callflowEvent: 'discharge_photos.lane_mark_failed',
        sessionId: streamingSessionId,
        patientId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private dischargePhotoSpeakBlocker(
    sessionState: StreamingSessionState,
    armedAt?: number
  ): 'stood_down' | 'busy' | null {
    if (!sessionState.isActive || sessionState.stopRequested) return 'stood_down';
    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) return 'stood_down';
    if (sessionState.awaitingCallerFirstTurn) return 'stood_down';
    if (sessionState.callCapGoodbyeRequestedAt !== undefined) return 'stood_down';
    if (sessionState.devModeActive) return 'stood_down';
    if (this.isDischargePhotoEscalationActive(sessionState)) return 'stood_down';
    if (!sessionState.dischargePhotoNotice) return 'stood_down';
    if (
      armedAt !== undefined &&
      ((sessionState.lastSpeechStoppedAt ?? 0) >= armedAt || (sessionState.lastTranscriptCompleteAt ?? 0) >= armedAt)
    ) {
      // The caller spoke during the grace: their turn's reply carries the notice.
      return 'stood_down';
    }
    if (sessionState.inputSpeechActive || sessionState.speechStartedAt !== undefined) return 'busy';
    if (
      sessionState.currentResponseId ||
      sessionState.responseCreatePending ||
      sessionState.pendingResponseDone ||
      sessionState.queuedResponseReason ||
      sessionState.postToolDeadAirTimer ||
      sessionState.pendingInterruptedToolCallCount > 0 ||
      sessionState.postBargeInListeningLockout ||
      this.hasPendingPlayback(sessionState)
    ) {
      return 'busy';
    }
    if (sessionState.toolFollowUpDirective) return 'busy';
    return null;
  }

  /**
   * Plan 3.8 step 7, modeled on evaluateEdStalledTurnNudge: if the line is
   * idle now, arm a SPEAK_GRACE_MS (1.5 s) grace, re-check every stand-down
   * condition, then request ONE reply with the reason
   * 'discharge_photo_notice' (no instructions override; the notice is already
   * in the session instructions). 'busy' lets the watcher re-arm once from
   * playback drain.
   */
  private tryDischargePhotoSpeak(sessionState: StreamingSessionState): 'requested' | 'busy' | 'stood_down' {
    const blocker = this.dischargePhotoSpeakBlocker(sessionState);
    if (blocker) return blocker;
    if (sessionState.dischargePhotoSpeakTimer) return 'requested';
    const armedAt = Date.now();
    sessionState.dischargePhotoSpeakArmedAt = armedAt;
    sessionState.dischargePhotoSpeakRetry = false;
    const timer = setTimeout(
      () => this.evaluateDischargePhotoSpeak(sessionState, armedAt, false),
      DISCHARGE_PHOTO_SPEAK_GRACE_MS
    );
    timer.unref?.();
    sessionState.dischargePhotoSpeakTimer = timer;
    return 'requested';
  }

  private evaluateDischargePhotoSpeak(sessionState: StreamingSessionState, armedAt: number, fromDrain: boolean) {
    sessionState.dischargePhotoSpeakTimer = undefined;
    const blocker = this.dischargePhotoSpeakBlocker(sessionState, armedAt);
    if (blocker === 'busy') {
      // One more look when playback drains (once); still at most one request.
      sessionState.dischargePhotoSpeakRetry = !fromDrain;
      return;
    }
    if (blocker) {
      logger.debug('Discharge photo notice: standing down', { sessionId: sessionState.id, why: blocker });
      return;
    }
    logger.info('Discharge photo notice: asking Heather to speak', {
      callflowEvent: 'discharge_photos.live_notice_speak',
      sessionId: sessionState.id,
      kind: sessionState.dischargePhotoNotice?.kind,
    });
    this.requestResponse(sessionState, 'discharge_photo_notice');
  }

  private clearDischargePhotoSpeakTimer(sessionState: StreamingSessionState) {
    if (sessionState.dischargePhotoSpeakTimer) {
      clearTimeout(sessionState.dischargePhotoSpeakTimer);
      sessionState.dischargePhotoSpeakTimer = undefined;
    }
    sessionState.dischargePhotoSpeakRetry = false;
  }

  private onDischargePhotoPlaybackDrained(sessionState: StreamingSessionState) {
    if (!sessionState.dischargePhotoWatch) return;
    if (sessionState.dischargePhotoSpeakRetry) {
      sessionState.dischargePhotoSpeakRetry = false;
      const blocker = this.dischargePhotoSpeakBlocker(sessionState);
      if (!blocker && !sessionState.dischargePhotoSpeakTimer) {
        const armedAt = Date.now();
        sessionState.dischargePhotoSpeakArmedAt = armedAt;
        const timer = setTimeout(
          () => this.evaluateDischargePhotoSpeak(sessionState, armedAt, true),
          DISCHARGE_PHOTO_SPEAK_GRACE_MS
        );
        timer.unref?.();
        sessionState.dischargePhotoSpeakTimer = timer;
      }
    }
    sessionState.dischargePhotoWatch.onPlaybackDrained();
  }

  /**
   * True from the patient's second voice check-in onward.
   *
   * Counts transcripts that STARTED BEFORE NOW rather than every row, because the
   * in-flight call may or may not have its own transcript row yet depending on
   * where in setup we are — the old `length >= 2` check meant the answer differed
   * between the bootstrap path and enrichment for the same call. Excluding the
   * current call's row makes it "has this patient completed a voice call before?",
   * which is the actual question and gives the same answer from either caller.
   */
  /**
   * Nov 4, 2026: an at-home ED call with this patient has already been completed
   * (the schedule, not the clock, so simulated time works too). The in-ED session
   * and the in-ED intro do not count: after those, "since your visit" is right.
   */
  /**
   * Nov 4, 2026: the RECENT CONTACT block (what was said on earlier calls) for an
   * ED call. The HF prompt carries it through the patient-context history; the
   * ED phone prompt is built from ED pieces and never read that history, so Day 2
   * did not follow up a medicine the patient planned to pick up and Day 7 asked
   * again whether a visit already reported booked was booked. Same memory as the
   * fast path (buildCallAttemptMemory over the stored call summaries). Undefined
   * when the summaries are off, there is no earlier call, or the read fails.
   *
   * A simulated-time test call (useDevPatientClock) reads "now" from the
   * simulated clock and dates each note by its effective_day (the simulated day
   * it belongs to): calls placed minutes apart in real time are days apart for
   * the patient, and the memory must not call a Day 2 note "earlier today".
   */
  private async buildEdRecentContactBlock(
    patientId: string,
    timeZone: string,
    options: { withOpening?: boolean } = {}
  ): Promise<string | undefined> {
    if (!isLastCallSummaryEnabled()) return undefined;
    try {
      const [rawSummaryRows, activeProtocols, patientEscalations] = await Promise.all([
        patientCallSummaryRepository.listByPatientId(patientId, 12),
        patientProtocolRepository
          .findActiveByPatientId(patientId)
          .catch(() => [] as Array<{ startDate?: Date | string | null }>),
        escalationRepository.findByPatientId(patientId).catch(() => [] as Array<{ transcriptId?: string | null }>),
      ]);
      const careProtocol = [...(activeProtocols ?? [])].sort(
        (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
      )[0];
      const now = (await this.edSimulatedNow(patientId)) ?? undefined;
      const summaryRows = now ? shiftNotesToSimulatedDays(rawSummaryRows, timeZone) : rawSummaryRows;
      const memory = buildCallAttemptMemory({
        rows: summaryRows,
        protocolStartDate: careProtocol?.startDate ?? null,
        timeZone,
        ...(now ? { now } : {}),
        escalations: patientEscalations as Array<{
          transcriptId?: string | null;
          level?: string | null;
          promptType?: string | null;
          reason?: string | null;
        }>,
      });
      if (!memory?.text?.trim()) return undefined;
      const block = buildRecentContactBlock(memory.text, 'en', memory.structured);
      // HF_ED_PORTS: an HF call also gets the opening line ("your last call was 3
      // days ago"). ED has its own opening (buildEdOpeningLine).
      const opening = options.withOpening ? buildOpeningInstruction(memory) : null;
      return opening ? `${block}\n\n${opening}` : block;
    } catch (error) {
      logger.warn('Could not build the recent-contact block for an ED call', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Nov 4, 2026: the test patient's simulated clock for an ED call, or null. Read
   * whenever the patient has one, not only when the call carries the
   * simulated-time flag: a time-travel test runs its later calls as ordinary
   * scheduled calls, and the call notes are already filed by this same clock
   * (last-call-summary.ts). Real patients never have one.
   */
  private async edSimulatedNow(patientId: string | null | undefined): Promise<Date | null> {
    if (!patientId) return null;
    const override = await devPatientTestingRepository.getTimeOverride(patientId).catch(() => undefined);
    return override?.simulatedNow ?? null;
  }

  /** Nov 4, 2026: "now" for an ED call: the test patient's simulated clock when there is one, else real time. */
  private async edCallNow(patientId: string | null | undefined): Promise<Date> {
    return (await this.edSimulatedNow(patientId)) ?? new Date();
  }

  /**
   * Nov 4, 2026: the ED VISIT block. The enrollment day is the discharge date, so
   * the visit date is the recorded discharge date when there is one, otherwise
   * the care protocol's start (the enrollment). Undefined when neither is known.
   */
  private async buildEdVisitBlock(
    patientId: string,
    dischargeDate: Date | string | null | undefined,
    timeZone: string,
    now: Date,
    inEd: boolean
  ): Promise<string | undefined> {
    try {
      let visit = dischargeDate ? new Date(dischargeDate) : null;
      if (!visit || Number.isNaN(visit.getTime())) {
        const protocols = await patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []);
        const start = [...(protocols ?? [])]
          .map((p: { startDate?: Date | string | null }) => (p.startDate ? new Date(p.startDate) : null))
          .filter((d): d is Date => Boolean(d) && !Number.isNaN((d as Date).getTime()))
          .sort((a, b) => a.getTime() - b.getTime())[0];
        visit = start ?? null;
      }
      return buildEdVisitDateBlock({ visitDate: visit, now, timeZone, inEd }) || undefined;
    } catch (error) {
      logger.warn('Could not build the ED visit block', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Which ED call was the last one completed: true = an at-home call, 'in_ed' =
   * the in-ED session (or intro), null = none on file ("since your visit").
   */
  private async resolveSinceLastAtHomeCall(patientId?: string | null): Promise<EdSinceLastCall | null> {
    if (!patientId) return null;
    try {
      const last = await patientProtocolRepository.lastCompletedEdCallSetting(patientId);
      return last === 'in_ed' ? 'in_ed' : last === 'at_home' ? true : null;
    } catch (error) {
      logger.warn('Could not resolve the last ED call; using "since your visit"', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** The ED context with `sinceLastCall` set when an earlier ED call is on file. */
  private async withSinceLastCall<T extends { context: EdDischargeContext } | undefined>(
    edDischarge: T,
    patientId?: string | null
  ): Promise<T> {
    if (!edDischarge || !patientId) return edDischarge;
    const since = await this.resolveSinceLastAtHomeCall(patientId);
    if (!since) return edDischarge;
    return { ...edDischarge, context: { ...edDischarge.context, sinceLastCall: since } };
  }

  private async resolveReturningCheckIn(patientId?: string | null): Promise<boolean> {
    if (!patientId) return false;
    try {
      // Existence check, not a fetch. This runs on the bootstrap path before
      // Heather's first word, and findByPatientIdAndChannel is SELECT * — it
      // would drag every prior transcript's message blob and stored prompt over
      // the wire just to answer a yes/no.
      return await transcriptRepository.hasTranscriptBefore(
        patientId,
        'voice',
        new Date(Date.now() - 5_000)
      );
    } catch (error) {
      // First-call greeting is the safe default: saying the full introduction to
      // a returning patient is mildly redundant; skipping it for someone who has
      // never met Heather leaves them with no idea who is calling.
      logger.warn('Could not resolve returning check-in state; using first-call greeting', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private clearPostToolDeadAirWatchdog(sessionState: StreamingSessionState) {
    if (!sessionState.postToolDeadAirTimer) {
      return;
    }
    clearTimeout(sessionState.postToolDeadAirTimer);
    sessionState.postToolDeadAirTimer = undefined;
    sessionState.postToolDeadAirReason = undefined;
    sessionState.postToolDeadAirAttempt = undefined;
    sessionState.postToolDeadAirPlaybackSignature = undefined;
  }

  /**
   * Sept 29, 2026 (session 05977a0a, in-ED teach-back): OpenAI closed the socket
   * (1006) while the patient was answering. connect() opens a NEW OpenAI session:
   * it gets the current prompt and tools but none of the conversation, and the
   * dead socket's "caller is speaking" state was never cleared, so nothing asked
   * Heather to talk. 34 s of silence, then "Heather?" restarted the call at the
   * first home medicine. Here: drop the turn state only the old socket could have
   * finished, hand the new session the call so far, and let Heather pick up where
   * she left off unless the caller speaks first.
   * VOICE_RECONNECT_RESUME=false restores the old behavior.
   */
  private resumeAfterOpenAIReconnect(sessionState: StreamingSessionState, attempt: number) {
    if ((process.env.VOICE_RECONNECT_RESUME ?? '').trim().toLowerCase() === 'false') return;

    const callerWasSpeaking =
      sessionState.inputSpeechActive || sessionState.speechStartedAt !== undefined;
    const lostResponseId = sessionState.currentResponseId;
    const turnState = sessionState.turnManager.getState();

    // The speech_stopped / response.done for these will never arrive now.
    this.clearPendingBargeInTimer(sessionState);
    sessionState.inputSpeechActive = false;
    sessionState.speechStartedAt = undefined;
    if (lostResponseId) {
      this.clearActiveResponseTracking(sessionState, lostResponseId);
      sessionState.synthResponsesInFlight.delete(lostResponseId);
    }
    this.releasePostBargeInLockout(sessionState, 'openai_reconnected');
    if (turnState === 'LISTENING' || turnState === 'THINKING') {
      sessionState.turnManager.transitionTo('IDLE');
    }

    const history = sessionState.llmRouter.getHistory();
    const context = buildReconnectResumeContext(history, {
      callerWasSpeaking,
      assistantWasCutOff: !!lostResponseId,
      assistantDraft: lostResponseId ? sessionState.llmRouter.getCurrentTurnDraft() : undefined,
    });
    if (context) {
      sessionState.openaiClient.sendSystemTextMessage?.(context);
      recordCallThinkingNudge(sessionState.id, 'openai_reconnect_resume', context);
    }

    logger.warn('OpenAI reconnected mid-call; resuming the conversation', {
      callflowEvent: 'voice.openai.reconnect_resume',
      sessionId: sessionState.id,
      attempt,
      callerWasSpeaking,
      lostResponseId,
      turnState,
      historyTurns: history.length,
      seededChars: context?.length ?? 0,
    });

    this.clearReconnectResumeTimer(sessionState);
    sessionState.reconnectResumeArmedAt = Date.now();
    sessionState.reconnectResumeAttempt = 0;
    sessionState.reconnectResumeTimer = setTimeout(
      () => this.evaluateReconnectResume(sessionState),
      RECONNECT_RESUME_DELAY_MS
    );
  }

  /**
   * Heather speaks first after a reconnect only when nothing else will: the
   * caller's own turn gets the server-VAD reply (which now sees the call so
   * far), and a queued or in-flight reply already moves the turn.
   */
  private evaluateReconnectResume(sessionState: StreamingSessionState) {
    sessionState.reconnectResumeTimer = undefined;
    const armedAt = sessionState.reconnectResumeArmedAt ?? 0;
    const attempt = sessionState.reconnectResumeAttempt ?? 0;
    const standDown = (why: string) => {
      logger.info('Reconnect resume standing down', {
        sessionId: sessionState.id,
        why,
        attempt,
      });
      sessionState.reconnectResumeArmedAt = undefined;
      sessionState.reconnectResumeAttempt = undefined;
    };

    if (!sessionState.isActive || sessionState.stopRequested) return standDown('session_stopped');
    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) {
      return standDown('conversation_ending');
    }
    if (
      sessionState.inputSpeechActive ||
      sessionState.speechStartedAt !== undefined ||
      (sessionState.lastSpeechStoppedAt ?? 0) >= armedAt ||
      (sessionState.lastTranscriptCompleteAt ?? 0) >= armedAt
    ) {
      return standDown('caller_spoke');
    }
    if (
      sessionState.currentResponseId ||
      sessionState.responseCreatePending ||
      sessionState.queuedResponseReason ||
      sessionState.pendingInterruptedToolCallCount > 0
    ) {
      return standDown('turn_busy');
    }
    // Heather's pre-drop audio is still playing out of Twilio: wait for it.
    if (this.hasPendingPlayback(sessionState)) {
      if (attempt >= RECONNECT_RESUME_MAX_ATTEMPTS) return standDown('playback_never_drained');
      sessionState.reconnectResumeAttempt = attempt + 1;
      sessionState.reconnectResumeTimer = setTimeout(
        () => this.evaluateReconnectResume(sessionState),
        RECONNECT_RESUME_RECHECK_MS
      );
      return;
    }

    sessionState.reconnectResumeArmedAt = undefined;
    sessionState.reconnectResumeAttempt = undefined;
    logger.info('Asking Heather to pick the call back up after reconnect', {
      callflowEvent: 'voice.openai.reconnect_resume_requested',
      sessionId: sessionState.id,
      attempt,
    });
    this.requestResponse(sessionState, 'openai_reconnected_resume');
  }

  /**
   * Armed at playback drain of a turn whose spoken text is Heather's goodbye.
   * Cheap on purpose: send_care_team_summary may land in a later tool-only
   * response, so the full check (summary sent, checklist done, no question,
   * not 9-1-1) runs when the timer fires, not here.
   */
  private maybeArmFarewellSilenceClose(sessionState: StreamingSessionState) {
    this.clearFarewellSilenceTimer(sessionState);
    if (FAREWELL_SILENCE_CLOSE_MS <= 0) return;
    if (
      !sessionState.isActive ||
      sessionState.stopRequested ||
      sessionState.pendingConversationEnd ||
      sessionState.devModeActive
    ) {
      return;
    }
    if (!sessionState.llmRouter.hasAssistantSpokenFarewellRecently()) return;

    sessionState.farewellSilenceArmedAt = Date.now();
    sessionState.farewellSilenceRechecks = 0;
    sessionState.farewellSilenceTimer = setTimeout(
      () => this.evaluateFarewellSilenceClose(sessionState),
      FAREWELL_SILENCE_CLOSE_MS
    );
  }

  private evaluateFarewellSilenceClose(sessionState: StreamingSessionState) {
    sessionState.farewellSilenceTimer = undefined;
    const armedAt = sessionState.farewellSilenceArmedAt ?? 0;
    const standDown = (why: string) => {
      logger.debug('Farewell silence close standing down', { sessionId: sessionState.id, why });
    };

    if (!sessionState.isActive || sessionState.stopRequested) return standDown('session_stopped');
    if (sessionState.pendingConversationEnd) return standDown('conversation_ending');
    // The patient spoke after the goodbye: the transcript path owns what
    // happens next (a "bye" closes there; anything else gets an answer).
    if (
      sessionState.inputSpeechActive ||
      sessionState.speechStartedAt !== undefined ||
      (sessionState.lastSpeechStoppedAt ?? 0) >= armedAt ||
      (sessionState.lastTranscriptCompleteAt ?? 0) >= armedAt
    ) {
      return standDown('caller_spoke');
    }
    if (
      sessionState.currentResponseId ||
      sessionState.responseCreatePending ||
      sessionState.pendingResponseDone ||
      sessionState.queuedResponseReason ||
      sessionState.pendingInterruptedToolCallCount > 0 ||
      this.hasPendingPlayback(sessionState)
    ) {
      // A tool follow-up (e.g. send_care_team_summary) is still running. Look
      // again shortly; if it speaks something other than a goodbye, the check
      // below fails and nothing closes.
      const rechecks = (sessionState.farewellSilenceRechecks ?? 0) + 1;
      if (rechecks > FAREWELL_SILENCE_MAX_RECHECKS) return standDown('turn_busy');
      sessionState.farewellSilenceRechecks = rechecks;
      sessionState.farewellSilenceTimer = setTimeout(
        () => this.evaluateFarewellSilenceClose(sessionState),
        FAREWELL_SILENCE_RECHECK_MS
      );
      return;
    }
    if (!sessionState.llmRouter.canCloseOnFarewellSilence()) return standDown('not_closing');

    logger.info('Line quiet after Heather\'s goodbye; ending the call', {
      callflowEvent: 'voice.end.farewell_silence',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      silentMs: Date.now() - armedAt,
    });
    this.scheduleConversationEnd(sessionState, 'farewell_silence');
  }

  /**
   * Watch one reply for its first audio. Standing down: not the startup
   * greeting (its own lock and fallbacks) and not the call-cap goodbye (its
   * own retry and backstop).
   */
  private armStalledResponseWatchdog(sessionState: StreamingSessionState, responseId: string) {
    this.clearStalledResponseWatchdog(sessionState);
    if (STALLED_RESPONSE_MS <= 0) return;
    if (this.isStartupGreetingResponse(sessionState, responseId)) return;
    if (responseId === sessionState.callCapGoodbyeResponseId) return;
    if ((sessionState.stalledResponseRetries ?? 0) >= STALLED_RESPONSE_MAX_RETRIES) return;

    sessionState.stalledResponseId = responseId;
    sessionState.stalledResponseTimer = setTimeout(
      () => this.evaluateStalledResponse(sessionState, responseId),
      STALLED_RESPONSE_MS
    );
    sessionState.stalledResponseTimer.unref?.();
  }

  private evaluateStalledResponse(sessionState: StreamingSessionState, responseId: string) {
    sessionState.stalledResponseTimer = undefined;
    sessionState.stalledResponseId = undefined;
    const standDown = (why: string) => {
      logger.debug('Stalled-reply watchdog standing down', { sessionId: sessionState.id, responseId, why });
    };

    if (!sessionState.isActive || sessionState.stopRequested) return standDown('session_stopped');
    if (sessionState.pendingConversationEnd || sessionState.scheduleEndAfterPlayback) {
      return standDown('conversation_ending');
    }
    if (sessionState.currentResponseId !== responseId) return standDown('reply_finished');
    if (sessionState.currentResponseProducedAudio) return standDown('audio_arrived');
    // The patient is talking: their turn replaces this reply anyway.
    if (sessionState.inputSpeechActive || sessionState.speechStartedAt !== undefined) {
      return standDown('caller_speaking');
    }

    sessionState.stalledResponseRetries = (sessionState.stalledResponseRetries ?? 0) + 1;
    sessionState.suppressedResponseIds.add(responseId);
    // Its first words may already be in the router's unfinished turn; nothing
    // was heard, so the retry starts a clean one.
    sessionState.llmRouter.discardUnfinishedAssistantTurn();
    if (!sessionState.toolFollowUpDirective) {
      sessionState.toolFollowUpDirective = STALLED_RESPONSE_DIRECTIVE;
      this.applyLiveSessionConfig(sessionState, 'stalled_response_retry');
    }
    // Asked for again when this reply's response.done (cancelled) arrives.
    sessionState.pendingCancelledResponseRetryReason = 'stalled_response';
    logger.warn('Reply produced no audio; cancelling and asking again', {
      callflowEvent: 'voice.response.stalled_retry',
      sessionId: sessionState.id,
      patientId: sessionState.patientId,
      responseId,
      msSinceCreated: sessionState.currentResponseCreatedAt
        ? Date.now() - sessionState.currentResponseCreatedAt
        : undefined,
      retry: sessionState.stalledResponseRetries,
    });
    sessionState.openaiClient.cancelResponse();
  }

  private clearStalledResponseWatchdog(sessionState: StreamingSessionState) {
    if (sessionState.stalledResponseTimer) {
      clearTimeout(sessionState.stalledResponseTimer);
      sessionState.stalledResponseTimer = undefined;
    }
    sessionState.stalledResponseId = undefined;
  }

  private clearFarewellSilenceTimer(sessionState: StreamingSessionState) {
    if (sessionState.farewellSilenceTimer) {
      clearTimeout(sessionState.farewellSilenceTimer);
      sessionState.farewellSilenceTimer = undefined;
    }
  }

  private clearReconnectResumeTimer(sessionState: StreamingSessionState) {
    if (sessionState.reconnectResumeTimer) {
      clearTimeout(sessionState.reconnectResumeTimer);
      sessionState.reconnectResumeTimer = undefined;
    }
  }

  /**
   * 2.4 (2026-08-20): EVERY session gets a transcript row — including inbound
   * calls whose caller is not yet resolved (patientId null until resolution or
   * identity verification supplies it). Session 9b45a455 (Aug 19) ran 15
   * clinical turns with no transcript row because creation was gated on a
   * known patient at connect time.
   */
  /**
   * 3.2 (2026-08-20): the early med-reconciliation day, in the PATIENT'S local
   * calendar (scheduling timezone from the call rubric, default ET). A missing
   * or unparseable discharge date falls back to the care protocol's start day,
   * so a patient enrolled without a discharge date still gets the early walk.
   */
  /** The patient's scheduling timezone (call rubric), default ET. */
  private async resolvePatientTimeZone(patientId: string): Promise<string> {
    try {
      const rubric = await callRubricRepository.findByPatientId(patientId);
      return rubric?.timezone || DEFAULT_PATIENT_TIMEZONE;
    } catch {
      return DEFAULT_PATIENT_TIMEZONE;
    }
  }

  /**
   * The "next scheduled call" session module: when the patient's next call is,
   * and the wrap-up prompt to tell them and offer to move it (set_next_call_time).
   * Best-effort — a lookup failure just drops the block.
   */
  private async buildNextScheduledCallBlock(
    patientId: string,
    timeZone: string,
    // Nov 9, 2026: the call's "now" (an ED test patient's simulated clock, else
    // real time), so "N days from now" counts from the simulated day.
    now: Date = new Date()
  ): Promise<string | null> {
    try {
      const next = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(
        patientId,
        { excludeDispatched: true }
      );
      if (!next?.scheduledTouchpoint?.scheduledAt) return null;
      return buildNextScheduledCallPromptBlock(next.scheduledTouchpoint.scheduledAt, now, timeZone);
    } catch {
      return null;
    }
  }

  private async resolveMedWalkProtocolDay(
    patientId: string,
    dischargeDate: string | Date | null | undefined,
    knownTimeZone?: string,
    now: Date = new Date()
  ): Promise<number | null> {
    const timeZone = knownTimeZone ?? (await this.resolvePatientTimeZone(patientId));
    const fromDischarge = daysSinceDischarge(dischargeDate, now, timeZone);
    if (fromDischarge != null) return fromDischarge;
    try {
      const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
      const careProtocol = [...(protocols ?? [])].sort(
        (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
      )[0];
      if (!careProtocol?.startDate) return null;
      return daysSinceDischarge(careProtocol.startDate, now, timeZone);
    } catch {
      return null;
    }
  }

  private async ensureTranscript(
    sessionState: StreamingSessionState,
    patientId?: string | null
  ): Promise<void> {
    if (sessionState.transcriptCreationPromise) {
      await sessionState.transcriptCreationPromise;
    }

    if (sessionState.transcriptId) {
      // Already created — attach the patient as soon as one is resolved.
      if (patientId && sessionState.transcriptPatientId !== patientId) {
        try {
          await transcriptRepository.setPatient(sessionState.transcriptId, patientId);
          sessionState.transcriptPatientId = patientId;
          logger.info('Attached resolved patient to transcript', {
            callflowEvent: 'voice.transcript.attached',
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId,
          });
        } catch (error) {
          logger.error('Failed to attach patient to transcript', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId,
          });
        }
      }
      return;
    }

    sessionState.transcriptCreationPromise = (async () => {
      const conversationId = uuidv4();
      const transcript = await transcriptRepository.create({
        patientId: patientId ?? null,
        conversationId,
        messages: [],
        channel: 'voice',
        startedAt: new Date(),
      });

      sessionState.transcriptId = transcript.id;
      sessionState.transcriptPatientId = patientId ?? undefined;
      sessionState.llmRouter.setTranscriptId(transcript.id);
      noteCallThinkingTranscript(sessionState.id, transcript.id);
      await streamingSessionRepository.update(sessionState.id, {
        transcriptId: transcript.id,
      });
      sessionState.escalationListener.setTranscriptId(transcript.id);

      logger.info('Created new transcript (deferred)', {
        sessionId: sessionState.id,
        transcriptId: transcript.id,
        patientId: patientId ?? null,
      });

      return transcript.id;
    })();

    try {
      await sessionState.transcriptCreationPromise;
    } finally {
      sessionState.transcriptCreationPromise = undefined;
    }
  }

  private async handleMediaPayload(
    sessionState: StreamingSessionState,
    message: TwilioMediaPayload
  ) {
    if (!sessionState.isActive) return;
    sessionState.lastInboundMediaAt = Date.now();

    // Track the latest inbound media timestamp from Twilio's stream.
    // This advances in real-time and is used to calculate how much of the
    // AI's response the patient has actually heard at the point of barge-in.
    if (message.media.track === 'inbound' && message.media.timestamp) {
      sessionState.latestMediaTimestamp = parseInt(message.media.timestamp, 10);
    }

    // Forward audio to OpenAI Realtime API
    // Twilio sends mulaw audio as base64 in message.media.payload or message.media.chunk
    const audioPayload = message.media.payload || message.media.chunk;
    const clientReadyForAudio = sessionState.realtimeReady && sessionState.openaiClient.isActive();

    if (audioPayload && audioTraceEnabled()) {
      const nowMs = Date.now();
      logger.info('VOICE_AUDIO_TRACE inbound_media', {
        trace: 'audio',
        bridge: 'production',
        event: 'twilio_inbound_media',
        sessionId: sessionState.id,
        callSid: sessionState.callSid,
        streamSid: sessionState.streamSid,
        payloadChars: audioPayload.length,
        estimatedBytes: Buffer.from(audioPayload, 'base64').byteLength,
        twilioTimestampMs: sessionState.latestMediaTimestamp,
        wallGapMs: sessionState.audioTraceLastInboundMediaAt
          ? nowMs - sessionState.audioTraceLastInboundMediaAt
          : undefined,
        realtimeReady: sessionState.realtimeReady,
        openaiActive: sessionState.openaiClient.isActive(),
        bufferedChunks: sessionState.pendingInboundAudio.length,
      });
      sessionState.audioTraceLastInboundMediaAt = nowMs;
    }

    if (audioPayload && clientReadyForAudio) {
      sessionState.openaiClient.sendAudio(audioPayload);
    } else if (audioPayload) {
      const maxBufferedChunks = parseInt(
        process.env.VOICE_MAX_BUFFERED_INBOUND_CHUNKS || '250',
        10
      );
      const bufferingDuringBootstrap = !sessionState.realtimeReady;
      const bufferWasEmpty = sessionState.pendingInboundAudio.length === 0;
      let droppedChunk = false;

      if (sessionState.pendingInboundAudio.length >= maxBufferedChunks) {
        sessionState.pendingInboundAudio.shift();
        droppedChunk = true;
      }
      sessionState.pendingInboundAudio.push(audioPayload);

      if (droppedChunk) {
        logger.warn('Dropped oldest buffered inbound audio while realtime client was unavailable', {
          sessionId: sessionState.id,
          realtimeReady: sessionState.realtimeReady,
          bufferedChunks: sessionState.pendingInboundAudio.length,
          maxBufferedChunks,
        });
      } else if (bufferWasEmpty) {
        logger.info(
          bufferingDuringBootstrap
            ? 'Buffering inbound audio during realtime bootstrap'
            : 'Buffering inbound audio while OpenAI client was temporarily unavailable',
          {
            sessionId: sessionState.id,
            bufferedChunks: sessionState.pendingInboundAudio.length,
            payloadLength: audioPayload.length,
            realtimeReady: sessionState.realtimeReady,
          }
        );
      } else if (
        !bufferingDuringBootstrap &&
        (sessionState.pendingInboundAudio.length === 25 ||
          sessionState.pendingInboundAudio.length === 100 ||
          sessionState.pendingInboundAudio.length === maxBufferedChunks)
      ) {
        logger.warn('Inbound audio buffer is growing while OpenAI client is unavailable', {
          sessionId: sessionState.id,
          bufferedChunks: sessionState.pendingInboundAudio.length,
          maxBufferedChunks,
        });
      }
    }
  }

  private flushBufferedInboundAudio(sessionState: StreamingSessionState) {
    if (!sessionState.openaiClient.isActive() || sessionState.pendingInboundAudio.length === 0) {
      return;
    }

    const bufferedChunks = sessionState.pendingInboundAudio.splice(0);
    for (const payload of bufferedChunks) {
      sessionState.openaiClient.sendAudio(payload);
    }

    logger.info('Flushed buffered inbound audio to OpenAI', {
      sessionId: sessionState.id,
      bufferedChunks: bufferedChunks.length,
    });
  }

  private async handleStreamStop(sessionState: StreamingSessionState, message: TwilioMediaStop) {
    logger.info('📞 Media stream stopped', {
      sessionId: sessionState.id,
      streamSid: sessionState.streamSid,
      callSid: message.stop.callSid,
    });

    sessionState.stopRequested = true;
    sessionState.endReason = inferVoiceCallEndReason({
      explicitReason: sessionState.endReason,
      assistantCompleted: sessionState.endReason === 'completed',
      hasPatientTurn: transcriptHasPatientTurn(sessionState.llmRouter.getHistory()),
    });
    sessionState.endDetail ??= 'twilio_media_stop';
    sessionState.bargeInActive = true;
    sessionState.pendingResponseDone = undefined;
    this.resetPlaybackState(sessionState);

    if (sessionState.currentResponseId) {
      sessionState.synthResponsesInFlight.delete(sessionState.currentResponseId);
      sessionState.openaiClient.cancelResponse();
    }

    await this.cleanupSession(sessionState);
  }

  private setupOpenAIHandlers(sessionState: StreamingSessionState) {
    sessionState.transcriptCorrelation ??= new RealtimeTranscriptCorrelation();
    const {
      openaiClient,
      asrAdapter,
      turnManager,
      ttsStreamer,
      llmRouter,
      id: sessionId,
    } = sessionState;
    const functionCallIntentState = new Map<
      string,
      {
        name?: string;
        responseId?: string;
        argsBuffer: string;
        loggedEscalationIntent: boolean;
      }
    >();
    const syncPendingInterruptedToolTracking = () => {
      const pendingResponseId = sessionState.pendingInterruptedToolResponseId;
      if (!pendingResponseId) {
        sessionState.pendingInterruptedToolCallCount = 0;
        return;
      }

      const pendingCount = Array.from(functionCallIntentState.values()).filter(
        (value) => value.responseId === pendingResponseId
      ).length;

      sessionState.pendingInterruptedToolCallCount = pendingCount;

      if (pendingCount === 0 && pendingResponseId !== sessionState.currentResponseId) {
        sessionState.pendingInterruptedToolResponseId = undefined;
      }
    };
    const hasPendingInterruptedToolCalls = () => {
      syncPendingInterruptedToolTracking();
      return sessionState.pendingInterruptedToolCallCount > 0;
    };
    const countPendingToolCallsForResponse = (responseId?: string) => {
      if (!responseId) {
        return 0;
      }

      return Array.from(functionCallIntentState.values()).filter(
        (value) => value.responseId === responseId
      ).length;
    };

    // Speech detection - triggers turn start and barge-in
    openaiClient.on('speech_started', (data) => {
      sessionState.inputSpeechActive = true;
      sessionState.speechStartedAt = Date.now();
      logger.info('🎤 User started speaking', {
        sessionId,
        turnState: turnManager.getState(),
        audioStartMs: data.audioStartMs,
      });

      const hasAudibleAssistantOutput = this.hasAudibleAssistantOutput(sessionState);
      // WS-G echo guard (ED lane only): only an item that starts while Heather
      // is audible can be an echo of her. Switch off or another lane: nothing.
      if (isEdEchoGuardActive(sessionState.voiceProtocol)) {
        sessionState.transcriptCorrelation.noteUserSpeechStarted(data?.itemId, {
          audible: hasAudibleAssistantOutput,
          assistantText: hasAudibleAssistantOutput ? readAssistantLine(llmRouter) : undefined,
        });
      }
      const hasInterruptibleAssistantResponse = this.isAssistantOutputActive(sessionState);
      const inPlaybackTailGrace = this.isAssistantInPlaybackTailGrace(sessionState);
      sessionState.speechStartedDuringAssistantOutput = hasAudibleAssistantOutput || hasInterruptibleAssistantResponse;

      if (!bargeInEnabled) {
        if (hasAudibleAssistantOutput) {
          logger.info('Barge-in disabled; ignoring user speech during assistant output', {
            sessionId,
          });
        }
        turnManager.onMicStart();
        return;
      }

      if (inPlaybackTailGrace) {
        this.clearPendingBargeInTimer(sessionState);
        logger.info(
          'Treating user speech as normal listening during assistant playback tail grace',
          {
            sessionId,
            pendingResponseId: sessionState.pendingResponseDone?.responseId,
            remainingPlaybackMs: Math.max(
              0,
              sessionState.audioSentMs - sessionState.audioPlaybackMs
            ),
            playbackTailGraceMs,
          }
        );
        turnManager.onMicStart();
        return;
      }

      // Debounced, like every other pipeline. These two branches used to cancel
      // the instant VAD reported sound, and realtime-auto is the only pipeline
      // in use, so bargeInMinSpeechMs was effectively dead: a breath, a cough,
      // an "mm-hm", or the echo of Heather's own voice truncated her mid-word.
      // The transcript then came back empty, the cancelled response was retried,
      // and she opened a brand-new sentence — the self-interruption heard on
      // calls. The timer drops the barge-in if the sound stopped before the
      // threshold, so only speech that actually continues interrupts her.
      if (isRealtimeAutoPipeline(sessionState.voicePipeline) && hasAudibleAssistantOutput) {
        this.armBargeInDebounceTimer(sessionState, bargeInMinSpeechMs, 'audible', () => {
          // Re-checked at fire time: she may have finished the sentence during
          // the hold, in which case there is nothing to interrupt.
          if (!this.hasAudibleAssistantOutput(sessionState)) {
            logger.info('Skipping debounced barge-in; assistant audio already finished', {
              sessionId,
            });
            return;
          }
          if (this.isAssistantInPlaybackTailGrace(sessionState)) {
            turnManager.onMicStart();
            return;
          }
          this.triggerAudibleBargeIn(sessionState, {
            openaiClient,
            turnManager,
            ttsStreamer,
            syncPendingInterruptedToolTracking,
          });
        });
        return;
      }

      if (isRealtimeAutoPipeline(sessionState.voicePipeline) && hasInterruptibleAssistantResponse) {
        this.armBargeInDebounceTimer(sessionState, bargeInMinSpeechMs, 'pre_playback', () => {
          if (!this.isAssistantOutputActive(sessionState)) {
            logger.info('Skipping debounced pre-playback barge-in; no response is active', {
              sessionId,
            });
            return;
          }
          // Captured here, not at speech_started: the response being cancelled
          // is the one live now, which the hold may have changed.
          sessionState.retryCancelledResponseReasonOnEmptyTranscript =
            sessionState.currentResponseReason;
          this.triggerPrePlaybackBargeIn(sessionState, {
            openaiClient,
            turnManager,
            ttsStreamer,
            syncPendingInterruptedToolTracking,
          });
        });
        turnManager.onMicStart();
        return;
      }

      if (hasAudibleAssistantOutput) {
        this.armBargeInDebounceTimer(sessionState, bargeInMinSpeechMs, 'audible', () => {
          if (this.isAssistantInPlaybackTailGrace(sessionState)) {
            logger.info(
              'Treating debounced user speech as normal listening during assistant playback tail grace',
              {
                sessionId,
                pendingResponseId: sessionState.pendingResponseDone?.responseId,
                remainingPlaybackMs: Math.max(
                  0,
                  sessionState.audioSentMs - sessionState.audioPlaybackMs
                ),
                playbackTailGraceMs,
              }
            );
            turnManager.onMicStart();
            return;
          }

          if (this.hasAudibleAssistantOutput(sessionState)) {
            this.triggerAudibleBargeIn(sessionState, {
              openaiClient,
              turnManager,
              ttsStreamer,
              syncPendingInterruptedToolTracking,
            });
            return;
          }

          if (this.isAssistantOutputActive(sessionState)) {
            sessionState.retryCancelledResponseReasonOnEmptyTranscript =
              sessionState.currentResponseReason;
            this.triggerPrePlaybackBargeIn(sessionState, {
              openaiClient,
              turnManager,
              ttsStreamer,
              syncPendingInterruptedToolTracking,
            });
            turnManager.onMicStart();
            return;
          }

          turnManager.onMicStart();
        });
      } else if (hasInterruptibleAssistantResponse) {
        this.armBargeInDebounceTimer(
          sessionState,
          PRE_PLAYBACK_BARGE_IN_MIN_SPEECH_MS,
          'pre_playback',
          () => {
            if (this.hasAudibleAssistantOutput(sessionState)) {
              this.triggerAudibleBargeIn(sessionState, {
                openaiClient,
                turnManager,
                ttsStreamer,
                syncPendingInterruptedToolTracking,
              });
              return;
            }

            if (this.isAssistantOutputActive(sessionState)) {
              sessionState.retryCancelledResponseReasonOnEmptyTranscript =
                sessionState.currentResponseReason;

              this.triggerPrePlaybackBargeIn(sessionState, {
                openaiClient,
                turnManager,
                ttsStreamer,
                syncPendingInterruptedToolTracking,
              });

              turnManager.onMicStart();
              return;
            }

            turnManager.onMicStart();
          }
        );
      } else {
        // Normal turn start
        turnManager.onMicStart();
      }
    });

    openaiClient.on('speech_stopped', (data) => {
      const speechDurationMs = sessionState.speechStartedAt
        ? Date.now() - sessionState.speechStartedAt
        : undefined;
      this.clearPendingBargeInTimer(sessionState);
      sessionState.lastSpeechStoppedAt = Date.now();
      sessionState.speechStartedAt = undefined;
      sessionState.lastSpeechStoppedItemId = data.itemId;
      sessionState.transcriptCorrelation.noteUserItemCommitted(data.itemId);
      logger.info('🎤 User stopped speaking', {
        sessionId,
        speechDurationMs,
        bargeInArmed: speechDurationMs !== undefined && speechDurationMs >= bargeInMinSpeechMs,
      });
      // Voice noise guard: a short sound that started over Heather and stopped
      // while she is still talking is a blip, not a turn. She keeps talking;
      // the reply OpenAI may create for it is cancelled in response_created.
      const startedDuringOutput = sessionState.speechStartedDuringAssistantOutput === true;
      sessionState.speechStartedDuringAssistantOutput = undefined;
      if (
        sessionState.noiseGuard &&
        isRealtimeAutoPipeline(sessionState.voicePipeline) &&
        this.isAssistantOutputActive(sessionState) &&
        isNoiseBlip({ speechMs: speechDurationMs, startedDuringAssistantOutput: startedDuringOutput, minSpeechMs: bargeInMinSpeechMs })
      ) {
        sessionState.noiseBlipAt = Date.now();
        if (data.itemId) (sessionState.noiseBlipItemIds ??= new Set()).add(data.itemId);
        this.noiseGuardStats(sessionState).blips += 1;
        logger.info('Noise guard: short sound over Heather ignored', {
          callflowEvent: 'voice.noise_guard.blip',
          sessionId,
          itemId: data.itemId,
          speechDurationMs,
        });
        return;
      }
      if (isRealtimeAutoPipeline(sessionState.voicePipeline)) {
        sessionState.lastResponseRequestedAt = Date.now();
        sessionState.currentResponseReason = 'server_vad_auto:user_turn_complete';
        logger.info('Realtime-auto waiting for server-created response after VAD stop', {
          callflowEvent: 'voice.response.auto_waiting',
          sessionId,
          createResponse: true,
          interruptResponse: true,
        });
      }
    });

    // Transcription (input from user)
    openaiClient.on('transcript_complete', (data) => {
      sessionState.inputSpeechActive = false;

      if (!sessionState.isActive || sessionState.stopRequested) {
        logger.info('Ignoring transcript after session stop', {
          sessionId,
          stopRequested: sessionState.stopRequested,
        });
        return;
      }

      const echoGuardOn = isEdEchoGuardActive(sessionState.voiceProtocol);
      // WS-G (ED lane only): the text is evidence at once, as before, but joins
      // the teach-back view only when the filters below keep it as the
      // patient's own words. Off the ED lane: today's behavior.
      sessionState.transcriptCorrelation.noteTranscriptCompleted(
        data.itemId,
        data.transcript,
        { awaitVerdict: echoGuardOn }
      );
      const echoSpeechStart = echoGuardOn
        ? sessionState.transcriptCorrelation.takeUserSpeechStart(data.itemId)
        : undefined;

      const transcript = data.transcript.trim();

      if (!transcript) {
        if (sessionState.postBargeInListeningLockout) {
          sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;
          sessionState.pendingCancelledResponseRetryReason = undefined;
          this.releasePostBargeInLockout(sessionState, 'empty_transcript_after_barge_in');
          logger.info('Ignoring empty transcript after barge-in (no assistant retry)', {
            sessionId,
          });
          return;
        }

        const retryReason = sessionState.retryCancelledResponseReasonOnEmptyTranscript;
        sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;

        if (retryReason) {
          sessionState.pendingCancelledResponseRetryReason = retryReason;
          logger.info('Retrying cancelled assistant response after empty transcript', {
            sessionId,
            retryReason,
          });
          this.maybeRequestPendingCancelledResponseRetry(sessionState);
        } else {
          logger.info('Ignoring empty user transcript', { sessionId });
        }
        return;
      }

      if (isLowInformationTranscript(transcript)) {
        const normalizedCallerGreeting = transcript
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const isCallerGreeting =
          sessionState.awaitingCallerFirstTurn &&
          /^(hi|hello|hey|good morning|good afternoon|good evening|hola|buenos dias|buenas tardes)\b/.test(
            normalizedCallerGreeting
          );

        if (!isCallerGreeting) {
          logger.info(
            sessionState.awaitingCallerFirstTurn
              ? 'Ignoring low-information transcript while waiting for caller greeting'
              : 'Ignoring low-information user transcript',
            {
              sessionId,
              transcript,
            }
          );
          // If this transcript came from the audio that triggered an audible
          // barge-in, the lockout was engaged on speech_started and the
          // committed-transcript release below is now unreachable. Release it
          // here so the session doesn't go permanently silent after Heather is
          // interrupted by a short/noise-like utterance. No-op on normal turns.
          sessionState.transcriptCorrelation.noteTranscriptWithheld(data.itemId, 'low_information');
          this.releasePostBargeInLockout(sessionState, 'low_information_transcript_after_barge_in');
          return;
        }
      }

      // If the assistant is actively speaking, require more substantial input
      // before interrupting. Short noise-like transcripts (1-2 words under 8 chars)
      // shouldn't derail the conversation.
      const assistantIsSpeaking = this.hasAudibleAssistantOutput(sessionState);
      if (
        assistantIsSpeaking &&
        (isLowInformationTranscript(transcript) || transcript.length < 4)
      ) {
        logger.info('Ignoring short transcript during assistant speech (likely noise)', {
          sessionId,
          transcript,
        });
        // Same lockout-leak guard as the low-information branch above: a noise
        // barge-in that transcribes to a short string must still release the
        // post-barge-in lockout, or every later turn stays queued and the call
        // dead-airs. No-op when no barge-in lockout is engaged.
        sessionState.transcriptCorrelation.noteTranscriptWithheld(data.itemId, 'short_during_assistant');
        this.releasePostBargeInLockout(sessionState, 'short_transcript_after_barge_in');
        return;
      }

      // Phantom-transcript guard: ASR hallucinations (which echo the transcription
      // hint on silence) and echo of Heather's own voice arrive here as a
      // "patient" turn — e.g. "Hi, my name is Heather, I'm a care assistant at
      // Weill Cornell Medicine." Drop them so she does not respond to words the
      // patient never spoke, releasing any barge-in lockout so we do not dead-air.
      // 5.4: the "Patient: <name>." hint line is caught pattern-wise inside the
      // filter. The bare-display-name option exists but is deliberately NOT
      // passed here: the session only holds the first name, and during the
      // identity gate the caller is ASKED to say their name — dropping that
      // answer would lock them out.
      // WS-G echo guard (ED lane, VOICE_ECHO_TRANSCRIPT_GUARD): an item that
      // STARTED while Heather was audible and only repeats her line ("Hi", "11"
      // from "9-1-1") is dropped too. One that names a sign ("Swelling?",
      // "Black stools.") stays the patient's words for every safety path and is
      // only left out of the teach-back record. Off the ED lane or switch off:
      // the filter above exactly as before.
      const phantomVerdict = decidePhoneTranscriptPhantom(transcript, {
        guardEnabled: echoGuardOn,
        lastAssistantText: echoSpeechStart?.audible ? readAssistantLine(llmRouter) : undefined,
        speechStart: echoSpeechStart,
        paperWarnings: echoGuardOn && echoSpeechStart?.audible ? readPaperWarnings(llmRouter) : undefined,
      });
      const keepOutOfTeachBack = phantomVerdict.excludeFromTeachBack === true;
      if (phantomVerdict.drop) {
        if (isEchoDropReason(phantomVerdict.reason)) {
          logger.info('Dropping echo of Heather captured while she was speaking', {
            callflowEvent: 'voice.transcript.echo_dropped',
            sessionId,
            reason: phantomVerdict.reason,
            ...echoTranscriptShape(transcript),
          });
        } else {
          logger.warn('Dropping likely phantom transcript', { sessionId, transcript });
        }
        sessionState.transcriptCorrelation.noteTranscriptWithheld(
          data.itemId,
          phantomVerdict.reason ?? 'phantom'
        );
        this.releasePostBargeInLockout(sessionState, 'phantom_transcript_dropped');
        return;
      }
      if (phantomVerdict.keptForSign) {
        logger.info('Echo-shaped transcript kept as the patient\'s words: it names a sign', {
          callflowEvent: 'voice.transcript.echo_kept_for_sign',
          sessionId,
          reason: phantomVerdict.reason,
          sign: phantomVerdict.keptForSign,
        });
      }

      sessionState.retryCancelledResponseReasonOnEmptyTranscript = undefined;
      sessionState.pendingCancelledResponseRetryReason = undefined;

      if (sessionState.awaitingCallerFirstTurn) {
        const speechDurationMs = sessionState.speechStartedAt
          ? Date.now() - sessionState.speechStartedAt
          : undefined;
        if (!isValidCallerFirstUtterance(transcript)) {
          logger.info('Ignoring pre-greeting audio until patient speaks clearly', {
            sessionId,
            transcript,
            speechDurationMs,
            greetingMode: sessionState.greetingMode,
          });
          sessionState.transcriptCorrelation.noteTranscriptWithheld(data.itemId, 'pre_greeting');
          return;
        }

        sessionState.awaitingCallerFirstTurn = false;
        this.clearCallerFirstFallbackTimer(sessionState);
        logger.info('Caller spoke first; delivering deferred opening greeting', {
          sessionId,
          transcript,
          speechDurationMs,
          greetingMode: sessionState.greetingMode,
        });
      }

      // WS-G: every filter kept it. An echo kept only for its sign stays out of
      // the teach-back view; anything else joins it (no-op off the ED lane).
      if (keepOutOfTeachBack) {
        sessionState.transcriptCorrelation.noteTranscriptWithheld(data.itemId, 'echo_kept_for_sign');
      } else {
        sessionState.transcriptCorrelation.noteTranscriptAccepted(data.itemId);
      }

      logger.info('📝 User transcript', {
        callflowEvent: 'voice.user.transcript',
        sessionId,
        transcript,
      });

      // Developer debugging mode (FEATURE_VOICE_DEV_MODE): a spoken override
      // phrase toggles dev mode. Detect the phrase UNCONDITIONALLY and log it so
      // the logs reveal whether the phrase was heard and what the flag state is;
      // only ACT on it when the flag is ALSO on (two-factor — a real patient
      // saying the words does nothing). This log is the diagnostic: seeing
      // `phrase_detected` with flagOn=false means the flag is not reaching this
      // process; not seeing it at all means the ASR transcript never matched.
      const devTrigger = detectDevModeTrigger(transcript);
      if (devTrigger) {
        const flagOn = isFeatureEnabled('FEATURE_VOICE_DEV_MODE');
        logger.warn('Dev-mode phrase detected', {
          callflowEvent: 'voice.dev_mode.phrase_detected',
          sessionId,
          patientId: sessionState.patientId,
          trigger: devTrigger,
          flagOn,
          transcript,
        });
        if (flagOn) {
          const nowActive = devTrigger === 'enter';
          if (sessionState.devModeActive !== nowActive) {
            sessionState.devModeActive = nowActive;
            sessionState.llmRouter.setDevMode(nowActive);
            logger.warn('Voice developer mode toggled', {
              callflowEvent: 'voice.dev_mode.toggled',
              sessionId,
              patientId: sessionState.patientId,
              state: nowActive ? 'on' : 'off',
            });
            this.applyLiveSessionConfig(sessionState, 'dev_mode_toggle');
          }
        }
      }

      this.releasePostBargeInLockout(sessionState, 'user_transcript_committed');

      sessionState.lastTranscriptCompleteAt = Date.now();
      logger.info('User transcript timing', {
        sessionId,
        transcriptLength: transcript.length,
        speechStopToTranscriptCompleteMs: sessionState.lastSpeechStoppedAt
          ? sessionState.lastTranscriptCompleteAt - sessionState.lastSpeechStoppedAt
          : undefined,
      });

      // Ensure tools/prompt enrichment has been applied before we ask the model to respond.
      // Without this, early user turns can be handled with no tools available, causing
      // "I'm escalating..." text with no `create_escalation` function call.
      void (async () => {
        try {
          if (!sessionState.enrichmentApplied && sessionState.enrichmentPromise) {
            const enrichment = await sessionState.enrichmentPromise;
            await this.applySessionEnrichment(sessionState, enrichment);
          }
        } catch (error) {
          logger.error('Failed to apply session enrichment before user response', error, {
            sessionId,
          });
          // Proceed anyway; better to respond without tools than fail the call.
        }

        asrAdapter.onTranscriptComplete(transcript, data.timestamp);
        if (keepOutOfTeachBack) {
          llmRouter.startUserTurn(transcript, { excludeFromTeachBack: true });
        } else {
          llmRouter.startUserTurn(transcript);
        }

        // Supersede BEFORE onASRFinal so barge-in transitions SPEAKING->LISTENING
        // first, then onASRFinal can cleanly transition LISTENING->THINKING.
        this.supersedeAssistantOutputForCompletedTranscript(sessionState, {
          openaiClient,
          turnManager,
          ttsStreamer,
          syncPendingInterruptedToolTracking,
          transcript,
          itemId: data.itemId,
        });

        // Defensive: clear any lingering barge-in timer that speech_stopped
        // may not have caught (e.g. short utterance under bargeInMinSpeechMs).
        this.clearPendingBargeInTimer(sessionState);

        turnManager.onASRFinal(transcript);

        if (llmRouter.shouldEndAfterPatientGoodbye()) {
          logger.info('Ending call after patient goodbye following assistant farewell', {
            sessionId,
          });
          this.scheduleConversationEnd(sessionState, 'patient_goodbye_after_farewell');
          return;
        }

        if (hasPendingInterruptedToolCalls()) {
          logger.info('Deferring user response until interrupted tool call completes', {
            sessionId,
            transcriptLength: transcript.length,
            pendingInterruptedToolResponseId: sessionState.pendingInterruptedToolResponseId,
            pendingInterruptedToolCallCount: sessionState.pendingInterruptedToolCallCount,
          });
          this.queueResponseRequest(
            sessionState,
            'user_turn_complete',
            'pending_interrupted_tool_call'
          );
          return;
        }

        // Block 13: carrier / device call screening. If one of the first user
        // turns is the screener ("please say your name and the reason for your
        // call"), announce Heather and wait for a person — do not run the
        // opening, and do not feed the screener's text to the escalation
        // listener as if a patient said it. Logged so detection can be tuned
        // from real encounters.
        if (
          sessionState.screeningEncounteredAt === undefined &&
          this.countUserTurns(sessionState) <= SCREENING_DETECTION_MAX_USER_TURNS
        ) {
          const screening = detectCarrierScreeningPrompt(transcript);
          if (screening.detected) {
            sessionState.screeningEncounteredAt = Date.now();
            logger.info('Carrier call screening prompt detected; announcing Heather', {
              callflowEvent: 'voice.screening.encountered',
              sessionId,
              patientId: sessionState.patientId,
              pattern: screening.pattern,
              excerpt: screening.excerpt,
              userTurn: this.countUserTurns(sessionState),
            });
            this.requestResponse(sessionState, 'carrier_screening_announce', {
              toolChoice: 'none',
              instructions: buildScreeningOneShotInstruction('en', {
                patientFirstName: sessionState.patientFirstName ?? null,
                ...(sessionState.voiceProtocol === 'ed_discharge' ? { protocol: 'ed_discharge' as const } : {}),
              }),
            });
            return;
          }
        }

        await this.runEscalationListenerGate(sessionState, transcript);
      })();
    });

    // AI response audio transcript deltas (text version of what the AI is saying)
    // In audio modality, the model emits audio_transcript events instead of text events.
    // Route these to the LLM router so assistant turns are captured in the transcript.
    openaiClient.on('transcript_delta', (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring transcript delta for stale response', {
          sessionId,
          responseId: data.responseId,
        });
        return;
      }

      if (!sessionState.currentFirstTokenAt) {
        sessionState.currentFirstTokenAt = Date.now();
        logger.info('Assistant first token timing', {
          sessionId,
          responseId: data.responseId,
          reason: sessionState.currentResponseReason,
          responseCreateToFirstTokenMs: sessionState.currentResponseCreatedAt
            ? sessionState.currentFirstTokenAt - sessionState.currentResponseCreatedAt
            : undefined,
          responseRequestedToFirstTokenMs: sessionState.lastResponseRequestedAt
            ? sessionState.currentFirstTokenAt - sessionState.lastResponseRequestedAt
            : undefined,
        });
      }
      llmRouter.onTokenDelta(data.delta, data.timestamp);
      turnManager.onLLMFirstToken(data.delta);
    });

    // AI response audio transcript complete — finalizes the assistant turn in conversation history
    openaiClient.on('audio_transcript_done', (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring transcript completion for stale response', {
          sessionId,
          responseId: data.responseId,
        });
        return;
      }

      llmRouter.onResponseComplete(data.transcript);
    });

    // Text deltas (LLM tokens)
    openaiClient.on('text_delta', (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring text delta for stale response', {
          sessionId,
          responseId: data.responseId,
        });
        return;
      }

      if (!sessionState.currentFirstTokenAt) {
        sessionState.currentFirstTokenAt = Date.now();
        logger.info('Assistant first token timing', {
          sessionId,
          responseId: data.responseId,
          reason: sessionState.currentResponseReason,
          responseCreateToFirstTokenMs: sessionState.currentResponseCreatedAt
            ? sessionState.currentFirstTokenAt - sessionState.currentResponseCreatedAt
            : undefined,
          responseRequestedToFirstTokenMs: sessionState.lastResponseRequestedAt
            ? sessionState.currentFirstTokenAt - sessionState.lastResponseRequestedAt
            : undefined,
        });
      }
      llmRouter.onTokenDelta(data.delta, data.timestamp);
      turnManager.onLLMFirstToken(data.delta);
    });

    openaiClient.on('text_done', (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring text completion for stale response', {
          sessionId,
          responseId: data.responseId,
        });
        return;
      }

      llmRouter.onResponseComplete(data.text);
    });

    // Audio output (TTS from AI)
    openaiClient.on('audio_delta', (data) => {
      // A reply cancelled by the stalled-reply watchdog must not play late.
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        return;
      }
      if (data.responseId === sessionState.stalledResponseId) {
        this.clearStalledResponseWatchdog(sessionState);
      }

      if (audioTraceEnabled()) {
        const nowMs = Date.now();
        const bytes = Buffer.from(data.delta, 'base64').byteLength;
        logger.info('VOICE_AUDIO_TRACE openai_audio_delta', {
          trace: 'audio',
          bridge: 'production',
          event: 'openai_audio_delta',
          sessionId,
          callSid: sessionState.callSid,
          streamSid: sessionState.streamSid,
          responseId: data.responseId,
          itemId: data.itemId,
          bytes,
          durationMs: this.getOutboundChunkDurationMs(bytes),
          wallGapMs: sessionState.audioTraceLastOpenAiAudioDeltaAt
            ? nowMs - sessionState.audioTraceLastOpenAiAudioDeltaAt
            : undefined,
          queueDepthBefore: sessionState.outboundAudioQueue.length,
          remainderBytes: sessionState.outboundAudioRemainder.buffer.length,
          pendingMarks: sessionState.pendingMarkNames.length,
          twilioTimestampMs: sessionState.latestMediaTimestamp,
        });
        sessionState.audioTraceLastOpenAiAudioDeltaAt = nowMs;
      }

      // Track the assistant item ID for response lifecycle diagnostics.
      if (data.itemId) {
        sessionState.lastAssistantItemId = data.itemId;
      }

      // Pass to TTS streamer
      ttsStreamer.onAudioDelta(data.delta, data.timestamp);

      if (this.shouldDirectForwardRealtimeAudio(sessionState)) {
        this.sendRealtimeAudioDeltaDirectToTwilio(
          sessionState,
          data.delta,
          data.responseId,
          data.itemId
        );
      } else {
        this.enqueueAudioForPlayback(sessionState, data.delta, data.responseId, data.itemId);
      }
    });

    openaiClient.on('audio_done', (data) => {
      logger.info('🔊 AI audio complete', { sessionId, responseId: data.responseId });
      if (!this.shouldDirectForwardRealtimeAudio(sessionState)) {
        this.flushOutboundAudioRemainder(sessionState, data.responseId);
      }
      sessionState.synthResponsesInFlight.delete(data.responseId);
      ttsStreamer.onAudioDone();

      this.clearInterruptedResponse(sessionState, data.responseId);

      this.onPlaybackProgress(sessionState);
    });

    // Response lifecycle
    openaiClient.on('response_created', (data) => {
      // Voice noise guard: the reply OpenAI made for a blip is cancelled before
      // it makes a sound, and none of the bookkeeping below touches Heather's
      // sentence that is still playing.
      if (
        sessionState.noiseGuard &&
        isReplyToBlip({ blipAt: sessionState.noiseBlipAt, now: Date.now(), lastResponseRequestedAt: sessionState.lastResponseRequestedAt })
      ) {
        sessionState.noiseBlipAt = undefined;
        sessionState.suppressedResponseIds.add(data.responseId);
        (sessionState.noiseBlipCancelledIds ??= new Set()).add(data.responseId);
        openaiClient.cancelResponse(data.responseId);
        this.noiseGuardStats(sessionState).blipRepliesCancelled += 1;
        logger.info('Noise guard: cancelled the reply to a short sound', {
          callflowEvent: 'voice.noise_guard.blip_reply_cancelled',
          sessionId,
          responseId: data.responseId,
        });
        return;
      }
      this.finalizeStalePendingResponseBeforeNewResponse(sessionState, data.responseId);

      if (sessionState.currentResponseReason === 'server_vad_auto:user_turn_complete') {
        sessionState.transcriptCorrelation.noteUserTurnResponseCreated(data.responseId);
      }
      sessionState.transcriptCorrelation.noteResponseCreated(data.responseId);
      // P0-9: the user item this server-VAD response answers, when no new
      // speech started after that item's speech_stopped. Read only by the
      // late-transcript guard in supersedeAssistantOutputForCompletedTranscript.
      sessionState.responseAnswersUserItemId =
        sessionState.currentResponseReason === 'server_vad_auto:user_turn_complete' &&
        sessionState.speechStartedAt === undefined
          ? sessionState.lastSpeechStoppedItemId
          : undefined;
      sessionState.responseAnswersUserItemResponseId = sessionState.responseAnswersUserItemId
        ? data.responseId
        : undefined;
      // After the stale-turn finalize above, which may have left the turn IDLE.
      if (
        sessionState.currentResponseReason === 'server_vad_auto:user_turn_complete' &&
        sessionState.speechStartedAt === undefined
      ) {
        turnManager.onResponseStarted();
      }
      // P0-9b: the first response of the session is Heather's opening; once a
      // cut-off opening's re-delivery directive is armed, this response is the
      // one that carries it.
      sessionState.openingResponseId ??= data.responseId;
      this.beginModelOwnedCallerFirstConversation(sessionState, data.responseId);
      if (sessionState.edOpeningRedelivery === 'armed') {
        sessionState.edOpeningRedelivery = 'delivering';
      }

      if (sessionState.currentResponseId && sessionState.currentResponseId !== data.responseId) {
        logger.warn('Replacing active response tracking with newly created response', {
          sessionId,
          responseId: data.responseId,
          previousResponseId: sessionState.currentResponseId,
          pendingResponseDone: sessionState.pendingResponseDone?.responseId,
          queuedResponseReason: sessionState.queuedResponseReason,
        });
      }

      sessionState.responseCreatePending = false;
      sessionState.suppressedResponseIds.delete(data.responseId);
      sessionState.completedToolResponseIds.delete(data.responseId);
      sessionState.currentResponseCreatedAt = Date.now();
      if (sessionState.callCapGoodbyeRequestedAt && !sessionState.callCapGoodbyeResponseId) {
        sessionState.callCapGoodbyeResponseId = data.responseId;
      }
      // Server-VAD responses never pass through requestResponse, which is where
      // this was reset, so the next turn measured from the greeting's first
      // token (Oct 15, session 1cb7d67e: firstTokenToFirstAudioMs 17116).
      sessionState.currentFirstTokenAt = undefined;
      // Server VAD creates the response at speech stop, before this turn's
      // transcript lands; the last transcript then belongs to an earlier turn.
      const lastTranscriptAt = sessionState.lastTranscriptCompleteAt;
      const transcriptCompleteToResponseCreatedMs =
        lastTranscriptAt !== undefined && lastTranscriptAt >= (sessionState.lastSpeechStoppedAt ?? 0)
          ? sessionState.currentResponseCreatedAt - lastTranscriptAt
          : undefined;
      logger.info('🤖 AI response started', { sessionId, responseId: data.responseId });
      logger.info('Response creation timing', {
        sessionId,
        responseId: data.responseId,
        reason: sessionState.currentResponseReason,
        requestToResponseCreatedMs: sessionState.lastResponseRequestedAt
          ? sessionState.currentResponseCreatedAt - sessionState.lastResponseRequestedAt
          : undefined,
        transcriptCompleteToResponseCreatedMs,
      });

      sessionState.bargeInActive = false;
      sessionState.currentResponseId = data.responseId;
      sessionState.responseStartTimestampTwilio = undefined;
      sessionState.audioPlaybackMs = 0;
      sessionState.audioSentMs = 0;
      sessionState.currentResponseProducedAudio = false;
      sessionState.lastAssistantItemId = undefined;
      sessionState.pendingResponseDone = undefined;
      sessionState.synthResponsesInFlight.add(data.responseId);
      this.armStalledResponseWatchdog(sessionState, data.responseId);
    });

    openaiClient.on('response_done', async (data) => {
      sessionState.responseCreatePending = false;
      if (data.responseId === sessionState.stalledResponseId) {
        this.clearStalledResponseWatchdog(sessionState);
      }

      logger.info('✅ AI response complete', {
        sessionId,
        responseId: data.responseId,
        status: data.status,
      });

      // Per-response token usage, persisted by the runtime log sink (any entry
      // carrying data.sessionId + data.callflowEvent lands in runtime_logs).
      // The voice-sim eval harness reads these lines to compute the real cost
      // per call on this engine, which is the BEFORE baseline the GPT-Live
      // comparison is measured against. See GPT_LIVE_CLAUDE_CODE_PROMPT 0.2.
      logger.info('voice usage', {
        sessionId,
        callflowEvent: 'voice.usage',
        responseId: data.responseId,
        usage: data.usage,
      });
      // Same numbers, kept past runtime_logs' retention (llm_usage_events).
      recordLlmUsage({
        feature: 'voice_phone',
        model: sessionState.realtimeModel ?? 'gpt-realtime-2',
        usage: usageFromRealtime(data.usage),
        status: realtimeUsageStatus(data.status),
        sessionId,
        patientId: sessionState.patientId,
        transcriptId: sessionState.transcriptId,
      });

      // Voice noise guard: a cancelled reply to a blip never became the current
      // reply; nothing below (playback resets, retries) may touch Heather's.
      if (sessionState.noiseBlipCancelledIds?.delete(data.responseId)) {
        return;
      }

      // Call-length cap: the goodbye turn finished → hang up after it plays.
      // Interrupted → try again once the line is idle (the backstop still holds).
      if (sessionState.callCapGoodbyeResponseId && data.responseId === sessionState.callCapGoodbyeResponseId) {
        if (data.status === 'completed') {
          this.scheduleConversationEnd(sessionState, 'call_length_cap');
        } else {
          sessionState.callCapGoodbyeRequestedAt = undefined;
          sessionState.callCapGoodbyeResponseId = undefined;
          sessionState.callCapGoodbyeTimer = setTimeout(
            () => this.tryCallCapGoodbye(sessionState, getVoiceMaxCallSeconds()),
            CALL_CAP_GOODBYE_RETRY_MS
          );
          sessionState.callCapGoodbyeTimer.unref?.();
        }
      }

      if (data.responseId === sessionState.currentResponseId) {
        sessionState.currentResponseId = undefined;
      }
      this.clearInterruptedResponse(sessionState, data.responseId);
      syncPendingInterruptedToolTracking();
      if (data.status === 'cancelled') {
        sessionState.completedToolResponseIds.delete(data.responseId);
        const pendingEscalationIntents = Array.from(functionCallIntentState.entries())
          .filter(
            ([, value]) => value.loggedEscalationIntent && value.responseId === data.responseId
          )
          .map(([callId, value]) => ({
            callId,
            name: value.name,
            argsPreview: value.argsBuffer.substring(0, 200),
          }));

        if (pendingEscalationIntents.length > 0) {
          logger.warn('Response cancelled after escalation intent was detected', {
            sessionId,
            responseId: data.responseId,
            pendingEscalationIntents,
          });
        }

        this.discardOutboundAudioRemainder(sessionState, data.responseId);
        sessionState.synthResponsesInFlight.delete(data.responseId);
        ttsStreamer.reset();
        this.maybeRequestPendingCancelledResponseRetry(sessionState);
        this.maybeFlushQueuedResponseRequest(sessionState, 'response_done_cancelled');
        return;
      }

      // Identity gate: while the caller is NOT yet verified, a silent tool-only
      // turn is EXPECTED and correct — the gate prompt instructs Heather to call
      // verify_patient_identity with the spoken name/DOB and to say nothing until
      // it confirms. The dead-air safety nets below were built for silent
      // old post-tool handoff turns, not for the identity gate; if we
      // let them fire here they (1) speak the generic clinical hard-fallback line
      // ("...how have you been feeling since we last spoke?") to an UNVERIFIED
      // caller, which both leaks a clinical question past the PHI gate and gets
      // parroted by the model on every subsequent turn, and (2) never re-issue
      // the name/DOB challenge, wedging the call. Skip the entire silent-turn
      // fallback chain until identity is verified so the verify_patient_identity
      // tool turn is allowed to complete normally.
      if (
        !shouldRunSilentTurnFallback({
          promptPhase: sessionState.promptPhase,
          identityVerified: sessionState.identityVerified,
          hasIdentityGatePrompt:
            !!sessionState.phaseConfig?.[sessionState.promptPhase]?.identityGatePrompt,
        })
      ) {
        logger.info('Skipping silent-turn dead-air fallback during identity gate', {
          sessionId,
          responseId: data.responseId,
          reason: sessionState.currentResponseReason,
          producedAudio: sessionState.currentResponseProducedAudio,
        });
        sessionState.synthResponsesInFlight.delete(data.responseId);
      } else {
        // Safety net: a phase-transition handoff exists only to SPEAK a bridge +
        // the next question. If it completes without any spoken audio (e.g. it
        // came back as a silent tool-only turn), the caller is left in dead air —
        // this was the ~10s stall after a weight report. Detect it, repair the
        // leaked handoff state (response_complete never fires for a silent turn,
        // so phaseTransitionHandoffInFlight/phaseTransitionDirective would leak),
        // and re-request one normal spoken turn so Heather actually responds.
        // Last resort: the RETRY of a silent handoff ITSELF came back silent (a
        // second consecutive silent turn). Asking the model a third time risks more
        // silence, so we speak a deterministic, phase-agnostic bridge line that is
        // pinned via response.create `instructions` with tool_choice:'none' — the
        // model cannot emit another tool-only turn and must say it. This guarantees
        // a call can never sit in permanent dead air after a phase transition.
        if (
          isSilentFunctionResultFollowUp({
            reason: sessionState.currentResponseReason,
            status: data.status,
            producedAudio: sessionState.currentResponseProducedAudio,
          })
        ) {
          logger.warn('Post-tool follow-up produced no spoken audio (tool-only/silent turn)', {
            sessionId,
            responseId: data.responseId,
            reason: sessionState.currentResponseReason,
            status: data.status,
            toolCalls: sessionState.toolCallCountByResponseId?.get(data.responseId) ?? 0,
            queuedResponseReason: sessionState.queuedResponseReason,
            retryUsed: !!sessionState.functionResultSpeechRetryUsed,
          });

          sessionState.synthResponsesInFlight.delete(data.responseId);

          if (
            canRetrySilentFunctionResultFollowUp({
              retryUsed: sessionState.functionResultSpeechRetryUsed,
              isActive: sessionState.isActive,
              stopRequested: sessionState.stopRequested,
            })
          ) {
            sessionState.functionResultSpeechRetryUsed = true;
            sessionState.completedToolResponseIds.delete(data.responseId);
            sessionState.toolCallCountByResponseId?.delete(data.responseId);
            sessionState.pendingResponseDone = undefined;
            sessionState.queuedResponseReason = undefined;
            sessionState.queuedResponseToolChoice = undefined;
            if (data.responseId === sessionState.currentResponseId) {
              sessionState.currentResponseId = undefined;
            }
            logger.info('Retrying post-tool follow-up as a spoken turn', {
              sessionId,
              responseId: data.responseId,
              priorReason: sessionState.currentResponseReason,
            });
            this.requestResponse(sessionState, 'function_result_speech_retry', {
              toolChoice: 'none',
            });
            return;
          }
        }
      } // end identity-gate guard around silent-turn dead-air fallbacks

      const pendingToolCallsForResponse = countPendingToolCallsForResponse(data.responseId);
      if (pendingToolCallsForResponse > 0) {
        sessionState.completedToolResponseIds.add(data.responseId);
        logger.info('Keeping completed tool-call response eligible for continuation', {
          sessionId,
          responseId: data.responseId,
          pendingToolCallsForResponse,
        });
      } else {
        sessionState.completedToolResponseIds.delete(data.responseId);
      }

      // Telemetry: how many tool calls did this response actually request?
      // (Includes both already-completed and still-pending calls.)
      const totalToolCallsForResponse =
        sessionState.toolCallCountByResponseId?.get(data.responseId) ?? 0;
      if (totalToolCallsForResponse > 0) {
        globalMetrics.record('tool_parallelism_count', totalToolCallsForResponse);
      }
      sessionState.toolCallCountByResponseId?.delete(data.responseId);
      // P1-5: read at playback drain by the ED stalled-turn nudge.
      sessionState.lastDoneResponseToolCalls = {
        responseId: data.responseId,
        count: totalToolCallsForResponse,
      };

      sessionState.synthResponsesInFlight.delete(data.responseId);

      sessionState.pendingResponseDone = {
        responseId: data.responseId,
        status: data.status,
      };
      await this.onPlaybackProgress(sessionState);
    });

    // Function calls (for escalations)
    openaiClient.on('function_call_started', (data: any) => {
      // A tool call is progress; the post-tool watchdog covers what follows.
      if (data.responseId === sessionState.stalledResponseId) {
        this.clearStalledResponseWatchdog(sessionState);
      }
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring function call start for stale response', {
          sessionId,
          responseId: data.responseId,
          callId: data.callId,
        });
        return;
      }

      functionCallIntentState.set(data.callId, {
        name: data.name,
        responseId: data.responseId,
        argsBuffer: '',
        loggedEscalationIntent: data.name === 'create_escalation',
      });
      syncPendingInterruptedToolTracking();

      logger.info('🧩 Function call started', {
        callflowEvent: 'voice.tool.started',
        sessionId,
        callId: data.callId,
        responseId: data.responseId,
        name: data.name,
        status: data.status,
        wasInterruptedResponse:
          data.responseId === sessionState.interruptedResponseId ||
          data.responseId === sessionState.pendingInterruptedToolResponseId,
      });

      if (data.name === 'create_escalation') {
        logger.warn('Escalation intent detected (function call started)', {
          sessionId,
          callId: data.callId,
          responseId: data.responseId,
        });
      }
    });

    openaiClient.on('function_call_delta', (data: any) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        logger.info('Ignoring function call delta for stale response', {
          sessionId,
          responseId: data.responseId,
          callId: data.callId,
        });
        return;
      }

      const existing = functionCallIntentState.get(data.callId) || {
        name: data.name,
        responseId: data.responseId,
        argsBuffer: '',
        loggedEscalationIntent: false,
      };

      existing.name = existing.name || data.name;
      existing.responseId = existing.responseId || data.responseId;
      existing.argsBuffer += data.delta || '';

      const looksLikeEscalation =
        existing.name === 'create_escalation' ||
        existing.argsBuffer.includes('"promptType"') ||
        existing.argsBuffer.includes('"level"') ||
        existing.argsBuffer.includes('"patientMessage"');

      if (looksLikeEscalation && !existing.loggedEscalationIntent) {
        existing.loggedEscalationIntent = true;
        logger.warn('Escalation intent detected (function arguments streaming)', {
          sessionId,
          callId: data.callId,
          responseId: existing.responseId,
          name: existing.name,
          argsPreview: existing.argsBuffer.substring(0, 200),
        });
      }

      functionCallIntentState.set(data.callId, existing);
      syncPendingInterruptedToolTracking();
    });

    openaiClient.on('function_call_done', async (data) => {
      if (this.isSuppressedResponse(sessionState, data.responseId)) {
        functionCallIntentState.delete(data.callId);
        syncPendingInterruptedToolTracking();
        logger.info('Ignoring function call completion for stale response', {
          sessionId,
          responseId: data.responseId,
          callId: data.callId,
        });
        return;
      }

      if (data.responseId && sessionState.toolCallCountByResponseId) {
        const prev = sessionState.toolCallCountByResponseId.get(data.responseId) ?? 0;
        sessionState.toolCallCountByResponseId.set(data.responseId, prev + 1);
      }

      logger.info('🔧 Function call', {
        callflowEvent: 'voice.tool.completed',
        sessionId,
        callId: data.callId,
        name: data.name,
        // FEATURE_DISCHARGE_PHOTOS: these two tools' arguments carry the
        // patient's own question about their papers; never logged.
        // In-call texting: the text itself is never logged either.
        ...(DISCHARGE_PHOTO_TOOL_NAMES.has(data.name) || data.name === SEND_TEXT_MESSAGE_TOOL_NAME
          ? {}
          : { arguments: data.arguments }),
        wasInterruptedResponse:
          data.responseId === sessionState.interruptedResponseId ||
          data.responseId === sessionState.pendingInterruptedToolResponseId,
      });

      // Process function call through LLM router
      // Use function name from the event, falling back to itemId if name is missing (though name is required)
      let functionName = data.name || data.itemId;

      // Backup: Infer function name from arguments if missing or looks like an item ID
      if (!data.name || functionName.startsWith('item_')) {
        logger.warn('Function name missing or looks like item ID, attempting inference from args', {
          sessionId,
          rawName: data.name,
          itemId: data.itemId,
          argsPreview: data.arguments?.substring(0, 100),
        });
        try {
          const args = JSON.parse(data.arguments);
          if (args.promptType || args.level || args.reason) {
            functionName = 'create_escalation';
            logger.info('Inferred function name from args: create_escalation', { sessionId });
          } else if (args.weightLbs) {
            functionName = 'log_daily_weight';
            logger.info('Inferred function name from args: log_daily_weight', { sessionId });
          } else if (args.medicationName) {
            functionName = 'log_medication_adherence';
            logger.info('Inferred function name from args: log_medication_adherence', {
              sessionId,
            });
          } else if (args.query) {
            functionName = 'query_patient_education';
            logger.info('Inferred function name from args: query_patient_education', {
              sessionId,
            });
          } else if (
            args.field &&
            [
              'medications',
              'history',
              'memories',
              'discharge_instructions',
              'clinical_profile',
              'social_determinants',
              'full_profile',
            ].includes(args.field)
          ) {
            functionName = 'get_patient_context';
            logger.info('Inferred function name from args: get_patient_context', {
              sessionId,
              field: args.field,
            });
          } else if (
            args.topic &&
            [
              'medications',
              'weight',
              'symptoms',
              'diet',
              'activity',
              'sdoh',
              'caregiver',
              'communication',
              'goals',
              'scheduling',
              'other',
            ].includes(args.topic)
          ) {
            functionName = 'get_patient_memory_topic';
            logger.info('Inferred function name from args: get_patient_memory_topic', {
              sessionId,
              topic: args.topic,
            });
          } else if (args.category && args.stage) {
            functionName = 'select_motivational_strategy';
            logger.info('[MI] Inferred function name from args: select_motivational_strategy', {
              sessionId,
              category: args.category,
              stage: args.stage,
            });
          } else if (args.category && args.questionType) {
            functionName = 'build_motivational_question';
            logger.info('[MI] Inferred function name from args: build_motivational_question', {
              sessionId,
              category: args.category,
              questionType: args.questionType,
            });
          } else {
            logger.warn('Could not infer function name from args', {
              sessionId,
              argsKeys: Object.keys(args),
            });
          }
        } catch (e) {
          logger.error('Failed to parse function arguments during name inference', e, {
            sessionId,
            rawArgs: data.arguments?.substring(0, 200),
          });
        }
      }

      // Run the tool with a hard timeout so a hung downstream (e.g. a DB
      // query on a dead pool connection) cannot freeze the voice turn forever.
      const toolStartedAt = Date.now();
      const useRouterForDirectEscalation =
        functionName === 'create_escalation' &&
        sessionState.heatherEscalationMode === 'assistant_tools';
      // WS-G: the teach-back check reads only the patient's own words; every
      // other tool (escalations, the live-evidence gates) reads the raw
      // transcript of the item, as before. Off the ED lane they are the same.
      const reportedTranscript =
        functionName === 'log_teach_back_result'
          ? sessionState.transcriptCorrelation.getCompletedTranscriptForResponse(data.responseId)
          : sessionState.transcriptCorrelation.getEvidenceTranscriptForResponse(data.responseId);
      // The teach-back check scores the patient's own words. Sept 29 (session
      // 05977a0a): the model logged the answer 27 ms before that answer's
      // transcript landed, so a correct restatement was capped as "not heard".
      // Wait briefly for it, inside the tool timeout.
      const teachBackTranscriptWaitMs =
        functionName === 'log_teach_back_result' && reportedTranscript === undefined
          ? teachBackTranscriptWaitMsConfig
          : 0;
      const toolPromise =
        functionName === 'create_escalation' && !useRouterForDirectEscalation
          ? sessionState.escalationListener.handleAssistantRequestedEscalation(data.arguments)
          : teachBackTranscriptWaitMs > 0
            ? sessionState.transcriptCorrelation
                .waitForCompletedTranscriptForResponse(data.responseId, teachBackTranscriptWaitMs)
                .then((awaitedTranscript) =>
                  llmRouter.onFunctionCall(data.callId, functionName, data.arguments, {
                    reportedTranscript: awaitedTranscript,
                  })
                )
            : llmRouter.onFunctionCall(data.callId, functionName, data.arguments, {
                reportedTranscript,
              });

      let result: any;
      // Nov 27, 2026 (Hal Jordan run 4): on a live triage call the symptom tool
      // runs the decision's model (up to its whole budget); the call waits for
      // it instead of giving up at the generic limit.
      const triageSymptomTool = functionName === 'assess_ed_symptom' && sessionState.triageDecisionLive === true;
      const thisToolTimeoutMs = triageSymptomTool ? Math.max(toolCallTimeoutMs, triageLiveToolWaitMs()) : toolCallTimeoutMs;
      try {
        const racedResult = await runToolWithTimeout(
          Promise.resolve(toolPromise),
          thisToolTimeoutMs
        );
        if (racedResult === TOOL_TIMEOUT_SENTINEL) {
          logger.error('Tool call exceeded timeout, returning structured error', undefined, {
            sessionId,
            callId: data.callId,
            functionName,
            timeoutMs: thisToolTimeoutMs,
            elapsedMs: Date.now() - toolStartedAt,
          });
          // log_daily_weight persists in the background and the write almost
          // always completes after the 6s turn timeout fires — telling the
          // patient "there was an error logging your weight" is usually a lie
          // and erodes trust. Return a non-committal "noted, one moment" status
          // so the model acknowledges without claiming success or failure.
          // Escalation tools get the same treatment: the row almost always
          // lands (the Aug 19 timeouts were the SMS retry ladder sleeping
          // inside the tool budget), so "there was an error" would be a lie —
          // and the later function_call_complete still sets escalationCreated.
          // Other tools keep the generic timeout error (GPT-Realtime-2
          // verbalizes it naturally as "I'm having trouble with that right now").
          const timeoutLabelEn = sessionState.escalationDestinationLabel?.en ?? 'your care team';
          if (functionName === 'log_daily_weight') {
            result = {
              status: 'pending',
              tool: functionName,
              note: 'Recording is still finishing in the background. Acknowledge with a brief, non-committal line such as "Let me note that — one moment." Do NOT tell the patient it failed or that there was an error.',
            };
          } else if (functionName === 'create_escalation' || functionName === 'triage_escalation') {
            result = {
              status: 'pending',
              tool: functionName,
              note: `The alert is still being recorded. Say you are flagging it for ${timeoutLabelEn} and continue; do not say it failed.`,
            };
            // If the still-running call ultimately rejects, replay it once in
            // the background so the alert is not silently lost; a second
            // failure logs voice.escalation.retry_failed for post-call review.
            Promise.resolve(toolPromise).then(
              () => undefined,
              (lateError) => {
                logger.error('Timed-out escalation tool ultimately failed', lateError, {
                  callflowEvent: 'voice.escalation.tool_error',
                  sessionId,
                  functionName,
                });
                if (functionName === 'create_escalation' && sessionState.patientId) {
                  retryEscalationToolCallOnce({
                    patientId: sessionState.patientId,
                    transcriptId: sessionState.transcriptId,
                    functionArgs: data.arguments,
                    aiResponse: 'Realtime assistant escalation (background retry after timeout)',
                  });
                }
              }
            );
          } else if (triageSymptomTool) {
            // Never "the tool failed, so 911": the decision is still running,
            // and asking again joins it (episode-memory.ts reuseOrRunDecision).
            result = {
              status: 'pending',
              tool: functionName,
              tier: 'UNCLEAR',
              instruction:
                `Still deciding. Say only: "I'm still checking on that, one moment." Do not mention 9-1-1, do not say where to go, and do not call create_escalation. Then call assess_ed_symptom again with the same words and answers.`,
            };
          } else {
            result = { error: 'tool_timeout', tool: functionName };
          }
        } else {
          result = racedResult;
        }
      } catch (error) {
        logger.error('Tool call threw, returning structured error', error, {
          sessionId,
          callId: data.callId,
          functionName,
          elapsedMs: Date.now() - toolStartedAt,
        });
        if (functionName === 'create_escalation' || functionName === 'triage_escalation') {
          // Honest, patient-safe failure line (covers the triage_tool-mode
          // listener path, which throws instead of returning a result).
          const failLabelEn = sessionState.escalationDestinationLabel?.en ?? 'your care team';
          logger.error('Escalation tool failed — returning honest guidance', error, {
            callflowEvent: 'voice.escalation.tool_error',
            sessionId,
            functionName,
          });
          result = {
            status: 'error',
            recorded: false,
            tool: functionName,
            speakToPatient: `Say: "I wasn't able to send that to ${failLabelEn} just now, so please call them yourself today about this — and if it gets worse, call nine-one-one." Do not say the team has been notified.`,
          };
        } else {
          result = {
            error: 'tool_failed',
            tool: functionName,
            detail: error instanceof Error ? error.message : 'unknown_error',
          };
        }
      }

      const belongsToInterruptedResponse =
        data.responseId === sessionState.interruptedResponseId ||
        data.responseId === sessionState.pendingInterruptedToolResponseId;
      const belongsToCurrentResponse =
        !!data.responseId && data.responseId === sessionState.currentResponseId;
      const belongsToPendingCompletedResponse =
        !!data.responseId && data.responseId === sessionState.pendingResponseDone?.responseId;
      const belongsToCompletedToolResponse =
        !!data.responseId && sessionState.completedToolResponseIds.has(data.responseId);

      functionCallIntentState.delete(data.callId);
      syncPendingInterruptedToolTracking();
      const remainingToolCallsForResponse = countPendingToolCallsForResponse(data.responseId);
      if (remainingToolCallsForResponse === 0 && data.responseId) {
        sessionState.completedToolResponseIds.delete(data.responseId);
      }

      if (functionName === 'create_escalation' && !useRouterForDirectEscalation) {
        this.syncEscalationStateIntoRouter(sessionState, 'assistant_tool_call');
        this.clearToolFollowUpDirective(sessionState, 'escalation_tool_complete');
        this.applyLiveSessionConfig(sessionState, 'assistant_tool_call');
      } else if (useRouterForDirectEscalation) {
        this.clearToolFollowUpDirective(sessionState, 'escalation_tool_complete');
      }

      // Send result back to OpenAI
      if (result) {
        openaiClient.sendFunctionResult(data.callId, result);

        // Armed before the branches below decide whether to continue the turn, so
        // it covers all of them — including the `else` that declines because the
        // tool's parent response is no longer tracked. Any branch that does speak
        // disarms it via requestResponse.
        if (functionName !== 'end_conversation') {
          this.armPostToolDeadAirWatchdog(sessionState, functionName ?? 'unknown_tool');
        }

        const toolResultFailed =
          result == null || (typeof result === 'object' && result !== null && 'error' in result);
        if (
          functionName &&
          functionName !== 'create_escalation' &&
          functionName !== 'end_conversation' &&
          !toolResultFailed
        ) {
          this.scheduleToolFollowUpDirective(sessionState, functionName, result);
        }

        if (belongsToInterruptedResponse) {
          logger.info('Skipping response request for stale/interrupted tool completion', {
            sessionId,
            callId: data.callId,
            responseId: data.responseId,
            functionName,
            belongsToInterruptedResponse,
            belongsToCurrentResponse,
            belongsToPendingCompletedResponse,
            belongsToCompletedToolResponse,
            pendingResponseDone: sessionState.pendingResponseDone?.responseId,
            currentResponseId: sessionState.currentResponseId,
            interruptedResponseId: sessionState.interruptedResponseId,
            pendingInterruptedToolResponseId: sessionState.pendingInterruptedToolResponseId,
          });
        } else if (remainingToolCallsForResponse > 0) {
          logger.info('Waiting for remaining tool calls before continuing assistant response', {
            sessionId,
            callId: data.callId,
            responseId: data.responseId,
            functionName,
            remainingToolCallsForResponse,
          });
        } else if (
          belongsToCurrentResponse ||
          belongsToPendingCompletedResponse ||
          belongsToCompletedToolResponse
        ) {
          if (functionName === 'end_conversation' && result?.endScheduled === true) {
            sessionState.pendingConversationEnd = true;
            await this.onPlaybackProgress(sessionState);
            return;
          }

          if (
            belongsToPendingCompletedResponse &&
            !sessionState.currentResponseId &&
            !this.hasPendingPlayback(sessionState)
          ) {
            await this.onPlaybackProgress(sessionState);
          }

          // Only continue the assistant turn when the tool completion still
          // belongs to the active response or the just-finished response that is
          // still pending playback finalization. Stale/interrupted tool completions
          // can arrive later and would otherwise spawn a second reply.
          //
          // The 800ms post-tool hold is back (postToolHoldMs). It was dropped when
          // the model's own spoken preambles ("let me check that...") bridged the
          // silence, but those preambles were a debugging aid and are now
          // suppressed, so the hold again does the work of giving the caller a beat
          // to resume speaking before Heather comes back. `inputSpeechActive` still
          // defers outright when the caller is mid-utterance.
          if (!sessionState.isActive || sessionState.stopRequested) {
            // bail out
          } else if (sessionState.inputSpeechActive) {
            this.queueResponseRequest(
              sessionState,
              `function_result:${functionName}`,
              'caller_speaking'
            );
          } else if (!this.canCreateResponseNow(sessionState)) {
            this.queueResponseRequest(
              sessionState,
              `function_result:${functionName}`,
              'assistant_response_busy'
            );
            logger.info('Tool completion continuation queued', {
              sessionId,
              callId: data.callId,
              functionName,
              responseId: data.responseId,
              action: 'queued',
              queuedReason: sessionState.queuedResponseReason,
              currentResponseId: sessionState.currentResponseId,
              pendingResponseDone: sessionState.pendingResponseDone?.responseId,
              synthInFlight: sessionState.synthResponsesInFlight.size,
              hasPendingPlayback: this.hasPendingPlayback(sessionState),
            });
          } else {
            logger.info('Tool completion requesting assistant follow-up', {
              callflowEvent: 'voice.tool.followup_requested',
              sessionId,
              callId: data.callId,
              functionName,
              responseId: data.responseId,
              action: 'request_response',
              holdMs: postToolHoldMs,
            });
            if (postToolHoldMs > 0) {
              // Give the caller a beat to keep talking before Heather resumes. If
              // they do, the re-check below sees inputSpeechActive / a live
              // response and queues instead, so the hold can only delay us — never
              // talk over the patient, and never lose the turn (the watchdog armed
              // after sendFunctionResult still covers a dropped continuation).
              setTimeout(() => {
                if (!sessionState.isActive || sessionState.stopRequested) {
                  return;
                }
                if (sessionState.inputSpeechActive || !this.canCreateResponseNow(sessionState)) {
                  this.queueResponseRequest(
                    sessionState,
                    `function_result:${functionName}`,
                    sessionState.inputSpeechActive ? 'caller_speaking' : 'assistant_response_busy'
                  );
                  return;
                }
                this.requestResponse(sessionState, `function_result:${functionName}`);
              }, postToolHoldMs);
            } else {
              this.requestResponse(sessionState, `function_result:${functionName}`);
            }
          }
        } else {
          logger.info(
            'Skipping response request for tool completion with no active parent response',
            {
              sessionId,
              callId: data.callId,
              responseId: data.responseId,
              functionName,
              belongsToInterruptedResponse,
              belongsToCurrentResponse,
              belongsToPendingCompletedResponse,
              belongsToCompletedToolResponse,
              remainingToolCallsForResponse,
              pendingResponseDone: sessionState.pendingResponseDone?.responseId,
              currentResponseId: sessionState.currentResponseId,
              interruptedResponseId: sessionState.interruptedResponseId,
              pendingInterruptedToolResponseId: sessionState.pendingInterruptedToolResponseId,
            }
          );
        }
      }
    });

    // Errors
    openaiClient.on('error', async (error) => {
      sessionState.responseCreatePending = false;
      logger.error('OpenAI Realtime API error', error, { sessionId });

      // Increment error count
      const session = await streamingSessionRepository.findById(sessionId);
      if (session) {
        await streamingSessionRepository.update(sessionId, {
          errorCount: (session.errorCount || 0) + 1,
        });
      }
    });

    // Connection closed
    openaiClient.on('close', async (data) => {
      logger.warn('OpenAI connection closed', { sessionId, code: data.code });
      sessionState.realtimeReady = false;
      sessionState.responseCreatePending = false;

      if (!sessionState.isActive) {
        return;
      }

      // Bounded, RE-ARMING reconnect. The previous one-shot flag only ever
      // reconnected once per session, so a second mid-call OpenAI drop (common on
      // longer calls, even after a healthy first reconnect) was silently ignored:
      // Heather went dead with no wrap-up and the call "dropped early, no
      // conclusion". Retry each drop up to a session budget; a failed connect ends
      // the call cleanly (labeled provider_failure) rather than hanging silently.
      const maxReconnects = (() => {
        const configured = parseInt(process.env.VOICE_OPENAI_MAX_RECONNECTS || '5', 10);
        return Number.isFinite(configured) && configured >= 1 ? configured : 5;
      })();

      if (sessionState.openaiReconnectCount >= maxReconnects) {
        logger.error('OpenAI reconnect budget exhausted; ending call', {
          sessionId,
          reconnectCount: sessionState.openaiReconnectCount,
          maxReconnects,
        });
        sessionState.endReason = 'provider_failure';
        sessionState.endDetail = `OpenAI reconnect budget exhausted (${sessionState.openaiReconnectCount})`;
        this.closeTwilioStreamOnPurpose(sessionState, 1011, 'OpenAI connection lost');
        void this.cleanupSession(sessionState);
        return;
      }

      sessionState.openaiReconnectCount += 1;
      const attempt = sessionState.openaiReconnectCount;
      logger.info('Attempting to reconnect OpenAI', { sessionId, attempt, maxReconnects });

      try {
        await openaiClient.connect();
        sessionState.realtimeReady = true;
        logger.info('✅ Reconnected to OpenAI', { sessionId, attempt });
        // Before the buffered caller audio: a turn it completes must already
        // see the call so far.
        this.resumeAfterOpenAIReconnect(sessionState, attempt);
        this.flushBufferedInboundAudio(sessionState);
        this.maybeFlushQueuedResponseRequest(sessionState, 'openai_reconnected');
      } catch (error) {
        logger.error('❌ Reconnect failed', error, { sessionId, attempt });

        // A failed connect() does not reliably re-emit 'close', so end the call
        // here rather than waiting for another event that may never arrive.
        sessionState.endReason = 'provider_failure';
        sessionState.endDetail =
          error instanceof Error ? error.message : 'OpenAI reconnect failed';
        this.closeTwilioStreamOnPurpose(sessionState, 1011, 'OpenAI connection lost');
        void this.cleanupSession(sessionState);
      }
    });

    // Handle reroute requested by AI
    llmRouter.on('reroute_requested', async (data) => {
      logger.info('Handling reroute request from AI', {
        sessionId: sessionState.id,
        reason: data.reason,
      });

      try {
        // Find session in DB to get callSid
        const session = await streamingSessionRepository.findById(sessionState.id);
        if (!session || !session.callSid) {
          logger.error('Cannot reroute: Session or CallSid not found', {
            sessionId: sessionState.id,
          });
          return;
        }

        // CC-9 target resolution:
        //  - 'ed_follow_up_office' → the configured ED follow-up office number
        //    (system setting, D-7), falling back to the care team when unset.
        //  - 'call_center' → the configured call-center number, falling back
        //    to the care team when unset.
        //  - 'care_team' → the patient org's on-call roster (first available
        //    entry by tier, same availability rules as paging), falling back to
        //    the legacy global on-call clinician.
        let clinicianPhone: string | null = null;
        let targetKind =
          data.target === 'ed_follow_up_office' || data.target === 'call_center'
            ? data.target
            : 'care_team';

        // Records that the requested target was unset and the call fell back.
        // Logged AND annotated onto the escalation: a transfer that quietly
        // landed on the care-team roster instead of the ED follow-up office
        // looks identical to a successful ED transfer in the study record, so
        // the fallback has to be visible to whoever reviews the escalation.
        let fallbackFrom: string | null = null;

        if (targetKind === 'ed_follow_up_office') {
          clinicianPhone = await systemSettingsRepository.getEdFollowUpOfficePhone();
          if (!clinicianPhone) {
            logger.warn('ED follow-up office number not configured; transferring to care team', {
              sessionId: sessionState.id,
            });
            fallbackFrom = 'ed office unset';
            targetKind = 'care_team';
          }
        } else if (targetKind === 'call_center') {
          clinicianPhone = await systemSettingsRepository.getCallCenterPhone();
          if (!clinicianPhone) {
            logger.warn('Call center number not configured; transferring to care team', {
              sessionId: sessionState.id,
            });
            fallbackFrom = 'call center unset';
            targetKind = 'care_team';
          }
        }

        // Reused by the demo dial guard below so it needs no lookup of its own.
        let transferPatientOrganizationId: string | null = null;

        if (!clinicianPhone) {
          try {
            const patient = sessionState.patientId
              ? await patientRepository.findById(sessionState.patientId)
              : null;
            transferPatientOrganizationId = patient?.organizationId ?? null;
            if (patient?.organizationId) {
              const roster = await systemSettingsRepository.getOnCallCliniciansForOrg(
                patient.organizationId
              );
              const { buildPagingTiers } = await import(
                '../../../../packages/triage/src/escalation-paging'
              );
              const tiers = buildPagingTiers(roster, 'urgent', new Date());
              clinicianPhone = tiers[0]?.[0]?.phone ?? null;
            }
          } catch (rosterError) {
            logger.warn('Org roster lookup failed for transfer; using global on-call', {
              sessionId: sessionState.id,
              error: rosterError instanceof Error ? rosterError.message : String(rosterError),
            });
          }
        }
        if (!clinicianPhone) {
          clinicianPhone = await systemSettingsRepository.getOnCallClinicianPhone();
        }

        // Demo-org dial guard (FEATURE_CALL_TRANSFER): a <Dial> to a transfer
        // target is an automated outbound leg to a THIRD PARTY, so for the
        // `demo` organization it must be on DEMO_ALLOWED_PHONES too. Logged
        // and abandoned — the patient stays on the line with Heather.
        //
        // SAFETY PATH: bounded to 300 ms and resolving to ALLOW on timeout, so
        // a slow database can never delay or drop a live transfer while the
        // patient waits on the line. The organization id comes from the patient
        // row already read above — the guard adds no lookup of its own.
        {
          const { assertAutomatedContactAllowedForSafetyPath } = await import(
            '../../../../packages/storage/src/lib/outbound-dial-target'
          );
          const transferGuard = await assertAutomatedContactAllowedForSafetyPath({
            patientId: sessionState.patientId,
            organizationId: transferPatientOrganizationId,
            to: clinicianPhone,
          });
          if (!transferGuard.allowed) {
            logger.warn('Call transfer blocked by the demo dial guard', {
              callflowEvent: 'voice.transfer.blocked',
              sessionId: sessionState.id,
              callSid: session.callSid,
              targetKind,
              reason: transferGuard.reason,
            });
            return;
          }
        }

        logger.info('Rerouting call', {
          callflowEvent: 'voice.transfer.initiated',
          sessionId: sessionState.id,
          callSid: session.callSid,
          targetKind,
        });

        // Use VoiceClient instance from the server if available, or create a temporary one
        // Looking at server.ts, voiceRoutes uses a voiceClient.
        // In this class, we might need a reference or import createVoiceClient.
        // Let's import createVoiceClient at the top if needed.
        const { createVoiceClient } = await import(
          '../../../../packages/transport/src/voice-client'
        );
        const voiceClient = createVoiceClient();

        // Generate TwiML for redirection
        const holdCopy =
          targetKind === 'call_center'
            ? 'Please hold while I connect you to our call center.'
            : targetKind === 'ed_follow_up_office'
              ? 'Please hold while I connect you to the emergency department follow-up office.'
              : 'Please hold while I connect you to our clinical team.';
        const dialTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${holdCopy}</Say>
  <Dial>${clinicianPhone}</Dial>
</Response>`;

        // Update the active call. Recorded first: the stream ending now is a
        // transfer, never a break to resume (or a hangup to answer with).
        voiceStreamRegistry.markServerEnded(sessionState.id, 1000, 'rerouted');
        await voiceClient.updateCall(session.callSid, dialTwiml);

        // Update session status
        await streamingSessionRepository.update(sessionState.id, {
          status: 'completed', // Or a new status like 'rerouted' if we added it
          endedAt: new Date(),
        });

        logger.info('✅ Call successfully rerouted', {
          sessionId: sessionState.id,
          callSid: session.callSid,
        });

        // Annotate the escalation that triggered the transfer (best-effort):
        // latest escalation on this call's transcript gets a transfer note.
        if (sessionState.transcriptId) {
          try {
            const { escalationRepository } = await import(
              '../../../../packages/storage/src/repositories/escalation-repository'
            );
            const rows = await escalationRepository.findByTranscriptId(sessionState.transcriptId);
            const latest = rows[0];
            if (latest) {
              await escalationRepository.appendSystemNote(
                latest.id,
                `transfer_initiated (${targetKind}${fallbackFrom ? ` — ${fallbackFrom}` : ''}) — ${
                  data.reason ?? 'no reason recorded'
                }`
              );
            }
          } catch (annotateError) {
            logger.warn('Failed to annotate escalation with transfer note', {
              sessionId: sessionState.id,
              error:
                annotateError instanceof Error ? annotateError.message : String(annotateError),
            });
          }
        }

        // The Twilio Media Stream will be disconnected by Twilio when the call is updated
        // But we should still cleanup our session
        sessionState.endReason = 'transferred';
        sessionState.endDetail = targetKind;
        void this.cleanupSession(sessionState);
      } catch (error) {
        logger.error('Failed to handle reroute request', error, { sessionId: sessionState.id });
      }
    });
  }

  private setupASRHandlers(sessionState: StreamingSessionState) {
    const { asrAdapter, id: sessionId } = sessionState;

    asrAdapter.on('partial', (text, timestamp) => {
      logger.debug('ASR partial', { sessionId, text, timestamp });
      // Partials will be used for UI updates in future
    });

    asrAdapter.on('final', (text, timestamp) => {
      logger.info('ASR final', { sessionId, text, timestamp });
      // Final transcripts are already handled by OpenAI events
    });
  }

  private setupTurnManagerHandlers(sessionState: StreamingSessionState) {
    const { turnManager, id: sessionId } = sessionState;

    turnManager.on('state_change', (data) => {
      logger.info('Turn state changed', {
        sessionId,
        from: data.from,
        to: data.to,
        turn: data.turn,
      });
    });

    turnManager.on('barge_in', (data) => {
      logger.info('🚨 Barge-in event', {
        sessionId,
        turn: data.turn,
        reactionMs: data.reactionMs,
      });
    });

    turnManager.on('turn_complete', (data) => {
      logger.info('✅ Turn complete event', {
        sessionId,
        turn: data.turn,
        metrics: data.metrics,
      });
    });

    turnManager.on('turn_cancelled', (data) => {
      logger.warn('Turn cancelled event', {
        sessionId,
        turn: data.turn,
      });
    });
  }

  private setupTTSHandlers(sessionState: StreamingSessionState) {
    const { ttsStreamer, id: sessionId } = sessionState;

    ttsStreamer.on('chunk', (data) => {
      logger.debug('TTS chunk', {
        sessionId,
        audioSize: data.audio.length,
        queueSize: data.queueSize,
      });
    });

    ttsStreamer.on('playback_started', (_data) => {
      logger.info('🔊 TTS playback started', { sessionId });
      logger.info('Assistant first audio timing', {
        sessionId,
        responseId: sessionState.currentResponseId,
        reason: sessionState.currentResponseReason,
        responseCreateToFirstAudioMs: sessionState.currentResponseCreatedAt
          ? Date.now() - sessionState.currentResponseCreatedAt
          : undefined,
        firstTokenToFirstAudioMs: sessionState.currentFirstTokenAt
          ? Date.now() - sessionState.currentFirstTokenAt
          : undefined,
        responseRequestedToFirstAudioMs: sessionState.lastResponseRequestedAt
          ? Date.now() - sessionState.lastResponseRequestedAt
          : undefined,
      });
    });

    ttsStreamer.on('playback_done', (_data) => {
      logger.info('🔊 TTS playback done', { sessionId });
    });

    ttsStreamer.on('cancelled', (data) => {
      logger.info('🚫 TTS cancelled', {
        sessionId,
        chunksDropped: data.chunksDropped,
        durationDroppedMs: data.durationDroppedMs,
      });
    });
  }

  private setupLLMHandlers(sessionState: StreamingSessionState) {
    const { llmRouter, id: sessionId } = sessionState;

    // Identity gate (WCM compliance): the caller cleared name + DOB. Flip the
    // session flag and re-push the live config so the greeting prompt now carries
    // the patient summary (PHI), and greeting→assessment is unblocked.
    llmRouter.on('identity_verified', (data) => {
      sessionState.identityVerified = true;
      logger.info('Identity verified — unblocking PHI for session', {
        sessionId,
        nameOnly: data?.nameOnly === true,
      });
      this.applyLiveSessionConfig(sessionState, 'identity_verified');
      // FEATURE_DISCHARGE_PHOTOS: the watcher may now act; poll at once.
      if (sessionState.dischargePhotoWatch) void sessionState.dischargePhotoWatch.pollNow();
      this.maybeMarkDischargePhotosLane(sessionState);
    });

    // FEATURE_DISCHARGE_PHOTOS (dark): only when handleStreamStart created a
    // watcher. Read synchronously, before any other listener awaits, so the
    // response's created-at still belongs to the turn that just completed.
    if (sessionState.dischargePhotoWatch) {
      llmRouter.on('discharge_photo_requested', () => {
        sessionState.dischargePhotoRequestedAt = Date.now();
        sessionState.dischargePhotoWatch?.onRequested();
      });
      llmRouter.on('response_complete', (data: { fullText?: string }) => {
        sessionState.dischargePhotoWatch?.onResponseComplete({
          createdAt: sessionState.currentResponseCreatedAt,
          textLength: typeof data?.fullText === 'string' ? data.fullText.trim().length : 0,
        });
      });
    }

    // Identity gate: the caller failed verification twice. Append a one-shot
    // closing directive and re-push config so the model speaks a brief security
    // closing and calls end_conversation (allowed via the lockout bypass).
    llmRouter.on('identity_failed', (data) => {
      sessionState.toolFollowUpDirective =
        "You could not verify the caller's identity. Briefly tell them you're unable to confirm their identity for their security and they should call their clinic directly, then call end_conversation. Do not share any personal or health information.";
      logger.warn('Identity verification exhausted — forcing secure end', {
        sessionId,
        attempts: data?.attempts,
      });
      this.applyLiveSessionConfig(sessionState, 'identity_failed');
    });

    // ED at-home: the patient settled the 9-1-1 line (already called, or declined
    // twice). Re-push the config so the settled block replaces the repeat step.
    llmRouter.on('emergency_instruction_settled', () => {
      if (sessionState.isActive) this.applyLiveSessionConfig(sessionState, 'emergency_instruction_settled');
    });

    llmRouter.on('user_turn_started', async (data) => {
      logger.info('User turn started', {
        sessionId,
        transcript: data.transcript.substring(0, 100),
      });

      // Update transcript
      const transcriptIdForSpeech = sessionState.transcriptId;
      if (transcriptIdForSpeech) {
        try {
          const history = llmRouter.getHistory();
          // Map to OpenAI message format for storage
          const messages = history.map((turn) => ({
            role: turn.role,
            content: turn.content,
            timestamp: turn.timestamp,
          }));
          await transcriptRepository.update(transcriptIdForSpeech, messages);
          if (sessionState.patientId) {
            // Capture value to avoid race condition in setImmediate
            setImmediate(() => emitTranscriptUpdated(transcriptIdForSpeech));
          }
        } catch (error) {
          logger.error('Failed to update transcript', error, {
            transcriptId: transcriptIdForSpeech,
          });
        }
      }
    });

    llmRouter.on('first_token', (data) => {
      logger.info('First LLM token', {
        sessionId,
        token: data.token.substring(0, 20),
      });
    });

    llmRouter.on('response_complete', async (data) => {
      logger.info('LLM response complete', {
        sessionId,
        responseLength: data.fullText.length,
      });

      // Update transcript
      const transcriptIdForResponse = sessionState.transcriptId;
      if (transcriptIdForResponse) {
        try {
          const history = llmRouter.getHistory();
          const messages = history.map((turn) => ({
            role: turn.role,
            content: turn.content,
            timestamp: turn.timestamp,
          }));
          await transcriptRepository.update(transcriptIdForResponse, messages);
          if (sessionState.patientId) {
            // Capture value to avoid race condition in setImmediate
            setImmediate(() => emitTranscriptUpdated(transcriptIdForResponse));
          }
        } catch (error) {
          logger.error('Failed to update transcript', error, {
            transcriptId: transcriptIdForResponse,
          });
        }
      }

      if (sessionState.heatherEscalationMode !== 'assistant_tools') {
        sessionState.escalationListener.observeAssistantTurn(data.fullText);
      }

      // Runs on every assistant turn regardless of escalation mode: if Heather
      // directs a patient to emergency services, the care team gets paged even
      // when she did not call create_escalation herself.
      void this.ensureEmergencyReferralEscalation(sessionState, data.fullText);

      // Jev second reader: independent read of Heather's own turn, both escalation modes.
      void getSecondReaderRunner()
        .observeAssistantTurn({
          patientId: sessionState.patientId,
          transcriptId: sessionState.transcriptId,
          channel: 'voice',
          text: data.fullText,
        })
        .catch((error) => logger.error('Second reader assistant turn failed', error, { sessionId: sessionState.id }));

      // Once Heather has actually SPOKEN the care-team alert acknowledgement,
      // engage the dedupe so she stops repeating it on later turns. Keying on the
      // spoken text (not just "first turn after the tool call") preserves the real
      // first acknowledgement even when the tool-calling turn had a brief preamble.
      if (sessionState.escalationCreated && !sessionState.escalationAcknowledged) {
        // Match the RESOLVED destination label too ("Jeanette and Kay, your
        // care managers", "the emergency department's follow-up team") — the
        // old /care team/i-only check never fired on Block 15 labels, so the
        // alert line was re-announced on every turn.
        const spokeAlert =
          mentionsEscalationDestination(
            data.fullText || '',
            sessionState.escalationDestinationLabel
          ) &&
          /\b(alert|alerting|alerted|notif(?:y|ying|ied)|informing|flagging|let(?:ting)? (?:your|the) care team know)\b/i.test(
            data.fullText || ''
          );
        if (spokeAlert) {
          sessionState.escalationAcknowledged = true;
          this.applyLiveSessionConfig(sessionState, 'escalation_acknowledged');
        }
      }

      // P0-9b: a cut-off opening can finish transcribing after the barge-in;
      // its completion must not clear the re-delivery directive before the
      // next reply exists. No effect unless an ED re-delivery is armed.
      if (sessionState.toolFollowUpDirective && sessionState.edOpeningRedelivery !== 'armed') {
        // 2.2 (2026-08-20): the weight escalation is created inside the weight
        // tool itself, so there is no URGENT-WEIGHT hold-open state anymore —
        // every post-tool directive clears once Heather has spoken.
        this.clearToolFollowUpDirective(sessionState, 'tool_follow_up_spoken');
      }

    });

    llmRouter.on('function_call_complete', async (data) => {
      // FEATURE_DISCHARGE_PHOTOS: the photo tools' arguments and results carry
      // the patient's question and their paperwork text; log the status only.
      logger.info(
        'Function call complete',
        DISCHARGE_PHOTO_TOOL_NAMES.has(data.functionName)
          ? {
              sessionId,
              callId: data.callId,
              functionName: data.functionName,
              status:
                data.result && typeof data.result === 'object'
                  ? String((data.result as { status?: unknown }).status ?? '')
                  : null,
            }
          : {
              sessionId,
              callId: data.callId,
              functionName: data.functionName,
              arguments: data.arguments,
              // PAPER_FACTS: a lookup_medicine result's `fromYourPapers` is the
              // patient's own paper facts and is never logged (the event payload
              // itself is unchanged; other listeners read it).
              result:
                data.functionName === 'lookup_medicine' ? withoutPaperFactsForLog(data.result) : data.result,
            }
      );

      if (data.functionName === 'create_escalation') {
        const resultStatus =
          data.result && typeof data.result === 'object'
            ? String((data.result as { status?: unknown }).status ?? '')
            : '';
        const succeeded =
          !(data.result && typeof data.result === 'object' && 'error' in data.result) &&
          // Live-evidence rejection creates no row — nothing to acknowledge.
          resultStatus !== 'needs_live_evidence' &&
          // FEATURE_SYMPTOM_CHECK (dark): the server guard created no row either.
          resultStatus !== 'needs_symptom_check';
        logger.info('Escalation function completed', {
          sessionId,
          callId: data.callId,
          arguments: data.arguments,
          result: data.result,
          succeeded,
        });
        // Arm deterministic dedupe: the next assistant turn is the first
        // "alerting your care team" acknowledgement; every turn after it must
        // stop re-announcing the alert (see escalationAcknowledged handling).
        if (succeeded) {
          sessionState.escalationCreated = true;
          // P1-1: at-home ED calls lock to the advice (no-op otherwise).
          this.maybeLockEdDisposition(sessionState, data.arguments, data.result);
          // Lets the 9-1-1 safety net stay quiet when Heather already raised her
          // own emergency for this episode, so a handled emergency pages once.
          try {
            const args =
              typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
            if (args?.level === 'emergency') {
              sessionState.emergencyEscalationCreated = true;
            }
          } catch {
            // Unparseable args: leave the flag alone. Worst case the safety net
            // adds a second emergency row, which is the safe direction to fail.
          }
        }
      }

      // The triage tool decides severity itself: emergency_guidance_required IS
      // its emergency signal, and the created row already carries the level.
      // Without this the assistant-speech safety net raised a SECOND
      // 'emergency-referral-911' row (and, before 2026-08-20, a concern) for an
      // emergency Heather had already escalated through triage_escalation.
      if (data.functionName === 'triage_escalation') {
        const resultStatus =
          data.result && typeof data.result === 'object'
            ? String((data.result as { status?: unknown }).status ?? '')
            : '';
        if (['created', 'duplicate_existing', 'emergency_guidance_required'].includes(resultStatus)) {
          sessionState.escalationCreated = true;
          const resultLevel =
            data.result && typeof data.result === 'object'
              ? String((data.result as { level?: unknown }).level ?? '')
              : '';
          if (resultStatus === 'emergency_guidance_required' || resultLevel === 'emergency') {
            sessionState.emergencyEscalationCreated = true;
          }
        }
      }
    });

    llmRouter.on('function_call_error', (data) => {
      logger.error('Function call error', {
        sessionId,
        callId: data.callId,
        functionName: data.functionName,
        error: data.error,
      });

      if (data.functionName === 'create_escalation') {
        logger.error('Escalation function failed', {
          sessionId,
          callId: data.callId,
          error: data.error,
        });
      }
    });

    llmRouter.on('conversation_ended', async (data) => {
      logger.info('Conversation end requested by assistant', {
        sessionId,
        reason: data.reason,
        farewellSpoken: data.farewellSpoken,
      });

      try {
        this.scheduleConversationEnd(sessionState, `tool:${data.reason || 'natural_end'}`);

        setTimeout(() => {
          this.runInVoiceCallLogContext(sessionState.id, sessionState, () => {
            if (!sessionState.isActive || !sessionState.pendingConversationEnd) {
              return;
            }

            logger.warn('No final audio observed in time; closing Twilio WS fallback', {
              reason: data.reason,
            });
            sessionState.pendingConversationEnd = false;
            sessionState.scheduleEndAfterPlayback = false;
            this.closeTwilioStreamOnPurpose(sessionState, 1000, 'completed');
          });
        }, 15000);
      } catch (error) {
        logger.error('Failed to process assistant-requested conversation end', error, {
          sessionId,
        });
      }
    });
  }

  private setupEscalationListenerHandlers(sessionState: StreamingSessionState) {
    if (sessionState.heatherEscalationMode === 'assistant_tools') {
      logger.info('Escalation listener disabled; Heather owns escalation turns', {
        sessionId: sessionState.id,
      });
      return;
    }
    const { escalationListener, id: sessionId } = sessionState;

    escalationListener.on('state_changed', () => {
      this.syncEscalationStateIntoRouter(sessionState, 'listener_state_changed');
      this.applyLiveSessionConfig(sessionState, 'listener_state_changed');
    });

    escalationListener.on('guardrail_warning', (data) => {
      logger.warn('Escalation listener guardrail warning', {
        sessionId,
        reason: data.reason,
        textPreview: typeof data.text === 'string' ? data.text.substring(0, 200) : undefined,
      });
    });

    escalationListener.on('escalation_activated', (data) => {
      logger.warn('Escalation listener activated escalation', {
        callflowEvent: 'voice.escalation.activated',
        sessionId,
        escalationId: data.escalationId,
        promptType: data.promptType,
        level: data.level,
        source: data.source,
      });
      // The listener created the row itself — keep the assistant-speech 9-1-1
      // safety net from raising a second 'emergency-referral-911' row for the
      // same episode.
      sessionState.escalationCreated = true;
      if (data.level === 'emergency') {
        sessionState.emergencyEscalationCreated = true;
      }
    });

    escalationListener.on('escalation_complete', () => {
      logger.info('Escalation follow-up limit reached; conversation continues naturally', {
        sessionId,
      });
    });
  }

  private enqueueAudioForPlayback(
    sessionState: StreamingSessionState,
    base64Audio: string,
    responseId?: string,
    itemId?: string
  ) {
    const incomingAudio = Buffer.from(base64Audio, 'base64');
    if (incomingAudio.length === 0) {
      return;
    }

    if (audioTraceEnabled()) {
      logger.info('VOICE_AUDIO_TRACE enqueue_start', {
        trace: 'audio',
        bridge: 'production',
        event: 'enqueue_start',
        sessionId: sessionState.id,
        callSid: sessionState.callSid,
        streamSid: sessionState.streamSid,
        responseId,
        itemId,
        incomingBytes: incomingAudio.length,
        incomingDurationMs: this.getOutboundChunkDurationMs(incomingAudio.length),
        queueDepthBefore: sessionState.outboundAudioQueue.length,
        remainderBytesBefore: sessionState.outboundAudioRemainder.buffer.length,
        pendingMarks: sessionState.pendingMarkNames.length,
      });
    }

    // Mark that the in-flight response actually produced spoken audio. Used to
    // detect a phase-transition handoff that came back silent (tool-only) so we
    // can retry it instead of leaving the caller in dead air.
    sessionState.currentResponseProducedAudio = true;

    const chunkSizeBytes = parseInt(process.env.TWILIO_PLAYBACK_CHUNK_BYTES || '320', 10);
    const remainder = sessionState.outboundAudioRemainder;

    if (
      remainder.buffer.length > 0 &&
      (remainder.responseId !== responseId || remainder.itemId !== itemId)
    ) {
      this.queueOutboundAudioChunk(
        sessionState,
        remainder.buffer,
        remainder.responseId,
        remainder.itemId
      );
      remainder.buffer = Buffer.alloc(0);
      remainder.responseId = undefined;
      remainder.itemId = undefined;
    }

    const audioBuffer =
      remainder.buffer.length > 0
        ? Buffer.concat([remainder.buffer, incomingAudio])
        : incomingAudio;

    let offset = 0;
    while (offset + chunkSizeBytes <= audioBuffer.length) {
      const slice = audioBuffer.subarray(offset, offset + chunkSizeBytes);
      this.queueOutboundAudioChunk(sessionState, slice, responseId, itemId);
      offset += chunkSizeBytes;
    }

    remainder.buffer = audioBuffer.subarray(offset);
    remainder.responseId = remainder.buffer.length > 0 ? responseId : undefined;
    remainder.itemId = remainder.buffer.length > 0 ? itemId : undefined;

    if (audioTraceEnabled()) {
      logger.info('VOICE_AUDIO_TRACE enqueue_done', {
        trace: 'audio',
        bridge: 'production',
        event: 'enqueue_done',
        sessionId: sessionState.id,
        callSid: sessionState.callSid,
        streamSid: sessionState.streamSid,
        responseId,
        itemId,
        queueDepthAfter: sessionState.outboundAudioQueue.length,
        remainderBytesAfter: remainder.buffer.length,
        chunkSizeBytes,
      });
    }

    this.ensurePlaybackLoop(sessionState);
  }

  private ensurePlaybackLoop(sessionState: StreamingSessionState) {
    if (sessionState.playbackTimer || !sessionState.isActive) return;

    const configuredTickMs = process.env.TWILIO_PLAYBACK_TICK_MS
      ? parseInt(process.env.TWILIO_PLAYBACK_TICK_MS, 10)
      : NaN;
    const run = async () => {
      sessionState.playbackTimer = undefined;

      if (!sessionState.isActive) return;

      const nextChunk = sessionState.outboundAudioQueue.shift();
      let nextTickMs: number | undefined;
      if (nextChunk) {
        nextTickMs =
          Number.isFinite(configuredTickMs) && configuredTickMs > 0
            ? configuredTickMs
            : this.getOutboundChunkDurationMs(nextChunk.bytes);
        if (audioTraceEnabled()) {
          logger.info('VOICE_AUDIO_TRACE playback_tick', {
            trace: 'audio',
            bridge: 'production',
            event: 'playback_tick',
            sessionId: sessionState.id,
            callSid: sessionState.callSid,
            streamSid: sessionState.streamSid,
            nextBytes: nextChunk.bytes,
            nextDurationMs: this.getOutboundChunkDurationMs(nextChunk.bytes),
            nextTickMs,
            configuredTickMs: Number.isFinite(configuredTickMs) ? configuredTickMs : undefined,
            queueDepthBeforeSend: sessionState.outboundAudioQueue.length + 1,
            pendingMarks: sessionState.pendingMarkNames.length,
          });
        }
        this.sendQueuedAudioToTwilio(sessionState, nextChunk);
      }

      if (sessionState.outboundAudioQueue.length > 0) {
        sessionState.playbackTimer = setTimeout(run, nextTickMs ?? 0);
      } else {
        await this.onPlaybackProgress(sessionState);
      }
    };

    sessionState.playbackTimer = setTimeout(run, 0);
  }

  private sendQueuedAudioToTwilio(
    sessionState: StreamingSessionState,
    chunk: { responseId?: string; itemId?: string; payload: string; bytes: number }
  ) {
    // A broken stream drops audio here; the resume asks Heather to repeat it.
    if (!sessionState.isActive || !sessionState.twilioWs || sessionState.awaitingStreamResume) return;

    sessionState.outboundAudioChunkCount += 1;
    const chunkNumber = sessionState.outboundAudioChunkCount;
    const markName = `audio-${chunkNumber}`;

    const message: TwilioMediaOutbound = {
      event: 'media',
      streamSid: sessionState.streamSid,
      media: {
        payload: chunk.payload,
      },
    };
    const markMessage: TwilioMarkOutbound = {
      event: 'mark',
      streamSid: sessionState.streamSid,
      mark: {
        name: markName,
      },
    };

    try {
      const sentAtMs = Date.now();
      const sendGapMs = sessionState.audioTraceLastTwilioMediaSendAt
        ? sentAtMs - sessionState.audioTraceLastTwilioMediaSendAt
        : undefined;
      sessionState.twilioWs.send(JSON.stringify(message));
      sessionState.pendingMarkNames.push(markName);
      const durationMs = this.getOutboundChunkDurationMs(chunk.bytes);
      sessionState.pendingMarkMetadata.set(markName, {
        responseId: chunk.responseId,
        itemId: chunk.itemId,
        durationMs,
        sentAtMs,
        chunkNumber,
        bytes: chunk.bytes,
        queueDepthAfterSend: sessionState.outboundAudioQueue.length,
      });
      sessionState.twilioWs.send(JSON.stringify(markMessage));
      sessionState.audioSentMs += durationMs;
      sessionState.audioTraceLastTwilioMediaSendAt = sentAtMs;

      if (sessionState.responseStartTimestampTwilio === undefined) {
        sessionState.responseStartTimestampTwilio = sessionState.latestMediaTimestamp;
      }
      if (!sessionState.playbackStartedAt) {
        sessionState.playbackStartedAt = Date.now();
      }
      if (sessionState.turnManager.getState() !== 'SPEAKING') {
        sessionState.turnManager.onTTSFirstChunk(chunk.bytes);
      }

      logger.debug('Sent Twilio media chunk', {
        sessionId: sessionState.id,
        streamSid: sessionState.streamSid,
        chunkNumber,
        responseId: chunk.responseId,
        interruptedResponseId: sessionState.interruptedResponseId,
        payloadBytes: chunk.bytes,
        pendingMarks: sessionState.pendingMarkNames.length,
        queuedChunksRemaining: sessionState.outboundAudioQueue.length,
        msSinceClear: sessionState.lastClearAt ? Date.now() - sessionState.lastClearAt : undefined,
      });
      if (audioTraceEnabled()) {
        logger.info('VOICE_AUDIO_TRACE twilio_media_send', {
          trace: 'audio',
          bridge: 'production',
          event: 'twilio_media_send',
          sessionId: sessionState.id,
          callSid: sessionState.callSid,
          streamSid: sessionState.streamSid,
          chunkNumber,
          markName,
          responseId: chunk.responseId,
          itemId: chunk.itemId,
          bytes: chunk.bytes,
          durationMs,
          wallGapMs: sendGapMs,
          queueDepthAfterSend: sessionState.outboundAudioQueue.length,
          pendingMarks: sessionState.pendingMarkNames.length,
          audioSentMs: sessionState.audioSentMs,
          twilioTimestampMs: sessionState.latestMediaTimestamp,
        });
      }
    } catch (error) {
      logger.error('Error sending audio to Twilio', error, {
        sessionId: sessionState.id,
      });
    }
  }

  private shouldDirectForwardRealtimeAudio(sessionState: StreamingSessionState): boolean {
    return (
      isRealtimeAutoPipeline(sessionState.voicePipeline) &&
      realtimeDirectAudioForwardEnabled()
    );
  }

  private sendRealtimeAudioDeltaDirectToTwilio(
    sessionState: StreamingSessionState,
    base64Audio: string,
    responseId?: string,
    itemId?: string
  ) {
    const bytes = Buffer.from(base64Audio, 'base64').byteLength;
    if (bytes === 0) {
      return;
    }

    // Realtime-auto should match the voice-lab bridge: forward the model-owned
    // audio delta as Twilio media immediately and let Twilio buffer playback.
    sessionState.currentResponseProducedAudio = true;
    this.sendQueuedAudioToTwilio(sessionState, {
      responseId,
      itemId,
      payload: base64Audio,
      bytes,
    });
  }

  private hasPendingPlayback(sessionState: StreamingSessionState): boolean {
    return (
      sessionState.outboundAudioQueue.length > 0 ||
      sessionState.outboundAudioRemainder.buffer.length > 0 ||
      sessionState.pendingMarkNames.length > 0 ||
      !!sessionState.playbackTimer ||
      sessionState.synthResponsesInFlight.size > 0
    );
  }

  private hasAudibleAssistantOutput(sessionState: StreamingSessionState): boolean {
    const hasCurrentResponseWithPlayback =
      (!!sessionState.currentResponseId ||
        !!sessionState.pendingResponseDone ||
        sessionState.synthResponsesInFlight.size > 0) &&
      (sessionState.audioSentMs > 0 || !!sessionState.playbackStartedAt);

    return (
      sessionState.outboundAudioQueue.length > 0 ||
      sessionState.outboundAudioRemainder.buffer.length > 0 ||
      sessionState.pendingMarkNames.length > 0 ||
      !!sessionState.playbackTimer ||
      sessionState.ttsStreamer.getIsPlaying() ||
      sessionState.turnManager.getState() === 'SPEAKING' ||
      hasCurrentResponseWithPlayback
    );
  }

  private isAssistantOutputActive(sessionState: StreamingSessionState): boolean {
    return (
      this.hasPendingPlayback(sessionState) ||
      sessionState.turnManager.getState() === 'SPEAKING' ||
      sessionState.ttsStreamer.getIsPlaying() ||
      !!sessionState.currentResponseId ||
      !!sessionState.pendingResponseDone
    );
  }

  private maybeRequestPendingCancelledResponseRetry(sessionState: StreamingSessionState) {
    if (!sessionState.isActive || !sessionState.pendingCancelledResponseRetryReason) {
      return;
    }

    if (sessionState.postBargeInListeningLockout) {
      return;
    }

    if (
      sessionState.currentResponseId ||
      sessionState.pendingResponseDone ||
      sessionState.synthResponsesInFlight.size > 0
    ) {
      return;
    }

    const retryReason = sessionState.pendingCancelledResponseRetryReason;
    sessionState.pendingCancelledResponseRetryReason = undefined;
    this.requestResponse(sessionState, `retry_after_empty_transcript:${retryReason}`);
  }

  private resetPlaybackState(sessionState: StreamingSessionState) {
    sessionState.outboundAudioQueue = [];
    sessionState.outboundAudioRemainder = {
      buffer: Buffer.alloc(0),
    };
    sessionState.pendingMarkNames = [];
    sessionState.pendingMarkMetadata.clear();
    sessionState.synthResponsesInFlight.clear();
    sessionState.playbackStartedAt = undefined;
    sessionState.lastPlaybackBlockedLogQueueLen = undefined;
    sessionState.lastPlaybackBlockedLogAt = undefined;

    if (sessionState.playbackTimer) {
      clearTimeout(sessionState.playbackTimer);
      sessionState.playbackTimer = undefined;
    }
  }

  private queueOutboundAudioChunk(
    sessionState: StreamingSessionState,
    audioBuffer: Buffer,
    responseId?: string,
    itemId?: string
  ) {
    if (audioBuffer.length === 0) {
      return;
    }

    sessionState.outboundAudioQueue.push({
      responseId,
      itemId,
      payload: audioBuffer.toString('base64'),
      bytes: audioBuffer.length,
    });
  }

  private flushOutboundAudioRemainder(sessionState: StreamingSessionState, responseId?: string) {
    const remainder = sessionState.outboundAudioRemainder;
    if (remainder.buffer.length === 0) {
      return;
    }

    if (responseId && remainder.responseId && remainder.responseId !== responseId) {
      return;
    }

    this.queueOutboundAudioChunk(
      sessionState,
      remainder.buffer,
      remainder.responseId,
      remainder.itemId
    );
    sessionState.outboundAudioRemainder = {
      buffer: Buffer.alloc(0),
    };
    this.ensurePlaybackLoop(sessionState);
  }

  private discardOutboundAudioRemainder(sessionState: StreamingSessionState, responseId?: string) {
    const remainder = sessionState.outboundAudioRemainder;
    if (remainder.buffer.length === 0) {
      return;
    }

    if (responseId && remainder.responseId && remainder.responseId !== responseId) {
      return;
    }

    sessionState.outboundAudioRemainder = {
      buffer: Buffer.alloc(0),
    };
  }

  private getOutboundChunkDurationMs(bytes: number): number {
    return Math.max(1, Math.round((bytes / 8000) * 1000));
  }

  private async onPlaybackProgress(sessionState: StreamingSessionState) {
    if (!sessionState.isActive) {
      return;
    }

    // Generate-ahead: if a post-tool continuation is queued and only the audio
    // tail is left (within the generate-ahead window), start it now so its
    // generation overlaps the remaining playback and there's no dead air. This
    // runs BEFORE the hasPendingPlayback early-return below, which would
    // otherwise hold the continuation until the audio fully drains.
    //
    // Finalize the just-finished turn FIRST (records metrics, ends the turn,
    // clears pendingResponseDone) so the new response's response_created handler
    // doesn't drop an un-finalized turn. finalizeAssistantTurn does NOT touch
    // sessionState.outboundAudioQueue / the playback timer, so the remaining
    // audio tail keeps playing out to Twilio while the next turn generates.
    if (
      sessionState.queuedResponseReason &&
      this.canGenerateAheadForQueuedContinuation(sessionState)
    ) {
      if (sessionState.pendingResponseDone) {
        await this.finalizeAssistantTurn(sessionState);
      }
      this.maybeFlushQueuedResponseRequest(sessionState, 'playback_tail_generate_ahead');
      return;
    }

    if (this.hasPendingPlayback(sessionState)) {
      if (sessionState.pendingResponseDone || sessionState.queuedResponseReason) {
        // This handler runs on every Twilio mark-ack. While a long turn's audio
        // is draining normally the queue keeps shrinking, so logging here once
        // per chunk floods the logs (a multi-second reply = dozens-to-hundreds
        // of marks) without indicating any problem. Only log when playback looks
        // genuinely stalled: the outstanding audio (queue + remainder) is not
        // shrinking AND we haven't logged recently. This keeps the diagnostic
        // signal for a real hang while removing the per-chunk noise.
        // Pending marks count too: once the last chunk is handed to Twilio the
        // queue is empty and only the marks drain (one per ~400 ms played),
        // which used to log "blocked" every second of a normal reply.
        const outstanding =
          sessionState.outboundAudioQueue.length +
          (sessionState.outboundAudioRemainder.buffer.length > 0 ? 1 : 0) +
          sessionState.pendingMarkNames.length;
        const now = Date.now();
        const lastLen = sessionState.lastPlaybackBlockedLogQueueLen;
        // lastPlaybackBlockedLogAt tracks the time of the most recent forward
        // progress (queue shrinking). A genuine stall = no progress for a while.
        const lastProgressAt = sessionState.lastPlaybackBlockedLogAt;
        const STALL_LOG_INTERVAL_MS = 1000;

        if (lastLen === undefined || outstanding < lastLen) {
          // First observation or queue is still draining — record progress and
          // stay quiet. This is the normal path for the whole of a long reply.
          sessionState.lastPlaybackBlockedLogQueueLen = outstanding;
          sessionState.lastPlaybackBlockedLogAt = now;
        } else if (lastProgressAt !== undefined && now - lastProgressAt >= STALL_LOG_INTERVAL_MS) {
          // Outstanding audio hasn't decreased for >= the stall window: playback
          // is genuinely stuck rather than streaming out. Log it (re-arming the
          // timer so we emit at most once per window while the stall persists).
          logger.info('Playback progress blocked; assistant follow-up still pending', {
            sessionId: sessionState.id,
            pendingResponseId: sessionState.pendingResponseDone?.responseId,
            queuedResponseReason: sessionState.queuedResponseReason,
            outboundQueueChunks: sessionState.outboundAudioQueue.length,
            remainderBytes: sessionState.outboundAudioRemainder.buffer.length,
            pendingMarks: sessionState.pendingMarkNames.length,
            playbackTimerActive: !!sessionState.playbackTimer,
            synthInFlight: Array.from(sessionState.synthResponsesInFlight),
            ttsPlaying: sessionState.ttsStreamer.getIsPlaying(),
            turnState: sessionState.turnManager.getState(),
            msSinceLastProgress: now - lastProgressAt,
          });
          sessionState.lastPlaybackBlockedLogAt = now;
        }
      }
      return;
    }

    // Playback has fully drained — clear the stall-detection bookkeeping so the
    // next turn starts fresh.
    sessionState.lastPlaybackBlockedLogQueueLen = undefined;
    sessionState.lastPlaybackBlockedLogAt = undefined;

    // Stamp the moment playback first drains for the current turn so we can
    // measure the (largely inherent) Twilio mark round-trip gap between audio
    // finishing and the turn being finalized. Stamped once per turn.
    if (sessionState.pendingResponseDone && sessionState.playbackDoneAt === undefined) {
      sessionState.playbackDoneAt = Date.now();
    }

    if (
      sessionState.pendingResponseDone &&
      (sessionState.turnManager.getState() === 'SPEAKING' ||
        sessionState.turnManager.getState() === 'THINKING' ||
        // LISTENING means the caller barged in WHILE this assistant turn's audio
        // was still playing (e.g. talking over the greeting). The turn manager
        // refuses LISTENING->SPEAKING, so the turn never reached SPEAKING and the
        // SPEAKING/THINKING branch would miss it — leaving pendingResponseDone
        // set forever. That stale flag then suppresses the NEXT response as a
        // "concurrent" one (see response_created), producing dead air until the
        // caller speaks again. Finalizing here (onTurnEnd -> IDLE, a valid
        // LISTENING transition) clears the flag so the next reply is delivered.
        sessionState.turnManager.getState() === 'LISTENING')
    ) {
      await this.finalizeAssistantTurn(sessionState);
    } else if (sessionState.pendingResponseDone && sessionState.turnManager.getState() === 'IDLE') {
      // Tool-call-only responses produce no audio, so the turn already ended.
      // Clear pendingResponseDone to unblock queued responses.
      logger.info('Clearing pendingResponseDone for tool-only response (no audio, turn IDLE)', {
        sessionId: sessionState.id,
        responseId: sessionState.pendingResponseDone.responseId,
      });
      sessionState.pendingResponseDone = undefined;
      sessionState.playbackDoneAt = undefined;
      this.maybeFlushQueuedResponseRequest(sessionState, 'tool_only_response_done');
    }

    if (
      sessionState.scheduleEndAfterPlayback &&
      !this.hasPendingPlayback(sessionState) &&
      !sessionState.pendingConversationEnd
    ) {
      sessionState.scheduleEndAfterPlayback = false;
      sessionState.pendingConversationEnd = true;
      logger.info('Assistant farewell finished; scheduling call end', {
        sessionId: sessionState.id,
      });
    }

    if (sessionState.pendingConversationEnd) {
      sessionState.pendingConversationEnd = false;
      // The normal (mark-ack) path won — stand the fail-safe down.
      this.clearConversationEndWatchdog(sessionState);
      logger.info('Closing Twilio WS after farewell playback drain', {
        callflowEvent: 'voice.end.closing',
        sessionId: sessionState.id,
        // The gap the Aug 14 demo complained about, now measurable per call.
        msFromEndScheduled: sessionState.conversationEndScheduledAt
          ? Date.now() - sessionState.conversationEndScheduledAt
          : undefined,
      });

      setTimeout(async () => {
        try {
          await streamingSessionRepository.update(sessionState.id, {
            status: 'completed',
            endedAt: new Date(),
            endReason: 'completed',
            endDetail: 'assistant_end_conversation',
          });
        } catch (e) {
          logger.error('Failed to update session status before close', e, {
            sessionId: sessionState.id,
          });
        }

        this.closeTwilioStreamOnPurpose(sessionState, 1000, 'completed');
      }, 400);
    } else if (sessionState.closeAfterAudioDone) {
      sessionState.closeAfterAudioDone = false;
      logger.info('Closing Twilio WS after playback drain', { sessionId: sessionState.id });

      setTimeout(async () => {
        try {
          await streamingSessionRepository.update(sessionState.id, {
            status: 'completed',
            endedAt: new Date(),
            endReason: sessionState.endReason ?? 'completed',
            endDetail: sessionState.endDetail ?? 'assistant_audio_complete',
          });
        } catch (e) {
          logger.error('Failed to update session status before close', e, {
            sessionId: sessionState.id,
          });
        }

        this.closeTwilioStreamOnPurpose(sessionState, 1000, 'completed');
      }, 250);
    }

    this.maybeFlushQueuedResponseRequest(sessionState, 'playback_drained');
    this.onDischargePhotoPlaybackDrained(sessionState);
  }

  private async finalizeAssistantTurn(sessionState: StreamingSessionState) {
    const pending = sessionState.pendingResponseDone;
    const playbackDrainToFinalizeMs =
      sessionState.playbackDoneAt !== undefined
        ? Date.now() - sessionState.playbackDoneAt
        : undefined;
    sessionState.pendingResponseDone = undefined;
    sessionState.playbackStartedAt = undefined;
    sessionState.playbackDoneAt = undefined;
    // P1-5: before the DB writes below, so a metrics failure cannot skip it.
    this.maybeArmEdStalledTurnNudge(sessionState, pending);
    this.maybeArmFarewellSilenceClose(sessionState);

    // onTurnEnd() finalizes totalTurnMs, records globals, then RESETS the
    // internal metrics/timestamps and increments the turn index for the next
    // turn. It returns the finalized snapshot for THIS turn so we persist real
    // numbers — reading getMetrics() afterwards would see the reset (empty)
    // metrics, which is why every timing field used to land NULL in turn_metrics.
    const turnIndex = sessionState.turnManager.getCurrentTurnIndex();
    const metrics = sessionState.turnManager.onTurnEnd();

    await streamingSessionRepository.recordTurnMetrics({
      sessionId: sessionState.id,
      turnIndex,
      micToPartialMs: metrics.micToPartialMs,
      partialToFinalMs: metrics.partialToFinalMs,
      finalToFirstTokenMs: metrics.finalToFirstTokenMs,
      firstTokenToAudioMs: metrics.firstTokenToAudioMs,
      bargeInReactionMs: metrics.bargeInReactionMs,
      totalTurnMs: metrics.totalTurnMs,
      hadBargeIn: metrics.hadBargeIn,
      // Tag every turn with its pipeline so firstTokenToAudioMs and per-turn
      // latency are directly comparable across the realtime/tts A/B.
      voicePipeline: sessionState.voicePipeline,
    });

    const session = await streamingSessionRepository.findById(sessionState.id);
    if (session) {
      await streamingSessionRepository.update(sessionState.id, {
        totalTurns: (session.totalTurns || 0) + 1,
      });
    }

    sessionState.ttsStreamer.reset();

    logger.info('Assistant turn finalized after playback drain', {
      sessionId: sessionState.id,
      responseId: pending?.responseId,
      status: pending?.status,
      turnIndex,
      playbackDrainToFinalizeMs,
    });
  }

  /**
   * Send a Twilio "clear" event to immediately flush all buffered outbound
   * audio on the media stream. This is the critical piece for barge-in:
   * without it, audio packets already in Twilio's buffer keep playing even
   * after the server stops sending new ones.
   */
  private clearTwilioBuffer(sessionState: StreamingSessionState) {
    if (!sessionState.isActive || !sessionState.twilioWs || sessionState.awaitingStreamResume) return;

    const message: TwilioClearOutbound = {
      event: 'clear',
      streamSid: sessionState.streamSid,
    };

    try {
      sessionState.lastClearAt = Date.now();
      sessionState.twilioWs.send(JSON.stringify(message));
      logger.info('📢 Sent Twilio clear to flush buffered audio', {
        sessionId: sessionState.id,
        streamSid: sessionState.streamSid,
        interruptionCount: sessionState.interruptionCount,
        pendingMarksBeforeClear: sessionState.pendingMarkNames.length,
        outboundAudioChunkCount: sessionState.outboundAudioChunkCount,
        currentResponseId: sessionState.currentResponseId,
      });
      sessionState.pendingMarkNames = [];
      sessionState.pendingMarkMetadata.clear();
    } catch (error) {
      logger.error('Error sending clear to Twilio', error, {
        sessionId: sessionState.id,
      });
    }
  }

  /**
   * Send periodic WS ping frames to the Twilio media-stream socket so the
   * connection is not dropped at the transport layer during quiet gaps. Twilio
   * (the WS client) auto-responds with pong; this is a control frame and does
   * not interfere with the media JSON protocol. Cleared in cleanupSession.
   */
  private startTwilioKeepAlive(sessionState: StreamingSessionState) {
    const intervalMs = (() => {
      const configured = parseInt(process.env.VOICE_TWILIO_WS_PING_INTERVAL_MS || '5000', 10);
      return Number.isFinite(configured) && configured >= 1000 ? configured : 5000;
    })();

    sessionState.keepAliveTimer = setInterval(() => {
      const ws = sessionState.twilioWs;
      if (!sessionState.isActive || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      try {
        ws.ping();
      } catch (error) {
        logger.warn('Twilio keep-alive ping failed', {
          sessionId: sessionState.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }, intervalMs);
  }

  private async cleanupSession(sessionState: StreamingSessionState) {
    // Idempotency guard: cleanup may be triggered by multiple websocket events.
    if (!sessionState.isActive) return;
    endCallHintsForSession(sessionState.id);
    // Symptom check (FEATURE_SYMPTOM_CHECK; off = no I/O): a check still asking escalates (C24).
    void endSymptomChecksForConversation(sessionState.id, { checkIds: sessionState.symptomCheck?.touchedCheckIds() }).catch(() => undefined);
    endCallThinking(sessionState.id, sessionState.transcriptId);
    sessionState.symptomCheck?.stop();
    // Voice noise guard, layer 4: one counts-only line per call, guard on or
    // off, for npm run report:noise-guard. Never throws.
    try {
      logger.info('Voice noise summary for this call', {
        callflowEvent: NOISE_GUARD_SUMMARY_EVENT,
        sessionId: sessionState.id,
        ...buildNoiseGuardCallSummary({
          noiseGuard: sessionState.noiseGuard === true,
          startedAt: sessionState.startedAt,
          endedAt: new Date(),
          interruptionCount: sessionState.interruptionCount ?? 0,
          stats: sessionState.noiseGuardStats,
          fragmentsRefused: sessionState.llmRouter?.getFragmentsRefused?.() ?? 0,
        }),
      });
    } catch {
      // Measurement only.
    }

    this.clearPendingBargeInTimer(sessionState);
    this.clearCallerFirstFallbackTimer(sessionState);
    this.clearPostToolDeadAirWatchdog(sessionState);
    this.clearConversationEndWatchdog(sessionState);
    this.clearReconnectResumeTimer(sessionState);
    this.clearFarewellSilenceTimer(sessionState);
    this.clearStalledResponseWatchdog(sessionState);
    // FEATURE_DISCHARGE_PHOTOS: stop the watcher (clears its timers and
    // releases an unspoken live claim, so the worker texts the follow-up).
    this.clearDischargePhotoSpeakTimer(sessionState);
    const dischargePhotoWatch = sessionState.dischargePhotoWatch;
    sessionState.dischargePhotoWatch = undefined;
    if (sessionState.keepAliveTimer) {
      clearInterval(sessionState.keepAliveTimer);
      sessionState.keepAliveTimer = undefined;
    }
    if (sessionState.mediaWatchdogTimer) {
      clearInterval(sessionState.mediaWatchdogTimer);
      sessionState.mediaWatchdogTimer = undefined;
    }
    if (sessionState.streamResumeGraceTimer) {
      clearTimeout(sessionState.streamResumeGraceTimer);
      sessionState.streamResumeGraceTimer = undefined;
    }
    sessionState.awaitingStreamResume = false;
    voiceStreamRegistry.unregister(sessionState.id);
    this.clearCallLengthCap(sessionState);
    logger.info('Cleaning up session', { sessionId: sessionState.id, streamResumeCount: sessionState.streamResumeCount ?? 0 });

    sessionState.isActive = false;
    // Awaited only after isActive is false, so a second cleanup call returns
    // at the idempotency guard instead of re-entering the teardown.
    if (dischargePhotoWatch) {
      try {
        await dischargePhotoWatch.stop();
      } catch {
        // stop() never throws; teardown must not depend on it.
      }
    }
    const endReason = inferVoiceCallEndReason({
      explicitReason: sessionState.endReason,
      assistantCompleted: sessionState.endReason === 'completed',
      hasPatientTurn: transcriptHasPatientTurn(sessionState.llmRouter.getHistory()),
    });
    sessionState.endReason = endReason;

    // Persist session end-state. Abnormal closes (Twilio WS code 1006, or an
    // OpenAI drop with failed reconnect) reach cleanup WITHOUT going through
    // handleStreamStop, so without this the row stays status='active' /
    // ended_at=null forever — stale dashboard counts and no record the call
    // ended. Best-effort; cleanup must never throw.
    try {
      await streamingSessionRepository.update(sessionState.id, {
        status: streamingStatusForEndReason(endReason),
        endedAt: new Date(),
        endReason,
        endDetail: sessionState.endDetail ?? null,
      });
    } catch (error) {
      logger.error('Failed to persist session end-state during cleanup', error, {
        sessionId: sessionState.id,
      });
    }

    sessionState.stopRequested = true;
    sessionState.backgroundAgent.onSessionEnd(sessionState.llmRouter.getHistory());
    sessionState.responseCreatePending = false;
    sessionState.queuedResponseReason = undefined;
    sessionState.suppressedResponseIds.clear();
    sessionState.completedToolResponseIds.clear();
    sessionState.toolCallCountByResponseId?.clear();
    globalMetrics.clearSessionTags(sessionState.id);
    this.resetPlaybackState(sessionState);

    if (sessionState.openaiClient) {
      sessionState.openaiClient.close();
    }

    if (sessionState.transcriptId) {
      try {
        const messages = sessionState.llmRouter.getHistory().map((turn) => ({
          role: turn.role,
          content: turn.content,
          timestamp: turn.timestamp,
        }));

        await transcriptRepository.update(sessionState.transcriptId, messages);
        if (sessionState.patientId) {
          setImmediate(() => emitTranscriptUpdated(sessionState.transcriptId!));
        }

        logger.info('Finalized transcript on realtime session cleanup', {
          sessionId: sessionState.id,
          transcriptId: sessionState.transcriptId,
          messageCount: messages.length,
        });
      } catch (error) {
        logger.error('Failed to finalize transcript during realtime cleanup', error, {
          sessionId: sessionState.id,
          transcriptId: sessionState.transcriptId,
        });
      }
    } else {
      logger.info('No transcriptId on realtime cleanup; nothing to finalize', {
        sessionId: sessionState.id,
      });
    }

    // ED_WHERE_TO_GO (WS-B, 6.2.6): scan Heather's words for a phone number that
    // is not in this call's numbers block. Fire-and-forget: never delays cleanup.
    const whereToGoForAudit = sessionState.llmRouter.getEdWhereToGo();
    if (whereToGoForAudit && sessionState.patientId) {
      void auditUnlistedNumbers({
        patientId: sessionState.patientId,
        channel: 'voice',
        turns: assistantTurnsForAudit(sessionState.llmRouter.getHistory(), sessionState.transcriptId ?? sessionState.id),
        inputs: whereToGoForAudit,
        language: 'en',
      }).catch(() => undefined);
    }

    let reachedPatientFromTranscript = false;

    // Generate care management note if we have a transcript and patient
    if (sessionState.transcriptId && sessionState.patientId) {
      try {
        const transcript = await transcriptRepository.findById(sessionState.transcriptId);
        const patient = await patientRepository.findById(sessionState.patientId);

        if (transcript && patient) {
          const messages = Array.isArray(transcript.messages) ? transcript.messages : [];
          // A real two-way conversation has at least one patient (user) turn. If
          // Heather spoke but the patient never responded, the call reached a
          // voicemail / answering machine (or wasn't picked up) — log it as an
          // unreachable attempt, NOT a completed call.
          const hasPatientTurn = transcriptHasPatientTurn(messages);
          const hasAssistantTurn = messages.some((m: any) => m.role === 'assistant');
          const hasConversation = hasPatientTurn || hasAssistantTurn;
          const reachedPatient = hasPatientTurn;
          reachedPatientFromTranscript = reachedPatient;

          if (hasConversation) {
            logger.info('Generating care management note', {
              sessionId: sessionState.id,
              patientId: sessionState.patientId,
              transcriptId: sessionState.transcriptId,
              reachedPatient,
            });

            const note = await generateCareManagementNote({
              patient,
              transcript,
              channel: 'voice',
              outcome: reachedPatient ? 'completed' : 'no-contact',
              // Heather spoke but the patient never did (voicemail, machine, silence).
              noContactReason: reachedPatient ? undefined : 'no_response',
              startedAt: sessionState.startedAt,
              endedAt: new Date(),
              careManagerName: 'AI Care Companion',
            });

            await aiInteractionRepository.create({
              patientId: sessionState.patientId,
              interactionType: 'care_mgmt_followup',
              channel: 'voice',
              // Voicemail / no patient response is not a completed call — mark it
              // as an unreachable attempt so the dashboard reads it as incomplete.
              status: reachedPatient ? 'completed' : 'patient_unreachable',
              summary: note,
              clinicalFlags: null,
              sentiment: null,
              startedAt: sessionState.startedAt,
              endedAt: new Date(),
            });

            logger.info('Care management note saved', {
              sessionId: sessionState.id,
              patientId: sessionState.patientId,
              status: reachedPatient ? 'completed' : 'patient_unreachable',
            });
          }
        }
      } catch (error) {
        logger.error('Failed to generate care management note', error, {
          sessionId: sessionState.id,
        });
        // Don't throw - cleanup should continue even if note generation fails
      }
    }

    // Automated post-call eval (flag-gated, off by default). Fire-and-forget so
    // cleanup is never blocked by judge latency; runPostCallEval is fully
    // self-guarded and tags the result with the call's voice pipeline + latency.
    void runPostCallEval({
      sessionId: sessionState.id,
      transcriptId: sessionState.transcriptId,
      patientId: sessionState.patientId,
      voicePipeline: sessionState.voicePipeline,
      durationMs: Date.now() - sessionState.startedAt.getTime(),
      fallbackTurns: sessionState.llmRouter
        .getFormattedHistory()
        .map((t) => ({ role: t.role, content: t.content })),
    });

    if (sessionState.transcriptId && sessionState.patientId) {
      // No patient words = nothing to audit (LLM cost plan 1.3, W3): the audit
      // judges Heather's handling of what the patient said.
      if (transcriptHasPatientTurn(sessionState.llmRouter.getHistory())) {
        void enqueueConversationSafetyAudit({
          transcriptId: sessionState.transcriptId,
          patientId: sessionState.patientId,
          sessionId: sessionState.id,
          channel: 'voice',
        }).catch((error) => {
          logger.error('Failed to enqueue conversation safety audit', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
      } else {
        logger.info('Conversation safety audit skipped: no patient turn', {
          sessionId: sessionState.id,
          transcriptId: sessionState.transcriptId,
        });
      }
      if (reachedPatientFromTranscript) {
        void enqueuePatientStatusSummary({
          transcriptId: sessionState.transcriptId,
          patientId: sessionState.patientId,
          channel: 'voice',
        }).catch((error) => {
          logger.error('Failed to enqueue patient status summary', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        void enqueuePatientMemoryV2({
          transcriptId: sessionState.transcriptId,
        }).catch((error) => {
          logger.error('Failed to enqueue Patient Memory V2 extraction', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // Fast, bounded continuity note for the NEXT call. Independent of the
        // heavier Memory V2 extraction so it's ready quickly and never blocks teardown.
        void writeLastCallSummary({
          transcriptId: sessionState.transcriptId,
        }).catch((error) => {
          logger.error('Failed to write last-call summary', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // Block 27: structured needs assessment + cadence decision after every
        // ED contact (no-op for HF patients; rides the same post-call fan-out).
        void runEdNeedsAssessment({ transcriptId: sessionState.transcriptId }).catch((error) => {
          logger.error('Failed to run ED needs assessment', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // ED transitions (FEATURE_ED_TRANSITIONS): the ONE post-contact pass —
        // requirement sync, missed reopen, payer routing, teach-back second
        // reader. No-op unless the flag is on and the patient is on the lane.
        // callVariant/purpose are not carried on sessionState at teardown, so
        // the pass reads the teach-back call type from the transcript instead.
        // ED comprehension (FEATURE_ED_COMPREHENSION): score this contact's
        // attempt rows with the independent reader. Its OWN pass, because the
        // transitions pass above is gated on a flag the wcm-pilot runtime
        // forbids outright. Fire-and-forget like its sibling: scoring is
        // bookkeeping and must never cost the patient their call.
        void runComprehensionPostCall({
          patientId: sessionState.patientId,
          transcriptId: sessionState.transcriptId,
        }).catch((error) => {
          logger.error('Failed to run the ED comprehension post-call pass', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // FEATURE_SDOH_CODE_CAPTURE: queue the SDOH code-bank reasoning pass
        // (suggestions only; no-op when the flag is off). Fire-and-forget.
        void enqueueSdohCapture({
          transcriptId: sessionState.transcriptId,
          patientId: sessionState.patientId,
          channel: 'voice',
        }).catch((error) => {
          logger.error('Failed to enqueue SDOH code capture', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // FEATURE_PATIENT_SUMMARY: queue the after-call summary text for the
        // patient (drafted after a short delay, reviewed in "Visit summaries"
        // before it is sent in review mode). Flag first; fire-and-forget.
        void enqueuePatientSummary({
          transcriptId: sessionState.transcriptId,
          patientId: sessionState.patientId,
          channel: 'voice',
          sessionId: sessionState.id,
          callVariant: sessionState.callVariant ?? null,
          endedAt: new Date(),
        }).catch((error) => {
          logger.error('Failed to enqueue the patient summary', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // FEATURE_ED_EPISODE_TRACKING: draft the closure note for human review
        // when the adaptive plan says the episode is done. Never throws.
        void maybeDraftClosure(sessionState.patientId);

        void runEdTransitionsPostCall({
          patientId: sessionState.patientId,
          transcriptId: sessionState.transcriptId,
          channel: 'voice',
        }).catch((error) => {
          logger.error('Failed to run the ED transitions post-call pass', error, {
            sessionId: sessionState.id,
            transcriptId: sessionState.transcriptId,
            patientId: sessionState.patientId,
          });
        });
        // Close the loop (C5.5): care-loop bookkeeping after every reached call
        // (no-op unless FEATURE_CARE_LOOPS + lane). Fire-and-forget; never throws.
        void runCareLoopsPostContact({
          patientId: sessionState.patientId,
          transcriptId: sessionState.transcriptId,
          channel: 'voice',
        });
      } else {
        logger.info('Skipping transcript-derived patient state jobs for unreachable voice call', {
          sessionId: sessionState.id,
          transcriptId: sessionState.transcriptId,
          patientId: sessionState.patientId,
        });
      }
      void refreshCurrentBillingMonthForPatient(sessionState.patientId);
    }

    // Remove from sessions map and clear context
    this.sessions.delete(sessionState.id);
    this.lastSessionEndedAtMs = Date.now();
    this.clearCallTypeContext(sessionState.id);

    logger.info('Session cleaned up', {
      sessionId: sessionState.id,
      remainingSessions: this.sessions.size,
    });
  }

  getActiveSessions(): number {
    return this.sessions.size;
  }

  /** When the most recent call on this process finished its cleanup, or null. Shutdown uses it to leave time for after-call work. */
  getLastSessionEndedAtMs(): number | null {
    return this.lastSessionEndedAtMs;
  }

  /**
   * Graceful drain for deploys/restarts: stop accepting new calls and wait for
   * in-flight calls to end naturally (patient hangs up, farewell completes,
   * etc.) up to `timeoutMs`. Any calls still active when the timeout elapses
   * are force-cleaned so the process can exit. Returns once the server has
   * fully closed.
   */
  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    const initial = this.sessions.size;
    logger.info('Draining Realtime Voice WebSocket Server', {
      activeSessions: initial,
      timeoutMs,
    });

    if (initial > 0) {
      const start = Date.now();
      const pollMs = 500;
      // Wait for active calls to finish on their own (cleanupSession removes
      // them from the map) or until we run out of grace time.
      while (this.sessions.size > 0 && Date.now() - start < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }

      if (this.sessions.size > 0) {
        logger.warn('Drain timeout reached; force-closing remaining voice calls', {
          remainingSessions: this.sessions.size,
          waitedMs: Date.now() - start,
        });
      } else {
        logger.info('All voice calls drained gracefully', {
          waitedMs: Date.now() - start,
        });
      }
    }

    this.close();
  }

  close() {
    logger.info('Closing Realtime Voice WebSocket Server');

    // Cleanup all active sessions
    for (const session of this.sessions.values()) {
      session.endReason ??= 'server_failure';
      session.endDetail ??= 'voice_server_closed_while_call_active';
      void this.cleanupSession(session);
    }

    this.wss.close();
  }
}
