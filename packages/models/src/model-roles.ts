/**
 * One place that decides which model and reasoning effort each feature uses
 * (LLM cost plan 2026-09-29, Phase 2.1).
 *
 * Resolution, per feature:
 *   model:  LLM_ROLE_<ROLE>_MODEL → the site's existing env var(s) → the
 *           feature's default → the role default.
 *   effort: LLM_ROLE_<ROLE>_EFFORT → the site's existing effort env var → the
 *           feature's default.
 *
 * Only `patient_text` features read OPENAI_MODEL. Before this file, about 15
 * back-office jobs also fell back to it, so raising OPENAI_MODEL to make
 * Heather's texts smarter raised every paperwork job with it, and lowering it
 * would have quietly made her texts dumber.
 *
 * `api_default` means "send no reasoning_effort", which is what those sites
 * did before. The pinned SDK does not document what the API does then, so
 * changing any of them is a quality decision (plan 2.3), not a refactor.
 *
 * Protected defaults are pinned by __tests__/model-roles.test.ts: a downgrade
 * has to change that test, so it shows up in review.
 */

import { LLM_FEATURE_SPECS, type LlmFeature, type LlmRole } from './llm-features';

export type ReasoningEffortSetting = 'none' | 'low' | 'medium' | 'high' | 'api_default';
export type SentReasoningEffort = Exclude<ReasoningEffortSetting, 'api_default'>;

const EFFORTS: readonly ReasoningEffortSetting[] = ['none', 'low', 'medium', 'high', 'api_default'];

export const LLM_ROLE_DEFAULT_MODELS: Record<LlmRole, string> = {
  patient_voice: 'gpt-realtime-2',
  patient_text: 'gpt-5.6-sol',
  safety: 'gpt-5.6-sol',
  clinical_decision: 'gpt-5.6-sol',
  patient_context: 'gpt-5.6-terra',
  care_team_docs: 'gpt-5.6-sol',
  ops_scheduling: 'gpt-5.6-sol',
  internal_eval: 'gpt-5.6-sol',
};

export interface FeatureModelPolicy {
  /** Existing per-site model env vars, most specific first. */
  modelEnv?: readonly string[];
  /** Today's default when no env var is set; omitted = the role default. */
  defaultModel?: string;
  /** Existing per-site effort env var. */
  effortEnv?: string;
  /** Today's effort. */
  defaultEffort: ReasoningEffortSetting;
  /**
   * The feature's model is chosen somewhere else (realtime flags, a script, a
   * fixed third-party bridge). Listed here so the inventory is complete; the
   * resolver is informational for these.
   */
  managedBy?: string;
}

const PATIENT_TEXT: FeatureModelPolicy = { modelEnv: ['OPENAI_MODEL'], defaultEffort: 'api_default' };

