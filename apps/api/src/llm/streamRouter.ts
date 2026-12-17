/**
 * LLM Stream Router
 * Manages LLM streaming and conversation policy
 *
 * Note: OpenAI Realtime API handles most LLM streaming internally.
 * This router is mainly for:
 * - Maintaining conversation history
 * - Enforcing conversation policy (one question per turn)
 * - Handling function/tool calls for escalations
 */

import { EventEmitter } from 'events';
import { createLogger } from '../../../../packages/common/src/logger';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import {
  processWeightLogToolCall,
  processMedicationAdherenceToolCall,
  processEscalationToolCall,
  processCareTeamSummaryToolCall,
  runWithDevPatientClock,
} from '../../../../packages/triage/src/escalation-detector';
import { processTriageEscalationToolCall } from '../../../../packages/triage/src/escalation-triage-tool';
import {
  INITIAL_EMERGENCY_LIMIT_STATE,
  isEdEmergencyLimitsEnabled,
  nextEmergencyLimitState,
  type EmergencyLimitState,
  type EmergencyReply,
} from '../../../../packages/triage/src/emergency-instruction-limit';
import {
  processSchedulingToolCall,
  processUpdateAppointmentToolCall,
} from '../../../../packages/triage/src/scheduling-detector';
import { processScheduledMessageToolCall } from '../../../../packages/triage/src/scheduled-message-handler';
import { processResolveEscalationToolCall } from '../../../../packages/triage/src/escalation-resolution';
import { processConfirmEscalationOutcomeToolCall } from '../../../../packages/triage/src/escalation-verification';
import {
  processContactPreferencesToolCall,
  textsOnlyContactPreferenceArgs,
} from '../../../../packages/triage/src/contact-preferences-tool';
import { processNextCallTimeToolCall } from '../../../../packages/triage/src/next-call-time-tool';
import { processAppointmentStatusToolCall } from '../../../../packages/triage/src/appointment-status-tool';
import { processAppointmentAvailabilityToolCall } from '../../../../packages/triage/src/appointment-availability-tool';
import { isEdTransitionsConversation } from '../lib/ed-transitions-post-call';
import {
  DISCHARGE_PLAN_STATUS_TOOL_NAME,
  RECORD_LOOP_UPDATE_TOOL_NAME,
  handleGetDischargePlanStatus,
  handleRecordLoopUpdate,
} from '../../../../packages/triage/src/care-loop-tools';
import {
  COVERAGE_STATUS_TOOL_NAME,
  handleCoverageStatus,
} from '../../../../packages/triage/src/coverage-status-tool';
import {
  DISCHARGE_PHOTO_TOOL_NAMES,
  GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME,
  REQUEST_DISCHARGE_PHOTO_TOOL_NAME,
} from '../../../../packages/triage/src/discharge-photos/tool-schemas';
import { VOICE_TOOL_BUDGET_MS } from '../../../../packages/triage/src/discharge-photos/types';
import { loadEscalationDestinationLabelForPatient, DEFAULT_DESTINATION_LABEL, type DestinationLabel } from '../../../../packages/triage/src/escalation-destination-label';
import { answerFromApprovedContent } from '../lib/approved-content';
import { verifyIdentity } from '../../../../packages/triage/src/identity-verification';
import { isIdentityGateEnabled } from '../../../../packages/common/src/voice-vad-config';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import {
  type PatientContext,
  extractDateOfBirthFromCaseContext,
} from '../../../../packages/models/src/prompt-builder';
import { retrievePatientEducation } from '../../../../packages/models/src/patient-education';
import {
  enforcePatientResponseGuardrails,
  type PatientResponseGuardrailAction,
} from '../../../../packages/models/src/patient-response-guardrails';
import { getStageCategoryBlock, getRecommendedTechniqueForStage, getTechniqueCategoryBlock } from '../../../../packages/triage/src/mi-scripts';
import { getPatientMemoryTopicToolResult } from '../../../../packages/triage/src/patient-memory-v2';
import { buildPatientRagContext, buildPublicChatKnowledgeQuery } from '../lib/chat-knowledge';
import { isFeatureEnabled, isPilotMode } from '../lib/feature-flags';
import { lookupMedicineForTool } from '../lib/medicine-reference';
import { withPapersFirst } from '../../../../packages/triage/src/paper-facts/lookup';
import type { DischargePaperFacts } from '../../../../packages/triage/src/paper-facts/types';
import { resolvePatientContextField, type PatientContextField } from '../lib/patient-context-resolver';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { DEV_INSPECT_TOOL_NAME, type DevInspectSection } from '../lib/voice-dev-mode';
import {
  detectPatientStatedFluidGoal,
  recordPatientReportedFluidGoal,
} from '../lib/fluid-goal-capture';
import {
  executeVoiceWeightLog,
  startVoiceAsyncMedicationAdherence,
  startVoiceAsyncSymptomReport,
  startVoiceAsyncTeachBackResult,
  startVoiceAsyncBaselineUnderstanding,
  executeVoiceCoverageStatus,
} from '../lib/voice-async-tool-persistence';
import { resolveEpisodeKey } from '../lib/comprehension-episode';
import { isWoundTeachBackItemKey, TEACH_BACK_MAX_PATIENT_TURNS } from '../lib/teach-back-restatement-check';
import { callPlanDiagnosisKeyFor } from '../lib/call-plan/runner';
import { isEdTeachbackOnePassEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { topicForItemKey } from '../lib/teach-back-v2/topics';
import { assistantAskedTopicQuestion } from '../lib/teach-back-v3/questions';
import { startRecordStudyAssessmentItem } from '../lib/study-assessment/record';
import { toolArgumentsForLog, toolResultForLog } from './tool-argument-log';
import {
  IN_CALL_TEXT_REFUSAL_GUIDANCE,
  SEND_TEXT_MESSAGE_TOOL_NAME,
} from '../../../../packages/triage/src/in-call-text/core';
import { caseContextLinesFor, ownSegmentOf } from '../../../../packages/triage/src/ed-as-needed-medicine';
import {
  buildEdDischargeContextForPatient,
  isEdDischargeVoiceLanePatient,
  isEdPatientRecord,
} from '../lib/ed-discharge-context';
import type { EdKnowledgePatientContext } from '../lib/ed-knowledge/patient-context';
import { ASSESS_ED_SYMPTOM_TOOL_NAME } from '../lib/ed-knowledge/prompt';
import { CHECK_SYMPTOM_TOOL_NAME } from '../../../../packages/triage/src/symptom-check/tool';
import type { TriageSymptomCheckResult } from '../../../../packages/triage/src/escalation-triage-tool';

/** FEATURE_SYMPTOM_CHECK (dark): what a call's symptom check hands the router. */
export interface SymptomCheckRouterHooks {
  /** check_symptom. */
  tool(args: unknown): Promise<unknown>;
  /** assess_ed_symptom's chest (ED lanes; null = not chest). */
  assess?: EdToolCallMeta['symptomCheck'];
  /** triage_escalation's RED rules the check owns (null = today's path). */
  triage?: (i: { text: string; promptType: string }) => Promise<TriageSymptomCheckResult | null>;
  /** The server guard for a model's create_escalation (null = create as today). */
  guard?: (request: { promptType: string; level: string; reason: string; patientMessage: string; floorSign: string | null }) => Promise<{
    speakToPatient: string;
    reasonForHeather: string;
  } | null>;
  /** A check is asking on this call: end_conversation is refused with this line (null = not asking). */
  askingRefusal?: () => string | null;
}
import { RECORD_TOPIC_SCORE_TOOL_NAME } from '../lib/teach-back-v2/prompt';
import { handleRecordTopicScore } from '../lib/teach-back-v2/record';
import { handleRecordWoundCheck, woundCheckTopicsCovered } from '../lib/wound-care/check-runner';
import { handleWoundSuppliesStatus } from '../lib/wound-care/supplies';
import { edMedicationAddendum, handleAssessEdSymptom, handleEdEducationQuestion, type EdToolCallMeta } from '../lib/ed-knowledge/tool-handlers';
import type { EdWhereToGoInputs } from '../lib/where-to-go';
import type { WhereToGoConversation } from '../../../../packages/triage/src/where-to-go/types';
import type { WeightSnapshot } from '../../../../packages/triage/src/weight-log-evaluation';
import {
  applyMarkChecklistTopic,
  applyToolCallTopicUpdate,
  buildStageAdvancementContext,
  createEmptyTopicStatuses,
  unresolvedRequiredTopics,
  type CallAgenda,
  type CallTopic,
  type MarkChecklistTopicStatus,
  type TopicStatusMap,
} from '../lib/voice-stage-context';
import { VoiceWeightConfirmationTracker } from '../lib/voice-weight-confirmation';
import {
  alertFollowsYellowDecision,
  capEmergencyToDecision,
  decideTriageEscalationGuard,
  decisionVouchesForEmergency,
  type TriageGuardAnswer,
} from '../lib/triage-decision/escalation-guard';
import {
  askedForNumber,
  FRAGMENT_GUARDED_TOOLS,
  FRAGMENT_REFUSAL,
  isFragmentAnswer,
  isSoundLabel,
  isThinkingSound,
  SOUND_REFUSAL,
  THINKING_PAUSE,
} from '../lib/voice-noise-guard';

const logger = createLogger('llm-stream-router');

/**
 * PAPER_FACTS (plan 0.3 rule 11): a tool result for the log line, without a
 * lookup_medicine `fromYourPapers` object (the patient's own paper facts). Any
 * result without that key comes back as the same value, so it logs as before.
 */
export function withoutPaperFactsForLog(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !('fromYourPapers' in result)) return result;
  const { fromYourPapers: _omitted, ...rest } = result as Record<string, unknown>;
  void _omitted;
  return { ...rest, fromYourPapers: '[omitted: paper facts are never logged]' };
}

/**
 * Tools whose results carry the remaining check-in agenda back to the model
 * (GPT-Live engine, Wave 2.3). These are the four that resolve a checklist
 * topic, so they are the moments when "what is still open" actually changes.
 */
const AGENDA_STATE_TOOL_NAMES = new Set([
  'mark_checklist_topic',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
]);

const FAREWELL_SPOKEN_RE =
  /\b(take care|goodbye|good bye|talk soon|speak soon|have a (?:good|great) (?:day|night|week)|see you|until next time|cu[ií]dese|que le vaya bien|hasta (?:luego|pronto))\b/i;

const WRAP_UP_PREFACE_RE =
  /\b(wrap up|make a note|let me note|i'll note|we'll wrap|i will make a note|let me log|i'll log|i will log|logging that|i'm logging|going to log|one moment while i|tomar(?:é)? nota|voy a anotar|estoy anotando)\b/i;

export function assistantSpokenFarewell(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) {
    return false;
  }
  if (!FAREWELL_SPOKEN_RE.test(normalized)) {
    return false;
  }
  if (WRAP_UP_PREFACE_RE.test(normalized) && !FAREWELL_SPOKEN_RE.test(normalized)) {
    return false;
  }
  return true;
}

export function isWrapUpPrefaceWithoutFarewell(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) {
    return false;
  }
  return WRAP_UP_PREFACE_RE.test(normalized) && !FAREWELL_SPOKEN_RE.test(normalized);
}

/**
 * CC-9 severity-routed transfer nudge: when an EMERGENCY escalation is created
 * mid-call and live transfer is enabled, tell the agent — in the tool result it
 * is already reading — to offer connecting the patient to a human right now.
 * Deterministic reinforcement of the RED-zone prompt policy; the 911 rule
 * (coach self-dial, never transfer) stays authoritative.
 */
export function withEmergencyTransferGuidance(result: unknown, level: unknown): unknown {
  if (!isFeatureEnabled('FEATURE_CALL_TRANSFER')) return result;
  if (!result || typeof result !== 'object' || 'error' in (result as object)) return result;
  const record = result as { level?: unknown; status?: unknown };
  const isEmergency =
    level === 'emergency' ||
    record.level === 'emergency' ||
    record.status === 'emergency_guidance_required';
  if (!isEmergency) return result;
  return {
    ...(result as object),
    humanConnectGuidance:
      'This is a RED-zone moment. Unless this is a 911-level emergency (then coach the patient to hang up and dial 911 themselves), after giving the safety guidance ask: "Would you like me to connect you right now to your care team?" If they clearly say yes, call reroute_call with patientConsented=true.',
  };
}

const PATIENT_CLOSING_UTTERANCE_RE =
  /^(goodbye|good bye|bye|bye-bye|thanks,? (?:that(?:'s| is) all|bye)|thank you,? (?:that(?:'s| is) all|bye)|that(?:'s| is) all|nothing else|no thanks|ok bye|okay bye|talk to you later|see you|see ya)\b/i;

/**
 * Ceiling on protocol-completion gate rejections per call. After this many
 * pushbacks the gate stops blocking end_conversation, so a checklist that cannot
 * be satisfied degrades into a normal wrap-up instead of an un-endable call.
 */
export const MAX_PROTOCOL_GATE_REJECTIONS = 3;

/**
 * Patient is actively asking to get off the phone — distinct from a polite
 * sign-off (`PATIENT_CLOSING_UTTERANCE_RE`). The protocol-completion gate must
 * always yield to this: a patient who says "I have to go" or "I'm going to the
 * ER" gets to hang up, finished checklist or not. Holding someone on the line to
 * finish an agenda is never the right behaviour.
 */
const PATIENT_WANTS_TO_END_RE =
  /\b(?:i(?:'ve| have) (?:got|gotta)? ?to go|i (?:need|want|have) to (?:go|hang up|get off)|gotta go|i(?:'m| am) (?:going|headed) to (?:the )?(?:er|emergency|hospital)|call me (?:back )?later|not a good time|can(?:'t|not) (?:talk|do this) (?:right )?now|stop calling|leave me alone|i(?:'m| am) (?:busy|driving)|hang up)\b/i;

export function patientWantsToEndCall(transcript: string): boolean {
  const normalized = transcript.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  return PATIENT_WANTS_TO_END_RE.test(normalized);
}

/**
 * A short reply that confirms there is nothing left: "No, I'm good", "That's it,
 * thanks", "Okay, thank you, you too". Normalized with apostrophes dropped, so
 * "that's" is "thats". The WHOLE utterance must be made of these phrases, so
 * "No, actually I have a question" or "No chest pain" never match. "Yes/yeah"
 * is deliberately absent: to "anything else?" it means there is something.
 */
const PATIENT_NOTHING_ELSE_PHRASE =
  '(?:no|nope|nah|nothing|nothing else|nothing more|not really|not right now|not now|not at the moment|no questions|no other questions|no more questions|' +
  'i dont have any(?: other| more)? questions|im good|i am good|im fine|i am fine|im ok|im okay|im all set|all set|all good|were good|were all good|' +
  'thats it|that is it|thats all|that is all|thats everything|that is everything|i think thats it|i think thats all|for now|' +
  'ok|okay|alright|all right|sounds good|perfect|great|got it|will do|' +
  'thanks|thank you|thank you so much|thank you very much|thanks so much|thanks a lot|appreciate it|i appreciate it|' +
  'you too|same to you|you as well|bye|bye bye|goodbye|good bye|take care|talk soon|see you|' +
  'um|uh|oh|well|so|and|heather|' +
  'nada|nada más|nada mas|no gracias|eso es todo|es todo|estoy bien|todo bien|está bien|esta bien|vale|listo|perfecto|' +
  'gracias|muchas gracias|igualmente|adiós|adios|hasta luego|hasta pronto|cuídese|cuidese)';
const PATIENT_NOTHING_ELSE_RE = new RegExp(
  `^${PATIENT_NOTHING_ELSE_PHRASE}(?: ${PATIENT_NOTHING_ELSE_PHRASE})*$`
);

export function isPatientNothingElseReply(transcript: string): boolean {
  if (transcript.includes('?')) return false;
  const normalized = transcript
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || normalized.split(' ').length > 12) return false;
  return PATIENT_NOTHING_ELSE_RE.test(normalized);
}

export function isPatientClosingUtterance(transcript: string): boolean {
  const normalized = transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) {
    return false;
  }
  if (PATIENT_CLOSING_UTTERANCE_RE.test(normalized)) {
    return true;
  }
  return normalized.length <= 32 && FAREWELL_SPOKEN_RE.test(normalized);
}

export interface LLMStreamRouterOptions {
  /** When true, weight/meds tools return immediately and persist in the background (voice realtime). */
  asyncToolPersistence?: boolean;
  /** When false, weight logging returns escalationRecommended without creating an alert. */
  weightAutoEscalate?: boolean;
  /** When true, create_escalation returns model-facing follow-up guidance instead of only an id. */
  detailedEscalationResults?: boolean;
  /** Use this patient's time-travel override for an explicitly marked dev test call. */
  useDevPatientClock?: boolean;
}

/**
 * Cap on retained conversation turns (excluding the leading system prompt).
 * GPT-Realtime-2 supports a 128K context window so we no longer need an
 * aggressive truncation, but we still want recency-trimming to keep prompts
 * focused, lower per-token cost, and avoid pathological growth on very long
 * sessions (e.g. dropped Twilio calls that stream silence forever).
 */
