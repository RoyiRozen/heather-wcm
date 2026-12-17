/**
 * Every place the product calls an OpenAI model, by name.
 *
 * `feature` is required on every `OpenAIClient.chat()` call, so the compiler
 * lists any new call site that has not been named here. The name goes on each
 * `llm_usage_events` row (LLM cost plan 2026-09-29, Phase 0.3) and decides
 * which API key a back-office call bills to (Phase 0.2).
 *
 * `role` groups features that share a model policy. The patient-facing and
 * safety roles are protected: see model-roles.ts and its test.
 */

export type LlmRole =
  /** Realtime Heather, phone and browser. */
  | 'patient_voice'
  /** Heather's texts, public/consumer chat, translation, medicine summaries. */
  | 'patient_text'
  /** Escalation listener, conversation safety audit, disposition routing. */
  | 'safety'
  /** Cadence, status summary (feeds cadence), discharge extraction, teach-back scoring. */
  | 'clinical_decision'
  /** Patient memory that feeds the next call's agenda. */
  | 'patient_context'
  /** Care note, last-call/day summary, SDOH suggestions, session-end summary. */
  | 'care_team_docs'
  /** Call rubric, contact time, call hints gist, third-party call outcomes. */
  | 'ops_scheduling'
  /** Judges, feedback triage, eval routes and scripts, demos. */
  | 'internal_eval';

export const LLM_ROLES: readonly LlmRole[] = [
  'patient_voice',
  'patient_text',
  'safety',
  'clinical_decision',
  'patient_context',
  'care_team_docs',
  'ops_scheduling',
  'internal_eval',
];

export interface LlmFeatureSpec {
  role: LlmRole;
  /** Plain-language name for reports. */
  label: string;
}