export const LLM_FEATURE_MODEL_POLICIES: Record<LlmFeature, FeatureModelPolicy> = {
  // patient_voice
  voice_phone: { defaultEffort: 'low', managedBy: 'lib/realtime-flags.ts + voice-phase-config.ts (high during an escalation)' },
  voice_web: { defaultEffort: 'low', managedBy: 'lib/realtime-flags.ts + voice-phase-config.ts (high during an escalation)' },
  coordinator_call_voice: { defaultEffort: 'api_default', managedBy: 'ws/coordinator-call.ts (fixed gpt-realtime-2)' },
  clinic_call_voice: { defaultEffort: 'api_default', managedBy: 'ws/clinic-call.ts (fixed gpt-realtime-2)' },
  office_call_listener: { defaultEffort: 'api_default', managedBy: 'lib/office-line/listener.ts (OFFICE_CALL_LISTENER_MODEL, default gpt-4o-transcribe)' },
  tts_speech: { defaultEffort: 'api_default', managedBy: 'packages/transport/src/tts-client.ts' },

  // patient_text: createOpenAIClient() and medicine summaries
  sms_reply: PATIENT_TEXT,
  sms_reply_followup: PATIENT_TEXT,
  voice_webhook_reply: PATIENT_TEXT,
  voice_fallback_reply: PATIENT_TEXT,
  dashboard_patient_message: PATIENT_TEXT,
  public_chat: PATIENT_TEXT,
  consumer_chat: PATIENT_TEXT,
  consumer_tools: PATIENT_TEXT,
  chat_translation: PATIENT_TEXT,
  medicine_summary: PATIENT_TEXT,
  motivation_agent: PATIENT_TEXT,
  playground: PATIENT_TEXT,
  tester_reply_retry: PATIENT_TEXT,

  // safety
  escalation_listener: { modelEnv: ['OPENAI_ESCALATION_LISTENER_MODEL'], defaultEffort: 'api_default' },
  safety_audit: { modelEnv: ['CONVERSATION_SAFETY_AUDIT_MODEL'], defaultEffort: 'api_default' },
  disposition_routing: { modelEnv: ['DISPOSITION_ROUTING_MODEL'], defaultEffort: 'low' },

  // clinical_decision
  cadence_recommendation: {
    modelEnv: ['CADENCE_RECOMMENDATION_MODEL'],
    effortEnv: 'CADENCE_REASONING_EFFORT',
    defaultEffort: 'medium',
  },
  patient_status_summary: { modelEnv: ['PATIENT_STATUS_SUMMARY_MODEL'], defaultEffort: 'api_default' },
  discharge_extraction: { modelEnv: ['OPENAI_EXTRACTION_MODEL'], defaultEffort: 'api_default' },
  // PAPER_FACTS: copies printed text; the page check catches mistakes, so low effort.
  discharge_paper_facts: { modelEnv: ['PAPER_FACTS_MODEL', 'OPENAI_EXTRACTION_MODEL'], defaultEffort: 'low' },
  // Triage decision: closed lists and a deterministic ceiling after it; bounded by its own timeout.
  triage_decision: { modelEnv: ['TRIAGE_DECISION_MODEL'], defaultEffort: 'low' },
  discharge_ocr: {
    modelEnv: ['OPENAI_OCR_MODEL', 'OPENAI_VISION_MODEL'],
    defaultModel: 'gpt-4.1-mini',
    defaultEffort: 'api_default',
  },
  // FEATURE_DISCHARGE_PHOTOS. LLM_ROLE_CLINICAL_DECISION_MODEL overrides these
  // site variables; a text-only model there breaks page reading.
  discharge_photo_read: {
    modelEnv: ['DISCHARGE_PHOTO_READ_MODEL', 'OPENAI_OCR_MODEL', 'OPENAI_VISION_MODEL'],
    defaultModel: 'gpt-4.1-mini',
    defaultEffort: 'api_default',
  },
  discharge_photo_followup: PATIENT_TEXT,
  // FEATURE_PATIENT_SUMMARY: words to a patient, so the patient-text model (OPENAI_MODEL).
  patient_conversation_summary: PATIENT_TEXT,
  // ENROLLMENT_SCAN. A text-only model in LLM_ROLE_CLINICAL_DECISION_MODEL breaks page reading.
  // gpt-6.1-sol (2026-10-16): on the synthetic discharge photos incl. blur, dark,
  // glare, cut and tilted variants it read 99.6% of numbers vs 95.0% for
  // gpt-4.1-mini (which dropped 22% of one page's doses and dates).
  enrollment_scan_read: {
    modelEnv: ['ENROLLMENT_SCAN_READ_MODEL', 'OPENAI_OCR_MODEL', 'OPENAI_VISION_MODEL'],
    defaultModel: 'gpt-6.1-sol',
    defaultEffort: 'api_default',
  },
  enrollment_scan_demographics: {
    modelEnv: ['ENROLLMENT_SCAN_DEMOGRAPHICS_MODEL'],
    defaultModel: 'gpt-4.1-mini',
    defaultEffort: 'api_default',
  },
  teach_back_scorer: { modelEnv: ['TEACH_BACK_SCORER_MODEL'], defaultEffort: 'low' },
  // FEATURE_ED_CALL_PLAN (ED pilot program, WS-D): one reasoning pass per patient's papers;
  // the validator checks every value it returns. CALL_PLAN_MODEL lets the Weill Cornell
  // cloud point it at its own model through the same port.
  ed_call_plan: { modelEnv: ['CALL_PLAN_MODEL'], defaultEffort: 'medium' },

  // patient_context
  patient_memory_v2: { modelEnv: ['PATIENT_MEMORY_V2_MODEL'], defaultEffort: 'low' },

  // care_team_docs
  care_note: { defaultEffort: 'low' },
  session_end_summary: { defaultEffort: 'low' },
  last_call_summary: {
    modelEnv: ['LAST_CALL_SUMMARY_MODEL', 'PATIENT_MEMORY_V2_MODEL'],
    defaultModel: 'gpt-5.6-terra',
    defaultEffort: 'none',
  },
  day_call_summary: {
    modelEnv: ['LAST_CALL_SUMMARY_MODEL', 'PATIENT_MEMORY_V2_MODEL'],
    defaultModel: 'gpt-5.6-terra',
    defaultEffort: 'none',
  },
  sdoh_capture: { modelEnv: ['SDOH_CAPTURE_MODEL'], defaultEffort: 'api_default' },
  call_review_answer: { defaultEffort: 'api_default' },
  // Same effort as care_note: it summarizes those notes.
  weekly_investigator_summary: { defaultEffort: 'low' },

  // ops_scheduling
  call_rubric: { modelEnv: ['CALL_RUBRIC_MODEL'], effortEnv: 'CALL_RUBRIC_REASONING_EFFORT', defaultEffort: 'medium' },
  contact_time: { modelEnv: ['CONTACT_TIME_MODEL'], defaultEffort: 'api_default' },
  call_hints_gist: { modelEnv: ['OPENAI_CALL_HINTS_MODEL'], defaultEffort: 'low' },
  clinic_call_outcome: { defaultEffort: 'api_default' },

  // internal_eval
  post_call_judge: { modelEnv: ['POST_CALL_EVAL_JUDGE_MODEL'], defaultEffort: 'api_default' },
  clinical_judge: { modelEnv: ['CLINICAL_JUDGE_MODEL'], defaultEffort: 'api_default' },
  judge_volume: { modelEnv: ['CLINICAL_JUDGE_MODEL'], defaultEffort: 'api_default' },
  feedback_triage: { modelEnv: ['FEEDBACK_TRIAGE_MODEL'], effortEnv: 'FEEDBACK_TRIAGE_EFFORT', defaultEffort: 'high' },
  feedback_transcription: { defaultEffort: 'api_default', managedBy: 'routes/clinician-feedback.ts' },
  eval_route: { defaultEffort: 'api_default', managedBy: "routes/evals.ts via createOpenAIClient() (Heather's SMS model, by design)" },
  eval_script: { defaultEffort: 'api_default', managedBy: 'each script under scripts/ and packages/evals/' },
  demo_wound: { defaultEffort: 'api_default', managedBy: 'demo/wound/runner.ts' },
  rag_embedding: { defaultEffort: 'api_default', managedBy: 'packages/models/src/rag.ts (OPENAI_EMBEDDING_MODEL)' },
};

