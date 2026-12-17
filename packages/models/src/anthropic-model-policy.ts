/**
 * Which Claude tier and effort each text task uses on Anthropic.
 *
 * Three tiers, each a setting (no model name is written in code):
 *   deep → ANTHROPIC_MODEL_DEEP, else ANTHROPIC_MODEL. Patient-facing words,
 *          safety, clinical decisions, page reading (best vision), judges whose
 *          scores gate releases.
 *   main → ANTHROPIC_MODEL. Care-team paperwork, summaries, memory, ops.
 *   fast → ANTHROPIC_MODEL_FAST, else ANTHROPIC_MODEL. Short, simple, high-volume
 *          or latency-bound jobs: translation, live-call gist, contact times.
 * With only ANTHROPIC_MODEL set, every task uses it.
 *
 * Effort (output_config.effort) is where reasoning is spent: `high` for
 * thorough reviews nobody waits on, `medium` for decisions, `low` where a
 * person or a live call is waiting or the output is copied text. An explicit
 * LLM_ROLE_<ROLE>_EFFORT or a site effort variable (model-roles.ts) still wins.
 *
 * `cacheSystem` puts a prompt-cache breakpoint on the system prompt, only for
 * tasks that send the same long system prompt many times in a few minutes
 * (once per patient turn on a live call). Elsewhere a cache write would cost
 * more than it saves.
 *
 * Every feature has a row (null = never on Anthropic), so the compiler lists a
 * new feature that has no policy. The table is pinned by
 * __tests__/anthropic-text/anthropic-model-policy.test.ts.
 */

import { resolveLlmModel } from './model-roles';
import type { LlmFeature } from './llm-features';

export type AnthropicTier = 'deep' | 'main' | 'fast';
export type AnthropicEffort = 'low' | 'medium' | 'high';

export interface AnthropicFeaturePolicy {
  tier: AnthropicTier;
  effort: AnthropicEffort;
  cacheSystem?: boolean;
  /** One line, for the call map. */
  why: string;
}

const PATIENT_WORDS: AnthropicFeaturePolicy = {
  tier: 'deep',
  effort: 'low',
  why: 'Words a patient reads: best model, low effort so the reply is quick.',
};

export const ANTHROPIC_FEATURE_POLICIES: Record<LlmFeature, AnthropicFeaturePolicy | null> = {
  // Realtime voice, speech and the live-call TwiML replies never leave OpenAI.
  voice_phone: null,
  voice_web: null,
  coordinator_call_voice: null,
  clinic_call_voice: null,
  office_call_listener: null,
  tts_speech: null,
  voice_webhook_reply: null,
  voice_fallback_reply: null,
  // No Claude equivalent: audio transcription and embeddings.
  feedback_transcription: null,
  rag_embedding: null,

  // patient_text
  sms_reply: PATIENT_WORDS,
  sms_reply_followup: PATIENT_WORDS,
  dashboard_patient_message: PATIENT_WORDS,
  discharge_photo_followup: PATIENT_WORDS,
  patient_conversation_summary: {
    tier: 'deep',
    effort: 'low',
    why: 'Texted to the patient; every line is checked against the call afterwards.',
  },
  playground: { ...PATIENT_WORDS, why: "Mirrors Heather's text replies, so the same model." },
  tester_reply_retry: { ...PATIENT_WORDS, why: "Rewrites one of Heather's lines the way she would say it; never sent to anyone." },
  public_chat: { tier: 'main', effort: 'low', why: 'Website chat with no patient data; quick answers.' },
  consumer_chat: { tier: 'main', effort: 'low', why: 'Consumer chat turns; quick answers.' },
  consumer_tools: { tier: 'main', effort: 'medium', why: 'Consumer research and planning steps behind the chat.' },
  chat_translation: { tier: 'fast', effort: 'low', why: 'Short string translation, cached per string.' },
  medicine_summary: { tier: 'main', effort: 'low', why: 'Rewrites FDA label text in plain words, once per medicine.' },
  motivation_agent: { tier: 'main', effort: 'low', why: 'Short coaching messages.' },

  // safety
  escalation_listener: {
    tier: 'deep',
    effort: 'low',
    cacheSystem: true,
    why: 'Safety net on every patient turn of a live call: best model, low effort for speed, cached prompt.',
  },
  safety_audit: { tier: 'deep', effort: 'high', why: 'Post-call triage review nobody waits on: think it through.' },
  disposition_routing: { tier: 'deep', effort: 'low', why: 'Picks a care destination inside a short time budget.' },

  // clinical_decision
  cadence_recommendation: { tier: 'deep', effort: 'medium', why: 'Decides when the next call happens.' },
  patient_status_summary: { tier: 'deep', effort: 'medium', why: 'Clinical status that feeds cadence decisions.' },
  discharge_extraction: {
    tier: 'deep',
    effort: 'medium',
    why: 'Medicines, doses and follow-ups from long papers: accuracy over speed.',
  },
  discharge_paper_facts: { tier: 'deep', effort: 'low', why: 'Copies printed facts; the page check catches mistakes.' },
  triage_decision: {
    tier: 'deep',
    effort: 'low',
    why: 'Decides where a patient goes for a reported symptom, inside a short time budget; a rules ceiling checks it.',
  },
  discharge_ocr: { tier: 'deep', effort: 'low', why: 'OCR: the strongest vision model; transcription needs little reasoning.' },
  discharge_photo_read: { tier: 'deep', effort: 'low', why: 'Reads patient-sent page photos: strongest vision model.' },
  enrollment_scan_read: { tier: 'deep', effort: 'low', why: 'Reads staff page photos (blur, glare, tilt): strongest vision model.' },
  enrollment_scan_demographics: { tier: 'main', effort: 'low', why: 'Fallback name / DOB / MRN pull from text already read.' },
  teach_back_scorer: { tier: 'deep', effort: 'low', why: 'Scores what the patient understood; used for the study.' },
  ed_call_plan: { tier: 'deep', effort: 'medium', why: 'One reasoning pass per patient; every value is validated after.' },

  // patient_context
  patient_memory_v2: { tier: 'main', effort: 'low', why: 'Memory updates after each conversation; feeds the next agenda.' },

  // care_team_docs
  care_note: { tier: 'main', effort: 'low', why: 'Care-team note.' },
  session_end_summary: { tier: 'main', effort: 'low', why: 'Fallback care-team summary.' },
  last_call_summary: { tier: 'main', effort: 'low', why: 'Short summary of the last call.' },
  day_call_summary: { tier: 'main', effort: 'low', why: 'Short summary of the day.' },
  sdoh_capture: { tier: 'main', effort: 'medium', why: 'Code suggestions with evidence; a coder signs off.' },
  call_review_answer: { tier: 'main', effort: 'medium', why: 'Staff questions about a reviewed call.' },
  weekly_investigator_summary: { tier: 'main', effort: 'low', why: 'Two-sentence weekly patient summary.' },

  // ops_scheduling
  call_rubric: { tier: 'main', effort: 'medium', why: 'Best time / channel / approach notes from call history.' },
  contact_time: { tier: 'fast', effort: 'low', why: 'Picks a contact time from simple history.' },
  call_hints_gist: {
    tier: 'fast',
    effort: 'low',
    cacheSystem: true,
    why: 'One-line live-call note every two turns: speed and cost, cached prompt.',
  },
  clinic_call_outcome: { tier: 'main', effort: 'low', why: 'Pulls the outcome out of a clinic call transcript.' },

  // internal_eval
  post_call_judge: { tier: 'main', effort: 'medium', why: 'Samples 20% of calls; volume.' },
  clinical_judge: { tier: 'deep', effort: 'high', why: "Agreement with clinicians' labels: the judge must be strong." },
  judge_volume: { tier: 'main', effort: 'medium', why: 'Judge at volume, gated on clinical_judge agreement.' },
  feedback_triage: { tier: 'deep', effort: 'high', why: 'Turns clinician feedback into ranked work.' },
  eval_route: { ...PATIENT_WORDS, why: "Checks Heather's text replies, so the same model." },
  eval_script: { tier: 'main', effort: 'medium', why: 'Generic eval and sim scripts.' },
  demo_wound: { tier: 'deep', effort: 'low', why: 'Wound demo stands in for Heather.' },
};

