import {
  HFPromptBuilder,
  type PatientContext,
  type ToolInstructionName,
} from '../../../../packages/models/src/prompt-builder';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import { getPatientFacingAITools } from '../../../../packages/triage/src/escalation-detector';
import { getAppointmentStatusTool } from '../../../../packages/triage/src/appointment-status-tool';
import { getPromptSections } from '../../../../packages/models/src/hf-system-prompt';
import {
  HF_OPENING_CHECKIN_QUESTION_EN,
  HF_OPENING_CHECKIN_QUESTION_ES,
} from '../../../../packages/models/src/language-guidelines';
import type {
  RealtimeReasoningEffort,
  RealtimeVoiceStyle,
} from '../../../../packages/common/src/realtime-types';
import {
  buildAgendaPromptBlock,
  buildCallAgenda,
  getAdaptiveNextStage,
  type CallAgenda,
  type StageAdvancementContext,
} from './voice-stage-context';
import {
  buildEdDischargeStagePrompt,
  buildEdTeachBackSessionStagePrompt,
  buildEdIntroStagePrompt,
  buildEdDischargeFullCallPrompt,
  buildEdInEdSettingRule,
  buildEdTouchpointFraming,
  buildEdMedicationDirectiveRule,
  buildEdWoundCareStagePrompt,
  papersBlockRenders,
  withoutInteractionPhysicianRule,
  type EdDischargeContext,
} from './ed-discharge-protocol.draft';
import {
  buildDiagnosisModuleBlock,
  getEdDiagnosisModule,
  LOG_TEACH_BACK_RESULT_TOOL,
  LOG_TEACH_BACK_RESULT_TOOL_V3,
  LOG_TEACH_BACK_RESULT_TOOL_V3_STUDY,
  RECORD_BASELINE_UNDERSTANDING_TOOL,
  RECORD_BASELINE_UNDERSTANDING_TOOL_V3,
  type EdDiagnosisKey,
  type EdDiagnosisModule,
  type TeachBackHistory,
} from './ed-diagnosis-modules';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from './feature-flags';
import { getKbConditions, loadEdKnowledgeBank, virtualUrgentCareForOrg } from './ed-knowledge';
import type { EdKnowledgePatientContext } from './ed-knowledge/patient-context';
import { buildAssessEdSymptomTool, buildEdKnowledgeBlock } from './ed-knowledge/prompt';
import { edToolSurface } from './ed-safety-ops/ed-tool-surface';
import { edChestCheckEnabled, loadEdChestCheck } from './ed-knowledge/chest-check';
import type { EdDischargeContextResult } from './ed-discharge-context';
import { whereToGoPromptBlocks, type EdWhereToGoInputs } from './where-to-go';
import {
  isEdStudyAssessmentEnabled,
  isEdTeachbackOnePassEnabled,
  isEdWhereToGoEnabled,
} from '../../../../packages/triage/src/ed-pilot/settings';
import { RECORD_STUDY_ASSESSMENT_ITEM_TOOL } from './study-assessment/types';
import { loadStudyInstrument } from './study-assessment/instrument';
import {
  buildStudyAssessmentPostBlock,
  buildStudyAssessmentPreBlock,
  isStudyParticipant,
} from './study-assessment/prompt';
import { buildTeachBackV3ModuleOption, type TeachBackV3ContactInputs } from './teach-back-v3/plan';
import { edCallGoalsFromGuidance } from './ed-call-goals';
import { RECORD_TOPIC_SCORE_TOOL, buildReinforcementBlock, buildTeachBackV2Stages } from './teach-back-v2/prompt';
import { buildCaregiverPrimaryBlock, type CaregiverPrimaryContext } from './caregiver-primary-context';
import { isCallZeroVariant, buildCallZeroScript, ED_INTRO_VARIANT, WOUND_CARE_VARIANT } from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import type { WoundCareCallInputs } from './wound-pathway-types';
import {
  RECORD_WOUND_CHECK_TOOL,
  RECORD_WOUND_SUPPLIES_STATUS_TOOL,
  withWoundEscalationEnum,
} from './wound-care/tools';
import { buildEscalationDestinationBlock, type DestinationLabel } from '../../../../packages/triage/src/escalation-destination-label';
import { readContactTimingPrefs } from '../../../../packages/scheduler/src/scheduling-preferences';
import { getCareLoopRealtimeTools } from '../../../../packages/triage/src/care-loop-tools';
import { getEdContactPreferencesTool } from '../../../../packages/triage/src/contact-preferences-tool';
import { isEdSafetyOpsEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { getDischargePhotoRealtimeTools } from '../../../../packages/triage/src/discharge-photos/tool-schemas';
import {
  buildCallVariantBlock,
  buildPerClassMedProbingBlock,
  daysSinceDischarge,
  isCallVariantModulesEnabled,
} from './call-variant-modules';
import { dedupeEdPhonePrompt } from './ed-prompt-dedupe';
import { ED_SILENT_TOOLS_EN, ED_SILENT_TOOLS_ES, isEdSilentToolsEnabled } from './ed-plain-language';
import {
  applyEdInEdCallFlow,
  applyEdInEdFeelingStage,
  applyEdPlainWording,
  buildEdCallFlowSection,
  isEdCallFlowEnabled,
} from './ed-call-flow';

/**
 * Which clinical protocol drives the per-phase prompt text. 'hf' (default) is
 * the heart-failure flow; 'ed_discharge' swaps in the Northwell ED-discharge
 * stage prompts (Rishabh's content lane) while reusing all the existing
 * plumbing — tool sets, reasoning effort, voice style, escalation wrapping, and
 * stage advancement are unchanged. Selection is driven off the patient's
 * conditionRoute ('general' → 'ed_discharge'); see the call sites.
 *
 * NOTE: the ED prompt TEXT is still a gated draft pending Rishabh's sign-off.
 */

/**
 * FEATURE_ED_KNOWLEDGE_BANK: the knowledge-bank block for this ED patient, or
 * null (flag off, no context, bank unsigned) — null keeps the prompt
 * byte-identical.
 */
function edKnowledgeBlockFor(
  edKnowledge: EdKnowledgePatientContext | undefined,
  options: { atHomeVoice?: boolean; chestCheck?: boolean; inEd?: boolean } = {}
): string | null {
  if (!edKnowledge || !isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK')) return null;
  const bank = loadEdKnowledgeBank();
  if (!bank) return null;
  const conditions = getKbConditions(bank, edKnowledge.conditionIds);
  // The chest check asks its own chest questions; the block does not list them twice.
  const chestQuestionIds = options.chestCheck ? loadEdChestCheck()?.questionIds : undefined;
  return conditions.length
    ? buildEdKnowledgeBlock(conditions, virtualUrgentCareForOrg(edKnowledge.orgSlug), {
        ...options,
        ...(chestQuestionIds ? { excludeQuestionIds: chestQuestionIds } : {}),
      })
    : null;
}

/**
 * The chest check (Oct 15, 2026) runs on an at-home ED phone call in
 * assistant_tools mode when the knowledge-bank tool is on the call and the
 * check's content loads. In the other escalation modes the regex net and the
 * listener page on a chest mention before Heather could ask anything, so the
 * call keeps today's behaviour there.
 */
function edChestCheckOnCall(options: {
  edVariant: string;
  escalationMode: VoiceEscalationMode;
  knowledgeBankOn: boolean;
}): boolean {
  return (
    options.edVariant === 'standard' &&
    options.escalationMode === 'assistant_tools' &&
    options.knowledgeBankOn &&
    edChestCheckEnabled() &&
    loadEdChestCheck() !== null
  );
}

/**
 * FEATURE_WOUND_CARE_PROTOCOL: is this an ED wound care call? The touchpoint's
 * callVariant must be 'wound_care' AND the wound inputs must have resolved
 * (flag on, demo-org content, patient on ed_wound_care, English). Anything
 * less runs the call exactly as today.
 */
function isWoundCareCall(callVariant: string | null | undefined, woundCare: WoundCareCallInputs | undefined): boolean {
  return (
    callVariant === WOUND_CARE_VARIANT && Boolean(woundCare) && isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')
  );
}

/**
 * Tools removed from a wound care call: no medicine advice (lookup_medicine),
 * no HF or ED education content (query_patient_education), never a daily
 * weight (log_daily_weight).
 */
const WOUND_CARE_REMOVED_TOOL_NAMES = new Set(['lookup_medicine', 'query_patient_education', 'log_daily_weight']);

/** A wound call's tool list: removals, the wound enum on create_escalation, then the lane tools. */
function toWoundCareTools<T extends { name: string; parameters: unknown }>(tools: T[]): Array<T | typeof LOG_TEACH_BACK_RESULT_TOOL | typeof RECORD_WOUND_CHECK_TOOL | typeof RECORD_WOUND_SUPPLIES_STATUS_TOOL> {
  return [
    ...tools.filter((tool) => !WOUND_CARE_REMOVED_TOOL_NAMES.has(tool.name)).map(withWoundEscalationEnum),
    LOG_TEACH_BACK_RESULT_TOOL,
    RECORD_WOUND_CHECK_TOOL,
    RECORD_WOUND_SUPPLIES_STATUS_TOOL,
  ];
}

export type VoiceProtocol = 'hf' | 'ed_discharge';

/**
 * ED_STUDY_ASSESSMENT (WS-C, R3 P1-2): on a study participant's in-ED session
 * the module's TEACH-BACK section responds to the study answers instead of
 * asking. At home, or without the study, the option is unchanged.
 */
function withStudyMode(
  option: ReturnType<typeof buildTeachBackV3ModuleOption>,
  study: boolean,
  /** Final prompt review F-29: at home, a WCM ED study participant (the urgent rule names the study team). */
  participantAtHome = false
): ReturnType<typeof buildTeachBackV3ModuleOption> {
  if (option.mode === 'in_ed') return study ? { ...option, study: true } : option;
  return participantAtHome ? { ...option, study: true } : option;
}

/**
 * FEATURE_DISCHARGE_PHOTOS (plan 3.8 step 1): may this call carry the
 * discharge-photo voice lane at all? HF calls, and at-home ED calls whose
 * variant renders as 'standard' (never the in-ED session, the in-ED intro or a
 * wound-care call), never a caregiver-primary call, never a Clinical Studio
 * session. The caller also needs a non-null photo context (the patient is on
 * the lane). Pure; reads only the ED-transitions flag, like the variant switch
 * in buildRealtimeAutoVoiceConfigSet.
 */
export function isDischargePhotoVoiceCall(i: {
  protocol: VoiceProtocol | undefined;
  callVariant?: string | null;
  woundCall: boolean;
  caregiverPrimary: boolean;
  clinicalStudio: boolean;
}): boolean {
  if (i.woundCall || i.caregiverPrimary || i.clinicalStudio) return false;
  if (i.protocol !== 'ed_discharge') return true;
  if (i.callVariant === 'teach_back' || i.callVariant === WOUND_CARE_VARIANT) return false;
  if (i.callVariant === ED_INTRO_VARIANT && isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return false;
  return true;
}
export type { EdDischargeContext };

/**
 * Resolve which protocol a call should run, given the patient's conditionRoute.
 *
 * GATED: the ED-discharge prompt text is still a draft pending Rishabh's
 * sign-off, so the route only activates when ED_DISCHARGE_PROTOCOL_ENABLED is
 * on (isEdDischargeProtocolEnabled: 1/true/yes/on, trimmed, any case). Until
 * then every patient — including conditionRoute 'general' — stays on the HF
 * protocol, so merging this to main changes nothing about live calls. Once
 * enabled, conditionRoute 'general' → ED-discharge and 'hf' (or anything else)
 * → HF.
 */
export function resolveVoiceProtocol(conditionRoute?: string | null): VoiceProtocol {
  if (!isEdDischargeProtocolEnabled()) return 'hf';
  return conditionRoute === 'general' ? 'ed_discharge' : 'hf';
}

/**
 * ED continuation directive — appended to the ED live-session instructions once
 * the conversation has any turns. The ED composite prompt always opens with the
 * greeting stage ("greet by first name… ask if they're ready"), and the phone
 * pipeline requests several responses around call setup (enrichment apply,
 * session updates), so without this the model re-greeted on each one — the
 * first live teach-back call opened with three greetings before the patient's
 * first word. HF solves the same problem with buildRealtimeAutoInstructions'
 * conversationStarted flag; this is the ED composite's equivalent, shared with
 * the eval harness so the tested wording is the shipped wording.
 */
export const ED_CONVERSATION_STARTED_DIRECTIVE =
  'The conversation is already underway: you have already greeted the patient. Do NOT greet again, do NOT re-introduce yourself, and do NOT ask again whether they are ready to start. Continue from wherever the conversation left off.';

export type { CallAgenda, StageAdvancementContext };
export { buildCallAgenda, buildAgendaPromptBlock, getAdaptiveNextStage };

export type VoiceConversationPhase = 'greeting' | 'assessment' | 'behavioral' | 'coaching' | 'wrap_up';
export type VoiceEscalationMode = 'assistant_tools' | 'listener_agent' | 'triage_tool';
type RealtimeToolDescriptionProfile = 'default' | 'heather_2';
export type RealtimeAutoPromptOptions = {
  language: 'en' | 'es';
  compactPatientSummary?: string;
  identityVerified: boolean;
  currentContext?: string;
  callGuidance?: string;
  sessionInstructions?: string;
  safeSessionInstructions?: string;
  waitForCallerFirst?: boolean;
  conversationStarted?: boolean;
  isReturningCheckIn?: boolean;
  /** Block 11: set when the person being called is the patient's primary-contact caregiver. */
  caregiverPrimary?: CaregiverPrimaryContext;
  availableToolNames: ToolInstructionName[];
  escalationMode?: VoiceEscalationMode;
  /**
   * GPT-Live migration (Wave 2.2). Omitted / 'realtime' keeps today's output
   * byte for byte; 'live_backend' drops the voice-only sections and appends the
   * backend output contract. See HFPromptBuilder.buildRealtimeAutoVoice.
   */
  target?: 'realtime' | 'live_backend';
};

export interface VoicePhaseConfig {
  systemPrompt: string;
  realtimeTools: Array<{
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, any>;
  }>;
  /**
   * Reasoning effort for this phase. Greeting trades reasoning depth for the
   * fastest possible time-to-first-audio; coaching pulls the opposite way for
   * higher quality MI responses.
   */
  reasoningEffort: RealtimeReasoningEffort;
  /** Tone hint forwarded as audio.output.style. */
  voiceStyle: RealtimeVoiceStyle;
  /**
   * Greeting only, caller-first outbound calls: a variant of the greeting
   * systemPrompt built WITHOUT the "wait for the caller to speak first" block.
   * The normal greeting prompt tells the model to stay silent until the patient
   * talks; when the caller-first no-input fallback fires we must force Heather to
   * speak, so we swap to this prompt — otherwise the forced response is still
   * told to stay silent and comes back empty (dead air). Undefined unless this is
   * a caller-first greeting config.
   */
  callerFirstSpokenPrompt?: string;
  /**
   * Greeting only: a PHI-free variant of the greeting prompt used while the
   * caller's identity is unverified (WCM compliance gate). It omits the compact
   * patient summary entirely and instructs the agent to confirm name + DOB and
   * call `verify_patient_identity` before discussing anything clinical. The
   * realtime layer swaps to the normal (PHI-bearing) greeting prompt once the
   * `identity_verified` event fires. Undefined when there is no patient context
   * to gate (nothing to withhold).
   */
  identityGatePrompt?: string;
  /**
   * Greeting only: spoken (no caller-first wait) variant of `identityGatePrompt`,
   * swapped in by the caller-first no-input fallback when the caller is still
   * unverified. Parallels `callerFirstSpokenPrompt`. Undefined unless this is a
   * caller-first greeting with patient context to gate.
   */
  identityGateSpokenPrompt?: string;
}

export interface VoicePhaseConfigSet {
  greeting: VoicePhaseConfig;
  assessment: VoicePhaseConfig;
  behavioral: VoicePhaseConfig;
  coaching: VoicePhaseConfig;
  wrap_up: VoicePhaseConfig;
}

export const INITIAL_VOICE_PHASE: VoiceConversationPhase = 'greeting';

// Greeting: lightest — just opening rapport + retrieval + the identity gate.
// `verify_patient_identity` must clear here before any PHI-bearing phase loads.
// `record_third_party_permission` (caregiver gate, CC-7) rides the same phase
// but is filtered out of the built tool set unless FEATURE_THIRD_PARTY_GATE is on.
const GREETING_TOOL_NAMES = new Set([
  'verify_patient_identity',
  'record_third_party_permission',
  'query_patient_education',
  'get_patient_context',
]);

// Assessment: new concerns/symptoms, then weight (HF signal) + escalation triggers.
// log_medication_adherence stays available in case the patient raises meds early,
// but the medication review itself happens in behavioral (before appointment).
const ASSESSMENT_TOOL_NAMES = new Set([
  'create_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'update_appointment',
  'reroute_call',
  'end_conversation',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  'mark_checklist_topic',
  'query_patient_education',
  'get_patient_context',
]);

// Behavioral: medications first (refills/side effects/supply), then fluids/salt and
// lifestyle barriers, then the follow-up appointment (symptoms + weight done in assessment).
// Pilot P1: log_daily_weight is ALSO available here — patients often volunteer a
// weight mid-meds/fluids talk, and every weight mention must flow through the
// single evaluateWeightLogForPatient chokepoint (never a second parse path).
const BEHAVIORAL_TOOL_NAMES = new Set([
  'create_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'update_appointment',
  'reroute_call',
  'end_conversation',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  'mark_checklist_topic',
  'query_patient_education',
  'get_patient_context',
]);

// Coaching: MI techniques, strategy selection
const COACHING_TOOL_NAMES = new Set([
  'create_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'reroute_call',
  'end_conversation',
  'query_patient_education',
  'get_patient_context',
  'select_motivational_strategy',
  'build_motivational_question',
]);

// Wrap-up: action planning and care team summary
const WRAP_UP_TOOL_NAMES = new Set([
  'create_scheduled_appointment',
  'schedule_patient_message',
  'set_next_call_time',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'get_patient_memory_topic',
  'send_care_team_summary',
  'end_conversation',
]);

// Realtime-auto keeps one stable prompt and one stable tool set so OpenAI
// Realtime can own turn creation/interruption without the app racing
// session.update against response.create. Docs:
// https://developers.openai.com/api/docs/guides/realtime-models-prompting
const REALTIME_AUTO_TOOL_NAMES = new Set([
  'verify_patient_identity',
  'record_third_party_permission',
  'create_escalation',
  'triage_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'set_next_call_time',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'update_appointment',
  // NOTE: record_followup_appointment_status and record_appointment_availability
  // live only in HEATHER_2_PRODUCTION_TOOL_NAMES (the production set — both
  // realtime.ts call sites pass toolSet:'heather_2'). They are deliberately NOT
  // in this 'default' set, which is used by tests/evals: adding them here breaks
  // the ED-vs-HF symmetry the ed-discharge plumbing test asserts, because
  // record_followup is edDischarge-gated. Keep this set as the neutral baseline.
  'reroute_call',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  'mark_checklist_topic',
  'query_patient_education',
  // Filtered by FEATURE_MEDICINE_REFERENCE in buildRealtimeTools, so this is
  // dark until the flag is on.
  'lookup_medicine',
  'get_patient_context',
  'get_patient_memory_topic',
  'select_motivational_strategy',
  'build_motivational_question',
  'send_care_team_summary',
  'end_conversation',
]);

/**
 * Exported so the GPT-Live voice-prompt lint can assert the VOICE prompt names
 * none of them — on that engine the voice model has no tools at all, and a tool
 * name leaking into its instructions is how it starts narrating ("let me log
 * that"). Additive: the set itself is unchanged.
 */
export const HEATHER_2_PRODUCTION_TOOL_NAMES = new Set([
  'verify_patient_identity',
  'record_third_party_permission',
  'record_contact_preferences', // Block 12: only advertised on the call_0 variant (see buildRealtimeTools)
  'record_followup_appointment_status', // Block 20: ED-discharge calls, plus HF calls when FEATURE_APPOINTMENT_LOOP is on (see buildRealtimeTools)
  'record_appointment_availability', // Coordinator booking: HF calls when FEATURE_COORDINATOR_BOOKING is on (see buildRealtimeTools)
  'create_escalation',
  'triage_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'set_next_call_time',
  'resolve_escalation',
  'confirm_escalation_outcome',
  'update_appointment',
  'reroute_call',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  // Required by the end_conversation protocol-completion gate: `appointments`
  // has no tool that auto-resolves it, so without this tool the gate could
  // never be satisfied on the phone path and no call could hang up.
  'mark_checklist_topic',
  'query_patient_education',
  // Filtered by FEATURE_MEDICINE_REFERENCE in buildRealtimeTools, so this is
  // dark until the flag is on.
  'lookup_medicine',
  'get_patient_context',
  'get_patient_memory_topic',
  'select_motivational_strategy',
  'build_motivational_question',
  'send_care_team_summary',
  'end_conversation',
]);

/**
 * Identity gate challenge block (WCM compliance). Appended to the PHI-free
 * greeting prompt while the caller is unverified. The patient's name and DOB are
 * deliberately NOT included here — the agent must elicit them from the caller and
 * verify against the record via `verify_patient_identity` before any PHI loads.
 */
/**
 * Third-party / caregiver permission branch (CC-7), appended to the identity
 * challenge block when FEATURE_THIRD_PARTY_GATE is on. Wording is draft D-1
 * pending Dr. Daniels sign-off — kept as exported constants so approved copy
 * can be swapped in without touching the gate logic.
 */
export const THIRD_PARTY_GATE_BLOCK_EN = `=== IF THE CALLER IS NOT THE PATIENT ===
- If the person says they are NOT the patient (a family member, caregiver, or anyone else), do not try to verify the patient's name and date of birth with them.
- Say: "Thanks for letting me know. May I ask how you're related to them?" and note the relationship.
- Then ask: "Do you have their permission to talk about their medical information?"
- Call the record_third_party_permission tool with the relationship and whether they clearly said yes.
- A clear verbal "yes" is sufficient. If the answer is no, unsure, or evasive, treat it as no permission.
- Without permission: do not discuss or confirm ANY medical detail. Say: "No problem — I'm not able to discuss medical details, but I can have the care team follow up, or call back when they're available." Then wrap up politely and call end_conversation.`;

export const THIRD_PARTY_GATE_BLOCK_ES = `=== SI QUIEN LLAMA NO ES EL/LA PACIENTE ===
- Si la persona dice que NO es el/la paciente (un familiar, cuidador u otra persona), no intente verificar el nombre y la fecha de nacimiento del paciente con esa persona.
- Diga: "Gracias por avisarme. ¿Me puede decir cuál es su relación con el/la paciente?" y tome nota de la relación.
- Luego pregunte: "¿Tiene usted el permiso del/de la paciente para hablar de su información médica?"
- Llame a la herramienta record_third_party_permission con la relación y si dijeron claramente que sí.
- Un "sí" verbal claro es suficiente. Si la respuesta es no, insegura o evasiva, trátela como que no hay permiso.
- Sin permiso: no comente ni confirme NINGÚN detalle médico. Diga: "No hay problema — no puedo hablar de detalles médicos, pero puedo pedir que el equipo de atención haga seguimiento, o llamar cuando el/la paciente esté disponible." Luego despídase amablemente y llame a end_conversation.`;

/**
 * CC-9 transfer policy block (flag-gated). Wording is draft D-2 pending
 * Dr. Daniels sign-off — exported constants so approved copy can be swapped
 * without touching the gate logic.
 */
export const CALL_TRANSFER_POLICY_BLOCK_EN = `=== CONNECTING TO A HUMAN (reroute_call) ===
- Offer to connect the patient ONLY in a RED-zone moment or when they explicitly ask to speak with a person. Do not offer routinely.
- Ask first: "Would you like me to connect you right now to your care team?" Only call reroute_call with patientConsented=true after a clear yes.
- If they decline, continue the call normally and make sure the care team is alerted through the escalation tool instead.
- NEVER offer to dial 911 for the patient and never transfer for a 911-level emergency — coach them to hang up and call 911 themselves.`;

export const CALL_TRANSFER_POLICY_BLOCK_ES = `=== CONECTAR CON UNA PERSONA (reroute_call) ===
- Ofrezca conectar al/a la paciente SOLO en un momento de zona ROJA o cuando pidan explícitamente hablar con una persona. No lo ofrezca de forma rutinaria.
- Pregunte primero: "¿Quiere que le conecte ahora mismo con su equipo de atención?" Solo llame a reroute_call con patientConsented=true tras un sí claro.
- Si dicen que no, continúe la llamada con normalidad y asegúrese de alertar al equipo mediante la herramienta de escalación.
- NUNCA ofrezca marcar el 911 por el/la paciente y nunca transfiera en una emergencia de nivel 911 — indíquele que cuelgue y llame al 911.`;

/**
 * ED addendum to the transfer policy. The base block speaks of "your care
 * team", which on an ED pilot call points at the wrong destination — the right
 * one is the ED follow-up office. One extra sentence rather than a parallel
 * block, so there is a single transfer policy in the system.
 */
const ED_TRANSFER_TARGET_LINE_EN =
  '- On this ED follow-up call, the human to connect to is the emergency department follow-up office: ask "Would you like me to connect you right now to the emergency department follow-up office?" and pass target=ed_follow_up_office. The 911 rule above is unchanged — never transfer a 911-level emergency.';
const ED_TRANSFER_TARGET_LINE_ES =
  '- En esta llamada de seguimiento de urgencias, la persona a quien conectar es la oficina de seguimiento de urgencias: pregunte "¿Quiere que le conecte ahora mismo con la oficina de seguimiento de urgencias?" y use target=ed_follow_up_office. La regla del 911 no cambia — nunca transfiera una emergencia de nivel 911.';

function buildCallTransferPromptBlock(
  language: 'en' | 'es',
  options?: { edFollowUpOffice?: boolean }
): string {
  const base = language === 'es' ? CALL_TRANSFER_POLICY_BLOCK_ES : CALL_TRANSFER_POLICY_BLOCK_EN;
  if (!options?.edFollowUpOffice) return base;
  return `${base}\n${language === 'es' ? ED_TRANSFER_TARGET_LINE_ES : ED_TRANSFER_TARGET_LINE_EN}`;
}

/** CC-14 prompt nudge — see apptConfirmBlock at the call site. */
function buildApptConfirmPromptBlock(language: 'en' | 'es'): string {
  if (language === 'es') {
    return `=== CAMBIOS DE CITAS ===
- Si el/la paciente menciona que una cita se movió, se reprogramó o cambió, repita el cambio para confirmarlo ("Entonces su cita de cardiología se movió al 24 a las 2 de la tarde — ¿entendí bien?").
- Cuando lo confirmen, registre el cambio con la herramienta update_appointment.
- Diga que el equipo de atención confirmará la actualización — nunca que ya está actualizada.`;
  }
  return `=== APPOINTMENT CHANGES ===
- If the patient mentions an appointment moved, was rescheduled, or changed, restate the change back to confirm ("So your cardiology appointment moved to the 24th at 2 pm — did I get that right?").
- Once they confirm, record it with the update_appointment tool.
- Say the care team will confirm the update — never say it is already updated.`;
}

function buildThirdPartyGateBlock(language: 'en' | 'es'): string {
  if (!isFeatureEnabled('FEATURE_THIRD_PARTY_GATE')) return '';
  return `\n\n${language === 'es' ? THIRD_PARTY_GATE_BLOCK_ES : THIRD_PARTY_GATE_BLOCK_EN}`;
}

function buildIdentityChallengeBlock(language: 'en' | 'es'): string {
  if (language === 'es') {
    return `=== VERIFICACIÓN DE IDENTIDAD (OBLIGATORIO PRIMERO) ===
- Antes de hablar de CUALQUIER información de salud, medicamento, diagnóstico o detalle del expediente, debe confirmar la identidad de la persona.
- Pida amablemente su nombre completo y su fecha de nacimiento.
- Luego llame a la herramienta verify_patient_identity con lo que dijeron (spokenName y spokenDob).
- No mencione ningún nombre, fecha de nacimiento, medicamento ni detalle clínico hasta que la herramienta confirme la identidad.
- Si la herramienta indica que no coincide, pida que repitan e intente de nuevo según las instrucciones que devuelva.${buildThirdPartyGateBlock('es')}`;
  }
  return `=== IDENTITY VERIFICATION (REQUIRED FIRST) ===
- Before discussing ANY health information, medication, diagnosis, or record detail, you MUST confirm who you are speaking with.
- Politely ask for their full name and their date of birth.
- Then call the verify_patient_identity tool with what they said (spokenName and spokenDob).
- Do not state any name, date of birth, medication, or clinical detail until the tool confirms their identity.
- If the tool reports no match, ask them to repeat and try again per the instructions it returns.${buildThirdPartyGateBlock('en')}`;
}

/**
 * ED-discharge at-home calls (P0-3, Sept 28): the opening Heather uses until
 * verify_patient_identity passes. Shared with the realtime bootstrap prompt so
 * the first words and the enriched gate prompt agree. PHI-free on purpose: no
 * emergency department, hospital visit, diagnosis or patient name.
 */
export const ED_IDENTITY_GATE_OPENING = {
  en: 'Hi, this is Heather, an AI care companion calling on behalf of your care team. Before we go on, could you please tell me your full name and date of birth?',
  es: 'Hola, soy Heather, una asistente de cuidado con IA, y llamo de parte de su equipo de atención. Antes de continuar, ¿me podría decir su nombre completo y su fecha de nacimiento?',
} as const;

/**
 * The ED context for THIS call: the per-patient context plus the per-call
 * returning-caller flag, so the GREETING stage opens with "it's Heather again"
 * once a voice call is on file (Oct 14, 2026). A first call returns the
 * patient's context object unchanged.
 */
function edContextForCall(
  context: EdDischargeContext | undefined,
  isReturningCheckIn: boolean
): EdDischargeContext | undefined {
  return context && isReturningCheckIn ? { ...context, returningCaller: true } : context;
}

/**
 * The PHI-free prompt an at-home ED call runs while the caller is unverified.
 * The HF gate prompt (buildRealtimeAutoInstructions, identityVerified false) is
 * the heart-failure realtime prompt minus the patient summary — "a care
 * companion for patients with heart failure", the HF agenda and HF escalation
 * examples — so it is not usable on the ED lane. The identity mechanics are
 * the same block HF uses (buildIdentityChallengeBlock).
 */
function buildEdIdentityGatePrompt(
  language: 'en' | 'es',
  options: { escalationMode: VoiceEscalationMode; caregiverPrimary?: CaregiverPrimaryContext }
): string {
  const escalationTool =
    options.escalationMode === 'assistant_tools'
      ? 'create_escalation'
      : options.escalationMode === 'triage_tool'
        ? 'triage_escalation'
        : null;
  const es = language === 'es';
  const lines = es
    ? [
        'Eres Heather y llamas de parte del equipo de atención del paciente.',
        '',
        '=== SALUDO (PRIMERO LA IDENTIDAD) ===',
        `- Preséntate en una frase corta y pide su nombre completo y su fecha de nacimiento: "${ED_IDENTITY_GATE_OPENING.es}"`,
        '- Hasta que se confirme su identidad, no digas por qué llamas más allá de que es una llamada de seguimiento de su equipo de atención: ninguna visita, lugar de atención, condición, medicamento, cita ni el nombre de nadie.',
        '- Cada turno, una o dos frases cortas; luego detente y espera su respuesta.',
        '- Si no es buen momento, o el/la paciente no está disponible, no compartas ningún detalle: ofrece volver a llamar (create_scheduled_appointment) o despídete y termina con end_conversation.',
        '',
        buildIdentityChallengeBlock(language),
        '',
        '=== SI DESCRIBE UNA EMERGENCIA ===',
        '- Esto aplica antes de confirmar la identidad. Si describe una emergencia (dolor de pecho, dificultad para respirar, desmayo, confusión), dile que cuelgue y llame al nueve-uno-uno ahora.',
        ...(escalationTool
          ? [`- Luego llama a ${escalationTool} con lo que dijo. No digas que se avisó a alguien hasta que la herramienta lo confirme.`]
          : []),
      ]
    : [
        "You are Heather, calling on behalf of the patient's care team.",
        '',
        '=== GREETING (IDENTITY FIRST) ===',
        `- Introduce yourself in one short sentence and ask for their full name and date of birth: "${ED_IDENTITY_GATE_OPENING.en}"`,
        '- Until their identity is confirmed, say nothing about why you are calling beyond a follow-up call from their care team: no visit, place of care, condition, medicine, appointment, or anyone\'s name.',
        '- Keep each turn to one or two short sentences, then stop and wait for their answer.',
        '- If it is not a good time, or the patient is not available, share no details: offer to call back (create_scheduled_appointment) or say goodbye and end with end_conversation.',
        '',
        buildIdentityChallengeBlock(language),
        '',
        '=== IF THEY DESCRIBE AN EMERGENCY ===',
        '- This applies before identity is confirmed. If they describe an emergency (chest pain, trouble breathing, fainting, confusion), tell them to hang up and call nine-one-one now.',
        ...(escalationTool
          ? [`- Then call ${escalationTool} with what they said. Do not say anyone was alerted until the tool confirms it.`]
          : []),
      ];
  if (options.caregiverPrimary) {
    lines.push('', buildCaregiverPrimaryBlock(language, options.caregiverPrimary, { identityVerified: false }));
  }
  return lines.join('\n');
}

function getRealtimeToolDescription(
  name: string,
  description: string,
  profile: RealtimeToolDescriptionProfile,
  escalationMode: VoiceEscalationMode
): string {
  if (profile !== 'heather_2') {
    return description;
  }

  const directCreate = escalationMode === 'assistant_tools';
  const descriptions: Record<string, string> = {
    verify_patient_identity:
      'Verify caller identity before any PHI. Call after collecting spoken full name and date of birth. Do not disclose patient details until the result confirms identity; if it fails, follow the result instructions.',
    record_third_party_permission:
      "Record a non-patient caller's relationship and whether they have the patient's permission to discuss medical information. Call after asking the permission question and before any health detail; if permission is denied or unclear, keep all details withheld and follow the result instructions.",
    triage_escalation:
      'Use for possible RED/YELLOW symptoms or medication safety concerns, including a confirmed missed HF dose today, repeated misses, not taking prescribed heart medicines, running out, possible double-dosing, or taking none/all of their heart medicines. General forgetfulness without a confirmed current miss is a barrier to clarify, coach, and document rather than an alert. Send concise evidence, red flags, baseline/new-or-worse status, associated symptoms, and only volunteered vitals/device data. Follow patientMessage and nextQuestion exactly; do not say the care team was alerted until the result confirms created, duplicate_existing, or emergency guidance.',
    create_escalation:
      'Create an urgent or emergency care-team alert after the patient reports a concerning issue that meets escalation criteria. First consider every finding in the current statement and choose the highest applicable severity. For one clinical episode, create one alert and include lower-severity findings as associated evidence. Call without first claiming or promising an alert. Read the result: only created or duplicate_existing confirms the concern is recorded. Acknowledge that outcome once, then use returned guidance for one focused follow-up. On error, say follow-up is needed without claiming anyone was alerted. Unless the alert is an emergency, raising it does not end the check-in: after the follow-up, return to the agenda and cover every remaining topic — medications, appointments, fluids — including anything carried over from the last call. A handled concern replaces none of those questions.',
    log_daily_weight:
      `Always silently log a complete patient-reported weight, including when it is reported with emergency symptoms; preferably call this alongside the emergency escalation and never delay emergency action. Do not say you are logging or comparing. Read the result before speaking. If needsConfirmation is true, ask the patient to repeat or confirm the number and wait; call again with confirmedByPatient=true and the exact returned confirmationId only after explicit confirmation. Its recommended urgency applies to weight alone: if the same statement has an emergency finding or an emergency alert already covers the clinical episode, keep one emergency alert, include weight as evidence, and do not speak or create a second urgent weight escalation. Otherwise, if escalationRecommended is true, ${
        directCreate
          ? 'call create_escalation for the weight concern without an alert claim, wait for its result, then acknowledge a confirmed success once.'
          : 'route the concern through triage_escalation in the same turn.'
      }`,
    log_medication_adherence:
      'Silently record medication taken/missed only after the patient clearly confirms a medication and whether it was taken. Do not infer a miss from general forgetfulness or uncertainty; clarify what happened today first. Do not narrate the write. A confirmed missed HF dose today, repeated misses, possible double-dosing, running out, stopping, or associated symptoms warrants the appropriate medication safety escalation; a general memory barrier without a confirmed current miss should be coached and documented without an alert. Block 10: if the medicine was NOT picked up or started because of an access barrier, pass taken=false WITH notTakenReason (denied_by_insurance | prior_auth_required | cost | transportation | pharmacy_stockout | other) and a short reasonDetail; if they are running low, pass needsRefill=true. Either raises the care-team refill task for you — do not add a separate create_escalation for the same medicine, and never tell the patient to call the pharmacy. On a later call, when they confirm a requested refill arrived, pass refillReceived=true to close the loop.',

    log_symptom_report:
      'Record a symptom the patient reports on this call that does NOT meet escalation criteria (stable, mild, improving, or resolved). Call it silently. If the symptom is concerning, worsening, or an emergency sign, use triage_escalation / create_escalation instead.',
    query_patient_education:
      'Use only when a patient asks for patient-safe education or care-navigation guidance not already answered by the compact context. A short spoken preamble is okay; summarize plainly and do not diagnose, interpret tests, or expose internal alert rules.',
    get_patient_context:
      'Retrieve a focused chart/profile section only when needed and not already present in the compact patient summary. Do not call preemptively and do not narrate the lookup; use the returned details cautiously.',
    get_patient_memory_topic:
      'Retrieve prior-call topic memory only when it would directly help the current turn, such as recurring barriers, support, preferences, motivators, or open loops. Use it as context, not as certain fact if the patient sounds unsure.',
    create_scheduled_appointment:
      'Schedule an automated Heather callback or visit request whenever the patient asks to be called back later or agrees to a specific timing. You CAN arrange callbacks — the care system places the call — so never tell the patient you cannot call them. Capture natural-language timing in suggestedDate ("in 10 minutes", "tomorrow"), set patientConfirmed accurately, and do not claim scheduling succeeded until the tool confirms it.',
    update_appointment:
      'Record a patient-reported change to an EXISTING appointment (moved/rescheduled). First restate the change back ("So your cardiology appointment moved to the 24th at 2pm — did I get that right?") and get their confirmation, then call this. The care team reviews and applies it — say the care team will confirm the update, never that it is already changed.',
    reroute_call:
      'Connect the call to a human. Offer only in a RED-zone moment or on explicit patient request; ask "Would you like me to connect you right now to your care team?" and call this with patientConsented=true only after a clear yes. Pick the target: care_team (default), ed_follow_up_office for recent-ED-visit concerns, or call_center for scheduling/administrative requests. Never dial or offer to dial 911 — coach the patient to hang up and call 911 themselves.',
    select_motivational_strategy:
      'Use during coaching/adherence barriers when choosing a motivational interviewing approach would improve the next response. Treat output as guidance, not text to read verbatim.',
    build_motivational_question:
      'Use during coaching when a specific MI-style follow-up question would help. Treat examples as style guidance and produce one brief, patient-specific question.',
    send_care_team_summary:
      'Call near wrap-up after speaking the summary and agreeing on a concrete next step. Document key clinical points, escalations, barriers, and tasks. Use scheduling fields only for actual confirmed scheduling or callback outcomes.',
    end_conversation:
      'End the live call only after the spoken summary, agreed action or next step, care-team summary, warm goodbye, and the patient explicitly says goodbye or confirms there is nothing else. Wait after your farewell; if the patient continues, respond instead of ending. Set farewell_spoken=true only if the farewell was already spoken.',
  };

  return descriptions[name] || description;
}

/**
 * GPT-Live engine: the identity-gate tools, built from the production catalog,
 * for a call whose enrichment has not landed (no phase config yet). Without it
 * the backend would start with no way to verify identity or end the call.
 */
export function buildLiveGateFallbackTools(escalationMode: VoiceEscalationMode) {
  return buildRealtimeTools(
    new Set(['verify_patient_identity', 'record_third_party_permission', 'end_conversation', 'reroute_call']),
    escalationMode,
    'heather_2'
  );
}

function buildRealtimeTools(
  toolNames: Set<string>,
  escalationMode: VoiceEscalationMode,
  descriptionProfile: RealtimeToolDescriptionProfile = 'default',
  options: {
    callVariant?: string | null;
    edDischarge?: boolean;
    /** FEATURE_ED_EPISODE_TRACKING: an ED patient in a tracking org (flag re-read at use). */
    edEpisodeTracking?: boolean;
    /**
     * ED transitions (dark): the call belongs to the transitions lane — the
     * patient is on the `ed_transitions_7day` preset, or this is the in-ED
     * intro (callVariant 'ed_intro'), which only that lane schedules.
     *
     * The flag alone is NOT sufficient to advertise a transitions tool: a WCM
     * study-arm ED call in an org that flipped the flag must never gain one.
     * Undefined/false therefore means "do not advertise", which is why every
     * pre-existing caller is unchanged.
     */
    edTransitionsLane?: boolean;
    /**
     * FEATURE_WOUND_CARE_PROTOCOL: a wound care call. Swaps in the follow-up
     * tool schema that carries appointmentType (incl. wound_check), which the
     * wound stages ask Heather to use. Undefined/false = unchanged.
     */
    woundCare?: boolean;
  } = {}
) {
  return getPatientFacingAITools()
    .filter((tool) => toolNames.has(tool.function.name))
    .filter((tool) => {
      // Block 12: the Call 0 write-back tool exists only on the setup call.
      if (tool.function.name === 'record_contact_preferences') {
        return isCallZeroVariant(options.callVariant);
      }
      // Block 20: follow-up appointment status started as an ED-discharge
      // measure; FEATURE_APPOINTMENT_LOOP extends it to HF calls so Heather can
      // record the follow-up plan (booked | needs_booking | barrier) on the
      // regular check-in too.
      if (tool.function.name === 'record_followup_appointment_status') {
        return (
          options.edDischarge === true ||
          isFeatureEnabled('FEATURE_APPOINTMENT_LOOP') ||
          // The follow-up loop's attendance question needs the tool to land its answer.
          isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP')
        );
      }
      // Coordinator booking: capture patient availability so the post-call sweep
      // can dial the coordinator to book. Dark until the flag is on.
      if (tool.function.name === 'record_appointment_availability') {
        // P0-4 step 4 (Sept 28): not on an ED-discharge call. Its schema asks
        // for "this week and next", and a recorded availability opens the
        // request the post-call coordinator sweep dials; an ED patient books
        // their own follow-up. The dark ED transitions lane keeps it (routing
        // parks a request that this tool fills). HF unchanged.
        if (
          options.edDischarge === true &&
          !(options.edTransitionsLane === true && isFeatureEnabled('FEATURE_ED_TRANSITIONS'))
        ) {
          return false;
        }
        return isFeatureEnabled('FEATURE_COORDINATOR_BOOKING');
      }
      if (tool.function.name === 'create_escalation') {
        return escalationMode === 'assistant_tools';
      }
      if (tool.function.name === 'triage_escalation') {
        return escalationMode === 'triage_tool';
      }
      if (tool.function.name === 'record_third_party_permission') {
        return isFeatureEnabled('FEATURE_THIRD_PARTY_GATE');
      }
      if (tool.function.name === 'update_appointment') {
        return isFeatureEnabled('FEATURE_APPT_CONFIRM');
      }
      if (tool.function.name === 'reroute_call') {
        return isFeatureEnabled('FEATURE_CALL_TRANSFER');
      }
      if (tool.function.name === 'confirm_escalation_outcome') {
        return isFeatureEnabled('FEATURE_VERIFICATION_CALLBACK');
      }
      // The prompt nudge to call lookup_medicine already ships to voice behind
      // FEATURE_MEDICINE_REFERENCE, but the tool itself was in no voice
      // allowlist — so with the flag on Heather was told to call a tool she did
      // not have and answered from parametric knowledge instead. Gate the tool
      // on the same flag as the nudge so the two turn on together.
      if (tool.function.name === 'lookup_medicine') {
        return isFeatureEnabled('FEATURE_MEDICINE_REFERENCE');
      }
      return true;
    })
    .map((tool) => {
      // ED transitions (FEATURE_ED_TRANSITIONS, dark): the transitions lane needs
      // record_followup_appointment_status to say WHICH visit (appointmentType /
      // specialty) so the observation can close the right follow-up requirement.
      //
      // A TOOL SCHEMA IS PART OF THE PROMPT, and this tool is also advertised on
      // HF check-ins and on the WCM study ED arms. So the two extra properties
      // are swapped in only under the same three conditions as the coverage
      // tool — an ED-discharge call, on the transitions lane, with the flag on.
      // HF and WCM study schemas stay byte-identical with the flag on OR off.
      if (
        tool.function.name === 'record_followup_appointment_status' &&
        options.edDischarge === true &&
        options.edTransitionsLane === true &&
        isFeatureEnabled('FEATURE_ED_TRANSITIONS')
      ) {
        return getAppointmentStatusTool({ edTransitionsLane: true });
      }
      // FEATURE_WOUND_CARE_PROTOCOL: the wound call records which visit
      // (wound_check vs pcp). Only on a wound care call.
      if (
        tool.function.name === 'record_followup_appointment_status' &&
        options.edDischarge === true &&
        options.woundCare === true
      ) {
        return getAppointmentStatusTool({ edTransitionsLane: true });
      }
      // FEATURE_ED_EPISODE_TRACKING: the WCM ED pilot tracks which visit too.
      if (
        tool.function.name === 'record_followup_appointment_status' &&
        options.edDischarge === true &&
        options.edEpisodeTracking === true &&
        isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING')
      ) {
        return getAppointmentStatusTool({ edEpisodeTracking: true });
      }
      return tool;
    })
    .map((tool) => ({
      type: 'function' as const,
      name: tool.function.name,
      description: getRealtimeToolDescription(
        tool.function.name,
        tool.function.description || '',
        descriptionProfile,
        escalationMode
      ),
      parameters: tool.function.parameters || {},
    }));
}

/**
 * The set of tool names the prompt builder is willing to render documentation for.
 * Anything outside this set is dropped silently. Used to keep the prompt-rendered
 * tool list strictly in sync with the realtime session's actual `tools`
 * registration.
 */
const RENDERABLE_TOOL_NAMES: ReadonlySet<ToolInstructionName> = new Set([
  'create_escalation',
  'triage_escalation',
  'create_scheduled_appointment',
  'schedule_patient_message',
  'resolve_escalation',
  'log_daily_weight',
  'log_medication_adherence',
  'log_symptom_report',
  'mark_checklist_topic',
  'query_patient_education',
  'query_clinical_knowledge',
  'get_patient_context',
  'get_patient_memory_topic',
  'select_motivational_strategy',
  'build_motivational_question',
  'send_care_team_summary',
  'end_conversation',
]);

function toRenderableToolNames(
  toolNames: Set<string>,
  escalationMode: VoiceEscalationMode
): ToolInstructionName[] {
  return Array.from(toolNames)
    .filter((name) => {
      if (name === 'create_escalation') return escalationMode === 'assistant_tools';
      if (name === 'triage_escalation') return escalationMode === 'triage_tool';
      if (name === 'record_third_party_permission') return isFeatureEnabled('FEATURE_THIRD_PARTY_GATE');
      if (name === 'update_appointment') return isFeatureEnabled('FEATURE_APPT_CONFIRM');
      if (name === 'reroute_call') return isFeatureEnabled('FEATURE_CALL_TRANSFER');
      return true;
    })
    .filter((name): name is ToolInstructionName =>
      RENDERABLE_TOOL_NAMES.has(name as ToolInstructionName)
    );
}

const ALLOWED_REASONING_EFFORTS: ReadonlySet<RealtimeReasoningEffort> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);

function readReasoningEffortEnv(name: string): RealtimeReasoningEffort | undefined {
  const value = process.env[name]?.trim()?.toLowerCase();
  if (!value) return undefined;
  return ALLOWED_REASONING_EFFORTS.has(value as RealtimeReasoningEffort)
    ? (value as RealtimeReasoningEffort)
    : undefined;
}

const DEFAULT_PHASE_REASONING_EFFORT: Record<VoiceConversationPhase, RealtimeReasoningEffort> = {
  greeting: 'minimal',
  assessment: 'low',
  behavioral: 'low',
  coaching: 'high',
  wrap_up: 'low',
};

const PHASE_VOICE_STYLE: Record<VoiceConversationPhase, RealtimeVoiceStyle> = {
  greeting: { mood: 'warm', description: 'warm, welcoming, unhurried' },
  assessment: { mood: 'measured', description: 'calm, attentive, clinically careful' },
  behavioral: {
    mood: 'empathetic',
    description: 'empathetic, encouraging, judgment-free',
  },
  coaching: {
    mood: 'empathetic',
    description: 'warm, motivational, unhurried — match patient energy',
  },
  wrap_up: { mood: 'upbeat', description: 'upbeat, encouraging, clear next steps' },
};

/**
 * Resolve the reasoning effort for a phase: explicit per-phase env > global env >
 * compiled default mapping.
 */
export function resolvePhaseReasoningEffort(
  phase: VoiceConversationPhase
): RealtimeReasoningEffort {
  const envName = `OPENAI_REALTIME_REASONING_EFFORT_${phase.toUpperCase()}`;
  return (
    readReasoningEffortEnv(envName) ||
    readReasoningEffortEnv('OPENAI_REALTIME_REASONING_EFFORT') ||
    DEFAULT_PHASE_REASONING_EFFORT[phase]
  );
}

export function resolvePhaseVoiceStyle(phase: VoiceConversationPhase): RealtimeVoiceStyle {
  return PHASE_VOICE_STYLE[phase];
}

/**
 * Build the "deferred" enrichment block previously dropped from the lean
 * bootstrap prompt to keep time-to-first-audio low. With GPT-Realtime-2's 128K
 * context window we can safely append these sections to non-greeting phases
 * via the mid-call session.update without paying the cold-start cost.
 *
 * The greeting phase intentionally does not receive this block (latency wins
 * still come from the lean bootstrap path).
 */
function buildCallbackSchedulingBlock(language: 'en' | 'es'): string {
  if (language === 'es') {
    return `=== DEVOLVER LLAMADA / CONTINUAR DESPUÉS ===
Si el paciente pide que le llames en unos minutos u otra hora, NO digas que no puedes llamar.
Si ya dio una hora ("en dos minutos", "mañana por la tarde"), NO respondas primero con una promesa hablada.
1. Llama create_scheduled_appointment con appointmentType follow_up_visit, patientConfirmed true, y suggestedDate con su frase ("in 2 minutes", "tomorrow", etc.).
2. Espera el resultado de la herramienta.
3. Solo después confirma brevemente que llamarás entonces y ofrece terminar esta llamada si lo prefieren.
Nunca digas "lo programaré" o "recibirá una llamada" antes de que la herramienta confirme.`;
  }

  return `=== CALLBACK / CALL LATER ===
If the patient asks you to call back in a few minutes or at another time, do NOT say you cannot place outbound calls.
If they already gave timing ("in two minutes", "tomorrow afternoon"), do NOT answer first with a spoken promise.
1. Call create_scheduled_appointment with appointmentType follow_up_visit, patientConfirmed true, and suggestedDate capturing their delay ("in 2 minutes", "tomorrow afternoon", etc.).
2. Wait for the tool result.
3. Only then briefly confirm you will call then and offer to end this call if they prefer.
Never say "I'll set that up" or "you'll get a call" before the tool confirms.`;
}

const ASSESSMENT_WEIGHT_DRILLDOWN_EN = `=== WEIGHT DRILLDOWN (assessment only — weight, not fluid/salt intake) ===
- Start with ONE clarifying question about weight (examples):
  - What was your weight this morning, or when did you last weigh yourself?
  - Has it been trending up, down, or steady compared to your usual?
- Do not ask about fluid intake, thirst, sodium, or salt restriction in this phase.
- When the patient gives a weight: call log_daily_weight in the same turn with NO spoken preamble (never say "let me log that," "I'll note that," or that you are comparing weights). Wait for the tool result before speaking.
- If the tool shows escalationRecommended: call create_escalation without first claiming an alert, wait for its result, then acknowledge a confirmed success once and use ACTIVE ESCALATION for swelling/breathing follow-ups. If the tool fails, state that follow-up is needed without claiming anyone was alerted. If no escalation is recommended, acknowledge in a few words and ask the next check-in question in the same breath — the acknowledgement must never be the whole turn, because standing alone after the tool's pause it lands as dead air. Never call a rise good news.`;

const ASSESSMENT_WEIGHT_DRILLDOWN_ES = `=== ANÁLISIS DE PESO (solo evaluación — peso, no líquidos/sal) ===
- Empieza con UNA pregunta aclaratoria sobre el peso (ejemplos):
  - ¿Cuál fue su peso esta mañana, o cuándo fue la última vez que se pesó?
  - ¿Ha estado subiendo, bajando o estable comparado con lo habitual?
- No pregunte sobre ingesta de líquidos, sed, sodio ni restricción de sal en esta fase.
- Cuando el paciente dé un peso: llamar log_daily_weight en el mismo turno SIN preámbulo hablado (nunca "voy a anotarlo" ni que compara pesos). Espere el resultado de la herramienta antes de hablar.
- Si escalationRecommended: llame create_escalation sin afirmar primero que envió una alerta, espere el resultado y solo entonces reconozca una confirmación exitosa una vez. Si falla, diga que se necesita seguimiento sin afirmar que avisó al equipo. Luego use ACTIVE ESCALATION para el seguimiento. Si no, reconozca en pocas palabras y haga la siguiente pregunta del chequeo en la misma intervención: el acuse de recibo nunca puede ser el turno completo, porque solo, tras la pausa de la herramienta, suena a silencio muerto. Nunca diga que una subida de peso es buena noticia.`;

const ASSESSMENT_CLINICAL_PROTOCOLS_EN = `=== HF CHECK-IN AGENDA (assessment — prioritize; don't ask all at once) ===
A) NEW CONCERNS / SYMPTOMS: Ask one open question: "${HF_OPENING_CHECKIN_QUESTION_EN}" Clear no → mark_checklist_topic symptoms patient_stable; do not walk through chest pain, breathing, swelling, or fatigue. If they report symptoms → brief follow-up only as needed, then mark covered. Nine-one-one / ER first for severe breathing at rest, chest pain, fainting, or confusion.
B) WEIGHT CHANGES (weight only in this phase): weighed today or since yesterday? Trend. Use log_daily_weight when appropriate. If they have NOT been weighing themselves: briefly motivate a daily morning weigh-in (same scale, same time, light clothes) and keeping a simple record — then mark the topic and move on. Do not ask about fluid or salt intake here.
Medications and the follow-up appointment come LATER in the call (behavioral phase) — do not run the medication review here.`;

const ASSESSMENT_CLINICAL_PROTOCOLS_ES = `=== AGENDA DE CHEQUEO DE IC (evaluación — priorizar; no preguntar todo a la vez) ===
A) PREOCUPACIONES NUEVAS / SÍNTOMAS: Una pregunta abierta: "${HF_OPENING_CHECKIN_QUESTION_ES}" NO claro → mark_checklist_topic síntomas patient_stable; no recorras dolor de pecho, respiración, hinchazón ni fatiga. Si reportan síntomas → seguimiento breve solo si hace falta, luego marca covered. Nueve-uno-uno / urgencias primero si reportan dificultad respiratoria severa en reposo, dolor de pecho, desmayo o confusión.
B) CAMBIOS DE PESO (solo peso en esta fase): ¿se ha pesado hoy o desde ayer? Tendencia. Usar log_daily_weight cuando corresponda. Si NO se ha estado pesando: motiva brevemente pesarse cada mañana (misma báscula, misma hora, ropa ligera) y llevar un registro simple — luego marca el tema y continúa. No preguntar sobre líquidos o sal aquí.
Los medicamentos y la cita de seguimiento vienen DESPUÉS en la llamada (fase conductual) — no hagas la revisión de medicamentos aquí.`;

function buildDeferredEnrichmentBlock(
  language: 'en' | 'es',
  phase: VoiceConversationPhase
): string {
  const sections = getPromptSections(language);
  const isSpanish = language === 'es';
  const parts: string[] = [];

  parts.push(sections.channelConsent);
  parts.push('');
  parts.push(buildCallbackSchedulingBlock(language));
  parts.push('');
  parts.push(sections.healthLiteracy);
  parts.push('');
  if (phase === 'assessment') {
    parts.push(isSpanish ? ASSESSMENT_CLINICAL_PROTOCOLS_ES : ASSESSMENT_CLINICAL_PROTOCOLS_EN);
    parts.push('');
  }
  parts.push(sections.medDrilldown);
  parts.push('');
  if (phase === 'assessment') {
    parts.push(isSpanish ? ASSESSMENT_WEIGHT_DRILLDOWN_ES : ASSESSMENT_WEIGHT_DRILLDOWN_EN);
  } else {
    parts.push(sections.weightDrilldown);
  }
  parts.push('');
  if (phase !== 'assessment') {
    parts.push(sections.fluidSaltDrilldown);
    parts.push('');
  }

  if (phase === 'coaching' || phase === 'behavioral') {
    parts.push(sections.motivation);
    parts.push('');
  }

  parts.push(sections.educationRules);
  parts.push('');
  parts.push(sections.responseTemplate);
  parts.push('');

  if (phase === 'wrap_up' || phase === 'coaching') {
    parts.push(sections.sessionEnding);
    parts.push('');
  }

  const header = language === 'es'
    ? '=== CONTEXTO ENRIQUECIDO POST-SALUDO ==='
    : '=== POST-GREETING ENRICHED CONTEXT ===';

  return `${header}\n${parts.join('\n').trim()}`;
}

export function buildVoicePhaseConfigSet(options: {
  language: 'en' | 'es';
  diseasePhase?: string;
  patientContext?: PatientContext;
  callGuidance?: string;
  sessionInstructions?: string;
  direction?: 'inbound' | 'outbound';
  escalationMode?: VoiceEscalationMode;
  callAgenda?: CallAgenda;
  waitForCallerFirst?: boolean;
  /**
   * True from the patient's second voice check-in onward. Swaps the greeting's
   * mandatory opening for the short "it's Heather again" line so returning
   * patients don't sit through the full first-call introduction every time.
   */
  isReturningCheckIn?: boolean;
  /**
   * Clinical protocol for the per-phase prompt text. Defaults to 'hf' so every
   * existing caller is byte-for-byte unchanged. 'ed_discharge' swaps only the
   * five base prompt strings (greeting/assessment/behavioral/coaching/wrap_up)
   * for the ED-discharge draft; tools, reasoning, voice style, and all wrapping
   * are reused. Falls back to 'hf' if 'ed_discharge' is requested without an
   * edDischargeContext, so a mis-wire can never produce empty ED prompts.
   */
  protocol?: VoiceProtocol;
  edDischargeContext?: EdDischargeContext;
  /** ED pilot: selects the clinical diagnosis module appended per phase. */
  edDiagnosis?: EdDiagnosisKey;
  /** ED transitions (dark): document-grounded module for non-keyed diagnoses. */
  edGenericModule?: EdDiagnosisModule;
  /** FEATURE_ED_KNOWLEDGE_BANK: resolved knowledge-bank inputs for this ED patient. */
  edKnowledge?: EdKnowledgePatientContext;
  /** ED_WHERE_TO_GO (WS-B): this contact's where-to-go inputs (ED context builder). */
  edWhereToGo?: EdWhereToGoInputs;
  /** ED_TEACHBACK_ONE_PASS (WS-C): the episode's topic attempts and the touchpoint purpose (ED context builder). */
  edTeachBackV3?: TeachBackV3ContactInputs;
  /**
   * ED transitions (dark): this patient is on the `ed_transitions_7day` preset.
   * Gates anything the transitions wave ADDS to a call, so a WCM study-arm ED
   * call never gains it even in an org that flipped FEATURE_ED_TRANSITIONS.
   * (The web path builds no realtime tool list, so today it only rides along
   * for parity with the phone path.)
   */
  edTransitionsLane?: boolean;
  /**
   * ED transitions (dark): the touchpoint's `purpose` from its
   * definitionSnapshot (e.g. 'ed_same_day_call', 'ed_day7_wrap_call'), which
   * selects the per-touchpoint framing. Omitted = today's prompt.
   */
  purpose?: string | null;
  patientAgeYears?: number;
  teachBackHistory?: TeachBackHistory;
  /** ED pilot: 'teach_back' selects the Day-0 in-ED session prompts. */
  callVariant?: string;
  /** Block 11: the caregiver being called instead of the patient, if any. */
  caregiverPrimary?: CaregiverPrimaryContext;
  /** Block 15: who is actually notified on escalation for this patient (org + route). */
  escalationDestinationLabel?: DestinationLabel;
  /** FEATURE_WOUND_CARE_PROTOCOL: resolved wound inputs; used only on a 'wound_care' call. */
  woundCare?: WoundCareCallInputs;
  /**
   * FEATURE_SYMPTOM_CHECK (dark): check_symptom for this conversation (non-ED
   * lanes), appended at the end of every stage's tool list. Omitted = today's
   * tool lists, byte for byte.
   */
  symptomCheckTools?: VoicePhaseConfig['realtimeTools'];
}): VoicePhaseConfigSet {
  const {
    language,
    diseasePhase,
    patientContext,
    callGuidance,
    sessionInstructions,
    caregiverPrimary,
    escalationDestinationLabel,
    direction,
    escalationMode = 'assistant_tools',
    callAgenda,
    waitForCallerFirst = false,
    isReturningCheckIn = false,
    protocol = 'hf',
    edDischargeContext: edDischargeContextForPatient,
    edDiagnosis,
    edGenericModule,
    edKnowledge,
    edWhereToGo,
    edTeachBackV3,
    // `edTransitionsLane` is accepted on this path for parity with the phone
    // path (the call sites pass one options object to both). It gates no tool
    // list here — the web path builds none — but it DOES gate the G3
    // medications-by-group rule, which must reach a transitions-lane call on
    // either transport and must never reach a WCM study-arm call on either.
    edTransitionsLane = false,
    purpose: touchpointPurpose,
    patientAgeYears,
    teachBackHistory,
    callVariant,
    woundCare,
  } = options;
  const edDischargeContext = edContextForCall(edDischargeContextForPatient, isReturningCheckIn);

  // ED-discharge only swaps the base prompt TEXT, and only when we actually have
  // discharge context to render. Otherwise stay on HF (byte-for-byte unchanged).
  const useEdDischarge = protocol === 'ed_discharge' && !!edDischargeContext;
  // FEATURE_WOUND_CARE_PROTOCOL: the wound care stages replace the ED stages.
  const woundCall = useEdDischarge && isWoundCareCall(callVariant, woundCare);

  const compactSummary = patientContext
    ? HFPromptBuilder.buildCompactPatientSummary(patientContext, language)
    : undefined;

  const instructionBlock = sessionInstructions?.trim()
    ? `\n\n=== SESSION-SPECIFIC CONTEXT ===\n${sessionInstructions.trim()}`
    : '';

  // Block 11: caregiver framing — no-PHI variant on the greeting / identity gate,
  // full third-person framing on every verified phase.
  const caregiverPreIdentityBlock = caregiverPrimary
    ? `\n\n${buildCaregiverPrimaryBlock(language, caregiverPrimary, { identityVerified: false })}`
    : '';
  const caregiverBlock = caregiverPrimary
    ? `\n\n${buildCaregiverPrimaryBlock(language, caregiverPrimary, { identityVerified: true })}`
    : '';
  // Block 15: name the real escalation destination on every phase that can escalate.
  const destinationBlock = escalationDestinationLabel
    ? `\n\n${buildEscalationDestinationBlock(language, escalationDestinationLabel)}`
    : '';

  const agendaBlock = callAgenda
    ? `\n\n${buildAgendaPromptBlock(callAgenda, language, useEdDischarge ? { ed: true } : {})}`
    : '';

  const greetingTools = toRenderableToolNames(GREETING_TOOL_NAMES, escalationMode);
  const assessmentTools = toRenderableToolNames(ASSESSMENT_TOOL_NAMES, escalationMode);
  const behavioralTools = toRenderableToolNames(BEHAVIORAL_TOOL_NAMES, escalationMode);
  const coachingTools = toRenderableToolNames(COACHING_TOOL_NAMES, escalationMode);
  const wrapUpTools = toRenderableToolNames(WRAP_UP_TOOL_NAMES, escalationMode);

  const greetingWaitsForCaller = waitForCallerFirst && direction !== 'inbound';

  let greetingPrompt = HFPromptBuilder.buildGreetingVoice({
    language,
    compactPatientSummary: compactSummary,
    direction,
    waitForCallerFirst: greetingWaitsForCaller,
    availableToolNames: greetingTools,
    isReturningCheckIn,
  });

  // Identity gate (WCM compliance): a PHI-free greeting variant used while the
  // caller is unverified. Built WITHOUT the compact patient summary so no name,
  // DOB, condition, or medication can reach the model, plus an explicit challenge
  // to collect name + DOB and call verify_patient_identity first. Only meaningful
  // when there is patient context to withhold.
  const identityGatePrompt = patientContext
    ? `${HFPromptBuilder.buildGreetingVoice({
        language,
        compactPatientSummary: undefined,
        direction,
        waitForCallerFirst: greetingWaitsForCaller,
        availableToolNames: greetingTools,
        isReturningCheckIn,
      })}\n\n${buildIdentityChallengeBlock(language)}${instructionBlock}${caregiverPreIdentityBlock}`
    : undefined;

  // Spoken (no caller-first wait) variant of the gate prompt, mirroring
  // greetingSpokenPrompt. Used if the caller-first no-input fallback fires while
  // the caller is still unverified, so the forced greeting isn't told to stay
  // silent (the dead-air bug) yet still withholds PHI.
  const identityGateSpokenPrompt =
    patientContext && greetingWaitsForCaller
      ? `${HFPromptBuilder.buildGreetingVoice({
          language,
          compactPatientSummary: undefined,
          direction,
          waitForCallerFirst: false,
          availableToolNames: greetingTools,
          isReturningCheckIn,
        })}\n\n${buildIdentityChallengeBlock(language)}${instructionBlock}${caregiverPreIdentityBlock}`
      : undefined;

  // Caller-first greetings bake in a "do NOT speak until the patient talks"
  // directive. If the no-input fallback has to force Heather to speak, that
  // directive makes the forced response come back empty (silent dead air), so we
  // also build a spoken variant (no wait directive) to swap in at that point.
  let greetingSpokenPrompt = greetingWaitsForCaller
    ? HFPromptBuilder.buildGreetingVoice({
        language,
        compactPatientSummary: compactSummary,
        direction,
        waitForCallerFirst: false,
        availableToolNames: greetingTools,
        isReturningCheckIn,
      })
    : undefined;

  let assessmentBasePrompt = HFPromptBuilder.buildAssessmentVoice({
    language,
    diseasePhase,
    patientContext: undefined,
    includeTools: true,
    callGuidance,
    compactPatientSummary: compactSummary,
    availableToolNames: assessmentTools,
  });

  let behavioralPrompt = HFPromptBuilder.buildBehavioralVoice({
    language,
    diseasePhase,
    compactPatientSummary: compactSummary,
    availableToolNames: behavioralTools,
  });

  let coachingBasePrompt = HFPromptBuilder.buildCoachingVoice({
    language,
    diseasePhase,
    patientContext: undefined,
    includeTools: true,
    compactPatientSummary: compactSummary,
    availableToolNames: coachingTools,
  });

  let wrapUpPrompt = HFPromptBuilder.buildWrapUpVoice({
    language,
    compactPatientSummary: compactSummary,
    availableToolNames: wrapUpTools,
  });

  // ED-discharge: swap ONLY the five base prompt strings for the draft's
  // per-stage text. Everything downstream (instruction/agenda/enrichment blocks,
  // escalation wrapping, tools, reasoning, voice style) is reused unchanged, so
  // the ED flow rides the exact same plumbing as HF. We pass sessionInstructions
  // through the existing instructionBlock wrapping below (not the draft's own
  // session-context append) to avoid duplicating it. The draft's scope guardrail
  // keeps HF-specific weight/fluid/salt phrasing out of the ED call.
  // Day-0 in-ED session on the staged (web) path: same in-ED rendering as the
  // phone composite, so the two never disagree about where the patient is.
  const stagedEdIntro = callVariant === ED_INTRO_VARIANT && isFeatureEnabled('FEATURE_ED_TRANSITIONS');
  const stagedInEd = !woundCall && useEdDischarge && !stagedEdIntro && callVariant === 'teach_back';
  // ED_WHERE_TO_GO (WS-B): the WHERE TO GO block rides the module and the
  // numbers block rides the assessment phase, on the at-home and in-ED ED
  // calls (never wound care or the intro). Switch off = nothing added.
  const stagedWhereToGo =
    useEdDischarge && !woundCall && !stagedEdIntro && isEdWhereToGoEnabled()
      ? whereToGoPromptBlocks({
          inputs: edWhereToGo,
          context: edDischargeContext,
          language,
          setting: stagedInEd ? 'in_ed' : 'at_home',
          channel: 'voice',
          pointToRedFlagLists: !stagedInEd && Boolean(edDiagnosis || edGenericModule),
          // R3 final duplicate 9: the v3 module renders their expected course itself.
          ...(isEdTeachbackOnePassEnabled() && (edDiagnosis || edGenericModule) ? { omitExpected: true } : {}),
        })
      : null;
  const stagedEscalationOptions = {
    mode: escalationMode,
    protocol: woundCall ? ('wound_care' as const) : useEdDischarge ? ('ed_discharge' as const) : ('hf' as const),
    ...(stagedInEd ? { setting: 'in_ed' as const } : {}),
    ...(stagedWhereToGo?.whereToGoBlock ? { whereToGo: true } : {}),
    ...(stagedWhereToGo?.whereToGoBlock && stagedWhereToGo.call911Action ? { whereToGoCall911: true } : {}),
  };
  // Paper facts (PLAN 3.8 row 3): the web in-ED stages render the papers block
  // (web voice: no lookup_medicine), so the setting rule takes its variant.
  const inEdSettingSuffix = stagedInEd
    ? `\n\n${buildEdInEdSettingRule(language, {
        withPapers: papersBlockRenders(edDischargeContext!, {
          papers: { channel: 'voice', setting: 'in_ed', medicineLookupAvailable: false },
        }),
      })}`
    : '';

  if (woundCall) {
    // Wound care: its own five stages (the wound check at the centre), the
    // wound fact block and the site-neutral care plan on every non-greeting
    // phase. No diagnosis module, no ED knowledge block, no ED framing.
    const woundPhase = (phase: VoiceConversationPhase) =>
      buildEdWoundCareStagePrompt({ phase, context: edDischargeContext!, woundCare: woundCare! });
    greetingPrompt = woundPhase('greeting');
    greetingSpokenPrompt = greetingWaitsForCaller ? woundPhase('greeting') : undefined;
    assessmentBasePrompt = woundPhase('assessment');
    behavioralPrompt = woundPhase('behavioral');
    coachingBasePrompt = woundPhase('coaching');
    wrapUpPrompt = woundPhase('wrap_up');
  } else if (useEdDischarge) {
    // ED transitions (dark): the in-ED intro is Call 0 in an ED coat — a short
    // setup call, not a clinical check-in, so it gets its own lean stage text
    // and no diagnosis module.
    const isEdIntro = stagedEdIntro;
    const edStageBuilder = isEdIntro
      ? buildEdIntroStagePrompt
      : callVariant === 'teach_back'
        ? buildEdTeachBackSessionStagePrompt
        : buildEdDischargeStagePrompt;
    const edPhase = (phase: VoiceConversationPhase) => {
      const stage = edStageBuilder({ phase, language, context: edDischargeContext! });
      // Same diagnosis module the phone path appends, with the same options, so
      // web and phone render identical ED prompts.
      if (isEdIntro) return stage;
      // ED transitions (dark): a non-keyed diagnosis gets the document-grounded
      // module instead. edGenericModule is only ever set when the flag is on AND
      // a clinician-reviewed universal emergent tier exists, so with the flag
      // off (or the list unsigned) this is undefined and the keyed path below is
      // byte-identical to today.
      if (!edDiagnosis && !edGenericModule) return stage;
      return `${stage}\n\n${buildDiagnosisModuleBlock({
        ...(edDiagnosis ? { diagnosis: edDiagnosis } : { genericModule: edGenericModule }),
        phase,
        language,
        patientAgeYears,
        teachBackHistory,
        includeTransferOffer: isFeatureEnabled('FEATURE_CALL_TRANSFER'),
        ...(stagedInEd ? { setting: 'in_ed' as const } : {}),
        ...(stagedWhereToGo?.whereToGoBlock ? { whereToGoBlock: stagedWhereToGo.whereToGoBlock } : {}),
        ...(stagedWhereToGo?.whereToGoBlock && stagedWhereToGo.call911Action ? { whereToGoCall911: true } : {}),
        ...(stagedWhereToGo?.whereToGoBlock && stagedWhereToGo.coverage ? { whereToGoCoverage: stagedWhereToGo.coverage } : {}),
        ...(stagedWhereToGo?.whereToGoBlock && stagedWhereToGo.expectedCourse
          ? { whereToGoExpected: stagedWhereToGo.expectedCourse }
          : {}),
        // ED_TEACHBACK_ONE_PASS (WS-C): one pass, by topic in the ED; at home only
        // the topics still open, once each. Switch off = today's section.
        ...(isEdTeachbackOnePassEnabled()
          ? {
              // F-29: at home, a study participant's urgent rule names the study team.
              teachBackV3: withStudyMode(
                buildTeachBackV3ModuleOption({
                  setting: stagedInEd ? 'in_ed' : 'at_home',
                  module: edDiagnosis ? getEdDiagnosisModule(edDiagnosis) : edGenericModule,
                  history: teachBackHistory,
                  contact: edTeachBackV3,
                  purpose: touchpointPurpose,
                }),
                false,
                isStudyParticipant(edDischargeContext)
              ),
            }
          : {}),
      })}`;
    };
    greetingPrompt = edPhase('greeting');
    // ED has no caller-first wait/spoken variant in the draft; the ED greeting
    // is a plain spoken opener, so no separate spoken-variant swap is needed.
    greetingSpokenPrompt = greetingWaitsForCaller ? edPhase('greeting') : undefined;
    // ED transitions (dark): the same per-touchpoint framing the phone path
    // appends, so web and phone render the same touchpoint the same way. The
    // framing is whole-call content, so on this phase-scoped path it rides the
    // assessment phase (where its items are actually worked). Null — unknown
    // purpose, the intro variant, or the flag off — leaves today's prompt.
    // Flag first, then the lane: the WCM study arms are ED calls too and must
    // never gain the transitions framing (Sept 28, 2026).
    const edFraming =
      !isEdIntro && isFeatureEnabled('FEATURE_ED_TRANSITIONS') && edTransitionsLane
        ? buildEdTouchpointFraming({
            purpose: touchpointPurpose,
            language,
            context: edDischargeContext!,
          })
        : null;
    // ADD-G G3: the medications-by-group rule. Lane-gated on BOTH the flag and
    // `edTransitionsLane` (the in-ED intro counts as the lane by its variant),
    // so a WCM study-arm ED call in a flag-on org renders today's prompt byte
    // for byte. Rides the assessment phase, where the medications are worked.
    const edMedicationRule =
      (edTransitionsLane || isEdIntro) && isFeatureEnabled('FEATURE_ED_TRANSITIONS')
        ? buildEdMedicationDirectiveRule({ language, context: edDischargeContext! })
        : null;
    // FEATURE_ED_KNOWLEDGE_BANK: the answer policy + tiered red flags, on the
    // assessment phase like the other whole-call ED content. Null with the flag off.
    // At-home calls (not the in-ED session) get the probing rules and Brock's
    // questions per condition (Oct 15, 2026); the in-ED block is unchanged.
    const edKnowledgeBlock = isEdIntro
      ? null
      : edKnowledgeBlockFor(edKnowledge, { atHomeVoice: !stagedInEd, ...(stagedInEd ? { inEd: true } : {}) });
    // ED_WHERE_TO_GO: with no diagnosis module the WHERE TO GO block rides here.
    const stagedWhereToGoStandalone =
      stagedWhereToGo?.whereToGoBlock && !edDiagnosis && !edGenericModule ? stagedWhereToGo.whereToGoBlock : null;
    assessmentBasePrompt = [
      edPhase('assessment'),
      edFraming,
      edMedicationRule,
      edKnowledgeBlock,
      stagedWhereToGoStandalone,
      stagedWhereToGo?.numbersBlock ?? null,
    ]
      .filter(Boolean)
      .join('\n\n');
    behavioralPrompt = edPhase('behavioral');
    coachingBasePrompt = edPhase('coaching');
    wrapUpPrompt = edPhase('wrap_up');
  }

  // GPT-Realtime-2 supports a 128K context window so we can re-introduce the
  // sections that the lean bootstrap defers. They are added to all non-greeting
  // phases — greeting still flies lean for fast time-to-first-audio.
  //
  // The enrichment block is HF-specific (clinical protocols, med drilldown,
  // weight/fluid/salt guidance). The ED-discharge draft is self-contained (its
  // own scope guardrail + discharge-fact block), so we MUST NOT append the HF
  // enrichment to ED phases — doing so leaks HF clinical drilling into an ED
  // call. Skip it entirely under ED.
  const enrich = (phase: VoiceConversationPhase) =>
    useEdDischarge ? '' : `\n\n${buildDeferredEnrichmentBlock(language, phase)}`;

  // CC-14 (flag-gated): nudge Heather to confirm-and-log patient-reported
  // appointment changes in the phases where appointments come up. Applies to
  // both HF and ED-discharge prompt text (appended after the ED swap).
  const apptConfirmBlock = isFeatureEnabled('FEATURE_APPT_CONFIRM')
    ? `\n\n${buildApptConfirmPromptBlock(language)}`
    : '';

  // CC-9 (flag-gated): consent-first transfer policy for the phases where
  // reroute_call is registered.
  const callTransferBlock = isFeatureEnabled('FEATURE_CALL_TRANSFER')
    ? `\n\n${buildCallTransferPromptBlock(language)}`
    : '';

  return withSymptomCheckTools(options.symptomCheckTools, {
    greeting: {
      systemPrompt: `${greetingPrompt}${instructionBlock}${caregiverPreIdentityBlock}`,
      callerFirstSpokenPrompt: greetingSpokenPrompt
        ? `${greetingSpokenPrompt}${instructionBlock}${caregiverPreIdentityBlock}`
        : undefined,
      identityGatePrompt,
      identityGateSpokenPrompt,
      realtimeTools: buildRealtimeTools(GREETING_TOOL_NAMES, escalationMode),
      reasoningEffort: resolvePhaseReasoningEffort('greeting'),
      voiceStyle: resolvePhaseVoiceStyle('greeting'),
    },
    assessment: {
      systemPrompt: `${buildSystemPromptWithEscalations(
        `${assessmentBasePrompt}${apptConfirmBlock}${callTransferBlock}${instructionBlock}${caregiverBlock}${destinationBlock}${agendaBlock}${enrich('assessment')}`,
        diseasePhase,
        stagedEscalationOptions
      )}${inEdSettingSuffix}`,
      realtimeTools: woundCall
        ? toWoundCareTools(buildRealtimeTools(ASSESSMENT_TOOL_NAMES, escalationMode, 'default', { edDischarge: true, woundCare: true }))
        : buildRealtimeTools(ASSESSMENT_TOOL_NAMES, escalationMode),
      reasoningEffort: resolvePhaseReasoningEffort('assessment'),
      voiceStyle: resolvePhaseVoiceStyle('assessment'),
    },
    behavioral: {
      systemPrompt: `${buildSystemPromptWithEscalations(
        `${behavioralPrompt}${apptConfirmBlock}${callTransferBlock}${instructionBlock}${caregiverBlock}${destinationBlock}${agendaBlock}${enrich('behavioral')}`,
        diseasePhase,
        stagedEscalationOptions
      )}${inEdSettingSuffix}`,
      realtimeTools: woundCall
        ? toWoundCareTools(buildRealtimeTools(BEHAVIORAL_TOOL_NAMES, escalationMode, 'default', { edDischarge: true, woundCare: true }))
        : buildRealtimeTools(BEHAVIORAL_TOOL_NAMES, escalationMode),
      reasoningEffort: resolvePhaseReasoningEffort('behavioral'),
      voiceStyle: resolvePhaseVoiceStyle('behavioral'),
    },
    coaching: {
      systemPrompt: `${buildSystemPromptWithEscalations(
        `${coachingBasePrompt}${callTransferBlock}${instructionBlock}${caregiverBlock}${destinationBlock}${enrich('coaching')}`,
        diseasePhase,
        stagedEscalationOptions
      )}${inEdSettingSuffix}`,
      realtimeTools: woundCall
        ? toWoundCareTools(buildRealtimeTools(COACHING_TOOL_NAMES, escalationMode, 'default', { edDischarge: true, woundCare: true }))
        : buildRealtimeTools(COACHING_TOOL_NAMES, escalationMode),
      reasoningEffort: resolvePhaseReasoningEffort('coaching'),
      voiceStyle: resolvePhaseVoiceStyle('coaching'),
    },
    wrap_up: {
      systemPrompt: `${wrapUpPrompt}${instructionBlock}${caregiverBlock}${destinationBlock}${enrich('wrap_up')}${inEdSettingSuffix}`,
      realtimeTools: buildRealtimeTools(WRAP_UP_TOOL_NAMES, escalationMode),
      reasoningEffort: resolvePhaseReasoningEffort('wrap_up'),
      voiceStyle: resolvePhaseVoiceStyle('wrap_up'),
    },
  });
}

/** FEATURE_SYMPTOM_CHECK (dark): append check_symptom to every stage; no tools = the same object. */
function withSymptomCheckTools(
  tools: VoicePhaseConfig['realtimeTools'] | undefined,
  set: VoicePhaseConfigSet
): VoicePhaseConfigSet {
  if (!tools?.length) return set;
  const add = (phase: VoicePhaseConfig): VoicePhaseConfig => ({ ...phase, realtimeTools: [...phase.realtimeTools, ...tools] });
  return {
    greeting: add(set.greeting),
    assessment: add(set.assessment),
    behavioral: add(set.behavioral),
    coaching: add(set.coaching),
    wrap_up: add(set.wrap_up),
  };
}

export function buildRealtimeAutoVoiceConfigSet(options: {
  language: 'en' | 'es';
  patientContext?: PatientContext;
  callGuidance?: string;
  sessionInstructions?: string;
  safeSessionInstructions?: string;
  escalationMode?: VoiceEscalationMode;
  waitForCallerFirst?: boolean;
  toolSet?: 'default' | 'heather_2';
  toolDescriptionProfile?: RealtimeToolDescriptionProfile;
  /** Touchpoint variant module key (doc 11 PR-3), e.g. 'gdmt_check'. */
  callVariant?: string;
  /** Use the short follow-up introduction after two prior voice check-ins. */
  isReturningCheckIn?: boolean;
  /**
   * ED pilot. Same options the web path (buildVoicePhaseConfigSet) already
   * takes, so a patient hears the same protocol on the phone as on the web.
   * Like the web path, the swap only happens when there is actual discharge
   * context to render — a mis-wire can never produce empty ED prompts.
   */
  protocol?: VoiceProtocol;
  edDischargeContext?: EdDischargeContext;
  edDiagnosis?: EdDiagnosisKey;
  /** ED transitions (dark): document-grounded module for non-keyed diagnoses. */
  edGenericModule?: EdDiagnosisModule;
  /** FEATURE_ED_KNOWLEDGE_BANK: resolved knowledge-bank inputs for this ED patient. */
  edKnowledge?: EdKnowledgePatientContext;
  /** FEATURE_ED_TEACHBACK_V2: key points + open gaps for this ED patient. */
  edTeachBackV2?: EdDischargeContextResult['teachBackV2'];
  /** ED_WHERE_TO_GO (WS-B): this contact's where-to-go inputs (ED context builder). */
  edWhereToGo?: EdWhereToGoInputs;
  /** ED_TEACHBACK_ONE_PASS (WS-C): the episode's topic attempts and the touchpoint purpose (ED context builder). */
  edTeachBackV3?: TeachBackV3ContactInputs;
  /**
   * ED transitions (dark): this patient is on the `ed_transitions_7day` preset.
   * Gates anything the transitions wave ADDS to a call (today: the
   * record_coverage_status tool), so a WCM study-arm ED call never gains it
   * even in an org that flipped FEATURE_ED_TRANSITIONS. Omitted = not on the
   * lane, so every pre-existing caller is unchanged.
   */
  edTransitionsLane?: boolean;
  /**
   * ED transitions (dark): the touchpoint's `purpose` from its
   * definitionSnapshot (e.g. 'ed_same_day_call', 'ed_day7_wrap_call'). Selects
   * the per-touchpoint framing appended to the ED call prompt. Unknown or
   * omitted = no framing, i.e. today's prompt.
   */
  purpose?: string | null;
  patientAgeYears?: number;
  teachBackHistory?: TeachBackHistory;
  /** Block 11: the caregiver being called instead of the patient, if any. */
  caregiverPrimary?: CaregiverPrimaryContext;
  /**
   * Block 12: the patient's raw caseContext, so a Call 0 (setup) variant can
   * render its script from the CURRENT contact preferences and skip anything
   * already recorded (ED enrollment collects prefs in-form — never double-ask).
   */
  patientCaseContext?: string | null;
  /** Block 15: who is actually notified on escalation for this patient (org + route). */
  escalationDestinationLabel?: DestinationLabel;
  /**
   * Clinical Studio review call: build the greeting with NO identity-gate
   * prompt. The "patient" is a synthetic scenario row whose name is the
   * SCENARIO TITLE and which carries no DOB, so the gate can never be
   * satisfied — two failed attempts lock the session out and force-end the
   * call. The reviewer is already authenticated in the studio, and a synthetic
   * row has no PHI to withhold.
   *
   * Setting `identityVerified` on the session (ws/realtime.ts) is NOT
   * sufficient on its own: this config is built on the FAST path, before
   * enrichment is applied, so without this the gate prompt still reaches the
   * model and Heather opens by asking for a name and date of birth.
   */
  skipIdentityGate?: boolean;
  /**
   * Close the loop (FEATURE_CARE_LOOPS, dark): the patient is on the care-loops
   * lane (loadCareLoopConversationContext returned a context). Appends the two
   * care-loop tools to this call only; omitted/false = today's tool list, byte
   * for byte. The agenda itself rides the identity-gated session modules.
   */
  careLoopsLane?: boolean;
  /**
   * FEATURE_WOUND_CARE_PROTOCOL: resolved wound inputs (from the ED context
   * builder). Used only when callVariant is 'wound_care'; omitted = today.
   */
  woundCare?: WoundCareCallInputs;
  /**
   * FEATURE_DISCHARGE_PHOTOS (dark): the patient is on the discharge-photo
   * voice lane (plan 3.8 step 1). Appends the two photo tools at the END of
   * the HF list and of the ED 'standard' list only, never the in-ED, intro or
   * wound-care lists. Omitted/false = today's tool lists, byte for byte.
   */
  dischargePhotosLane?: boolean;
  /**
   * FEATURE_SYMPTOM_CHECK (dark): check_symptom for this call (non-ED lanes),
   * appended at the end of the HF tool list from the first turn. Omitted =
   * today's tool lists, byte for byte.
   */
  symptomCheckTools?: VoicePhaseConfig['realtimeTools'];
  /**
   * FEATURE_SYMPTOM_CHECK (dark), ED lanes: assess_ed_symptom carries the
   * symptom check's chest answer fields instead of the legacy chest fields, on
   * every ED call that registers it (at home and in the ED, both modes).
   * Omitted = today's assess_ed_symptom schema, byte for byte.
   */
  symptomCheckAssessAnswers?: Record<string, unknown>;
}): VoicePhaseConfigSet {
  const {
    language,
    patientContext,
    callGuidance,
    sessionInstructions,
    safeSessionInstructions,
    caregiverPrimary,
    patientCaseContext,
    skipIdentityGate = false,
    escalationDestinationLabel,
    escalationMode = 'assistant_tools',
    waitForCallerFirst = false,
    toolSet = 'default',
    toolDescriptionProfile = toolSet === 'heather_2' ? 'heather_2' : 'default',
    callVariant,
    isReturningCheckIn = false,
    protocol = 'hf',
    edDischargeContext: edDischargeContextForPatient,
    edDiagnosis,
    edGenericModule,
    edKnowledge,
    edTeachBackV2,
    edWhereToGo,
    edTeachBackV3,
    edTransitionsLane = false,
    purpose: touchpointPurpose,
    patientAgeYears,
    teachBackHistory,
    careLoopsLane = false,
    woundCare,
    dischargePhotosLane = false,
    symptomCheckTools = [],
    symptomCheckAssessAnswers,
  } = options;
  const edDischargeContext = edContextForCall(edDischargeContextForPatient, isReturningCheckIn);

  const useEdDischarge = protocol === 'ed_discharge' && !!edDischargeContext;
  // FEATURE_WOUND_CARE_PROTOCOL: a wound care call (variant + resolved inputs).
  const woundCall = useEdDischarge && isWoundCareCall(callVariant, woundCare);
  // Close the loop: appended, never added to the shared name sets, so every
  // non-lane tool set stays byte-identical (same rule as log_teach_back_result).
  const careLoopTools = careLoopsLane ? getCareLoopRealtimeTools() : [];
  // Discharge photos: same append-only rule, after the care-loop tools.
  const photoTools = dischargePhotosLane ? getDischargePhotoRealtimeTools() : [];
  const compactSummary = patientContext
    ? HFPromptBuilder.buildCompactPatientSummary(patientContext, language)
    : undefined;

  // Doc 11 PR-3 (dark behind FEATURE_CALL_VARIANT_MODULES): the touchpoint's
  // variant module + per-class GDMT med probing join the session instructions
  // of the VERIFIED prompt only — the identity-gate prompt stays PHI-free.
  //
  // Both are HF content. The variant modules are HF-zones material (the
  // `teach_back` variant in call-variant-modules.ts is HF zone teaching, NOT
  // the ED teach-back — the ED teach-back lives in the diagnosis module), and
  // per-class probing is GDMT. An ED touchpoint carries callVariant
  // 'teach_back', so without this guard an ED call would pull HF zone content
  // under an ED-sounding name. Suppress both under ED, matching the web path's
  // enrichment skip.
  // 3.1 (2026-08-20): the per-class med probing block — the only place NEW
  // meds are named with their reasons — renders on EVERY HF call, no flag.
  // Only the call-variant experiment block stays behind
  // FEATURE_CALL_VARIANT_MODULES. Behind the flag, Nadine's calls got the bare
  // name list plus "take yes for an answer": "she did not provide any
  // specifics and did not help me figure out what meds i should be taking."
  const variantBlocks = !useEdDischarge
    ? [
        ...(isCallVariantModulesEnabled()
          ? [buildCallVariantBlock({ variant: callVariant, language })]
          : []),
        buildPerClassMedProbingBlock(
          patientContext?.medicationsDetailed,
          language,
          daysSinceDischarge(patientContext?.dischargeDate)
        ),
      ].filter((block): block is string => Boolean(block))
    : [];
  const verifiedSessionInstructions =
    [sessionInstructions, ...variantBlocks].filter(Boolean).join('\n\n') || undefined;
  const toolNames =
    toolSet === 'heather_2' ? HEATHER_2_PRODUCTION_TOOL_NAMES : REALTIME_AUTO_TOOL_NAMES;
  const renderableTools = toRenderableToolNames(toolNames, escalationMode);
  const realtimeTools = buildRealtimeTools(toolNames, escalationMode, toolDescriptionProfile, {
    callVariant,
    edDischarge: useEdDischarge,
    // The in-ED intro is scheduled ONLY by the transitions preset, so its
    // variant is itself proof of the lane even before the preset lookup lands.
    edTransitionsLane: edTransitionsLane || callVariant === ED_INTRO_VARIANT,
    // Tracking follows the knowledge context (an ED patient in an enabled org).
    edEpisodeTracking: Boolean(edKnowledge),
    // Spread only on a wound call, so every other options object is unchanged.
    ...(woundCall ? { woundCare: true } : {}),
  });

  // Block 12: Call 0 script, rendered from current prefs so answered questions
  // are skipped. PHI-free (no name pre-identity), so it rides the safe block.
  const callZeroBlock = isCallZeroVariant(callVariant)
    ? buildCallZeroScript(language, { existingPrefs: readContactTimingPrefs(patientCaseContext ?? null) })
    : '';
  const destinationBlock = escalationDestinationLabel
    ? buildEscalationDestinationBlock(language, escalationDestinationLabel)
    : '';
  const safeWithCallZero =
    [safeSessionInstructions?.trim(), callZeroBlock, destinationBlock].filter(Boolean).join('\n\n') || undefined;

  const verifiedPrompt = buildRealtimeAutoInstructions({
    language,
    compactPatientSummary: compactSummary,
    callGuidance,
    sessionInstructions: verifiedSessionInstructions,
    safeSessionInstructions: safeWithCallZero,
    caregiverPrimary,
    identityVerified: true,
    waitForCallerFirst,
    availableToolNames: renderableTools,
    escalationMode,
    isReturningCheckIn,
  });

  const identityGatePrompt = patientContext
    ? buildRealtimeAutoInstructions({
        language,
        compactPatientSummary: undefined,
        callGuidance,
        sessionInstructions,
        safeSessionInstructions: safeWithCallZero,
        caregiverPrimary,
        identityVerified: false,
        waitForCallerFirst,
        availableToolNames: renderableTools,
        escalationMode,
        isReturningCheckIn,
      })
    : undefined;

  const baseConfig: VoicePhaseConfig = {
    systemPrompt: verifiedPrompt,
    realtimeTools:
      careLoopTools.length || photoTools.length || symptomCheckTools.length
        ? [...realtimeTools, ...careLoopTools, ...photoTools, ...symptomCheckTools]
        : realtimeTools,
    reasoningEffort: readReasoningEffortEnv('OPENAI_REALTIME_AUTO_REASONING_EFFORT') || 'low',
    voiceStyle: {
      mood: 'warm',
      description: 'warm, concise, clinically attentive phone conversation',
    },
  };

  // ED-discharge: the HF body above is heart-failure specific top to bottom
  // (daily weights, fluid/sodium targets, GDMT probing, HF zones), so ED
  // REPLACES it per phase rather than appending to it. Everything else on the
  // phone path is reused unchanged: identity gate, tools, reasoning effort,
  // voice style, session/transfer blocks. This mirrors the web path's swap so
  // the two render identically.
  //
  // The identity-gate prompt IS swapped too (P0-3, Sept 28): the HF gate prompt
  // above is PHI-free but NOT protocol-neutral — it is the heart-failure
  // realtime prompt minus the patient summary. At-home ED calls get
  // buildEdIdentityGatePrompt instead (same identity mechanics). The wound
  // care variant keeps today's gate prompt byte for byte (pinned; owed).
  if (useEdDischarge) {
    // Same consent-first transfer policy the HF path gets, behind the same
    // flag. reroute_call is already in the auto tool sets and gated by
    // FEATURE_CALL_TRANSFER, so ED inherits transfer with no new plumbing.
    const edCallTransferBlock = isFeatureEnabled('FEATURE_CALL_TRANSFER')
      ? `\n\n${buildCallTransferPromptBlock(language, { edFollowUpOffice: true })}`
      : '';

    // log_teach_back_result is ED-only: it is appended to the ED tool set here
    // rather than added to the shared name sets, so every HF tool set stays
    // byte-identical.
    // Day-0 in-ED session vs the at-home calls: the touchpoint's callVariant
    // is the discriminator ('teach_back' = RA-present session with the
    // diagnosis-first stage order and no identity ask).
    // ED transitions (dark): 'ed_intro' = the short RA-present in-ED setup call.
    // Like teach_back it carries no identity ask; unlike it, it runs no clinical
    // agenda at all, so it also skips the diagnosis module below.
    const edVariant: 'standard' | 'teach_back' | 'ed_intro' | 'wound_care' = woundCall
      ? 'wound_care'
      : callVariant === ED_INTRO_VARIANT && isFeatureEnabled('FEATURE_ED_TRANSITIONS')
        ? 'ed_intro'
        : callVariant === 'teach_back'
          ? 'teach_back'
          : 'standard';

    // F2 slice (fix plan): no weight lane on ED. The tool description itself
    // coaches HF weight comparison, so leaving it registered invites exactly
    // the "my weight is 215 → logged" failure the mechanics block forbids.
    // Prompt rules alone are not trusted here (house doctrine); the tool is
    // simply absent on ED calls. Antibiotic adherence (Day 7) keeps
    // log_medication_adherence.
    // FEATURE_ED_TEACHBACK_V2 (English only): the in-ED session runs assess →
    // teach gaps → re-ask on record_topic_score instead of the per-item tools;
    // an at-home call with an open gap reinforces it once. Null = v1, unchanged.
    const v2 =
      isFeatureEnabled('FEATURE_ED_TEACHBACK_V2') && language === 'en' && edTeachBackV2?.keyPoints.length
        ? edTeachBackV2
        : null;
    const v2InEd = Boolean(v2 && edVariant === 'teach_back');
    // ED_TEACHBACK_ONE_PASS (WS-C): teach-back v3 on ED calls (not wound care,
    // whose teach-back keeps its own rules). A call that teach-back v2 runs keeps
    // v2's instructions, so the two never conflict. Switch off = today.
    const teachBackV3Active = isEdTeachbackOnePassEnabled() && !v2 && edVariant !== 'wound_care';
    // ED_STUDY_ASSESSMENT (WS-C, off by default): the IRB comprehension blocks and
    // their record tool, only on the in-ED session of a WCM ED study participant,
    // English only, and only when the instrument file loads. Never in
    // getPatientFacingAITools(), so every other tool list is unchanged.
    const studyInstrument =
      isEdStudyAssessmentEnabled() &&
      edVariant === 'teach_back' &&
      language === 'en' &&
      (isStudyParticipant(edDischargeContext) || isStudyParticipant(patientCaseContext))
        ? loadStudyInstrument()
        : null;
    const studyAssessment = studyInstrument
      ? { preBlock: buildStudyAssessmentPreBlock(studyInstrument), postBlock: buildStudyAssessmentPostBlock(studyInstrument) }
      : undefined;
    // Day-0 in-ED session: the patient has not left the emergency department.
    // Every block below that was written for the calls after they get home
    // renders its in-ED form, and the setting rule closes the prompt.
    const inEdSession = edVariant === 'teach_back';
    const edChestCheck = edChestCheckOnCall({
      edVariant,
      escalationMode,
      knowledgeBankOn: Boolean(edKnowledgeBlockFor(edKnowledge)),
    });
    const v2Reinforcement =
      v2 && edVariant === 'standard' ? buildReinforcementBlock(v2.gaps, v2.keyPoints) : null;
    // FEATURE_WOUND_CARE_PROTOCOL: a wound call gets its own list (see
    // toWoundCareTools); every other ED call's list below is unchanged.
    // ED pilot program (F12, 6.6.3, behind ED_SAFETY_OPS): every non-wound ED
    // call can record "no texts". The intro keeps its Call 0 fields plus texts;
    // other ED calls get only texts. Off: the list is byte-identical.
    const edContactTool = (() => {
      if (woundCall || !isEdSafetyOpsEnabled()) return null;
      const chat = getEdContactPreferencesTool(edVariant === 'ed_intro' ? 'intro' : 'check_in');
      return {
        type: 'function' as const,
        name: chat.function.name,
        description: chat.function.description || '',
        parameters: chat.function.parameters || {},
      };
    })();
    // ED pilot program (WS-F, R3 P2-9/P2-10/P2-11, behind ED_SAFETY_OPS): HF
    // tools ED calls never use are dropped and HF wording swapped
    // (ed-tool-surface.ts). Switch off: the list below byte for byte.
    const edRealtimeTools = woundCall ? [...toWoundCareTools(realtimeTools), ...careLoopTools] : edToolSurface([
      ...realtimeTools.filter(
        (tool) => tool.name !== 'log_daily_weight' && !(edContactTool && tool.name === edContactTool.name)
      ),
      ...(edContactTool ? [edContactTool] : []),
      // ED_TEACHBACK_ONE_PASS (WS-C): the one-pass schema on ED calls (the wound
      // call above keeps today's); switch off = today's schema byte for byte.
      // Study participants (final review F-28): the schema says respond to the study answer.
      ...(v2InEd
        ? []
        : [
            teachBackV3Active
              ? studyAssessment
                ? LOG_TEACH_BACK_RESULT_TOOL_V3_STUDY
                : LOG_TEACH_BACK_RESULT_TOOL_V3
              : LOG_TEACH_BACK_RESULT_TOOL,
          ]),
      // The baseline tool rides only on ED comprehension calls. A TOOL SCHEMA
      // IS PART OF THE PROMPT, so advertising it to an HF check-in or a
      // WCM study arm would be a prompt diff for patients who are not in this
      // lane at all. Flag first: with it off the array is byte-identical.
      ...(isFeatureEnabled('FEATURE_ED_COMPREHENSION') && edVariant !== 'ed_intro' && !v2InEd
        ? [teachBackV3Active ? RECORD_BASELINE_UNDERSTANDING_TOOL_V3 : RECORD_BASELINE_UNDERSTANDING_TOOL]
        : []),
      ...(v2InEd || v2Reinforcement ? [RECORD_TOPIC_SCORE_TOOL] : []),
      // Same rule: assess_ed_symptom rides only where the knowledge block does.
      // On an at-home call in assistant_tools mode it also carries the chest
      // fields (the chest check); realtime reads that back off this list.
      ...(edVariant !== 'ed_intro' && edKnowledgeBlockFor(edKnowledge)
        ? [
            buildAssessEdSymptomTool(
              symptomCheckAssessAnswers
                ? { symptomCheckAnswers: symptomCheckAssessAnswers, ...(inEdSession ? { inEd: true } : {}) }
                : { chestCheck: edChestCheck, ...(inEdSession ? { inEd: true } : {}) }
            ),
          ]
        : []),
      // Close the loop (dark): lane patients only; empty otherwise.
      ...careLoopTools,
      // Discharge photos (dark): at-home 'standard' ED calls only; empty otherwise.
      ...(edVariant === 'standard' ? photoTools : []),
      // The study assessment (dark): in-ED participants only, while the switch is on.
      ...(studyAssessment ? [RECORD_STUDY_ASSESSMENT_ITEM_TOOL] : []),
    ], edVariant === 'teach_back' ? 'in_ed' : edVariant === 'ed_intro' ? 'ed_intro' : 'at_home');

    // ONE composite prompt for every phase, not five phase-scoped ones. The
    // realtime-auto pipeline never advances promptPhase — it is set once at
    // session start and the conversation is steered by the per-turn agenda
    // coverage state (exactly how the HF auto prompt works: one body, whole
    // plan). Phase-scoped ED prompts here would mean the phone call only ever
    // ran the greeting prompt — no discharge facts, no teach-back — which is
    // precisely the bug that shipped first. `includeAllTeachBack` exists for
    // the same reason: with no phase machine, phase-scoped items would silently
    // drop all but one phase's elicitations.
    // Oct 15, 2026: the touchpoint's own goals (callGuidance) reach the at-home
    // composite, filtered for HF content (ed-call-goals.ts). Not the in-ED
    // session (its stages encode the Day-0 goals), the intro (its own script)
    // or the wound call (its own per-purpose framing).
    const edCallGoals = edVariant === 'standard' ? edCallGoalsFromGuidance(callGuidance).text : undefined;
    const edSessionInstructions =
      [verifiedSessionInstructions, edCallGoals].filter(Boolean).join('\n\n') || undefined;
    // ED_WHERE_TO_GO (WS-B, switch first; computed before the full prompt so it
    // knows whether the block renders, R3 duplicate item 3): the WHERE TO GO teaching block (inside
    // the diagnosis module when there is one, else on its own) and the numbers
    // block, on the at-home and in-ED calls. Never wound care or the intro.
    const edWhereToGoBlocks =
      (edVariant === 'standard' || edVariant === 'teach_back') && isEdWhereToGoEnabled()
        ? whereToGoPromptBlocks({
            inputs: edWhereToGo,
            context: edDischargeContext,
            language,
            setting: inEdSession ? 'in_ed' : 'at_home',
            channel: 'voice',
            pointToRedFlagLists: !inEdSession && Boolean(edDiagnosis || edGenericModule),
            ...(edChestCheck ? { chestCheck: true } : {}),
            // R3 final duplicate 9: the v3 module renders their expected course itself.
            ...(teachBackV3Active && (edDiagnosis || edGenericModule) && !v2InEd ? { omitExpected: true } : {}),
          })
        : null;
    const edPromptParts = [
      buildEdDischargeFullCallPrompt({
        language,
        context: edDischargeContext!,
        sessionInstructions: edSessionInstructions,
        variant: edVariant,
        ...(v2InEd && v2 ? { teachBackV2Stages: buildTeachBackV2Stages(v2.keyPoints) } : {}),
        ...(woundCall ? { woundCare } : {}),
        teachBackV3: teachBackV3Active,
        ...(studyAssessment ? { studyAssessment } : {}),
        ...(edWhereToGoBlocks?.whereToGoBlock ? { whereToGoRenders: true } : {}),
      }),
    ];
    if (v2Reinforcement) edPromptParts.push(v2Reinforcement);
    // ED transitions (dark): the per-touchpoint framing, selected by the
    // touchpoint's `purpose`. Not applicable to the in-ED intro, which is the
    // setup call and carries its own whole script. Null (unknown purpose, or
    // the flag off) leaves the prompt exactly as it is today.
    // (The wound care composite carries its own per-purpose framing, the
    // medications rule and its care plan: none of the ED blocks below apply.)
    // Flag first, then the lane (Sept 28, 2026): a WCM study-arm call in a
    // flag-on org never gains the Day 7 "ask which days and times work" line.
    const edTouchpointFraming =
      edVariant !== 'ed_intro' &&
      edVariant !== 'wound_care' &&
      isFeatureEnabled('FEATURE_ED_TRANSITIONS') &&
      edTransitionsLane
        ? buildEdTouchpointFraming({
            purpose: touchpointPurpose,
            language,
            context: edDischargeContext!,
          })
        : null;
    if (edTouchpointFraming) edPromptParts.push(edTouchpointFraming);
    // ADD-G G3: say the medications by discharge directive group. Lane-gated
    // on both the flag and the lane, so WCM study-arm ED prompts (and every HF
    // prompt) are unchanged with the flag on or off.
    const edMedicationRule =
      edVariant !== 'wound_care' &&
      (edTransitionsLane || edVariant === 'ed_intro') &&
      isFeatureEnabled('FEATURE_ED_TRANSITIONS')
        ? buildEdMedicationDirectiveRule({ language, context: edDischargeContext! })
        : null;
    if (edMedicationRule) edPromptParts.push(edMedicationRule);
    // FEATURE_ED_KNOWLEDGE_BANK: answer policy + tiered red flags. Null (flag
    // off / no context) leaves the prompt byte-identical.
    // At-home calls get the probing rules and Brock's questions per condition
    // (Oct 15, 2026); the in-ED session keeps today's block.
    const edKnowledgeBlock =
      edVariant !== 'ed_intro' && edVariant !== 'wound_care'
        ? edKnowledgeBlockFor(edKnowledge, {
            atHomeVoice: edVariant === 'standard',
            chestCheck: edChestCheck,
            ...(edVariant === 'teach_back' ? { inEd: true } : {}),
          })
        : null;
    if (edKnowledgeBlock) {
      edPromptParts.push(edKnowledgeBlock);
      // Polish round 5 (R3 verify N-08, ED_SAFETY_OPS): the block's drug-combination
      // rule answers interactions, so the at-home medicines stage stops naming them.
      if (edVariant === 'standard' && isEdSafetyOpsEnabled()) {
        edPromptParts[0] = withoutInteractionPhysicianRule(edPromptParts[0], language);
      }
    }
    // Nov 4, 2026: tools are silent on ED phone calls (no "let me think" before a
    // tool), with the emergency guidance still said first. Not on the wound call.
    if (edVariant !== 'wound_care' && isEdSilentToolsEnabled()) {
      edPromptParts.push(language === 'es' ? ED_SILENT_TOOLS_ES : ED_SILENT_TOOLS_EN);
    }
    // Nov 4, 2026: start a part of the call in the turn it is announced; in the ED,
    // one turn before the alert tool and one question after it (ed-call-flow.ts).
    if (edVariant !== 'wound_care' && edVariant !== 'ed_intro' && isEdCallFlowEnabled()) {
      edPromptParts.push(buildEdCallFlowSection(language === 'es' ? 'es' : 'en', edVariant === 'teach_back'));
    }
    const edModuleRenders = Boolean(edDiagnosis || edGenericModule);
    // The in-ED intro runs no clinical agenda, so the diagnosis module (the
    // teach-back items, the red-flag tiers) has nothing to do on it.
    if ((edDiagnosis || edGenericModule) && edVariant !== 'ed_intro' && edVariant !== 'wound_care') {
      edPromptParts.push(
        buildDiagnosisModuleBlock({
          ...(edDiagnosis ? { diagnosis: edDiagnosis } : { genericModule: edGenericModule }),
          phase: 'assessment', // richest section set; teach-back covers all phases
          language,
          patientAgeYears,
          teachBackHistory,
          includeTransferOffer: isFeatureEnabled('FEATURE_CALL_TRANSFER'),
          includeAllTeachBack: true,
          // v2 carries its own teach-back; two sets of instructions would conflict.
          ...(v2InEd ? { includeTeachBack: false } : {}),
          // Assess before teaching. Flag-gated here (the module itself keeps
          // type-only imports), so with the flag off the block is absent and
          // the rendered prompt is byte-identical to today's.
          recordBaselineFirst: isFeatureEnabled('FEATURE_ED_COMPREHENSION'),
          ...(inEdSession ? { setting: 'in_ed' as const } : {}),
          ...(edChestCheck ? { chestCheck: true } : {}),
          ...(edWhereToGoBlocks?.whereToGoBlock ? { whereToGoBlock: edWhereToGoBlocks.whereToGoBlock } : {}),
          ...(edWhereToGoBlocks?.whereToGoBlock && edWhereToGoBlocks.call911Action ? { whereToGoCall911: true } : {}),
          ...(edWhereToGoBlocks?.whereToGoBlock && edWhereToGoBlocks.coverage ? { whereToGoCoverage: edWhereToGoBlocks.coverage } : {}),
          // R3 P1-11 (read only with teach-back v3): the patient's own expected course.
          ...(edWhereToGoBlocks?.whereToGoBlock && edWhereToGoBlocks.expectedCourse
            ? { whereToGoExpected: edWhereToGoBlocks.expectedCourse }
            : {}),
          // ED_TEACHBACK_ONE_PASS (WS-C): one pass, by topic in the ED; at home only
          // the topics still open (D13), once each. Switch off = today's section.
          ...(teachBackV3Active
            ? {
                teachBackV3: withStudyMode(
                  buildTeachBackV3ModuleOption({
                    setting: inEdSession ? 'in_ed' : 'at_home',
                    module: edDiagnosis ? getEdDiagnosisModule(edDiagnosis) : edGenericModule,
                    history: teachBackHistory,
                    contact: edTeachBackV3,
                    purpose: touchpointPurpose,
                  }),
                  Boolean(studyAssessment),
                  isStudyParticipant(edDischargeContext) || isStudyParticipant(patientCaseContext)
                ),
              }
            : {}),
        })
      );
    }
    if (edWhereToGoBlocks) {
      if (edWhereToGoBlocks.whereToGoBlock && !edModuleRenders) edPromptParts.push(edWhereToGoBlocks.whereToGoBlock);
      edPromptParts.push(edWhereToGoBlocks.numbersBlock);
    }

    // Escalation guidance still wraps the ED prompt — the zones, the tool
    // policy, and the 911 rules are what make an escalation safe. The ED
    // variant keeps that spine and swaps only the HF-specific ILLUSTRATIONS
    // (weight gain, "weigh yourself again tomorrow"), which would otherwise
    // have Heather coaching a chest-pain patient about daily weights.
    const edSystemPromptBody = buildSystemPromptWithEscalations(
      `${edPromptParts.join('\n\n')}${edCallTransferBlock}`,
      undefined,
      {
        mode: escalationMode,
        protocol: woundCall ? 'wound_care' : 'ed_discharge',
        ...(inEdSession ? { setting: 'in_ed' as const } : {}),
        ...(edChestCheck ? { edChestCheck: true } : {}),
        ...(edWhereToGoBlocks?.whereToGoBlock ? { whereToGo: true } : {}),
        ...(edWhereToGoBlocks?.whereToGoBlock && edWhereToGoBlocks.call911Action ? { whereToGoCall911: true } : {}),
      }
    );
    // In-ED: the setting rule goes LAST, after the escalation blocks, so no
    // text written for after discharge can outrank it.
    // Paper facts (PLAN 3.8 row 3): same predicate as the composite's papers block.
    const edSystemPromptComposed = inEdSession
      ? `${edSystemPromptBody}\n\n${buildEdInEdSettingRule(language, {
          withPapers: papersBlockRenders(edDischargeContext!, {
            papers: {
              channel: 'voice',
              setting: 'in_ed',
              medicineLookupAvailable: isFeatureEnabled('FEATURE_MEDICINE_REFERENCE'),
            },
          }),
        })}`
      : edSystemPromptBody;
    // Merge the instructions the phone composite says twice (never on the wound
    // call). A rule only runs when the copy it keeps is in this prompt.
    const edSystemPromptDeduped = woundCall
      ? edSystemPromptComposed
      : applyEdPlainWording(dedupeEdPhonePrompt(edSystemPromptComposed));
    const edSystemPrompt =
      edVariant === 'teach_back' && isEdCallFlowEnabled()
        ? applyEdInEdFeelingStage(applyEdInEdCallFlow(edSystemPromptDeduped))
        : edSystemPromptDeduped;

    const edPhaseConfig = (): VoicePhaseConfig => ({
      ...baseConfig,
      systemPrompt: edSystemPrompt,
      // log_teach_back_result rides only on ED calls; HF tool sets stay
      // byte-identical (buildRealtimeTools is untouched for HF).
      realtimeTools: edRealtimeTools,
    });

    // The in-ED session carries NO identity-gate prompt: the RA confirmed the
    // patient in person seconds ago and initiated the call themselves
    // (Royi's decision; ws/realtime.ts initializes identityVerified=true for
    // this variant). Day-2/7 at-home calls keep the gate exactly as today.
    const edGatePrompt =
      skipIdentityGate || edVariant === 'teach_back' || edVariant === 'ed_intro'
        ? undefined
        : edVariant === 'wound_care' || !identityGatePrompt
          ? identityGatePrompt
          : buildEdIdentityGatePrompt(language, { escalationMode, caregiverPrimary });
    return {
      greeting: {
        ...edPhaseConfig(),
        identityGatePrompt: edGatePrompt,
        identityGateSpokenPrompt: edGatePrompt,
      },
      assessment: edPhaseConfig(),
      behavioral: edPhaseConfig(),
      coaching: edPhaseConfig(),
      wrap_up: edPhaseConfig(),
    };
  }

  // Same shape as the in-ED teach-back exemption above: for an exempt session
  // the gate prompt is simply never attached.
  const gatePrompt = skipIdentityGate ? undefined : identityGatePrompt;
  return {
    greeting: {
      ...baseConfig,
      identityGatePrompt: gatePrompt,
      identityGateSpokenPrompt: gatePrompt,
    },
    assessment: { ...baseConfig },
    behavioral: { ...baseConfig },
    coaching: { ...baseConfig },
    wrap_up: { ...baseConfig },
  };
}

export function buildRealtimeAutoInstructions(options: RealtimeAutoPromptOptions): string {
  const {
    language,
    compactPatientSummary,
    identityVerified,
    currentContext,
    callGuidance,
    sessionInstructions,
    safeSessionInstructions,
    waitForCallerFirst,
    conversationStarted,
    availableToolNames,
    escalationMode = 'assistant_tools',
    isReturningCheckIn = false,
    caregiverPrimary,
  } = options;

  // Block 11: caregiver framing rides on the SAFE session context so it is
  // present pre-identity (no PHI variant) and post-identity (full variant).
  const caregiverBlock = caregiverPrimary
    ? buildCaregiverPrimaryBlock(language, caregiverPrimary, { identityVerified })
    : '';
  const safeWithCaregiver = [safeSessionInstructions?.trim(), caregiverBlock]
    .filter(Boolean)
    .join('\n\n') || undefined;

  return buildSystemPromptWithEscalations(
    HFPromptBuilder.buildRealtimeAutoVoice({
      language,
      compactPatientSummary,
      currentContext,
      callGuidance,
      sessionInstructions,
      safeSessionInstructions: safeWithCaregiver,
      verifiedPatientContext: identityVerified,
      waitForCallerFirst,
      conversationStarted,
      availableToolNames,
      isReturningCheckIn,
      target: options.target,
    }),
    undefined,
    { mode: escalationMode }
  );
}

/**
 * Determine the next conversation stage based on checklist progress and escalation state.
 * Returns undefined if no transition is needed.
 */
export function getNextStage(
  currentPhase: VoiceConversationPhase,
  ctx: StageAdvancementContext
): VoiceConversationPhase | undefined {
  return getAdaptiveNextStage(currentPhase, ctx);
}

/** @deprecated Use getNextStage() instead */
export function shouldPromoteToCoachingPhase(summary: {
  userTurns: number;
  escalationDetected: boolean;
}): boolean {
  return !summary.escalationDetected && summary.userTurns >= 2;
}