export type LlmModelSource = 'role_env' | 'site_env' | 'feature_default' | 'role_default';

export interface ResolvedLlmModel {
  feature: LlmFeature;
  role: LlmRole;
  model: string;
  modelSource: LlmModelSource;
  /** The env var that supplied the model, when one did. */
  modelEnvName?: string;
  effortSetting: ReasoningEffortSetting;
  effortSource: LlmModelSource;
  /** What to pass as ChatOptions.reasoningEffort: undefined sends nothing. */
  reasoningEffort: SentReasoningEffort | undefined;
  managedBy?: string;
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function parseEffort(value: string | undefined): ReasoningEffortSetting | undefined {
  const normalized = value?.trim().toLowerCase();
  return EFFORTS.find((effort) => effort === normalized);
}

export function roleEnvName(role: LlmRole, kind: 'MODEL' | 'EFFORT'): string {
  return `LLM_ROLE_${role.toUpperCase()}_${kind}`;
}

export function resolveLlmModel(feature: LlmFeature, env: Env = process.env): ResolvedLlmModel {
  const role = LLM_FEATURE_SPECS[feature].role;
  const policy = LLM_FEATURE_MODEL_POLICIES[feature];

  let model: string;
  let modelSource: LlmModelSource;
  let modelEnvName: string | undefined;
  const roleModel = envValue(env, roleEnvName(role, 'MODEL'));
  const siteEnv = (policy.modelEnv ?? []).find((name) => envValue(env, name));
  if (roleModel) {
    model = roleModel;
    modelSource = 'role_env';
    modelEnvName = roleEnvName(role, 'MODEL');
  } else if (siteEnv) {
    model = envValue(env, siteEnv)!;
    modelSource = 'site_env';
    modelEnvName = siteEnv;
  } else if (policy.defaultModel) {
    model = policy.defaultModel;
    modelSource = 'feature_default';
  } else {
    model = LLM_ROLE_DEFAULT_MODELS[role];
    modelSource = 'role_default';
  }

  let effortSetting: ReasoningEffortSetting;
  let effortSource: LlmModelSource;
  const roleEffort = parseEffort(env[roleEnvName(role, 'EFFORT')]);
  const siteEffort = policy.effortEnv ? parseEffort(env[policy.effortEnv]) : undefined;
  if (roleEffort) {
    effortSetting = roleEffort;
    effortSource = 'role_env';
  } else if (siteEffort) {
    effortSetting = siteEffort;
    effortSource = 'site_env';
  } else {
    effortSetting = policy.defaultEffort;
    effortSource = 'feature_default';
  }

  return {
    feature,
    role,
    model,
    modelSource,
    ...(modelEnvName ? { modelEnvName } : {}),
    effortSetting,
    effortSource,
    reasoningEffort: effortSetting === 'api_default' ? undefined : effortSetting,
    ...(policy.managedBy ? { managedBy: policy.managedBy } : {}),
  };
}