const TIER_ENV: Record<AnthropicTier, readonly string[]> = {
  deep: ['ANTHROPIC_MODEL_DEEP', 'ANTHROPIC_MODEL'],
  main: ['ANTHROPIC_MODEL'],
  fast: ['ANTHROPIC_MODEL_FAST', 'ANTHROPIC_MODEL'],
};

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** The model for a tier, from its settings. Throws when none is set: never a guessed model. */
export function anthropicTierModel(tier: AnthropicTier, env: Env = process.env): string {
  for (const name of TIER_ENV[tier]) {
    const value = envValue(env, name);
    if (value) return value;
  }
  throw new Error('ANTHROPIC_MODEL is required when a text task runs on Anthropic (TEXT_LLM_PROVIDER).');
}

export interface ResolvedAnthropicCall {
  model: string;
  tier: AnthropicTier;
  /** Undefined = the model's default effort. */
  effort: AnthropicEffort | undefined;
  cacheSystem: boolean;
  modelSource: 'requested' | 'tier';
  effortSource: 'env' | 'policy';
}

/**
 * Model, effort and caching for one Anthropic call. `requestedModel` is what
 * the site asked for: a `claude-` name (LLM_ROLE_<ROLE>_MODEL or a site model
 * variable) is used as is; an OpenAI name is replaced by the tier's model.
 */
export function resolveAnthropicCall(
  feature: LlmFeature,
  requestedModel: string | undefined,
  env: Env = process.env
): ResolvedAnthropicCall {
  const policy = ANTHROPIC_FEATURE_POLICIES[feature];
  if (!policy) throw new Error(`anthropic-model-policy: ${feature} never runs on Anthropic`);
  const requested = requestedModel?.trim();
  const useRequested = Boolean(requested && /^claude-/i.test(requested));
  const resolved = resolveLlmModel(feature, env);
  const envEffort = resolved.effortSource === 'role_env' || resolved.effortSource === 'site_env';
  const effort: AnthropicEffort | undefined = envEffort
    ? resolved.reasoningEffort === 'none'
      ? 'low'
      : resolved.reasoningEffort
    : policy.effort;
  return {
    model: useRequested ? (requested as string) : anthropicTierModel(policy.tier, env),
    tier: policy.tier,
    effort,
    cacheSystem: policy.cacheSystem === true,
    modelSource: useRequested ? 'requested' : 'tier',
    effortSource: envEffort ? 'env' : 'policy',
  };
}