export const LLM_FEATURE_SPECS = {
  // ── patient_voice (realtime; usage comes from response.done, not chat()) ──
  voice_phone: { role: 'patient_voice', label: 'Heather on the phone (realtime)' },
  voice_web: { role: 'patient_voice', label: 'Heather in the browser (realtime)' },
  coordinator_call_voice: { role: 'patient_voice', label: 'Coordinator call to clinic staff (realtime)' },
  clinic_call_voice: { role: 'patient_voice', label: 'Consumer clinic call (realtime)' },
  office_call_listener: { role: 'patient_voice', label: 'Office call line listener (menus, hold, voicemail)' },
  tts_speech: { role: 'patient_voice', label: 'Text-to-speech' },

  // ── patient_text ──
  sms_reply: { role: 'patient_text', label: "Heather's SMS reply" },
  sms_reply_followup: { role: 'patient_text', label: "Heather's SMS reply after a tool call" },
  voice_webhook_reply: { role: 'patient_text', label: 'Legacy TwiML voice reply' },
  voice_fallback_reply: { role: 'patient_text', label: 'Voice fallback reply (no realtime)' },
  dashboard_patient_message: { role: 'patient_text', label: 'Reply to a dashboard-sent patient message' },
  public_chat: { role: 'patient_text', label: 'Public website chat' },
  consumer_chat: { role: 'patient_text', label: 'Consumer Heather chat' },
  consumer_tools: { role: 'patient_text', label: 'Consumer Heather tool calls' },
  chat_translation: { role: 'patient_text', label: 'Chat translation' },
  medicine_summary: { role: 'patient_text', label: 'Medicine lay summary' },
  motivation_agent: { role: 'patient_text', label: 'Motivation agent' },
  playground: { role: 'patient_text', label: 'Dashboard playground (dev)' },
  tester_reply_retry: { role: 'patient_text', label: '/try tester: a different version of one of Heather\'s lines (never sent)' },

  // ── safety ──
  escalation_listener: { role: 'safety', label: 'Escalation listener' },
  safety_audit: { role: 'safety', label: 'Conversation safety audit' },
  disposition_routing: { role: 'safety', label: 'Disposition routing' },

  // ── clinical_decision ──
  cadence_recommendation: { role: 'clinical_decision', label: 'Cadence recommendation' },
  patient_status_summary: { role: 'clinical_decision', label: 'Patient status summary' },
  discharge_extraction: { role: 'clinical_decision', label: 'Discharge document extraction' },
  discharge_paper_facts: { role: 'clinical_decision', label: 'Discharge paper facts extraction' },
  triage_decision: { role: 'clinical_decision', label: 'Triage decision (where the patient goes)' },
  discharge_ocr: { role: 'clinical_decision', label: 'Discharge document OCR' },
  discharge_photo_read: { role: 'clinical_decision', label: 'Discharge photo page reading (vision)' },
  enrollment_scan_read: { role: 'clinical_decision', label: 'Enrollment scan page reading (vision)' },
  enrollment_scan_demographics: { role: 'clinical_decision', label: 'Enrollment scan demographics fallback' },
  discharge_photo_followup: { role: 'patient_text', label: "Heather's text answer after reading discharge photos" },
  patient_conversation_summary: { role: 'patient_text', label: 'After-call summary text for the patient' },
  teach_back_scorer: { role: 'clinical_decision', label: 'Teach-back scorer' },
  ed_call_plan: { role: 'clinical_decision', label: 'ED papers-first call plan (one reasoning pass per patient)' },

  // ── patient_context ──
  patient_memory_v2: { role: 'patient_context', label: 'Patient memory V2' },

  // ── care_team_docs ──
  care_note: { role: 'care_team_docs', label: 'Care management note' },
  session_end_summary: { role: 'care_team_docs', label: 'Session-end care team summary (fallback)' },
  last_call_summary: { role: 'care_team_docs', label: 'Last-call summary' },
  day_call_summary: { role: 'care_team_docs', label: 'Day call summary' },
  sdoh_capture: { role: 'care_team_docs', label: 'SDOH code suggestions' },
  call_review_answer: { role: 'care_team_docs', label: 'Ask-a-question on a reviewed call' },
  weekly_investigator_summary: { role: 'care_team_docs', label: 'Weekly investigator report: two-sentence patient summary' },

  // ── ops_scheduling ──
  call_rubric: { role: 'ops_scheduling', label: 'Call rubric' },
  contact_time: { role: 'ops_scheduling', label: 'Contact time reasoner' },
  call_hints_gist: { role: 'ops_scheduling', label: 'Live call hints gist' },
  clinic_call_outcome: { role: 'ops_scheduling', label: 'Third-party call outcome extraction' },

  // ── internal_eval ──
  post_call_judge: { role: 'internal_eval', label: 'Post-call eval judge' },
  clinical_judge: { role: 'internal_eval', label: 'Clinical judge' },
  judge_volume: { role: 'internal_eval', label: 'Judge at volume' },
  feedback_triage: { role: 'internal_eval', label: 'Clinician feedback triage' },
  feedback_transcription: { role: 'internal_eval', label: 'Clinician voice note transcription' },
  eval_route: { role: 'internal_eval', label: 'Eval checkpoint route' },
  eval_script: { role: 'internal_eval', label: 'Eval or sim script (dev/CI)' },
  demo_wound: { role: 'internal_eval', label: 'Wound pathway demo' },
  rag_embedding: { role: 'internal_eval', label: 'Knowledge embeddings' },
} as const satisfies Record<string, LlmFeatureSpec>;

export type LlmFeature = keyof typeof LLM_FEATURE_SPECS;

export const LLM_FEATURES = Object.keys(LLM_FEATURE_SPECS) as LlmFeature[];

export function getLlmFeatureRole(feature: LlmFeature): LlmRole {
  return LLM_FEATURE_SPECS[feature].role;
}

export function isLlmFeature(value: unknown): value is LlmFeature {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LLM_FEATURE_SPECS, value);
}

/**
 * Roles whose calls bill to OPENAI_API_KEY_BACKOFFICE when it is set.
 *
 * Deliberately narrow. Patient-facing, safety and clinical-decision calls stay
 * on the primary key, so a budget stop or rate limit on the back-office
 * project can never block a page, a reply to a patient, or a cadence decision.
 */
const BACKOFFICE_KEY_ROLES: ReadonlySet<LlmRole> = new Set<LlmRole>([
  'care_team_docs',
  'ops_scheduling',
  'internal_eval',
  'patient_context',
]);

export function usesBackofficeKey(feature: LlmFeature): boolean {
  return BACKOFFICE_KEY_ROLES.has(getLlmFeatureRole(feature));
}