const MAX_REALTIME_HISTORY_TURNS = (() => {
  const configured = process.env.MAX_REALTIME_HISTORY_TURNS?.trim();
  const parsed = parseInt(configured || '60', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
})();

export interface ConversationTurn {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: Date;
  functionCalls?: Array<{
    name: string;
    arguments: string;
    result?: any;
  }>;
  analysis?: AssistantTurnAnalysis;
  /**
   * WS-G echo guard (ED lane): a patient turn shaped like an echo of Heather
   * that was kept because it names a sign. Every safety path reads it as the
   * patient's words; the teach-back record does not.
   */
  excludeFromTeachBack?: boolean;
}

interface AssistantTurnAnalysis {
  questionCount: number;
  openQuestionCount: number;
  reflections: number;
  affirmations: number;
  prescriptiveCount: number;
  changeTalkSignals: string[];
  confidenceScaleMentioned: boolean;
  planningCue: boolean;
  guardrailFlagged: boolean;
  guardrailAction: PatientResponseGuardrailAction;
  guardrailCategories: {
    policyLeakage: boolean;
    clinicalOverreach: boolean;
    relationalBoundary: boolean;
    toneInstability: boolean;
  };
}

export class LLMStreamRouter extends EventEmitter {
  private sessionId: string;
  private patientId?: string;
  private transcriptId?: string;
  private conversationHistory: ConversationTurn[] = [];
  private systemPrompt: string;
  private currentTurn?: ConversationTurn;
  private cachedPatientContext?: PatientContext;
  private careTeamSummarySent: boolean = false;
  private promptPhase: string = 'greeting';
  private wrapUpAssistantTurns: number = 0;
  private patientSaidClosingUtterance: boolean = false;
  /**
   * The latest patient turn was a short "no / I'm good / thanks" reply
   * (isPatientNothingElseReply). Lets Heather hang up after her summary and
   * goodbye without waiting for a literal "goodbye". Never counts at the 9-1-1
   * tier. Recomputed on every patient turn.
   */
  private patientConfirmedNothingElse: boolean = false;
  /**
   * Patient explicitly asked to end the call ("I have to go"). Latches for the
   * rest of the call — it is not withdrawn by a later unrelated utterance.
   */
  private patientRequestedEnd: boolean = false;
  /**
   * How many times the protocol-completion gate has rejected end_conversation.
   * Capped so a model that cannot satisfy the checklist (missing tool, topic it
   * genuinely cannot cover) can still close the call instead of trapping the
   * patient until they physically hang up.
   */
  private protocolGateRejections: number = 0;

  /**
   * ED pilot: the patient's study diagnosis, looked up once per call the first
   * time a teach-back result is logged and cached for the rest of the call.
   * `null` = looked up, none on file.
   */
  private edDiagnosisForTeachBack?: string | null;

  /**
   * ED teach-back guard (P0-5). Items that already got `no_patient_restatement`
   * on this call (the refusal fires at most once per item), and when each item
   * was logged, so the next item reads only the patient turns after it. Only
   * `log_teach_back_result` touches these, and that tool exists on ED calls only.
   */
  private readonly teachBackRestatementRefused = new Set<string>();
  private readonly teachBackLogs: Array<{ itemKey: string; at: number }> = [];

  /**
   * The patient's language, read on the same lookup as the ED diagnosis and
   * used by the approved-content language gate. `undefined` = not looked up.
   */
  private edPatientLanguage?: string | null;
  /** FEATURE_ED_KNOWLEDGE_BANK: resolved once per session (null = not applicable). */
  private edKnowledgeContext?: EdKnowledgePatientContext | null;

  /**
   * PAPER_FACTS (plan 3.9) with program decision W3-5: set only on ED-lane
   * calls (realtime.ts, from the session's ED context), with the paper facts that
   * context already holds. Absent
   * (heart failure, or before enrichment): lookup_medicine is origin/main's,
   * byte for byte, with no patient read.
   */
  private edMedicineLookup?: { paperFacts: DischargePaperFacts | null };

  /**
   * Comprehension episode scope, resolved at most once per call. `null` means
   * "looked up, none" -- the baseline writer then refuses rather than writing
   * an attempt that cannot be scoped to an episode.
   */
  private comprehensionEpisodeKey?: string | null;

  // Escalation state tracking
  private escalationDetected: boolean = false;
  /**
   * Only an EMERGENCY escalation may cut the check-in short.
   *
   * The end-of-call guards used to key off `escalationDetected`, which is true
   * for any severity. So a moderate or urgent alert — a swollen leg, say —
   * unlocked end_conversation from any phase and waived the care-team summary,
   * and the rest of the agenda (medications, appointments, fluids) was simply
   * never reached. Handling a concern well must not cost the patient the
   * questions they were called to be asked.
   */
  private emergencyEscalationDetected: boolean = false;
  /** ED at-home calls: how the patient has answered the 9-1-1 line (emergency-instruction-limit.ts). */
  private emergencyLimit: EmergencyLimitState = INITIAL_EMERGENCY_LIMIT_STATE;
  /** HF_ED_PORTS A5: an HF call in a listed org reads the 9-1-1 replies too (realtime sets it). */
  private hfEmergencyLimits = false;
  /**
   * Day-0 in-ED session (callVariant 'teach_back'): the patient is still in the
   * emergency department, so the 9-1-1-tier refusal below asks them to tell
   * their nurse or doctor instead of hanging up to call 9-1-1.
   */
  private inEdSession: boolean = false;
  /** This call's assess_ed_symptom tool runs the chest check (set by realtime from the call's tool list). */
  private edChestCheck: boolean = false;
  /** TRIAGE_DECISION_MODE=live for this call: the triage decision answers assess_ed_symptom. */
  private triageDecisionLive: boolean = false;
  /** The in-ED session of a triage-decision org: a symptom they came in with is not answered as RED. */
  private triageInEdRule: boolean = false;
  /** When assess_ed_symptom last decided RED or YELLOW on this call (the alert it asks for passes the guard). */
  private triageLastAlertDecisionAt: number | null = null;
  /** How many of Heather's own symptom alerts the triage guard sent back on this call. */
  private triageGuardFires: number = 0;
  /** When the triage decision last decided 911 on this call: the emergency alert it asks for skips the live-evidence gate. */
  private triageLast911DecisionAt: number | null = null;
  /** The tier of the latest RED or YELLOW decision on this call (an emergency alert after a YELLOW is lowered). */
  private triageLastDecisionTier: string | null = null;
  /** Voice noise guard (lib/voice-noise-guard.ts): a fragment never becomes the patient's recorded answer. */
  private noiseGuard: boolean = false;
  /** Dec 1, 2026: "morning or evening?" was asked once on this call (set_next_call_time). */
  private nextCallAmPmAsked: boolean = false;
  private fragmentsRefused: number = 0;
  /** R2 P2-13: this call registers the ED check-in record_contact_preferences (texts only). */
  private contactPreferencesTextsOnly: boolean = false;
  private escalationFollowUpCount: number = 0;
  private maxEscalationFollowUps: number = 0;

  // Adaptive stage advancement state
  private callAgenda?: CallAgenda;
  private topicStatuses: TopicStatusMap = createEmptyTopicStatuses();
  private patientStable: boolean = false;
  /** Voice developer mode (FEATURE_VOICE_DEV_MODE). Set from realtime.ts when the
   *  developer speaks the override phrase; gates the dev_inspect tool. */
  private devModeActive: boolean = false;
  /** Block 15: per-patient escalation destination label, resolved once per router. */
  private escalationDestinationLabelPromise?: Promise<DestinationLabel>;
  private getEscalationDestinationLabel(): Promise<DestinationLabel> {
    if (!this.escalationDestinationLabelPromise) {
      // Started together, so an alert waits on one round-trip, not two.
      void this.getEscalationLane();
      this.escalationDestinationLabelPromise = this.patientId
        ? loadEscalationDestinationLabelForPatient(this.patientId)
        : Promise.resolve(DEFAULT_DESTINATION_LABEL);
    }
    return this.escalationDestinationLabelPromise;
  }

  /**
   * ED discharge lane for the alert acknowledgement (Oct 15, 2026): on the ED
   * lane the spoken line promises no follow-up and sends the patient to their
   * own doctor. Resolved once per router, beside the destination label the
   * alert path already awaits. Flag-first and never throws: a failure reads
   * as the HF wording.
   */
  private escalationLanePromise?: Promise<'ed_discharge' | undefined>;
  /** The lookup's answer once it has settled ('none' = not the ED lane). */
  private escalationLaneSettled?: 'ed_discharge' | 'none';
  private getEscalationLane(): Promise<'ed_discharge' | undefined> {
    if (!this.escalationLanePromise) {
      this.escalationLanePromise = isEdDischargeVoiceLanePatient(this.patientId)
        .then((onLane) => (onLane ? ('ed_discharge' as const) : undefined))
        .catch(() => undefined)
        .then((lane) => {
          this.escalationLaneSettled = lane === 'ed_discharge' ? 'ed_discharge' : 'none';
          return lane;
        });
    }
    return this.escalationLanePromise;
  }

  /**
   * R2 P1-5: the call's lane as the session already knows it (realtime and the
   * web client set it from the protocol they resolved), so a tool can decide
   * without an awaited read.
   */
  private knownVoiceLane?: 'ed_discharge' | 'other';
  setVoiceLane(protocol: string | null | undefined): void {
    this.knownVoiceLane = protocol === 'ed_discharge' ? 'ed_discharge' : 'other';
  }

  /** The patient's caseContext as the session gave it (setPatientContext), for the as-needed reply. */
  private patientCaseContext?: string;

  /**
   * R2 P2-22: a medicine's own text as the call knows it, the same text the
   * adherence writer reads: its line from the medication rows (the WHERE TO GO
   * inputs carry the context's medication lines) and its discharge lines in
   * caseContext. Empty when the call does not know it.
   */
  private edMedicineTextsFor(medicationName: string): string[] {
    if (!medicationName.trim()) return [];
    const rowLines = (this.edWhereToGo?.medicines ?? [])
      .map((line) => ownSegmentOf(line, medicationName))
      .filter((segment): segment is string => Boolean(segment));
    if (rowLines.length === 0) return [];
    return [...rowLines, ...caseContextLinesFor(this.patientCaseContext, medicationName)];
  }

  /** ED lane, decided synchronously: the session's protocol, else a lookup that has already settled; undefined = not known yet. */
  private edLaneKnownNow(): boolean | undefined {
    if (this.knownVoiceLane) return this.knownVoiceLane === 'ed_discharge';
    if (this.escalationLaneSettled) return this.escalationLaneSettled === 'ed_discharge';
    return undefined;
  }

  /**
   * ED transitions (FEATURE_ED_TRANSITIONS, dark): is THIS conversation on the
   * transitions lane? Resolved at most once per router and reused, so a call
   * that records the follow-up status several times pays one lookup.
   *
   * `isEdTransitionsConversation` reads the flag BEFORE any protocol/template
   * lookup, so with the flag off an HF or WCM study call gains no database
   * round-trip at all. Never throws; a failure reads as off-lane.
   */
  private edTransitionsLanePromise?: Promise<boolean>;
  /** Last SETTLED value of the lane lookup; see `edTransitionsLaneIfKnown`. */
  private edTransitionsLaneSettled?: boolean;
  private isOnEdTransitionsLane(): Promise<boolean> {
    if (!this.edTransitionsLanePromise) {
      this.edTransitionsLanePromise = isEdTransitionsConversation(this.patientId).then((onLane) => {
        this.edTransitionsLaneSettled = onLane;
        return onLane;
      });
    }
    return this.edTransitionsLanePromise;
  }

  /**
   * The lane answer ONLY if it is already known — never a lookup, never an
   * await. Used on the escalation/paging path (G8), where nothing new may be
   * awaited before a clinician page goes out (fix queue item 2). Not yet
   * resolved → false → the page body is the unchanged `buildClinicianSMSBody`.
   */
  private edTransitionsLaneIfKnown(): boolean {
    return this.edTransitionsLaneSettled === true;
  }

  private toolsCalled: Set<string> = new Set();
  /** 4.3: one patient-stated fluid-goal capture per call. */
  private fluidGoalCaptured = false;
  private readonly asyncToolPersistence: boolean;
  private readonly weightAutoEscalate: boolean;
  private readonly detailedEscalationResults: boolean;
  private readonly useDevPatientClock: boolean;
  /** Prior weight frozen at assessment phase start for this call. */
  private cachedWeightSnapshot: WeightSnapshot | null = null;

  /**
   * Block 1.4 (CTP #3): when the callback number was confirmed on THIS call.
   * Heather appended "is this the right number for them?" to every escalation
   * result — three times on one Aug 21 test call. Nadine: "She keeps asking my
   * phone number." Set on the first escalation that asks; after that, and for
   * any patient whose record already carries phoneVerifiedAt, the question is
   * dropped from the tool results entirely.
   */
  private callbackNumberConfirmedAt: Date | null = null;
  /** Resolved once per router from the patient record (phoneVerifiedAt). */
  private phoneAlreadyVerifiedPromise?: Promise<boolean>;

  private phoneAlreadyVerified(): Promise<boolean> {
    if (!this.phoneAlreadyVerifiedPromise) {
      this.phoneAlreadyVerifiedPromise = this.patientId
        ? patientRepository
            .findById(this.patientId)
            .then((patient) => Boolean(patient?.phoneVerifiedAt))
            .catch(() => false)
        : Promise.resolve(false);
    }
    return this.phoneAlreadyVerifiedPromise;
  }

  /**
   * May the NEXT escalation result ask the patient to confirm their number?
   * Only when it has not been asked on this call and the record is unverified.
   * Calling this marks it asked — it is the single place that decides.
   */
  private async claimCallbackNumberCheck(): Promise<boolean> {
    if (this.callbackNumberConfirmedAt) return false;
    if (await this.phoneAlreadyVerified()) return false;
    this.callbackNumberConfirmedAt = new Date();
    return true;
  }
  private readonly weightConfirmation = new VoiceWeightConfirmationTracker();

  // Identity gate (WCM compliance): track whether the caller cleared name + DOB
  // verification, how many times they failed, and whether the call is locked out.
  // Starts verified when the gate is disabled (VOICE_IDENTITY_GATE_DISABLED=true),
  // so PHI flows immediately and verify_patient_identity is effectively a no-op.
  private identityVerified: boolean = !isIdentityGateEnabled();
  private identityAttempts: number = 0;
  /** Set once attempts are exhausted; lets the forced end_conversation bypass wrap-up guardrails. */
  private identityLockout: boolean = false;
  /**
   * Third-party gate (CC-7): set when a non-patient caller was granted access
   * via record_third_party_permission. The session is then verified-as-proxy —
   * PHI may flow, and the grant is audited in consent_audit_log.
   */
  private thirdPartyProxy: { relationship: string } | null = null;

  /**
   * Exempt this session from the identity gate.
   *
   * Used for sessions where the gate cannot apply: a Clinical Studio review
   * call, whose "patient" is a synthetic scenario row with the SCENARIO TITLE
   * as its name and no DOB, so verifyIdentity can never match and two attempts
   * force-end the call. Removing the gate PROMPT alone is not enough — this
   * flag also feeds stage advancement (see getStageAdvancementContext), so a
   * session left unverified stays stuck in greeting.
   *
   * Deliberately one-way: it can clear the gate, never re-arm it, so this can
   * never be used to withdraw verification a caller genuinely completed.
   */
  markIdentityExempt(reason: string): void {
    if (this.identityVerified) return;
    this.identityVerified = true;
    logger.info('Identity gate exempted for this session', {
      sessionId: this.sessionId,
      patientId: this.patientId,
      reason,
    });
  }

  /** Read-only view of the identity gate, used by the realtime layer and tests. */
  getIdentityState(): {
    verified: boolean;
    attempts: number;
    lockout: boolean;
    proxyRelationship?: string;
  } {
    return {
      verified: this.identityVerified,
      attempts: this.identityAttempts,
      lockout: this.identityLockout,
      ...(this.thirdPartyProxy ? { proxyRelationship: this.thirdPartyProxy.relationship } : {}),
    };
  }

  /**
   * Resolve the patient's name + DOB on record for the identity gate. Prefers the
   * already-enriched context cache; falls back to a direct patient fetch because
   * verification happens in greeting, before async enrichment may have landed.
   */
  private async resolveIdentityRecord(): Promise<{
    firstName?: string;
    lastName?: string;
    dob?: string;
  }> {
    const cached = this.cachedPatientContext;
    if (cached && (cached.firstName || cached.lastName)) {
      return {
        firstName: cached.firstName,
        lastName: cached.lastName,
        dob: cached.dateOfBirth,
      };
    }

    if (!this.patientId) return {};

    try {
      const patient = await patientRepository.findById(this.patientId);
      if (!patient) return {};
      let dob: string | undefined;
      if (patient.caseContext) {
        try {
          const parsed = JSON.parse(patient.caseContext) as Record<string, unknown>;
          dob = extractDateOfBirthFromCaseContext(parsed);
        } catch {
          // caseContext isn't valid JSON — treat as no DOB on file (name-only).
        }
      }
      return {
        firstName: patient.firstName ?? undefined,
        lastName: patient.lastName ?? undefined,
        dob,
      };
    } catch (error) {
      logger.error('Failed to load patient record for identity verification', error, {
        sessionId: this.sessionId,
        patientId: this.patientId,
      });
      return {};
    }
  }

  constructor(
    sessionId: string,
    patientContext: any,
    systemPromptOverride?: string,
    options: LLMStreamRouterOptions = {}
  ) {
    super();
    this.sessionId = sessionId;
    this.patientId = patientContext?.patientId;
    this.asyncToolPersistence = options.asyncToolPersistence === true;
    this.weightAutoEscalate = options.weightAutoEscalate !== false;
    this.detailedEscalationResults = options.detailedEscalationResults === true;
    this.useDevPatientClock = options.useDevPatientClock === true;

    if (systemPromptOverride) {
      this.systemPrompt = systemPromptOverride;
    } else {
      // Build system prompt with patient context
      const basePrompt =
        typeof patientContext === 'string'
          ? patientContext
          : patientContext?.caseContext ||
            'Support the patient with heart failure care management.';

      const diseasePhase =
        typeof patientContext === 'object' ? patientContext?.diseasePhase : undefined;
      this.systemPrompt = buildSystemPromptWithEscalations(basePrompt, diseasePhase);
    }

    // Add system prompt to history
    this.conversationHistory.push({
      role: 'system',
      content: this.systemPrompt,
      timestamp: new Date(),
    });

    logger.info('LLM Stream Router initialized', {
      sessionId,
      patientId: this.patientId,
      systemPromptLength: this.systemPrompt.length,
      asyncToolPersistence: this.asyncToolPersistence,
      weightAutoEscalate: this.weightAutoEscalate,
      detailedEscalationResults: this.detailedEscalationResults,
      useDevPatientClock: this.useDevPatientClock,
    });
  }

  setTranscriptId(id: string) {
    this.transcriptId = id;
  }

  setCachedWeightSnapshot(snapshot: WeightSnapshot | null) {
    this.cachedWeightSnapshot = snapshot;
  }

  getCachedWeightSnapshot(): WeightSnapshot | null {
    return this.cachedWeightSnapshot;
  }

  /** Refresh medications on the in-memory context cache at assessment phase entry. */
  mergeCachedMedications(medications: string[]): void {
    if (!this.cachedPatientContext) {
      this.cachedPatientContext = {
        medications,
        condition: 'heart failure',
        history: 'No detailed history provided.',
      };
      return;
    }
    this.cachedPatientContext.medications = medications;
  }

  setPromptPhase(phase: string) {
    const enteringWrapUp = phase === 'wrap_up' && this.promptPhase !== 'wrap_up';
    this.promptPhase = phase;
    if (enteringWrapUp) {
      this.wrapUpAssistantTurns = 0;
    }
  }

  /**
   * ED at-home phone calls (Oct 15, 2026): the call's assess_ed_symptom tool
   * carries the chest fields, so the handler runs the chest check. Realtime
   * sets it from the tool list it registers, the one source of truth.
   */
  /** HF_ED_PORTS A5: this HF call settles the 9-1-1 line like an ED at-home call. */
  setHfEmergencyLimits(enabled: boolean): void {
    this.hfEmergencyLimits = enabled;
  }

  setTriageDecisionLive(enabled: boolean): void {
    this.triageDecisionLive = enabled;
  }

  setTriageInEdRule(enabled: boolean): void {
    this.triageInEdRule = enabled;
  }

  setNoiseGuard(enabled: boolean): void {
    this.noiseGuard = enabled;
  }

  /** How many fragment answers the noise guard refused on this call (the call-end summary). */
  getFragmentsRefused(): number {
    return this.fragmentsRefused;
  }

  /** Heather's last spoken line on this call, or null. */
  private lastAssistantText(): string | null {
    for (let i = this.conversationHistory.length - 1; i >= 0; i--) {
      const turn = this.conversationHistory[i];
      if (turn.role === 'assistant' && typeof turn.content === 'string' && turn.content.trim()) return turn.content;
    }
    return null;
  }

  setEdChestCheck(enabled: boolean): void {
    this.edChestCheck = enabled;
  }

  /**
   * R2 P2-13: the call registered the ED check-in form of
   * record_contact_preferences (texts only), so only `texts` is passed on,
   * as the SMS path does; extra arguments can never move the schedule.
   * Realtime sets it from the tool list it registers.
   */
  setContactPreferencesTextsOnly(enabled: boolean): void {
    this.contactPreferencesTextsOnly = enabled;
  }

  /**
   * R2 P2-27: the log_teach_back_result schema this call registered (realtime
   * and the web client read it off their tool lists). false = the call carries
   * the v1 schema (FEATURE_ED_TEACHBACK_V2 runs it, or a wound call), so the
   * teach-back results are v1 too. Never set (every HF call, harnesses) =
   * today's switch-only rule.
   */
  private teachBackV3Schema?: boolean;
  setTeachBackV3Schema(onCall: boolean): void {
    this.teachBackV3Schema = onCall;
  }

  /** ED_TEACHBACK_ONE_PASS on and the call's schema is v3 (or not known). Switch off = today. */
  private teachBackV3OnCall(): boolean {
    return isEdTeachbackOnePassEnabled() && this.teachBackV3Schema !== false;
  }

  /** One-way, like markIdentityExempt: an in-ED session never turns back into an at-home call. */
  markInEdSession(): void {
    this.inEdSession = true;
  }

  /**
   * FEATURE_SYMPTOM_CHECK (dark): the call's symptom check hooks, set by
   * realtime.ts / web-client.ts only when the call's symptom check runs (its
   * tools are offered only then). Unset = check_symptom answers `unavailable`
   * and every other tool is today's.
   */
  private symptomCheckHooks?: SymptomCheckRouterHooks;
  private symptomCheckEndRefusals = 0;
  setSymptomCheck(hooks: SymptomCheckRouterHooks | undefined): void {
    this.symptomCheckHooks = hooks;
  }
  private get symptomCheckTool() {
    return this.symptomCheckHooks?.tool;
  }
  private get symptomCheckAssess() {
    return this.symptomCheckHooks?.assess;
  }
  private get symptomCheckTriage() {
    return this.symptomCheckHooks?.triage;
  }

  /**
   * In-call texting (2026-11-22): set by the phone bridge once it has found the
   * phone on the line; unset = send_text_message answers not_available (the
   * tool is only registered on calls where it is set).
   */
  private inCallText?: { handle(argumentsJson: string): Promise<unknown> };
  setInCallText(handler: { handle(argumentsJson: string): Promise<unknown> } | undefined): void {
    this.inCallText = handler;
  }

  /**
   * ED_WHERE_TO_GO (WS-B): this call's where-to-go inputs, set once by realtime
   * from the ED context it already built. The alert paths read them
   * synchronously, so nothing is looked up on the way to a page.
   */
  private edWhereToGo?: EdWhereToGoInputs;
  setEdWhereToGo(inputs: EdWhereToGoInputs | undefined): void {
    this.edWhereToGo = inputs;
  }
  getEdWhereToGo(): EdWhereToGoInputs | undefined {
    return this.edWhereToGo;
  }

  /** The conversation the where-to-go resolver reads (ED calls that set inputs; empty rows = today's lines at home). */
  private whereToGoConversation(): WhereToGoConversation {
    return {
      conditionIds: this.edWhereToGo?.conditionIds ?? [],
      paperWarnings: this.edWhereToGo?.paperWarnings ?? [],
      ...(this.edWhereToGo?.officeContact ? { officeContact: this.edWhereToGo.officeContact } : {}),
      ...(this.edWhereToGo?.doctorContact ? { doctorContact: this.edWhereToGo.doctorContact } : {}),
      ...(this.edWhereToGo?.medicines ? { medicines: this.edWhereToGo.medicines } : {}),
      ...(this.edWhereToGo?.planRow ? { planRow: this.edWhereToGo.planRow } : {}),
      ...(this.edWhereToGo?.followUpWhen ? { followUpWhen: this.edWhereToGo.followUpWhen } : {}),
      // R3 final F-07: a live chest report on a call that runs the chest check
      // (or the symptom check) goes through it; otherwise a chest sign is 911.
      ...(this.edChestCheck || this.symptomCheckHooks ? { chestCheck: true } : {}),
      officeHours: this.edWhereToGo?.officeHours ?? null,
      setting: this.inEdSession ? 'in_ed' : 'at_home',
      language: 'en',
      channel: 'voice',
    };
  }

  /** Toggle voice developer mode (gates the dev_inspect tool). */
  setDevMode(active: boolean) {
    this.devModeActive = active;
  }

  private getLastAssistantSpokenText(): string {
    const chunks: string[] = [];
    if (this.currentTurn?.role === 'assistant' && this.currentTurn.content.trim()) {
      chunks.push(this.currentTurn.content.trim());
    }
    for (let index = this.conversationHistory.length - 1; index >= 0; index -= 1) {
      const turn = this.conversationHistory[index];
      if (turn.role === 'assistant' && turn.content.trim()) {
        chunks.push(turn.content.trim());
        break;
      }
    }
    return chunks.join(' ').trim();
  }

  private hasAssistantSpokenFarewellInWrapUp(): boolean {
    for (let index = this.conversationHistory.length - 1; index >= 0; index -= 1) {
      const turn = this.conversationHistory[index];
      if (turn.role === 'assistant' && assistantSpokenFarewell(turn.content)) {
        return true;
      }
    }
    return false;
  }

  private isWrapUpCompleteForPatientGoodbye(): boolean {
    return (
      this.promptPhase === 'wrap_up' &&
      this.careTeamSummarySent &&
      (this.hasAssistantSpokenFarewellInWrapUp() || this.wrapUpAssistantTurns >= 1)
    );
  }

  private isGuidedClosingPhase(): boolean {
    return this.promptPhase === 'wrap_up' || this.promptPhase === 'coaching';
  }

  private isEndReadyForPatientGoodbye(): boolean {
    if (!this.patientSaidClosingUtterance) {
      return false;
    }

    if (this.emergencyEscalationDetected) {
      return this.hasAssistantSpokenFarewellRecently();
    }

    return this.isWrapUpCompleteForPatientGoodbye();
  }

  /**
   * ED at-home calls (and HF calls with the ED ports, HF_ED_PORTS A5): read the
   * patient's reply to the 9-1-1 line. Already called, or declined twice,
   * settles the instruction; realtime then swaps the repeat step for the
   * settled block (emits once). Other HF calls, the in-ED session and
   * ED_EMERGENCY_LIMITS=false keep today's behaviour.
   */
  private noteEmergencyReply(transcript: string): void {
    if (!this.emergencyEscalationDetected || this.emergencyLimit.settled || this.inEdSession) return;
    if ((this.edLaneKnownNow() !== true && !this.hfEmergencyLimits) || !isEdEmergencyLimitsEnabled()) return;
    const next = nextEmergencyLimitState(this.emergencyLimit, transcript);
    if (next === this.emergencyLimit) return;
    this.emergencyLimit = next;
    if (!next.settled) return;
    logger.info('9-1-1 instruction settled; the repeat step ends', {
      callflowEvent: 'voice.emergency_instruction.settled',
      sessionId: this.sessionId,
      patientId: this.patientId,
      reason: next.settled,
      declines: next.declines,
    });
    this.emit('emergency_instruction_settled', { sessionId: this.sessionId, reason: next.settled });
  }

  /** How the 9-1-1 line was settled on this call, or null (still open, or never given). */
  getEmergencyInstructionSettled(): EmergencyReply | null {
    return this.emergencyLimit.settled;
  }

  validateEndConversation(args: { farewell_spoken?: boolean; patient_confirmed_calling_911?: boolean }): {
    allowed: boolean;
    message: string;
  } {
    // Block 17 (2026-08-18): at the 9-1-1 tier Heather NEVER hangs up first.
    // She stays on the line repeating the instruction until the patient
    // confirms they are hanging up to call (or someone with them is calling),
    // or the patient asks to go. The exemption below that lets an emergency
    // skip the agenda gate still applies — but only once one of those is true.
    // "Patient signalled closing" = they said goodbye / that they are going /
    // hanging up (patientSaidClosingUtterance covers both the closing-utterance
    // and the wants-to-end detectors), OR the model reports they confirmed they
    // are calling. Any of those means the PATIENT is ending it, which is the
    // rule; Heather on her own may not.
    if (
      this.emergencyEscalationDetected &&
      // ED at-home: once the 9-1-1 line is settled (already called, or declined
      // twice) the repeat step is over; the ordinary closing rules apply below.
      !this.emergencyLimit.settled &&
      !this.patientSaidClosingUtterance &&
      !this.patientRequestedEnd &&
      args.patient_confirmed_calling_911 !== true
    ) {
      logger.warn('end_conversation rejected at 9-1-1 tier: patient has not confirmed they are calling', {
        sessionId: this.sessionId,
        patientId: this.patientId,
      });
      return {
        allowed: false,
        message: this.inEdSession
          ? 'Do not end the call. This is an emergency and the patient is still in the emergency department: stay on the line and calmly repeat — "Please tell your nurse or doctor right now, or ask the person next to you to get them." Only call end_conversation with patient_confirmed_calling_911: true once they say a nurse or doctor is with them or on the way, or if they ask to go. Never say you have told the staff yourself.'
          : 'Do not end the call. This is a 9-1-1 emergency: stay on the line and calmly repeat — "Are you able to hang up and call nine-one-one now, or is someone with you calling?" Only call end_conversation with patient_confirmed_calling_911: true once they say they are hanging up to call, or if they ask to go. Never say you are calling 9-1-1 yourself.',
      };
    }
    if (this.emergencyEscalationDetected && args.patient_confirmed_calling_911 === true) {
      // The patient's "I'm hanging up to call" IS the closing utterance at this
      // tier; no farewell/summary choreography applies to a 9-1-1 call.
      logger.info('end_conversation accepted at 9-1-1 tier: patient confirmed they are calling', {
        sessionId: this.sessionId,
        patientId: this.patientId,
      });
      return { allowed: true, message: 'Conversation will end — the patient confirmed they are hanging up to call 9-1-1.' };
    }
    // Identity lockout bypass: after the caller exhausts identity-verification
    // attempts, the call MUST end for compliance regardless of phase/wrap-up
    // guardrails. The agent has already been told to speak a brief closing.
    if (this.identityLockout) {
      return {
        allowed: true,
        message: 'Conversation will end — caller identity could not be verified.',
      };
    }

    // FEATURE_SYMPTOM_CHECK (dark): no ending mid-check, unless the patient is
    // the one ending it (then the check's unresolved line, and call end runs C24).
    {
      const refusal = this.symptomCheckHooks?.askingRefusal?.() ?? null;
      if (refusal && !this.patientRequestedEnd && !this.patientSaidClosingUtterance && this.symptomCheckEndRefusals < 2) {
        this.symptomCheckEndRefusals += 1;
        return { allowed: false, message: refusal };
      }
    }

    // Protocol-completion HARD GATE. A yellow/urgent finding must NOT cut the
    // check-in short, and Heather may not wrap up until the required protocol
    // topics are covered (or explicitly marked skipped / not_applicable).
    // Exempt: a true EMERGENCY (red / 911) — that call needs to be able to end —
    // and identity lockout (handled above). Kill switch: PROTOCOL_COMPLETION_GATE=off.
    // Exemptions, in addition to the emergency/identity-lockout cases: the
    // patient asked to go (never hold someone on the line to finish an agenda),
    // and the retry cap (a model that cannot satisfy the checklist must still be
    // able to close the call rather than trap the patient).
    {
      const unresolved = this.protocolGateUnresolvedTopics();
      if (unresolved.length > 0) {
        this.protocolGateRejections += 1;
        return {
          allowed: false,
          message:
            `Do not wrap up yet — the check-in is not finished. Still to cover: ${unresolved.join(', ')}. ` +
            'An urgent (yellow) finding does NOT end the visit — after you have recorded it, go back and finish the remaining topics, then wrap up. ' +
            'Mark each with mark_checklist_topic({ topic, status }) when it is done — use "covered" when you asked it, ' +
            '"skipped" when you deliberately did not get to it (say so in the wrap-up), or "not_applicable" if it truly does not apply.',
        };
      }
    }

    if (!this.isGuidedClosingPhase() && !this.emergencyEscalationDetected && !this.careTeamSummarySent) {
      return {
        allowed: false,
        message:
          'Stay in coaching or wrap-up, or finish the escalation closeout first: speak a short summary, agree on one action, confirm the next call, send_care_team_summary, say goodbye, then call end_conversation.',
      };
    }

    if (this.isEndReadyForPatientGoodbye()) {
      return {
        allowed: true,
        message: this.escalationDetected
          ? 'Conversation will end — patient said goodbye after the escalation closeout was complete.'
          : 'Conversation will end — patient said goodbye after wrap-up was complete.',
      };
    }

    if (!this.emergencyEscalationDetected && !this.careTeamSummarySent) {
      return {
        allowed: false,
        message:
          'Call send_care_team_summary only after you have spoken the summary and agreed on a concrete action. Then say a warm goodbye before end_conversation.',
      };
    }

    if (!this.patientSaidClosingUtterance && !this.patientConfirmedNothingElse) {
      return {
        allowed: false,
        message:
          'Do not end yet. Wait for the patient to respond to your farewell. If they ask a question or continue the conversation, answer them. Call end_conversation once they say goodbye or confirm there is nothing else (for example "no, I\'m good" or "thanks, you too"). Do not speak again just to fill a pause: if the line stays quiet after your goodbye, the call closes on its own.',
      };
    }

    if (args.farewell_spoken !== true) {
      return {
        allowed: false,
        message:
          'Say a brief warm goodbye out loud first, then call end_conversation with farewell_spoken: true.',
      };
    }

    const lastAssistantText = this.getLastAssistantSpokenText();
    if (isWrapUpPrefaceWithoutFarewell(lastAssistantText)) {
      return {
        allowed: false,
        message:
          'Do not end yet. Finish the summary and action plan, call send_care_team_summary, then say a warm goodbye (for example, "take care") before end_conversation.',
      };
    }

    if (!assistantSpokenFarewell(lastAssistantText)) {
      return {
        allowed: false,
        message:
          'Your last spoken message must include a warm goodbye (for example, "take care" or "talk soon") before end_conversation.',
      };
    }

    return {
      allowed: true,
      message: this.escalationDetected
        ? 'Conversation will end after your escalation closeout goodbye finishes playing.'
        : 'Conversation will end after your goodbye finishes playing.',
    };
  }

  hasCareTeamSummaryBeenSent(): boolean {
    return this.careTeamSummarySent;
  }

  hasAssistantSpokenFarewellRecently(): boolean {
    return assistantSpokenFarewell(this.getLastAssistantSpokenText());
  }

  /**
   * Once Heather has already delivered a clear farewell, an unambiguous patient
   * goodbye should close the transport directly. Waiting for another model turn
   * here led to repeated goodbyes and calls that stayed connected.
   */
  shouldEndAfterPatientGoodbye(): boolean {
    if (this.patientSaidClosingUtterance && this.hasAssistantSpokenFarewellRecently()) {
      return true;
    }
    // "Thanks, you too" / "Okay, thank you" in answer to Heather's goodbye,
    // once the summary is sent and the checklist is done. Held to a closing
    // goodbye (no question in it), because "take care" can also turn up mid-call
    // ("take care of that ankle... any chest pain?" "No.").
    return (
      this.patientConfirmedNothingElse &&
      !this.emergencyEscalationDetected &&
      this.careTeamSummarySent &&
      this.protocolGateUnresolvedTopics().length === 0 &&
      this.isClosingFarewell(this.getLastAssistantSpokenText())
    );
  }

  /**
   * Heather already said her summary and goodbye, and the patient has said
   * nothing since. Realtime closes the call when this stays true through a
   * short silence ("if the line is quiet, wait and then end"). Never at the
   * 9-1-1 tier, where Heather may not hang up first.
   */
  canCloseOnFarewellSilence(): boolean {
    if (this.emergencyEscalationDetected || !this.careTeamSummarySent) return false;
    if (this.protocolGateUnresolvedTopics().length > 0) return false;
    if (this.currentTurn?.role === 'assistant' && this.currentTurn.content.trim()) {
      return this.isClosingFarewell(this.currentTurn.content);
    }
    for (let index = this.conversationHistory.length - 1; index >= 0; index -= 1) {
      const turn = this.conversationHistory[index];
      if (turn.role === 'system' || !turn.content.trim()) continue;
      return turn.role === 'assistant' && this.isClosingFarewell(turn.content);
    }
    return false;
  }

  private isClosingFarewell(text: string): boolean {
    return (
      !text.includes('?') &&
      !isWrapUpPrefaceWithoutFarewell(text) &&
      assistantSpokenFarewell(text)
    );
  }

  /**
   * Required topics still open under the protocol-completion gate, or [] when
   * the gate does not apply (kill switch, emergency, patient asked to go, or
   * the rejection cap was reached). Read-only: does not count a rejection.
   */
  private protocolGateUnresolvedTopics(): CallTopic[] {
    if (
      (process.env.PROTOCOL_COMPLETION_GATE ?? 'on').trim().toLowerCase() === 'off' ||
      this.emergencyEscalationDetected ||
      this.patientRequestedEnd ||
      this.protocolGateRejections >= MAX_PROTOCOL_GATE_REJECTIONS
    ) {
      return [];
    }
    return unresolvedRequiredTopics(this.topicStatuses, this.patientStable);
  }

  /**
   * Trim the conversation history to MAX_REALTIME_HISTORY_TURNS while always
   * preserving the leading system prompt entry. GPT-Realtime-2 has a 128K
   * window so this is just recency hygiene, not a hard requirement.
   */
  private trimHistoryIfNeeded() {
    const systemTurns = this.conversationHistory.filter((t) => t.role === 'system');
    const dialogTurns = this.conversationHistory.filter((t) => t.role !== 'system');

    if (dialogTurns.length <= MAX_REALTIME_HISTORY_TURNS) {
      return;
    }

    const overflow = dialogTurns.length - MAX_REALTIME_HISTORY_TURNS;
    const keptDialog = dialogTurns.slice(overflow);
    this.conversationHistory = [...systemTurns, ...keptDialog];

    logger.debug('Trimmed realtime conversation history', {
      sessionId: this.sessionId,
      droppedTurns: overflow,
      maxTurns: MAX_REALTIME_HISTORY_TURNS,
      remainingDialogTurns: keptDialog.length,
    });
  }

  setPatientContext(patientContext: {
    patientId: string;
    language?: string;
    caseContext?: string;
    firstName?: string;
    lastName?: string;
  }, fullContext?: PatientContext) {
    this.patientId = patientContext.patientId;
    this.patientCaseContext = patientContext.caseContext;
    if (fullContext) {
      this.cachedPatientContext = fullContext;
    }

    logger.info('Updated LLM router patient context', {
      sessionId: this.sessionId,
      patientId: this.patientId,
      language: patientContext.language,
      hasCaseContext: !!patientContext.caseContext,
      hasFullContext: !!fullContext,
    });
  }

  /**
   * Start new user turn
   */
  startUserTurn(transcript: string, options?: { excludeFromTeachBack?: boolean }) {
    logger.info('Starting user turn', {
      sessionId: this.sessionId,
      transcript: transcript.substring(0, 100),
    });

    const turn: ConversationTurn = {
      role: 'user',
      content: transcript,
      timestamp: new Date(),
      ...(options?.excludeFromTeachBack ? { excludeFromTeachBack: true } : {}),
    };

    this.conversationHistory.push(turn);
    this.trimHistoryIfNeeded();
    this.currentTurn = undefined; // Reset current turn for assistant response
    // 4.3: a stated fluid LIMIT ("they told me two liters a day") gets recorded
    // as patient-reported so the next call is not back to "not on file".
    // Background, once per call, never on the turn's critical path.
    if (!this.fluidGoalCaptured && this.patientId) {
      const fluidGoal = detectPatientStatedFluidGoal(transcript);
      if (fluidGoal) {
        this.fluidGoalCaptured = true;
        void recordPatientReportedFluidGoal(this.patientId, fluidGoal).catch((error) => {
          logger.warn('Failed to record patient-reported fluid goal (non-blocking)', {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    const wantsToEnd = patientWantsToEndCall(transcript);
    if (wantsToEnd) {
      this.patientRequestedEnd = true;
    }
    // An explicit request to get off the phone counts as a closing signal for the
    // downstream wrap-up guards too. Otherwise clearing the protocol gate alone
    // is not enough — the later guards still reject and the patient stays stuck.
    this.patientSaidClosingUtterance = isPatientClosingUtterance(transcript) || wantsToEnd;
    this.patientConfirmedNothingElse = isPatientNothingElseReply(transcript);
    this.noteEmergencyReply(transcript);

    this.emit('user_turn_started', {
      sessionId: this.sessionId,
      transcript,
      timestamp: Date.now(),
    });
  }

  /**
   * Drop an assistant turn that was still being built and never finished: its
   * reply was cancelled before any of it was heard (stalled-reply watchdog), so
   * the retry's text must not be appended to it.
   */
  discardUnfinishedAssistantTurn() {
    if (this.currentTurn?.role === 'assistant') {
      this.currentTurn = undefined;
    }
  }

  /**
   * Handle LLM token delta (from OpenAI Realtime API)
   */
  onTokenDelta(delta: string, timestamp: number) {
    if (!this.currentTurn) {
      // First token - start new assistant turn
      this.currentTurn = {
        role: 'assistant',
        content: delta,
        timestamp: new Date(),
      };

      this.emit('first_token', {
        sessionId: this.sessionId,
        token: delta,
        timestamp,
      });
    } else {
      // Append to current turn
      this.currentTurn.content += delta;
    }

    this.emit('token_delta', {
      sessionId: this.sessionId,
      delta,
      timestamp,
    });
  }

  /**
   * Handle LLM response completion
   */
  onResponseComplete(fullText: string) {
    const analysis = this.analyzeAssistantTurn(fullText);

    if (this.currentTurn) {
      this.currentTurn.content = fullText;
      this.currentTurn.analysis = analysis;
      this.conversationHistory.push(this.currentTurn);
    } else {
      // No current turn - create one
      const turn: ConversationTurn = {
        role: 'assistant',
        content: fullText,
        timestamp: new Date(),
        analysis,
      };
      this.conversationHistory.push(turn);
    }
    this.trimHistoryIfNeeded();

    if (this.promptPhase === 'wrap_up') {
      this.wrapUpAssistantTurns += 1;
    }

    logger.info('LLM response complete', {
      sessionId: this.sessionId,
      responseLength: fullText.length,
      responsePreview: fullText.substring(0, 100),
      miSignals: analysis,
    });

    if (analysis.guardrailFlagged) {
      this.emit('guardrail_flagged', {
        sessionId: this.sessionId,
        analysis,
        timestamp: Date.now(),
      });
    }

    this.emit('response_complete', {
      sessionId: this.sessionId,
      fullText,
      timestamp: Date.now(),
    });

    this.currentTurn = undefined;
  }

  /**
   * ED pilot: which study diagnosis to stamp on a teach-back row.
   *
   * Stamped on the row so the study export can score comprehension per
   * diagnosis without re-joining to the patient's current value (which could
   * change after the fact). Cached per call; a lookup failure degrades to null
   * rather than losing the result — the item key alone still scores.
   */
  private async resolveEdDiagnosisForTeachBack(): Promise<string | undefined> {
    if (this.edDiagnosisForTeachBack !== undefined) {
      return this.edDiagnosisForTeachBack ?? undefined;
    }
    if (!this.patientId) return undefined;
    try {
      const patient = await patientRepository.findById(this.patientId);
      this.edDiagnosisForTeachBack = patient?.edDiagnosis ?? null;
      // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): with a current papers-first plan the
      // call stands under the plan's family (null for a generic plan), not the
      // enrollment pick, for the row stamp and the approved-content folder.
      if (patient && isFeatureEnabled('FEATURE_ED_CALL_PLAN')) {
        const planKey = await callPlanDiagnosisKeyFor(patient).catch(() => undefined);
        if (planKey !== undefined) this.edDiagnosisForTeachBack = planKey;
      }
      // Same row, no extra round trip: the approved-content language gate needs
      // the patient's language, and reading it here keeps the education tool
      // off a second lookup on the hot path.
      this.edPatientLanguage = patient?.language ?? null;
    } catch (error) {
      logger.warn('Failed to resolve ED diagnosis for teach-back result', {
        patientId: this.patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.edDiagnosisForTeachBack = null;
      this.edPatientLanguage = null;
    }
    return this.edDiagnosisForTeachBack ?? undefined;
  }

  /**
   * The comprehension episode key for this call, resolved once and reused.
   * Never a patient-wide fallback: a mis-scoped attempt row would silently
   * skip an assessment in a LATER episode, which is worse than no row at all.
   */
  /**
   * FEATURE_ED_KNOWLEDGE_BANK: this patient's knowledge-bank inputs, resolved
   * once per session. Flag first, so an off flag costs nothing; null for a
   * non-ED patient or one whose org enables no conditions.
   */
  private async resolveEdKnowledgeContext(): Promise<EdKnowledgePatientContext | undefined> {
    if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK') || !this.patientId) return undefined;
    if (this.edKnowledgeContext !== undefined) return this.edKnowledgeContext ?? undefined;
    // Non-ED (HF) patients: one row read, then cached as "no bank", instead of
    // the full ED context build (~5 reads) on their first knowledge tool call.
    const patient = await patientRepository.findById(this.patientId).catch(() => undefined);
    if (!patient || !isEdPatientRecord(patient)) {
      this.edKnowledgeContext = null;
      return undefined;
    }
    const result = await buildEdDischargeContextForPatient(this.patientId);
    this.edKnowledgeContext = result.edKnowledge ?? null;
    return this.edKnowledgeContext ?? undefined;
  }

  /**
   * Program decision W3-5: ED calls hand the router the paper facts their ED
   * context already holds (no read at lookup time); undefined = not the ED lane.
   */
  setEdMedicineLookup(value: { paperFacts: DischargePaperFacts | null } | undefined): void {
    this.edMedicineLookup = value;
  }

  private async edToolMeta(callId: string): Promise<EdToolCallMeta> {
    return {
      patientId: this.patientId ?? null,
      channel: 'voice',
      sessionId: this.sessionId,
      transcriptId: this.transcriptId ?? null,
      turnRef: callId,
      episodeKey: await this.resolveComprehensionEpisodeKey().catch(() => null),
      inEdSession: this.inEdSession,
      chestCheck: this.edChestCheck,
      ...(this.edWhereToGo ? { whereToGo: this.whereToGoConversation() } : {}),
      // FEATURE_SYMPTOM_CHECK (dark): only when the call's symptom check runs.
      ...(this.symptomCheckAssess ? { symptomCheck: this.symptomCheckAssess } : {}),
      ...(this.triageDecisionLive ? { triageDecision: true } : {}),
      ...(this.triageInEdRule ? { triageInEdRule: true } : {}),
    };
  }

  private async resolveComprehensionEpisodeKey(): Promise<string | null> {
    if (this.comprehensionEpisodeKey !== undefined) return this.comprehensionEpisodeKey;
    if (!this.patientId) {
      this.comprehensionEpisodeKey = null;
      return null;
    }
    this.comprehensionEpisodeKey = await resolveEpisodeKey(this.patientId);
    return this.comprehensionEpisodeKey;
  }

  /**
   * FEATURE_DISCHARGE_PHOTOS (plan 3.8 step 5): get_discharge_photo_facts and
   * request_discharge_photo on a phone call. No patient = not_available;
   * identity not verified = an error the model reads; otherwise the shared
   * handlers (they read the language from the patient row). After a texted /
   * texted_pending / requested result the router emits
   * `discharge_photo_requested` so the live watcher polls faster. Never throws
   * and finishes within VOICE_TOOL_BUDGET_MS.
   */
  private async handleDischargePhotoTool(functionName: string, argumentsJson: string): Promise<unknown> {
    const isFacts = functionName === GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME;
    const notAvailable = {
      status: 'error' as const,
      error: 'not_available' as const,
      message: isFacts
        ? 'Their papers are not available right now. Give your usual answer.'
        : 'Photos of papers are not available for this patient. Give your usual answer.',
    };
    if (!this.patientId) return notAvailable;
    if (!this.identityVerified) {
      return {
        status: 'error' as const,
        error: 'identity_not_verified' as const,
        message: 'Confirm who you are speaking with before using their papers.',
      };
    }
    const patientId = this.patientId;
    // The handler stops its own outbound work by this time (6 s from now).
    const deadlineAt = Date.now() + VOICE_TOOL_BUDGET_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = (async () => {
        const handlers = await import('../lib/discharge-photos/tool-handlers');
        if (isFacts) {
          return handlers.handleGetDischargePhotoFacts({ patientId, channel: 'voice', args: argumentsJson });
        }
        return handlers.handleRequestDischargePhoto({
          patientId,
          channel: 'voice',
          args: argumentsJson,
          sessionId: this.sessionId ?? null,
          transcriptId: this.transcriptId ?? null,
          deadlineAt,
        });
      })();
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), VOICE_TOOL_BUDGET_MS);
        timer.unref?.();
      });
      const result = await Promise.race([work, timeout]);
      if (result === 'timeout') {
        logger.warn('Discharge photo tool timed out', {
          callflowEvent: 'discharge_photos.voice_tool_timeout',
          sessionId: this.sessionId,
          functionName,
        });
        return notAvailable;
      }
      const status = result && typeof result === 'object' ? (result as { status?: unknown }).status : undefined;
      if (!isFacts && (status === 'texted' || status === 'texted_pending' || status === 'requested')) {
        this.emit('discharge_photo_requested', { sessionId: this.sessionId });
      }
      return result;
    } catch (error) {
      logger.warn('Discharge photo tool failed', {
        callflowEvent: 'discharge_photos.voice_tool_error',
        sessionId: this.sessionId,
        functionName,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return notAvailable;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Handle function call from OpenAI
   */
  async onFunctionCall(
    callId: string,
    functionName: string,
    argumentsJson: string,
    context?: { reportedTranscript?: string }
  ) {
    // A time-travel test call stamps its escalations on the simulated clock
    // (including background tool persistence started from here).
    if (this.useDevPatientClock) {
      return runWithDevPatientClock(() =>
        this.handleFunctionCall(callId, functionName, argumentsJson, context)
      );
    }
    return this.handleFunctionCall(callId, functionName, argumentsJson, context);
  }

  private async handleFunctionCall(
    callId: string,
    functionName: string,
    argumentsJson: string,
    context?: { reportedTranscript?: string }
  ) {
    // FEATURE_DISCHARGE_PHOTOS: these two tools' arguments can carry the
    // patient's question about their own papers, so they are never logged.
    // Every other tool logs exactly as before.
    const isDischargePhotoTool = DISCHARGE_PHOTO_TOOL_NAMES.has(functionName);
    // R2 P1-11: a tool whose arguments carry the patient's words logs only the
    // argument names (tool-argument-log.ts); every other tool as before.
    logger.info(
      'Function call received',
      isDischargePhotoTool
        ? { sessionId: this.sessionId, callId, functionName }
        : {
            sessionId: this.sessionId,
            callId,
            functionName,
            ...toolArgumentsForLog(functionName, argumentsJson),
          }
    );

    try {
      const functionCallStart = Date.now();
      const args = JSON.parse(argumentsJson);
      let result: any;

      // Live task checklist (FEATURE_CALL_TASK_CHECKLIST): a tool started. The
      // tracker in lib/call-tasks listens; with the flag off nothing does, and
      // an event with no listener is a no-op. Never awaited, never throws here.
      this.emit('function_call_started', {
        sessionId: this.sessionId,
        callId,
        functionName,
        arguments: args,
        patientId: this.patientId ?? null,
        transcriptId: this.transcriptId ?? null,
        timestamp: functionCallStart,
      });

      // Voice noise guard (layer 3): a fragment ("the", "um", a stray number) is
      // never recorded as the patient's answer; Heather asks again instead.
      const fragmentRefused =
        this.noiseGuard &&
        FRAGMENT_GUARDED_TOOLS.has(functionName) &&
        typeof args?.patientWords === 'string' &&
        (isFragmentAnswer(args.patientWords, { askedForNumber: askedForNumber(this.lastAssistantText()) }) ||
          isThinkingSound(args.patientWords) ||
          isSoundLabel(args.patientWords));
      if (fragmentRefused) {
        this.fragmentsRefused += 1;
        logger.info('Noise guard: a fragment was not recorded as the patient\'s answer', {
          callflowEvent: 'voice.noise_guard.fragment_refused',
          sessionId: this.sessionId,
          functionName,
          words: String(args.patientWords).length,
        });
      }

      // Route to appropriate handler
      switch (fragmentRefused ? '__noise_guard_fragment__' : functionName) {
        case '__noise_guard_fragment__':
          // Dec 1, 2026: "hmm" / "let me think" = still thinking, not noise.
          // Dec 7, 2026: a sound written down by name ("coughing") is not a symptom.
          result = isThinkingSound(String(args?.patientWords ?? ''))
            ? { ...THINKING_PAUSE }
            : isSoundLabel(String(args?.patientWords ?? ''))
              ? { ...SOUND_REFUSAL }
              : { ...FRAGMENT_REFUSAL };
          break;

        case 'log_daily_weight':
        case 'log_weight': {
          const parsedWeight =
            typeof args.weightLbs === 'number'
              ? args.weightLbs
              : typeof args.weightLbs === 'string'
                ? parseFloat(args.weightLbs)
                : NaN;
          const latchWeight = Number.isFinite(parsedWeight) ? parsedWeight : null;

          // The patient re-stating the same weight after a large-change prompt IS the
          // confirmation. Latch it so a model that forgot to echo confirmedByPatient/
          // confirmationId doesn't re-loop the "please confirm" ask. When latching we
          // skip validateRetry (which would otherwise re-prompt) and force confirmation.
          const autoConfirm = this.weightConfirmation.shouldAutoConfirm(latchWeight);

          if (!autoConfirm) {
            const confirmation = this.weightConfirmation.validateRetry(args, latchWeight);

            if (confirmation.claimed && !confirmation.accepted) {
              result = {
                needsConfirmation: true,
                confirmationReason: 'invalid_confirmation_id',
                confirmationId: confirmation.confirmationId,
                retryToolCall: {
                  confirmedByPatient: true,
                  confirmationId: confirmation.confirmationId,
                },
                message:
                  'The confirmation could not be verified. Ask the patient to repeat or confirm the weight, then retry log_daily_weight with confirmedByPatient=true and the exact confirmationId returned here.',
                speakToPatient:
                  'Ask the patient to repeat or confirm their weight. Do not move on or alert the care team yet.',
              };
              break;
            }
          }

          const effectiveArgs = autoConfirm
            ? JSON.stringify({ ...args, confirmedByPatient: true })
            : argumentsJson;

          result = this.asyncToolPersistence
            ? await executeVoiceWeightLog(this.patientId || '', effectiveArgs, {
                cachedPrevious: this.cachedWeightSnapshot,
                transcriptId: this.transcriptId,
                autoEscalate: this.weightAutoEscalate,
                reportedTranscript: context?.reportedTranscript,
                useDevPatientClock: this.useDevPatientClock,
                destinationLabel: await this.getEscalationDestinationLabel(),
              })
            : await processWeightLogToolCall(this.patientId || '', effectiveArgs, {
                cachedPrevious: this.cachedWeightSnapshot,
                transcriptId: this.transcriptId,
                autoEscalate: this.weightAutoEscalate,
                reportedTranscript: context?.reportedTranscript,
                useDevPatientClock: this.useDevPatientClock,
              });

          if (result && typeof result === 'object' && result.needsConfirmation === true) {
            const confirmationId = this.weightConfirmation.issue(
              latchWeight ?? undefined,
              typeof result.confirmationReason === 'string' ? result.confirmationReason : undefined
            );
            result = {
              ...result,
              confirmationId,
              retryToolCall: {
                confirmedByPatient: true,
                confirmationId,
              },
            };
          } else if (result && typeof result === 'object' && !('error' in result)) {
            this.weightConfirmation.clear();
          }
          // Single-writer weight escalation (2026-08-20): the weight tool
          // already created the alert; mirror the create_escalation flags so
          // acknowledgement dedupe and follow-up pacing behave identically.
          if (
            result &&
            typeof result === 'object' &&
            !('error' in result) &&
            ['created', 'duplicate_existing'].includes(
              String((result as { escalationStatus?: unknown }).escalationStatus)
            )
          ) {
            this.escalationDetected = true;
            this.escalationFollowUpCount = 0;
            this.maxEscalationFollowUps = 3;
          }
          break;
        }

        case 'log_medication_adherence': {
          // ED pilot (WS-C, 6.3.3; R2 P1-5): only a declined dose on a call the
          // session already knows is ED runs the as-needed check. Decided
          // synchronously (no awaited lookup), so an HF ack and HF alert never
          // wait on a patient read; an unknown lane keeps today's alert.
          const adherenceEdLane =
            isEdTeachbackOnePassEnabled() && args?.taken === false && this.edLaneKnownNow() === true;
          result = this.asyncToolPersistence
            ? startVoiceAsyncMedicationAdherence(
                this.patientId || '',
                argumentsJson,
                this.transcriptId,
                adherenceEdLane
                  ? { edLane: true, medicineTexts: this.edMedicineTextsFor(typeof args?.medicationName === 'string' ? args.medicationName : '') }
                  : {}
              )
            : await processMedicationAdherenceToolCall(
                this.patientId || '',
                argumentsJson,
                this.transcriptId,
                ...(adherenceEdLane ? [{ edLane: true }] : [])
              );
          break;
        }

        // 2.3 (2026-08-20): a non-escalating symptom is recorded as a
        // clinical-concern observation — Heather never tells the patient she
        // "can't record" it or to relay it to the team themselves.
        case 'log_symptom_report':
          result = startVoiceAsyncSymptomReport(this.patientId || '', argumentsJson, {
            transcriptId: this.transcriptId,
            destinationLabel: await (async () => {
              // Spoken in "I've recorded it for X" — commitment form (Block 1.2).
              const label = await this.getEscalationDestinationLabel();
              return label.commitmentEn?.trim() || label.en;
            })(),
            // Block 1.3: a symptom is recorded only if the patient said it on
            // THIS call. Same turns the emergency live-evidence gate uses.
            livePatientTurns: this.buildLivePatientTurns(context),
          });
          break;

        // ED comprehension (FEATURE_ED_COMPREHENSION): the patient's answer
        // BEFORE any teaching on this item. Registered only on this lane, so on
        // an HF or WCM study call the model never has the tool and this case is
        // unreachable. Always async, like its sibling below.
        case 'record_baseline_understanding': {
          const baselineDiagnosis = await this.resolveEdDiagnosisForTeachBack();
          result = startVoiceAsyncBaselineUnderstanding(this.patientId || '', argumentsJson, {
            transcriptId: this.transcriptId,
            episodeKey: (await this.resolveComprehensionEpisodeKey()) ?? undefined,
            diagnosis: baselineDiagnosis,
            language: this.edPatientLanguage ?? undefined,
            // ED_TEACHBACK_ONE_PASS (WS-C): the result never asks to say it back again
            // (R2 P2-27: only when the call carries the v3 schema).
            ...(this.teachBackV3OnCall() ? { teachBackV3: true } : {}),
          });
          break;
        }

        // ED pilot. Registered only on ED calls (see voice-phase-config), so on
        // an HF call this case is unreachable — the model never has the tool.
        // Always async: comprehension bookkeeping must not sit on a voice turn.
        //
        // P0-5: the quote is checked against the patient's own turns since this
        // item was asked (in memory, before the async write). A refusal is
        // returned at most once per item per call.
        case 'log_teach_back_result': {
          const teachBackItemKey = typeof args?.itemKey === 'string' ? args.itemKey.trim() : '';
          // ED_TEACHBACK_ONE_PASS (WS-C): ED items (not wound care) are one pass:
          // the quote window starts at the topic's question, and the result never
          // asks Heather to ask again. Switch off, a wound item, or a call that
          // carries the v1 schema (R2 P2-27) = today.
          const teachBackV3 = this.teachBackV3OnCall() && !isWoundTeachBackItemKey(teachBackItemKey);
          const teachBackPatientTurns = [
            ...this.buildTeachBackPatientTurns(teachBackItemKey, context, {
              fromTopicQuestion: teachBackV3,
            }),
            // Study mode: the study answer for this topic counts as their words (last, so it is never cut).
            ...(teachBackV3 ? this.studyAnswersForItem(teachBackItemKey) : []),
          ];
          // Also resolves the patient's language (same lookup), which picks the
          // item's mustCover list for the coverage check.
          const teachBackDiagnosis = await this.resolveEdDiagnosisForTeachBack();
          result = startVoiceAsyncTeachBackResult(this.patientId || '', argumentsJson, {
            transcriptId: this.transcriptId,
            diagnosis: teachBackDiagnosis,
            restatement: {
              patientTurns: teachBackPatientTurns,
              alreadyRefused: this.teachBackRestatementRefused.has(teachBackItemKey),
              language: this.edPatientLanguage ?? null,
              priorLogsForItem: this.teachBackLogs.filter((entry) => entry.itemKey === teachBackItemKey).length,
            },
            ...(teachBackV3
              ? {
                  teachBackV3: {
                    stage: this.inEdSession ? ('post' as const) : ('recheck' as const),
                    episodeKey: await this.resolveComprehensionEpisodeKey().catch(() => null),
                  },
                }
              : {}),
          });
          this.noteTeachBackResult(teachBackItemKey, result, !!context?.reportedTranscript?.trim());
          break;
        }

        // The study assessment (WS-C, ED_STUDY_ASSESSMENT): registered only on the
        // in-ED session of a WCM ED study participant while the switch is on
        // (voice-phase-config), so on every other call this case is unreachable.
        // Always async: the writer acknowledges at once and saves in the background.
        case 'record_study_assessment_item':
          result = startRecordStudyAssessmentItem({
            patientId: this.patientId || '',
            transcriptId: this.transcriptId ?? null,
            sessionId: this.sessionId,
            args: argumentsJson,
          });
          // The pre-teaching open answers are the teach-back answers (R3 P1-2):
          // kept in memory so the quote check finds them when each topic is logged.
          this.noteStudyPreAnswer(args, result);
          break;

        // Wound care ED protocol (FEATURE_WOUND_CARE_PROTOCOL). Both tools are
        // advertised only on a wound care call (voice-phase-config), so on any
        // other call these cases are unreachable. The decision is the tree's
        // (decideWoundCheck); the runner is the only place it pages or
        // schedules. Synchronous on purpose: Heather speaks the returned `say`.
        case 'record_wound_check': {
          const woundArgs = (args ?? {}) as Record<string, unknown>;
          result = await handleRecordWoundCheck(woundArgs, {
            patientId: this.patientId ?? null,
            transcriptId: this.transcriptId,
          });
          for (const topic of woundCheckTopicsCovered(result, woundArgs)) {
            const updated = applyMarkChecklistTopic(this.topicStatuses, this.patientStable, { topic, status: 'covered' });
            this.topicStatuses = updated.topicStatuses;
            this.patientStable = updated.patientStable;
          }
          break;
        }

        case 'record_wound_supplies_status':
          result = await handleWoundSuppliesStatus((args ?? {}) as Record<string, unknown>, {
            patientId: this.patientId ?? null,
          });
          break;

        case 'triage_escalation': {
          // Live-evidence gate: the patient's turns on THIS call, so an
          // emergency row can never be justified with memory text alone.
          const livePatientTurns = this.buildLivePatientTurns(context);
          // Block 1.2 (CTP #3): the tool result SPEAKS this label in a
          // follow-up commitment, so it gets the commitment form ("Kay,
          // Jeanette, and your care team"), not the destination form.
          const [triageLabel, triageLane] = await Promise.all([
            this.getEscalationDestinationLabel(),
            this.getEscalationLane(),
          ]);
          const triageLabelEn = triageLabel.commitmentEn?.trim() || triageLabel.en;
          // Block 1.4: at most one callback-number check per call.
          const triageNumberCheck = await this.claimCallbackNumberCheck();
          result = await processTriageEscalationToolCall({
            patientId: this.patientId || '',
            transcriptId: this.transcriptId,
            functionArgs: argumentsJson,
            // Block 15: name the real destination in the spoken acknowledgement.
            destinationLabel: triageLabelEn,
            includeNumberCheck: triageNumberCheck,
            ...(triageLane ? { lane: triageLane, ...(this.edWhereToGo ? { whereToGo: this.whereToGoConversation() } : {}) } : {}),
            // FEATURE_SYMPTOM_CHECK (dark): only when the call's symptom check runs.
            ...(this.symptomCheckTriage ? { symptomCheck: this.symptomCheckTriage } : {}),
            createEscalation: async (escalationArgs) =>
              processEscalationToolCall(
                this.patientId || '',
                this.transcriptId,
                escalationArgs,
                `Realtime triage escalation: ${escalationArgs.reason}`,
                {
                  returnDetailed: true,
                  raisedBy: 'triage_tool',
                  livePatientTurns,
                  destinationLabel: triageLabelEn,
                  ...(triageLane ? { lane: triageLane, ...(this.edWhereToGo ? { whereToGo: this.whereToGoConversation() } : {}) } : {}),
                }
              ),
          });
          if (
            result &&
            typeof result === 'object' &&
            !('error' in result) &&
            ['created', 'duplicate_existing', 'emergency_guidance_required'].includes(
              String((result as { status?: unknown }).status)
            )
          ) {
            this.escalationDetected = true;
            // The triage tool decides severity itself; 'emergency_guidance_required'
            // is its emergency signal, and the created alert carries the level.
            if (
              String((result as { status?: unknown }).status) === 'emergency_guidance_required' ||
              String((result as { level?: unknown }).level) === 'emergency'
            ) {
              this.emergencyEscalationDetected = true;
            }
            this.escalationFollowUpCount = 0;
            this.maxEscalationFollowUps = 3;
            result = withEmergencyTransferGuidance(result, undefined);
          }
          break;
        }

        case 'create_escalation': {
          // Commitment form (Block 1.2) — this label is spoken in a follow-up promise.
          const [escalationLabel, escalationLane] = await Promise.all([
            this.getEscalationDestinationLabel(),
            this.getEscalationLane(),
          ]);
          const escalationLabelEn = escalationLabel.commitmentEn?.trim() || escalationLabel.en;
          // Block 1.4: at most one callback-number check per call.
          const escalationNumberCheck = await this.claimCallbackNumberCheck();
          const triageGuard = this.triageEscalationGuard(this.buildLivePatientTurns(context));
          // Nov 27, 2026 (Hal Jordan run 4): after a YELLOW decision on this call,
          // Heather's own emergency alert carries the decision's level.
          let escalationArgumentsJson = argumentsJson;
          const afterDecision =
            this.triageDecisionLive && !this.inEdSession
              ? {
                  floorSign: typeof args?.floorSign === 'string' && args.floorSign.trim() ? args.floorSign : null,
                  lastDecisionTier: this.triageLastDecisionTier,
                  lastDecisionAt: this.triageLastAlertDecisionAt,
                  last911DecisionAt: this.triageLast911DecisionAt,
                  recentPatientTurns: this.buildLivePatientTurns(context),
                }
              : null;
          const cappedLevel = afterDecision ? capEmergencyToDecision({ ...afterDecision, level: String(args?.level ?? '') }) : null;
          // Nov 27, 2026 (Royi's Day 2 call): the YELLOW decision already told
          // the patient where to go; the alert's own reply must not add
          // "call nine-one-one now" on top of it.
          const decisionNamedPlace = afterDecision ? alertFollowsYellowDecision(afterDecision) : false;
          if (cappedLevel) {
            escalationArgumentsJson = JSON.stringify({ ...args, level: cappedLevel });
            logger.info('Emergency alert lowered to the level of the triage decision', {
              callflowEvent: 'triage_decision.emergency_capped',
              sessionId: this.sessionId,
              promptType: String(args?.promptType ?? ''),
              level: cappedLevel,
            });
          }
          // The triage decision said 911 on this call just now: it already checked
          // the sign and the patient's words, so the gate below does not re-read them.
          const vouchedByDecision = decisionVouchesForEmergency({
            level: cappedLevel ?? String(args?.level ?? ''),
            last911DecisionAt: this.triageLast911DecisionAt,
          });
          if (vouchedByDecision) {
            logger.info('Emergency alert follows a 911 triage decision; live-evidence gate not re-run', {
              callflowEvent: 'triage_decision.emergency_alert_vouched',
              sessionId: this.sessionId,
            });
          }
          try {
            result = this.detailedEscalationResults
              ? await processEscalationToolCall(
                  this.patientId || '',
                  this.transcriptId,
                  escalationArgumentsJson,
                  'Realtime assistant escalation',
                  // Live-evidence gate: emergency-level rows require a patient
                  // utterance on THIS call carrying the finding.
                  {
                    returnDetailed: true,
                    raisedBy: 'heather_tool',
                    ...(decisionNamedPlace ? { decisionNamedPlace: true } : {}),
                    ...(vouchedByDecision ? {} : { livePatientTurns: this.buildLivePatientTurns(context) }),
                    destinationLabel: escalationLabelEn,
                    includeNumberCheck: escalationNumberCheck,
                    ...(escalationLane
                      ? { lane: escalationLane, ...(this.edWhereToGo ? { whereToGo: this.whereToGoConversation() } : {}) }
                      : {}),
                    // G8: only if the lane is ALREADY known — never awaited
                    // here, so the page is never delayed by a lane lookup.
                    edTransitionsLane: this.edTransitionsLaneIfKnown(),
                    // FEATURE_SYMPTOM_CHECK (dark): only when the call's symptom check runs.
                    // Otherwise, with the triage decision live (or the in-ED rule
                    // on), a symptom alert goes through the decision first.
                    ...(this.symptomCheckHooks?.guard
                      ? { symptomCheckGuard: this.symptomCheckHooks.guard }
                      : triageGuard
                        ? { symptomCheckGuard: triageGuard }
                        : {}),
                  }
                )
              : await processEscalationToolCall(
                  this.patientId || '',
                  this.transcriptId,
                  escalationArgumentsJson,
                  'Realtime assistant escalation',
                  { raisedBy: 'heather_tool' }
                );
          } catch (escalationError) {
            // Never return a bare { error }: the model reads it as "I cannot
            // confirm the alert" and stalls. Give it one honest sentence.
            logger.error('create_escalation failed — returning honest guidance', escalationError, {
              callflowEvent: 'voice.escalation.tool_error',
              sessionId: this.sessionId,
              patientId: this.patientId,
            });
            result = {
              status: 'error',
              recorded: false,
              speakToPatient: `Say: "I wasn't able to send that to ${escalationLabelEn} just now, so please call them yourself today about this — and if it gets worse, call nine-one-one." Do not say the team has been notified.`,
            };
            break;
          }
          if (typeof result === 'string') {
            try {
              result = JSON.parse(result);
            } catch {
              result = {
                status: 'created_or_duplicate',
                escalationId: result,
              };
            }
          }
          if (
            result &&
            typeof result === 'object' &&
            !('error' in result) &&
            String((result as { status?: unknown }).status) !== 'needs_live_evidence' &&
            // FEATURE_SYMPTOM_CHECK (dark): the server guard created no row.
            String((result as { status?: unknown }).status) !== 'needs_symptom_check'
          ) {
            this.escalationDetected = true;
            if (
              // The alert is real only for these statuses; the level may come
              // from the tool args (assistant_tools) or the detailed result.
              ['created', 'duplicate_existing', 'created_or_duplicate'].includes(
                String((result as { status?: unknown }).status)
              ) &&
              (String(cappedLevel ?? args?.level) === 'emergency' ||
                String((result as { level?: unknown }).level) === 'emergency')
            ) {
              this.emergencyEscalationDetected = true;
            }
            this.escalationFollowUpCount = 0;
            this.maxEscalationFollowUps = 3;
            result = withEmergencyTransferGuidance(result, cappedLevel ?? args?.level);
          }
          break;
        }

        case 'send_care_team_summary': {
          // The protocol-completion gate, checked where the wrap-up starts. The
          // summary comes right before the goodbye, so a refusal only at
          // end_conversation lands after Heather has already said goodbye.
          // Oct 15 (session 1cb7d67e): urgent alert, then summary and "take
          // care" with meds and appointments never asked; end_conversation was
          // refused after the patient said "Thank you." Shares the rejection
          // cap with end_conversation, and a refused summary still goes out at
          // session end (background agent), so nothing is lost on a hang-up.
          const unresolved = this.protocolGateUnresolvedTopics();
          if (unresolved.length > 0) {
            this.protocolGateRejections += 1;
            logger.warn('send_care_team_summary held by the protocol-completion gate', {
              sessionId: this.sessionId,
              patientId: this.patientId,
              unresolved,
              rejections: this.protocolGateRejections,
            });
            result = {
              status: 'error',
              error: 'care_team_summary_not_ready',
              message:
                `Not sent, and do not say goodbye: the check-in is not finished. Still to cover: ${unresolved.join(', ')}. ` +
                'An urgent (yellow) finding does NOT end the visit. After you have recorded it, go back and ask the remaining topics, then send the summary and wrap up. ' +
                'Mark each with mark_checklist_topic({ topic, status }) when it is done: "covered" when you asked it, ' +
                '"skipped" when you deliberately did not get to it (say so in the wrap-up), or "not_applicable" if it truly does not apply.',
            };
            break;
          }
          result = await processCareTeamSummaryToolCall(this.patientId || '', argumentsJson);
          this.careTeamSummarySent = true;
          break;
        }

        case 'create_scheduled_appointment':
          result = await processSchedulingToolCall(
            this.patientId || '',
            undefined,
            argumentsJson,
            ''
          );
          break;

        case 'resolve_escalation':
          // Records a patient-reported resolution only. The escalation stays open
          // in the care team's queue until a care manager confirms it.
          result = await processResolveEscalationToolCall(
            this.patientId || '',
            this.transcriptId,
            argumentsJson
          );
          break;

        case 'record_followup_appointment_status':
          // Block 20: follow-up status in the patient's words → appointment_status_history.
          // Appointment loop: needs_booking / barrier also raises one care-team
          // booking task (dedup'd in the tool) when FEATURE_APPOINTMENT_LOOP is on.
          // ED transitions (dark): on the transitions lane the same answer also
          // opens or closes the patient's follow-up requirement. The LANE, not
          // "an ED call" — a WCM study ED call must create nothing.
          // ED lane (Sept 28, 2026): the needs_booking result must not promise
          // that the care team books it. Same lane rule as the call's prompt;
          // HF passes exactly the options it passed before.
          result = await processAppointmentStatusToolCall(this.patientId || '', argumentsJson, {
            transcriptId: this.transcriptId,
            raiseCareTeamTask:
              isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') ||
              isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP'),
            channel: 'call',
            edTransitionsLane: await this.isOnEdTransitionsLane(),
            edEpisodeTracking: isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING') && Boolean(await this.resolveEdKnowledgeContext()),
            ...((await isEdDischargeVoiceLanePatient(this.patientId)) ? { lane: 'ed_discharge' as const } : {}),
          });
          break;

        case COVERAGE_STATUS_TOOL_NAME:
          // ED transitions (dark behind FEATURE_ED_TRANSITIONS): coverage in the
          // patient's own words → coverage_observations, plus a missing-payer
          // fill or exactly one [Coverage] care-team item on a mismatch. Never
          // stores a member or policy number (the validator refuses one).
          result = this.asyncToolPersistence
            ? await executeVoiceCoverageStatus(this.patientId || '', argumentsJson, {
                transcriptId: this.transcriptId,
              })
            : await handleCoverageStatus({
                patientId: this.patientId || '',
                transcriptId: this.transcriptId,
                channel: 'web',
                args: argumentsJson,
              });
          break;

        case 'record_appointment_availability':
          // Coordinator booking (FEATURE_COORDINATOR_BOOKING): capture the
          // patient's availability into a coordinator_appointment_request; the
          // post-call sweep dials the coordinator to book it.
          result = await processAppointmentAvailabilityToolCall(this.patientId || '', argumentsJson);
          break;

        case SEND_TEXT_MESSAGE_TOOL_NAME:
          // In-call texting (2026-11-22): text the phone on the line now. The
          // session checks identity, the text and the patient's own text
          // settings; never throws.
          result = this.inCallText
            ? await this.inCallText.handle(argumentsJson)
            : {
                ok: false,
                status: 'not_sent',
                reason: 'not_available',
                message: IN_CALL_TEXT_REFUSAL_GUIDANCE.not_available,
              };
          break;

        case 'record_contact_preferences':
          // Block 12: Call 0 setup-call write-back → contact prefs + schedule.
          result = await processContactPreferencesToolCall(
            this.patientId || '',
            this.contactPreferencesTextsOnly ? textsOnlyContactPreferenceArgs(argumentsJson) : argumentsJson
          );
          break;

        case DISCHARGE_PLAN_STATUS_TOOL_NAME:
          // Close the loop (FEATURE_CARE_LOOPS, dark): only advertised to
          // care-loops lane patients; returns the done / need / in-progress block.
          result = await handleGetDischargePlanStatus({
            patientId: this.patientId || '',
            language: this.edPatientLanguage ?? undefined,
          });
          break;

        case RECORD_LOOP_UPDATE_TOOL_NAME:
          // Close the loop (FEATURE_CARE_LOOPS, dark): the patient's own report as
          // patient_report evidence on the matching open loop. Never throws.
          result = await handleRecordLoopUpdate({
            patientId: this.patientId || '',
            args: argumentsJson,
            channel: this.asyncToolPersistence ? 'voice' : 'web',
          });
          break;

        case GET_DISCHARGE_PHOTO_FACTS_TOOL_NAME:
        case REQUEST_DISCHARGE_PHOTO_TOOL_NAME:
          // FEATURE_DISCHARGE_PHOTOS (dark): only advertised to discharge-photo
          // voice-lane calls. Identity-checked here (every tool is advertised
          // before verification); never throws; bounded by the voice tool budget.
          result = await this.handleDischargePhotoTool(functionName, argumentsJson);
          break;

        case 'set_next_call_time':
          // Wrap-up: move ONLY the next scheduled call to the time the patient
          // named for that day. Scoped to one touchpoint; standing preferences
          // are untouched.
          // Dec 1, 2026 (tester feedback): on the guarded test orgs, a time
          // without morning or evening is asked about once, and a time outside
          // the calling window is explained with the day (next-call-time-tool.ts).
          result = await processNextCallTimeToolCall(
            this.patientId || '',
            argumentsJson,
            {},
            this.noiseGuard
              ? { confirm: true, amPmAlreadyAsked: this.nextCallAmPmAsked, recentPatientTurns: this.buildLivePatientTurns(context) }
              : {}
          );
          if ((result as { status?: string } | null)?.status === 'needs_am_pm') this.nextCallAmPmAsked = true;
          break;

        case 'confirm_escalation_outcome':
          // Verification callback (FEATURE_VERIFICATION_CALLBACK): records what
          // happened at the arranged destination and closes (or excepts) the
          // loop through the escalation-verification chokepoint. The tool is
          // only advertised with the flag on; the handler ignores calls with no
          // open loop for this patient.
          result = await processConfirmEscalationOutcomeToolCall(this.patientId || '', argumentsJson, {
            transcriptId: this.transcriptId,
          });
          break;

        case 'schedule_patient_message':
          // Persists an `sms` protocol touchpoint, so the agreed text shows on the
          // Clinician Dashboard calendar and is sent by the same protocol-executor
          // that runs scheduled calls.
          result = await processScheduledMessageToolCall(this.patientId || '', argumentsJson, {
            // Mirrors the /scheduled-calls endpoint: in study posture a patient
            // must stay on their approved protocol, so no ad-hoc one is created.
            allowAdHocProtocolCreation: !isPilotMode(),
          });
          break;

        case 'update_appointment':
          // CC-14: patient-reported change to an existing appointment. Writes a
          // pending-review row only — a care manager applies it via the existing
          // approve/reject flow. Nothing auto-commits.
          result = await processUpdateAppointmentToolCall(
            this.patientId || '',
            this.transcriptId,
            argumentsJson
          );
          break;

        case 'end_conversation': {
          const endValidation = this.validateEndConversation(args);
          if (!endValidation.allowed) {
            logger.warn('end_conversation rejected by server guardrails', {
              sessionId: this.sessionId,
              patientId: this.patientId,
              promptPhase: this.promptPhase,
              careTeamSummarySent: this.careTeamSummarySent,
              wrapUpAssistantTurns: this.wrapUpAssistantTurns,
              farewellSpoken: args.farewell_spoken === true,
              reason: endValidation.message,
            });
            result = {
              status: 'error',
              error: 'end_conversation_not_ready',
              message: endValidation.message,
            };
            break;
          }

          this.emit('conversation_ended', {
            sessionId: this.sessionId,
            reason: args.reason || 'natural_end',
            farewellSpoken: true,
            timestamp: Date.now(),
          });
          result = {
            status: 'success',
            endScheduled: true,
            message: endValidation.message,
          };
          break;
        }
        case 'verify_patient_identity': {
          // Already verified (gate disabled, an exempt call, or a check that
          // already passed): nothing to check. Matching again could only fail
          // and lock the caller out, which force-ended calls that were never
          // gated in the first place.
          if (this.identityVerified) {
            result = {
              status: 'success',
              verified: true,
              message:
                'Identity is already confirmed for this call. Do not ask for their name or date of birth; continue the call.',
            };
            break;
          }
          const record = await this.resolveIdentityRecord();
          const verdict = verifyIdentity({
            spokenName: typeof args.spokenName === 'string' ? args.spokenName : '',
            spokenDob: typeof args.spokenDob === 'string' ? args.spokenDob : '',
            patientFirstName: record.firstName,
            patientLastName: record.lastName,
            patientDob: record.dob,
          });

          if (verdict.verified) {
            this.identityVerified = true;
            logger.info('Patient identity verified', {
              sessionId: this.sessionId,
              patientId: this.patientId,
              nameOnly: verdict.nameOnly,
              attempts: this.identityAttempts,
            });
            this.emit('identity_verified', {
              sessionId: this.sessionId,
              nameOnly: verdict.nameOnly,
              timestamp: Date.now(),
            });
            result = {
              status: 'success',
              verified: true,
              message:
                'Identity confirmed. You may now use their name and discuss their care.',
            };
            break;
          }

          this.identityAttempts += 1;
          const attemptsRemaining = Math.max(0, 2 - this.identityAttempts);
          logger.warn('Patient identity verification failed', {
            sessionId: this.sessionId,
            patientId: this.patientId,
            reason: verdict.reason,
            attempts: this.identityAttempts,
            attemptsRemaining,
          });

          if (attemptsRemaining === 0) {
            this.identityLockout = true;
            this.emit('identity_failed', {
              sessionId: this.sessionId,
              attempts: this.identityAttempts,
              timestamp: Date.now(),
            });
            result = {
              status: 'success',
              verified: false,
              attemptsRemaining: 0,
              mustEnd: true,
              message:
                "Identity could not be verified. Tell the caller you're unable to confirm their identity and they should call their clinic directly, then call end_conversation.",
            };
            break;
          }

          result = {
            status: 'success',
            verified: false,
            attemptsRemaining,
            message:
              "That didn't match our records. Ask them to repeat their full name and date of birth, then try verify_patient_identity once more. Do not share any health information yet.",
          };
          break;
        }
        case 'record_third_party_permission': {
          // Caregiver gate (CC-7): the caller is not the patient. A clear verbal
          // "yes" to the permission question verifies the session as a proxy;
          // anything else keeps the existing PHI withholding in force.
          const relationship =
            typeof args.relationship === 'string' && args.relationship.trim()
              ? args.relationship.trim().slice(0, 120)
              : 'unspecified';
          const granted = args.permissionGranted === true;

          if (granted) {
            this.identityVerified = true;
            this.thirdPartyProxy = { relationship };
            if (this.patientId) {
              // Durable audit trail: this row is the record that the call was
              // handled with a third party under verbal permission.
              await consentRepository.logConsentEvent({
                patientId: this.patientId,
                event: 'third_party_consent',
                channel: 'voice',
                reason: `relationship=${relationship}; verbal permission granted on call`,
                transcriptId: this.transcriptId ?? null,
              });
            }
            logger.info('Third-party permission granted — session verified as proxy', {
              sessionId: this.sessionId,
              patientId: this.patientId,
              relationship,
            });
            this.emit('identity_verified', {
              sessionId: this.sessionId,
              proxy: true,
              relationship,
              timestamp: Date.now(),
            });
            result = {
              status: 'success',
              permissionGranted: true,
              message:
                'Permission confirmed and recorded. You may discuss the patient’s care with this caller. Address the caller by their relationship, not as the patient.',
            };
            break;
          }

          logger.info('Third-party permission denied or unclear — PHI stays withheld', {
            sessionId: this.sessionId,
            patientId: this.patientId,
            relationship,
          });
          result = {
            status: 'success',
            permissionGranted: false,
            message:
              "No permission — do not discuss or confirm any medical details. Tell the caller you can have the care team follow up, or call back when the patient is available, then wrap up politely and call end_conversation.",
          };
          break;
        }
        case 'query_patient_education': {
          // FEATURE_ED_KNOWLEDGE_BANK: an ED patient's question is answered only
          // from their discharge instructions → Brock's bank → the medication
          // reference, red flags first; anything else is a logged content gap.
          // Null = not applicable, so the approved-content path below is unchanged.
          const edKnowledge = await this.resolveEdKnowledgeContext();
          if (edKnowledge) {
            const kbResult = await handleEdEducationQuestion(String(args.query ?? ''), edKnowledge, await this.edToolMeta(callId));
            if (kbResult) {
              result = kbResult;
              break;
            }
          }
          // Block 19: on an ED call, a WHAT-TO-EXPECT question may be answered
          // from the approved-content folder for the ENROLLED condition only,
          // prefixed "your care team's standard guidance says…". Personalized
          // questions (the can-I-eat-my-normal-dinner canary) and anything else
          // keep the defer/escalate path — the tool tells the model to defer
          // rather than falling through to the general HF library, which is not
          // the ED patient's care team's guidance.
          const edDiagnosis = await this.resolveEdDiagnosisForTeachBack();
          if (edDiagnosis) {
            const approved = answerFromApprovedContent({
              edDiagnosis,
              question: String(args.query ?? ''),
              // Both gates are additive and fail closed: an asset written in
              // another language, or one that contradicts this patient's own
              // discharge instructions, defers to the care team instead of
              // being read out.
              patientLanguage: this.edPatientLanguage ?? undefined,
              // HF profiles carry a discharge-instruction blob; an ED patient's
              // own instructions are structured elsewhere and are not loaded on
              // this path, so this is undefined for them and the conflict check
              // is simply a no-op rather than a false negative dressed up as a
              // pass. Wiring the ED structured text in is tracked in
              // docs/IMPLEMENTATION_READINESS.md.
              dischargeInstructions: this.cachedPatientContext?.hfDischargeInstructions ?? undefined,
            });
            if (approved.kind === 'approved') {
              logger.info('Answered from approved content', {
                callflowEvent: 'education.approved_content.served',
                sessionId: this.sessionId,
                condition: approved.condition,
                version: approved.version,
              });
              result = { source: 'approved_content', condition: approved.condition, answer: approved.text };
            } else {
              logger.info('Approved content deferred', {
                callflowEvent: 'education.approved_content.deferred',
                sessionId: this.sessionId,
                reason: approved.reason,
              });
              result = {
                source: 'approved_content',
                answer: null,
                defer: true,
                instruction:
                  approved.reason === 'personalized'
                    ? 'This is a personal decision about their own care (food, activity, doses, medicines) — do not answer it. Say their care team is the right place for that, offer to note it for the care team, and if it sounds urgent follow the escalation rules.'
                    : approved.reason === 'unsupported_language'
                      ? 'There is no approved guidance in this patient\'s language. Do NOT translate the English guidance yourself and do not improvise. Tell them you want to get this right and will have their care team follow up in their language, and note it for the care team.'
                      : approved.reason === 'conflicts_with_discharge'
                        ? 'The standard guidance does not match this patient\'s own discharge instructions. Do NOT pick one. Say their own discharge instructions are what applies to them, that you want their care team to confirm the difference, and note it for the care team.'
                        : 'No approved standard guidance answers this. Do not improvise: point them to their discharge instructions or their care team, and note it for the care team.',
              };
            }
            break;
          }
          result = retrievePatientEducation(
            buildPublicChatKnowledgeQuery(args.query, this.cachedPatientContext),
            buildPatientRagContext(this.cachedPatientContext)
          );
          break;
        }

        case RECORD_TOPIC_SCORE_TOOL_NAME: {
          result = await handleRecordTopicScore(args as Record<string, unknown>, {
            patientId: this.patientId ?? null,
            transcriptId: this.transcriptId ?? null,
            episodeKey: await this.resolveComprehensionEpisodeKey().catch(() => null),
            callId,
            language: 'en',
            diagnosis: (await this.resolveEdDiagnosisForTeachBack()) ?? null,
          }).catch((error: unknown) => {
            logger.error('record_topic_score failed', error, { sessionId: this.sessionId });
            return { recorded: false as const, reason: 'not stored — keep going' };
          });
          break;
        }

        case CHECK_SYMPTOM_TOOL_NAME: {
          result = this.symptomCheckTool
            ? await this.symptomCheckTool(args)
            : {
                status: 'unavailable',
                instruction:
                  'The symptom check is unavailable right now. Follow your escalation rules as written: for chest pain, trouble breathing or a racing heartbeat, call create_escalation at level emergency with their words and give the emergency instruction.',
              };
          break;
        }

        case ASSESS_ED_SYMPTOM_TOOL_NAME: {
          result = await handleAssessEdSymptom(
            args as { patientWords?: unknown; assessmentAnswers?: unknown; trend?: unknown },
            await this.resolveEdKnowledgeContext(),
            await this.edToolMeta(callId)
          );
          // The alert a RED or YELLOW decision asks for passes the triage guard.
          if (this.triageDecisionLive && result && typeof result === 'object' && 'tier' in result) {
            const tier = String((result as { tier?: unknown }).tier);
            if (tier === 'RED' || tier === 'YELLOW') {
              this.triageLastAlertDecisionAt = Date.now();
              this.triageLastDecisionTier = tier;
            }
            if (tier === 'RED') this.triageLast911DecisionAt = Date.now();
          }
          break;
        }

        case 'lookup_medicine': {
          const medName = typeof args.medicationName === 'string' ? args.medicationName.trim() : '';
          if (!medName) {
            result = { found: false, medicine: '', guidance: 'No medicine name was provided to look up.' };
            break;
          }
          // Program decision W3-5: heart failure (no ED lane set) is origin/main's
          // lookup byte for byte, with no patient read. On the ED lane: the
          // tolerant lookup with other names, then the patient's own papers first
          // (from the ED context; they wait for the identity gate).
          const edLookup = this.edMedicineLookup;
          let fromPapers = false;
          if (!edLookup) {
            result = await lookupMedicineForTool(medName);
          } else {
            const medicineResult = await lookupMedicineForTool(medName, { lane: 'ed' });
            result = withPapersFirst(medicineResult, this.identityVerified ? edLookup.paperFacts : null, medName, {
              lane: 'ed',
              setting: this.inEdSession ? 'in_ed' : 'at_home',
            });
            fromPapers = result !== medicineResult;
          }
          // FEATURE_ED_KNOWLEDGE_BANK: Brock's row for this ED patient's condition
          // rides along (null otherwise, so the result is unchanged).
          const edMed = edMedicationAddendum(medName, await this.resolveEdKnowledgeContext());
          if (edMed && result && typeof result === 'object') result = { ...(result as object), ...edMed };
          logger.info('lookup_medicine called', {
            sessionId: this.sessionId,
            medicationName: medName,
            found: (result as { found?: boolean })?.found === true,
            ...(edLookup ? { fromPapers } : {}),
          });
          break;
        }

        case 'get_patient_context': {
          const resolution = await resolvePatientContextField({
            field: args.field,
            patientId: this.patientId,
            cachedContext: this.cachedPatientContext,
            channel: 'voice',
            sessionId: this.sessionId,
            includeRawCaseContextDocument: true,
          });
          result = resolution.result;
          logger.info('get_patient_context called', {
            sessionId: this.sessionId,
            field: args.field,
            hasContext: !!this.cachedPatientContext,
            source: resolution.source,
            cacheUpdated: resolution.cacheUpdated,
          });
          break;
        }

        case DEV_INSPECT_TOOL_NAME: {
          // Two-factor gate: never returns internals unless the flag is on AND
          // the session is in developer mode. A patient can satisfy neither.
          if (!isFeatureEnabled('FEATURE_VOICE_DEV_MODE') || !this.devModeActive) {
            result = { error: 'dev_inspect is unavailable — developer mode is not active.' };
            break;
          }
          if (!this.patientId) {
            result = { error: 'No patient is attached to this session.' };
            break;
          }
          const patientId = this.patientId;
          const VALID_SECTIONS = ['context', 'db', 'agenda', 'escalations', 'memory', 'all'] as const;
          const section: DevInspectSection = (VALID_SECTIONS as readonly string[]).includes(
            String(args.section)
          )
            ? (args.section as DevInspectSection)
            : 'all';
          const want = (s: DevInspectSection) => section === 'all' || section === s;
          const resolveField = (field: PatientContextField) =>
            resolvePatientContextField({
              field,
              patientId,
              cachedContext: this.cachedPatientContext,
              channel: 'voice',
              sessionId: this.sessionId,
              includeRawCaseContextDocument: true,
            })
              .then((r) => ({ value: r.result, source: r.source }))
              .catch((e: unknown) => ({ value: { error: String((e as Error)?.message ?? e) }, source: 'error' }));

          const snapshot: Record<string, unknown> = { patientId, section };

          if (want('context')) {
            const ctx = await resolveField('full_profile');
            snapshot.injectedContext = ctx.value;
            snapshot.injectedContextSource = ctx.source;
          }
          if (want('db')) {
            const [meds, patient] = await Promise.all([
              resolveField('medications'),
              patientRepository.findById(patientId).catch(() => null),
            ]);
            const p = (patient ?? {}) as Record<string, unknown>;
            snapshot.medications = meds.value;
            snapshot.careStage = p.careStage ?? null;
            snapshot.onboardingStatus = p.onboardingStatus ?? null;
          }
          if (want('agenda')) {
            snapshot.agenda = {
              topicStatuses: this.topicStatuses,
              unresolvedRequired: unresolvedRequiredTopics(this.topicStatuses, this.patientStable),
              patientStable: this.patientStable,
              promptPhase: this.promptPhase,
            };
          }
          if (want('escalations')) {
            const escs = await escalationRepository.findByPatientId(patientId).catch(() => []);
            snapshot.escalations = escs.map((e) => {
              const r = e as unknown as Record<string, unknown>;
              return {
                level: r.level,
                promptType: r.promptType,
                status: r.status,
                reason: r.reason,
                createdAt: r.createdAt,
              };
            });
          }
          if (want('memory')) {
            const mem = await resolveField('memories');
            snapshot.memories = mem.value;
          }

          result = snapshot;
          logger.warn('dev_inspect called (developer mode)', {
            callflowEvent: 'voice.dev_mode.inspect',
            sessionId: this.sessionId,
            patientId,
            section,
          });
          break;
        }

        case 'get_patient_memory_topic':
          if (!this.patientId) {
            result = { error: 'Patient ID is required to retrieve patient memory topics' };
            break;
          }

          result = await getPatientMemoryTopicToolResult(
            this.patientId,
            args.topic,
            args.includeHistory !== false,
            { useDevPatientClock: this.useDevPatientClock }
          );
          logger.info('get_patient_memory_topic called', {
            sessionId: this.sessionId,
            patientId: this.patientId,
            topic: args.topic,
          });
          break;

        case 'select_motivational_strategy': {
          const safeCategory = args.category || 'Symptoms';
          const safeStage = args.stage || 'pre_contemplation';
          const exampleLanguageBlock = getStageCategoryBlock(safeStage, safeCategory);
          const recommendedQuestionType = getRecommendedTechniqueForStage(safeStage);
          logger.info('[MI] select_motivational_strategy called', {
            sessionId: this.sessionId,
            patientId: this.patientId,
            category: safeCategory,
            stage: safeStage,
            recommendedQuestionType,
          });
          result = { recommendedQuestionType, exampleLanguageBlock, rationale: 'Strategy chosen based on transtheoretical stage and topic. Use this block as example language to model your next response, not verbatim.' };
          break;
        }

        case 'build_motivational_question': {
          const safeCategory = args.category || 'Symptoms';
          const safeQuestionType = args.questionType || 'open_ended_question';
          const exampleLanguageBlock = getTechniqueCategoryBlock(safeQuestionType, safeCategory);
          logger.info('[MI] build_motivational_question called', {
            sessionId: this.sessionId,
            patientId: this.patientId,
            category: safeCategory,
            questionType: safeQuestionType,
          });
          result = { exampleLanguageBlock, styleNotes: 'Read these examples and then synthesize a new, brief, plain-language response in a similar MI style. Do NOT copy them verbatim.' };
          break;
        }

        case 'mark_checklist_topic': {
          const topic = args.topic as CallTopic;
          const status = args.status as MarkChecklistTopicStatus;
          const validTopics: CallTopic[] = [
            'symptoms',
            'weight',
            'meds',
            'appointments',
            'fluids_salt',
            'education',
          ];
          const validStatuses: MarkChecklistTopicStatus[] = [
            'covered',
            'skipped',
            'not_applicable',
            'patient_stable',
          ];

          if (!validTopics.includes(topic) || !validStatuses.includes(status)) {
            result = { error: 'Invalid topic or status for mark_checklist_topic' };
            break;
          }

          const updated = applyMarkChecklistTopic(this.topicStatuses, this.patientStable, {
            topic,
            status,
            note: args.note,
          });
          this.topicStatuses = updated.topicStatuses;
          this.patientStable = updated.patientStable;

          logger.info('mark_checklist_topic applied', {
            sessionId: this.sessionId,
            topic,
            status,
            patientStable: this.patientStable,
          });

          result = {
            status: 'success',
            topic,
            resolution: this.topicStatuses[topic],
            patientStable: this.patientStable,
          };
          break;
        }

        case 'reroute_call':
          // CC-9: consent-before-dial. The call is never redirected unless the
          // patient explicitly agreed to be connected on this turn.
          if (args.patientConsented !== true) {
            logger.info('Call transfer blocked — no explicit patient consent yet', {
              sessionId: this.sessionId,
              reason: args.reason,
            });
            result = {
              status: 'error',
              error: 'consent_required',
              message:
                'Do not transfer yet. First ask: "Would you like me to connect you right now to your care team?" and only call reroute_call again with patientConsented=true after a clear yes.',
            };
            break;
          }

          logger.info('Call reroute requested by AI', {
            sessionId: this.sessionId,
            reason: args.reason,
            target: args.target || 'care_team',
          });

          this.emit('reroute_requested', {
            sessionId: this.sessionId,
            reason: args.reason,
            target:
              args.target === 'ed_follow_up_office' || args.target === 'call_center'
                ? args.target
                : 'care_team',
          });

          result = {
            status: 'success',
            message:
              'Transfer starting. Tell the patient you are connecting them now and to stay on the line.',
          };
          break;

        default:
          logger.warn('Unknown function call', { functionName });
          result = { error: `Unknown function: ${functionName}` };
      }

      this.toolsCalled.add(functionName);
      const topicUpdate = applyToolCallTopicUpdate(
        this.topicStatuses,
        this.patientStable,
        functionName,
        args
      );
      this.topicStatuses = topicUpdate.topicStatuses;
      this.patientStable = topicUpdate.patientStable;

      // Agenda state rides back on the tool result (GPT-Live engine, Wave 2.3).
      //
      // The Realtime engine re-renders the whole prompt every turn, so it can
      // restate the remaining agenda there. On GPT-Live the session prompt is
      // immutable and the backend only sees what a tool returns — so without
      // this, the model has no way to know what is still uncovered and either
      // wraps up early or re-asks a covered topic.
      //
      // Applied here, once, where `result` is final and the topic state has just
      // been recomputed above — rather than inside four handlers whose results
      // come from async persistence helpers we do not own. Additive and
      // harmless to the Realtime engine, which ignores the extra fields.
      if (
        AGENDA_STATE_TOOL_NAMES.has(functionName) &&
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        !('error' in result)
      ) {
        result = {
          ...result,
          remainingRequiredTopics: unresolvedRequiredTopics(this.topicStatuses, this.patientStable),
          patientStable: this.patientStable,
        };
      }

      logger.info(
        'Function call completed',
        isDischargePhotoTool
          ? {
              sessionId: this.sessionId,
              callId,
              functionName,
              durationMs: Date.now() - functionCallStart,
              // The result carries paperwork text; log the status code only.
              status: result && typeof result === 'object' ? (result as { status?: unknown }).status ?? null : null,
            }
          : {
              sessionId: this.sessionId,
              callId,
              functionName,
              durationMs: Date.now() - functionCallStart,
              // PAPER_FACTS: a lookup_medicine result's `fromYourPapers` holds the
              // patient's own paper facts, which are never logged. R2 P1-11:
              // fields that hold the patient's words are redacted too.
              result: toolResultForLog(withoutPaperFactsForLog(result)),
            }
      );

      this.emit('function_call_complete', {
        sessionId: this.sessionId,
        callId,
        functionName,
        arguments: args,
        result,
        timestamp: Date.now(),
        // Additive (live task checklist): which patient and call this was.
        patientId: this.patientId ?? null,
        transcriptId: this.transcriptId ?? null,
      });

      // Add function call to current turn
      if (this.currentTurn) {
        if (!this.currentTurn.functionCalls) {
          this.currentTurn.functionCalls = [];
        }
        this.currentTurn.functionCalls.push({
          name: functionName,
          arguments: argumentsJson,
          result,
        });
      }

      return result;
    } catch (error) {
      logger.error('Function call error', error, {
        sessionId: this.sessionId,
        callId,
        functionName,
      });

      this.emit('function_call_error', {
        sessionId: this.sessionId,
        callId,
        functionName,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: Date.now(),
        // Additive (live task checklist).
        arguments: argumentsJson,
        patientId: this.patientId ?? null,
        transcriptId: this.transcriptId ?? null,
      });

      return { error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Get conversation history
   */
  getHistory(): ConversationTurn[] {
    return [...this.conversationHistory];
  }

  getLastAssistantTurnText(): string {
    return this.getLastAssistantSpokenText();
  }

  getCurrentTurnDraft(): string | undefined {
    const draft = this.currentTurn?.content?.trim();
    return draft ? draft : undefined;
  }

  /**
   * The patient's user turns from THIS call (most recent last), plus the
   * correlated transcript for the in-flight response when available. Feeds the
   * emergency live-evidence gate: an emergency escalation must rest on
   * something the patient said on this call, never on memory text.
   */
  /**
   * Nov 25, 2026: on a live triage-decision call (or the in-ED rule), the guard
   * that sends Heather's own symptom alert through the decision first
   * (lib/triage-decision/escalation-guard.ts). Undefined = today's alert path.
   */
  private triageEscalationGuard(
    livePatientTurns: string[]
  ): ((request: { promptType: string; level: string; floorSign: string | null }) => Promise<TriageGuardAnswer | null>) | undefined {
    const setting = this.triageDecisionLive && !this.inEdSession ? 'at_home' : this.triageInEdRule ? 'in_ed' : null;
    if (!setting) return undefined;
    return async (request) => {
      const answer = decideTriageEscalationGuard(
        request,
        { setting, lastAlertDecisionAt: this.triageLastAlertDecisionAt, fires: this.triageGuardFires },
        livePatientTurns
      );
      if (answer) {
        this.triageGuardFires += 1;
        logger.info('Symptom alert sent through the triage decision first (no row)', {
          callflowEvent: 'triage_decision.escalation_guard',
          sessionId: this.sessionId,
          setting,
          promptType: request.promptType,
          level: request.level,
          fires: this.triageGuardFires,
        });
      }
      return answer;
    };
  }

  private buildLivePatientTurns(context?: { reportedTranscript?: string }): string[] {
    const turns = this.conversationHistory
      .filter((turn) => turn.role === 'user')
      .map((turn) => turn.content)
      .filter((content): content is string => typeof content === 'string' && !!content.trim());
    const reported = context?.reportedTranscript?.trim();
    if (reported) {
      turns.push(reported);
    }
    return turns.slice(-40);
  }

  /**
   * ED teach-back guard (P0-5): the patient's turns since this item was asked,
   * at most the last six. "Since it was asked" = after the last logged result
   * for a DIFFERENT item (a re-log of the same item keeps its window). The
   * in-flight transcript (`reportedTranscript`, the same one the triage tool
   * reads) counts too, which also covers two items logged off one answer. If
   * nothing is left, where the item was asked is unknown: use the last six.
   */
  /** Study (WS-C): the patient's pre-teaching open answers by domain, this call only. */
  private studyPreAnswers = new Map<number, string>();

  private noteStudyPreAnswer(args: unknown, result: unknown): void {
    const a = (args ?? {}) as Record<string, unknown>;
    if ((result as { recorded?: unknown } | null)?.recorded !== true) return;
    if (a.timepoint !== 'pre' || a.kind !== 'open' || typeof a.words !== 'string' || !a.words.trim()) return;
    const domain = Number(a.domain);
    if (domain >= 1 && domain <= 5) this.studyPreAnswers.set(domain, a.words.trim());
  }

  /** The study answers that stand for this item's topic (domains 1 and 2 diagnosis, 3 medicines and home care, 4 follow-up, 5 warning signs). */
  private studyAnswersForItem(itemKey: string): string[] {
    if (this.studyPreAnswers.size === 0) return [];
    const topic = topicForItemKey(itemKey);
    const domains =
      topic === 'DIAGNOSIS_AND_UNCERTAINTY' || topic === 'PENDING_RESULTS'
        ? [1, 2]
        : topic === 'MEDICATIONS_START' || topic === 'MEDICATIONS_CHANGE_STOP' || topic === 'HOME_CARE'
          ? [3]
          : topic === 'FOLLOW_UP_APPOINTMENTS'
            ? [4]
            : topic === 'RETURN_PRECAUTIONS'
              ? [5]
              : [];
    return domains.map((d) => this.studyPreAnswers.get(d)).filter((w): w is string => Boolean(w));
  }

  private buildTeachBackPatientTurns(
    itemKey: string,
    context?: { reportedTranscript?: string },
    options: { fromTopicQuestion?: boolean } = {}
  ): string[] {
    // WS-G: an echo of Heather kept only for its sign is never the patient's answer.
    const userTurns = this.conversationHistory.filter(
      (turn) =>
        turn.role === 'user' &&
        !turn.excludeFromTeachBack &&
        typeof turn.content === 'string' &&
        !!turn.content.trim()
    );
    let boundary: number | undefined;
    for (let i = this.teachBackLogs.length - 1; i >= 0; i -= 1) {
      if (this.teachBackLogs[i].itemKey !== itemKey) {
        boundary = this.teachBackLogs[i].at;
        break;
      }
    }
    // Teach-back v3 (WS-C): the window starts at the topic's question, so earlier
    // symptom talk ("I had a fever last night") never counts as their answer.
    // No question found = today's boundary.
    if (options.fromTopicQuestion) {
      const topic = topicForItemKey(itemKey);
      if (topic) {
        for (let i = this.conversationHistory.length - 1; i >= 0; i -= 1) {
          const turn = this.conversationHistory[i];
          if (boundary !== undefined && turn.timestamp.getTime() <= boundary) break;
          if (turn.role === 'assistant' && assistantAskedTopicQuestion(turn.content, topic)) {
            boundary = turn.timestamp.getTime() - 1;
            const askedAt = i;
            const turns = this.conversationHistory
              .slice(askedAt + 1)
              .filter(
                (t) =>
                  t.role === 'user' && !t.excludeFromTeachBack && typeof t.content === 'string' && !!t.content.trim()
              )
              .map((t) => t.content);
            const reported = context?.reportedTranscript?.trim();
            if (reported && turns[turns.length - 1]?.trim() !== reported) turns.push(reported);
            if (turns.length > 0) return turns.slice(-TEACH_BACK_MAX_PATIENT_TURNS);
            break;
          }
        }
      }
    }
    const sinceAsked =
      boundary === undefined
        ? userTurns
        : userTurns.filter((turn) => turn.timestamp.getTime() > boundary!);
    const turns = sinceAsked.map((turn) => turn.content);
    const reported = context?.reportedTranscript?.trim();
    if (reported && turns[turns.length - 1]?.trim() !== reported) {
      turns.push(reported);
    }
    const window = turns.length > 0 ? turns : userTurns.map((turn) => turn.content);
    return window.slice(-TEACH_BACK_MAX_PATIENT_TURNS);
  }

  /** P0-5 bookkeeping after `log_teach_back_result`. Ids only in the log line. */
  private noteTeachBackResult(itemKey: string, result: unknown, hadReportedTranscript: boolean): void {
    if (!itemKey || !result || typeof result !== 'object') return;
    const record = result as { status?: unknown; error?: unknown; check?: unknown };
    if (record.error === 'no_patient_restatement') {
      this.teachBackRestatementRefused.add(itemKey);
    } else if (record.status === 'success') {
      this.teachBackLogs.push({ itemKey, at: Date.now() });
      if (this.teachBackLogs.length > 50) this.teachBackLogs.shift();
    }
    if (record.error === 'no_patient_restatement' || typeof record.check === 'string') {
      logger.info('Teach-back restatement check applied', {
        sessionId: this.sessionId,
        patientId: this.patientId ?? null,
        itemKey,
        outcome: record.error === 'no_patient_restatement' ? 'refused' : record.check,
        // A refusal with no in-flight transcript may be a late transcript, not silence.
        hadReportedTranscript,
      });
    }
  }

  /**
   * Get conversation history formatted for database storage
   * Includes system messages so transcripts preserve full context
   */
  getFormattedHistory(): Array<{ role: 'user' | 'assistant' | 'system'; content: string }> {
    return this.conversationHistory.map((turn) => ({
      role: turn.role as 'user' | 'assistant' | 'system',
      content: turn.content,
    }));
  }

  syncEscalationState(state: {
    detected: boolean;
    followUpCount: number;
    maxFollowUps: number;
    /** Absent on older callers — treated as non-emergency, which keeps the
     *  full protocol gating rather than waiving it on a guess. */
    emergencyDetected?: boolean;
  }) {
    this.escalationDetected = state.detected;
    // Latched: an emergency that has happened does not un-happen. The listener
    // syncs repeatedly during a call and can report a later, lower-severity
    // escalation; that must not quietly re-impose full wrap-up gating on a call
    // where the patient was told to hang up and dial 911.
    this.emergencyEscalationDetected =
      this.emergencyEscalationDetected || (state.emergencyDetected ?? false);
    this.escalationFollowUpCount = state.followUpCount;
    this.maxEscalationFollowUps = state.maxFollowUps;
  }

  initializeCallAgenda(agenda: CallAgenda) {
    this.callAgenda = agenda;
    this.topicStatuses = { ...agenda.topicStatuses };
    this.patientStable = false;
    this.toolsCalled = new Set();
  }

  getStageContext() {
    const summary = this.getSummary();
    const agenda =
      this.callAgenda ??
      ({
        orderedTopics: ['symptoms', 'weight', 'meds', 'fluids_salt', 'appointments'],
        topicStatuses: this.topicStatuses,
      } satisfies CallAgenda);

    return buildStageAdvancementContext({
      userTurns: summary.userTurns,
      assistantTurns: summary.assistantTurns,
      escalationDetected: summary.escalationDetected,
      agenda,
      topicStatuses: this.topicStatuses,
      patientStable: this.patientStable,
      toolsCalled: this.toolsCalled,
      // The identity gate only applies when there is a known patient (PHI to
      // protect). Anonymous/unidentified calls have nothing to withhold, so they
      // advance normally rather than getting stuck in greeting.
      identityVerified: this.patientId ? this.identityVerified : true,
    });
  }

  /**
   * Get conversation summary
   */
  getSummary() {
    const userTurns = this.conversationHistory.filter((t) => t.role === 'user');
    const assistantTurns = this.conversationHistory.filter((t) => t.role === 'assistant');
    const functionCalls = this.conversationHistory.reduce(
      (count, turn) => count + (turn.functionCalls?.length || 0),
      0
    );

    return {
      totalTurns: this.conversationHistory.length - 1, // Exclude system prompt
      userTurns: userTurns.length,
      assistantTurns: assistantTurns.length,
      functionCalls,
      transcriptId: this.transcriptId,
      duration:
        this.conversationHistory.length > 1
          ? new Date().getTime() - this.conversationHistory[1].timestamp.getTime()
          : 0,
      escalationDetected: this.escalationDetected,
      escalationFollowUpCount: this.escalationFollowUpCount,
    };
  }

  /**
   * Get escalation state
   */
  getEscalationState() {
    return {
      detected: this.escalationDetected,
      emergencyDetected: this.emergencyEscalationDetected,
      followUpCount: this.escalationFollowUpCount,
      maxFollowUps: this.maxEscalationFollowUps,
      shouldEndCall:
        this.escalationDetected &&
        this.maxEscalationFollowUps > 0 &&
        this.escalationFollowUpCount >= this.maxEscalationFollowUps,
    };
  }

  /**
   * Check if conversation policy is being followed
   * (One concise question per turn)
   */
  checkConversationPolicy(): { valid: boolean; reason?: string } {
    // This is a placeholder for conversation policy enforcement
    // In practice, the system prompt guides the LLM to follow policy

    const lastAssistantTurn = this.conversationHistory.filter((t) => t.role === 'assistant').pop();

    if (!lastAssistantTurn) {
      return { valid: true };
    }

    // Check for multiple questions (simple heuristic)
    const questionCount = (lastAssistantTurn.content.match(/\?/g) || []).length;
    if (questionCount > 1) {
      return {
        valid: false,
        reason: `Multiple questions detected (${questionCount})`,
      };
    }

    // Check response length (should be concise)
    if (lastAssistantTurn.content.length > 500) {
      return {
        valid: false,
        reason: `Response too long (${lastAssistantTurn.content.length} chars)`,
      };
    }

    // Guardrail: avoid prescriptive language that breaks MI spirit
    if (/\b(should|must|have to|need to)\b/i.test(lastAssistantTurn.content)) {
      return {
        valid: false,
        reason: 'Prescriptive language detected (should/must/have to)',
      };
    }

    if (lastAssistantTurn.analysis?.guardrailFlagged) {
      return {
        valid: false,
        reason: `Patient-facing guardrail triggered (${lastAssistantTurn.analysis.guardrailAction})`,
      };
    }

    return { valid: true };
  }

  /**
   * Lightweight MI/behavioral analysis for logging and future scoring
   */
  private analyzeAssistantTurn(content: string): AssistantTurnAnalysis {
    const lower = content.toLowerCase();
    const lastUserMessage =
      [...this.conversationHistory].reverse().find((turn) => turn.role === 'user')?.content || '';

    const questionCount = (content.match(/\?/g) || []).length;
    const openQuestionPatterns = [
      /\bwhat\b/,
      /\bhow\b/,
      /\btell me\b/,
      /\bwalk me through\b/,
      /\bhelp me understand\b/,
      /\bwhen\b/,
      /\bwhere\b/,
      /\bwhich\b/,
    ];
    const openQuestionCount = openQuestionPatterns.reduce(
      (count, pattern) => count + (pattern.test(lower) ? 1 : 0),
      0
    );

    const reflectionPhrases = [
      'sounds like',
      'it sounds',
      'i hear',
      "i'm hearing",
      'it seems',
      'what i hear',
      "i'm sensing",
      'so you are',
      "so you're",
    ];
    const reflections = reflectionPhrases.reduce(
      (count, phrase) => count + (lower.includes(phrase) ? 1 : 0),
      0
    );

    const affirmationPhrases = [
      'good job',
      'glad you',
      'great that',
      'impressed',
      'proud of',
      'appreciate you',
      'thanks for sharing',
      'that took courage',
      'nice work',
    ];
    const affirmations = affirmationPhrases.reduce(
      (count, phrase) => count + (lower.includes(phrase) ? 1 : 0),
      0
    );

    const prescriptiveCount = (lower.match(/\b(should|must|have to|need to)\b/g) || []).length;

    const changeTalkSignals: string[] = [];
    if (/\bi want\b|\bi would like\b|\bi'm hoping\b/i.test(content))
      changeTalkSignals.push('desire');
    if (/\bi can\b|\bi could\b|\bi'm able\b/i.test(content)) changeTalkSignals.push('ability');
    if (/\bso that\b|\bbecause\b|\bthat way\b/i.test(content)) changeTalkSignals.push('reason');
    if (/\bi need\b|\bit matters\b|\bimportant\b/i.test(content)) changeTalkSignals.push('need');
    if (/\bi will\b|\bi plan\b|\bi'm going to\b/i.test(content))
      changeTalkSignals.push('commitment');

    const confidenceScaleMentioned = /\b0-10\b|\b0 to 10\b|\bscale\b/.test(lower);
    const planningCue = /\bsmart\b|\bif\b.*\bthen\b|\bnext step\b|\btiny step\b|\bplan\b/.test(
      lower
    );

    const guardrailResult = enforcePatientResponseGuardrails({
      response: content,
      userMessage: lastUserMessage,
      language: 'en',
    });

    return {
      questionCount,
      openQuestionCount,
      reflections,
      affirmations,
      prescriptiveCount,
      changeTalkSignals,
      confidenceScaleMentioned,
      planningCue,
      guardrailFlagged: guardrailResult.action !== 'allow',
      guardrailAction: guardrailResult.action,
      guardrailCategories: {
        policyLeakage: guardrailResult.policyLeakage.flagged,
        clinicalOverreach: guardrailResult.clinicalOverreach.flagged,
        relationalBoundary: guardrailResult.relationalBoundary.flagged,
        toneInstability: guardrailResult.toneInstability.flagged,
      },
    };
  }
}
