/**
 * Authoritative runtime contract for the WCM pilot deployment.
 *
 * FEATURE_PILOT_MODE controls study behavior inside clinical workflows. This
 * profile controls which application surfaces may exist in the deployed
 * process and which configuration combinations are safe to boot.
 * The workforce patient API includes /api/patients/:id/navigation-outcomes
 * (read, record, history), protected by the patient router's staff/org guards.
 * This confirmation ledger introduces no provider, scheduler or environment dependency.
 */

import { LLM_ROLES } from '../../../../packages/models/src/llm-features';
import { parseTextLlmProvider, textLlmProviderEnvNames } from '../../../../packages/models/src/text-llm-provider';
import { isTelephonyOff, isValidTelephonySetting } from '../../../../packages/common/src/telephony-mode';

export const WCM_PILOT_RUNTIME_PROFILE = 'wcm-pilot' as const;

export type RuntimeProfile = 'default' | typeof WCM_PILOT_RUNTIME_PROFILE;

export type RuntimeSurface =
  | 'stripe-webhook'
  | 'langsmith'
  | 'voice-lab'
  | 'playground'
  | 'public-chat'
  | 'evals'
  | 'feedback'
  | 'dev-tools'
  | 'http-cron'
  | 'b2c-signup'
  | 'consumer'
  | 'partner-enrollment'
  | 'demo-request'
  | 'study-data-entry'
  | 'legacy-tts'
  | 'legacy-public'
  | 'browser-voice-websocket'
  | 'voice-lab-websocket'
  | 'patient-live-voice'
  | 'privileged-diagnostics'
  | 'public-acquisition';

const WCM_DISABLED_SURFACES: ReadonlySet<RuntimeSurface> = new Set([
  'stripe-webhook',
  'langsmith',
  'voice-lab',
  'playground',
  'public-chat',
  'evals',
  'feedback',
  'dev-tools',
  'http-cron',
  'b2c-signup',
  'consumer',
  'partner-enrollment',
  'demo-request',
  'study-data-entry',
  'legacy-tts',
  'legacy-public',
  'browser-voice-websocket',
  'voice-lab-websocket',
  'patient-live-voice',
  'privileged-diagnostics',
  'public-acquisition',
]);

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function normalized(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? '';
}

function isTrue(value: string | undefined): boolean {
  return TRUE_VALUES.has(normalized(value));
}

function isPresent(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

export function resolveRuntimeProfile(env: NodeJS.ProcessEnv = process.env): RuntimeProfile {
  const raw = normalized(env.MEDCOMM_RUNTIME_PROFILE);
  if (!raw || raw === 'default') return 'default';
  if (raw === WCM_PILOT_RUNTIME_PROFILE) return WCM_PILOT_RUNTIME_PROFILE;
  throw new Error(
    `Unsupported MEDCOMM_RUNTIME_PROFILE '${env.MEDCOMM_RUNTIME_PROFILE}'. ` +
      `Supported values: default, ${WCM_PILOT_RUNTIME_PROFILE}.`
  );
}

export function isWcmPilotRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRuntimeProfile(env) === WCM_PILOT_RUNTIME_PROFILE;
}

export function isRuntimeSurfaceEnabled(
  surface: RuntimeSurface,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return !isWcmPilotRuntime(env) || !WCM_DISABLED_SURFACES.has(surface);
}

export interface RuntimeConfigurationValidation {
  profile: RuntimeProfile;
  errors: string[];
}

const REQUIRED_PILOT_VALUES = [
  'DATABASE_URL',
  'BASE_URL',
  'OPENAI_API_KEY',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_FROM',
  'JWT_SECRET',
  'COOKIE_SIGNING_SECRET',
  // Text tasks on the Anthropic Messages API (TEXT_LLM_PROVIDER). Required in the
  // pilot so a provider switch can never boot half-configured. PHI goes to
  // Anthropic only once TEXT_LLM_PROVIDER (or an LLM_ROLE_*_PROVIDER) says so,
  // and that needs a signed Anthropic BAA first. ANTHROPIC_BASE_URL is optional.
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
] as const;

/** Not required when TELEPHONY=off. */
const TWILIO_SETTINGS: ReadonlySet<string> = new Set(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_FROM']);

// ENROLLMENT_SCAN (on by default) is deliberately NOT listed here: staff photos
// of discharge papers go to the same OpenAI vision and extraction path as the
// PDF and image uploads wcm-pilot already allows, the read text is kept at most
// 12 hours, no image is stored, and nothing changes what a WCM patient hears.
// The ED pilot readiness program (2026-10-16) switches are deliberately NOT listed
// either: ED_WHERE_TO_GO, ED_TEACHBACK_ONE_PASS, ED_SAFETY_OPS and
// VOICE_ECHO_TRANSCRIPT_GUARD are on by default and DO change what a WCM ED patient
// hears (that is the point: the Oct 16 clinical session); ED_STUDY_ASSESSMENT is off
// until the O1 decision; FEATURE_ED_CALL_PLAN runs only for ED_CALL_PLAN_ORG_SLUGS
// (default demo,clinical-studio), so WCM stays on the keyed modules until the Oct 26
// go/no-go (O9). See docs/ed-pilot-2026-10-16/.
// PAPER_FACTS (on by default) is deliberately NOT listed either: it reads papers the
// site already gave MedComm, through the same OpenAI path as the discharge parser, and
// adds no vendor. It DOES change WCM ED prompts whenever a chart holds paper facts
// (Heather answers from the papers first). PAPER_FACTS=false turns it off. See docs/paper-facts/.
const DISALLOWED_PILOT_FLAGS = [
  'FEATURE_BILLING',
  'FEATURE_B2C_SIGNUP',
  'FEATURE_FAMILY_ESCALATIONS',
  'FEATURE_CAREGIVER_ROUTING',
  'FEATURE_REASONING_JOBS',
  'FEATURE_DEV_PATIENT_TOOLS',
  'FEATURE_CONSUMER_AGENT',
  'FEATURE_ED_TRANSITIONS',
  'FEATURE_WOUND_PATHWAY_SIM',
  // Wound care ED protocol: unsigned tree + pathway; nothing may change what a WCM patient hears.
  'FEATURE_WOUND_CARE_PROTOCOL',
  // Close the loop: nothing here may change what a WCM patient hears.
  'FEATURE_CARE_LOOPS',
  'FEATURE_EHR_FHIR',
  'FEATURE_PRIOR_AUTH',
  // QR discharge onboarding: a public patient-creating endpoint + its welcome text.
  'FEATURE_QR_ONBOARDING',
  'FEATURE_QR_ONBOARDING_SEND',
  // Tester workflow: a public page that creates synthetic patients and dials testers.
  'FEATURE_TESTER_WORKFLOW',
  // Discharge photos: patient images to a model and a new PHI store; IRB amendment pending.
  'FEATURE_DISCHARGE_PHOTOS',
  // After-call patient summary text: a new study intervention; IRB amendment pending.
  'FEATURE_PATIENT_SUMMARY',
  // What steered Heather on a call: stores every prompt (the chart) per call; not reviewed for the pilot.
  'FEATURE_CALL_THINKING',
  // /try reply retries: a public page surface (the tester router is never mounted in wcm-pilot anyway).
  'FEATURE_TESTER_REPLY_RETRY',
] as const;

const DISALLOWED_VENDOR_VALUES = [
  'POSTHOG_API_KEY',
  'LANGCHAIN_API_KEY',
  'LANGSMITH_API_KEY',
  'CARTESIA_API_KEY',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  // Jev second reader: TypeSafe publishes no BAA, so no key may exist in the pilot runtime.
  'TYPESAFE_API_KEY',
] as const;

export function validateRuntimeConfiguration(
  env: NodeJS.ProcessEnv = process.env
): RuntimeConfigurationValidation {
  const profile = resolveRuntimeProfile(env);
  const errors: string[] = [];
  if (profile !== WCM_PILOT_RUNTIME_PROFILE) return { profile, errors };

  if (normalized(env.NODE_ENV) !== 'production') {
    errors.push('NODE_ENV must be production for the wcm-pilot runtime.');
  }

  // TELEPHONY=off (WCM Phase I, package D): no calls or texts, so no Twilio settings.
  if (!isValidTelephonySetting(env.TELEPHONY)) {
    errors.push('TELEPHONY must be on, off or unset.');
  }
  const telephonyOff = isTelephonyOff(env);
  for (const key of REQUIRED_PILOT_VALUES) {
    if (telephonyOff && TWILIO_SETTINGS.has(key)) continue;
    if (!isPresent(env[key])) errors.push(`${key} is required for the wcm-pilot runtime.`);
  }

  if (!isTrue(env.FEATURE_PILOT_MODE)) {
    errors.push('FEATURE_PILOT_MODE must be true so IRB study safeguards are active.');
  }
  if (!isTrue(env.ENABLE_CALL_RECORDING)) {
    errors.push('ENABLE_CALL_RECORDING must be explicitly true.');
  }
  if (!isTrue(env.ENABLE_VOICE_STREAMING)) {
    errors.push('ENABLE_VOICE_STREAMING must be explicitly true.');
  }
  if (!isTrue(env.ENABLE_BACKGROUND_SCHEDULER)) {
    errors.push(
      'ENABLE_BACKGROUND_SCHEDULER must be true; the pilot uses the single ECS task as scheduler authority.'
    );
  }
  if (isTrue(env.VOICE_IDENTITY_GATE_DISABLED)) {
    errors.push('VOICE_IDENTITY_GATE_DISABLED must be false or unset.');
  }
  const baseUrl = env.BASE_URL?.trim();
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== 'https:') errors.push('BASE_URL must use https.');
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        errors.push('BASE_URL must not point to localhost.');
      }
    } catch {
      errors.push('BASE_URL must be a valid absolute URL.');
    }
  }

  // A misspelled provider is ignored in the default runtime (texts keep working
  // on OpenAI); the pilot refuses it so PHI never goes somewhere unintended.
  for (const key of textLlmProviderEnvNames(LLM_ROLES)) {
    if (parseTextLlmProvider(env[key]) === 'invalid') {
      errors.push(`${key} must be openai, anthropic or unset.`);
    }
  }
  const anthropicBaseUrl = env.ANTHROPIC_BASE_URL?.trim();
  if (anthropicBaseUrl) {
    try {
      if (new URL(anthropicBaseUrl).protocol !== 'https:') errors.push('ANTHROPIC_BASE_URL must use https.');
    } catch {
      errors.push('ANTHROPIC_BASE_URL must be a valid absolute URL.');
    }
  }

  const voicePipeline = normalized(env.VOICE_PIPELINE);
  const realtimeAutoAliases = new Set(['', 'realtime-auto', 'realtime_auto', 'rt-auto', 'auto']);
  if (!realtimeAutoAliases.has(voicePipeline)) {
    errors.push('VOICE_PIPELINE must be realtime-auto or unset.');
  }

  for (const key of [
    'VOICE_PIPELINE_REALTIME_HOLDBACK_PERCENT',
    'VOICE_PIPELINE_TTS_CANARY_PERCENT',
  ] as const) {
    const value = env[key]?.trim();
    if (value && Number(value) !== 0) errors.push(`${key} must be 0 or unset.`);
  }

  for (const key of DISALLOWED_PILOT_FLAGS) {
    if (isTrue(env[key])) errors.push(`${key} must be false or unset.`);
  }

  if (isTrue(env.LANGCHAIN_TRACING_V2)) {
    errors.push('LANGCHAIN_TRACING_V2 must be false or unset.');
  }
  for (const key of DISALLOWED_VENDOR_VALUES) {
    if (isPresent(env[key])) errors.push(`${key} must be unset in the wcm-pilot runtime.`);
  }
  if (normalized(env.ELIGIBILITY_PROVIDER) === 'stedi') {
    errors.push(
      'ELIGIBILITY_PROVIDER must not be stedi: no BAA with Stedi and no hospital permission to query under its NPI for the wcm-pilot runtime.'
    );
  }
  // Weekly investigator report: allowed in the pilot (the WCM studies are its
  // first users). Once the BAA gate is opened, a missing allowlist or e-mail
  // transport must fail at boot, not silently on a Monday morning.
  if (isTrue(env.FEATURE_WEEKLY_INVESTIGATOR_REPORT) && isTrue(env.INVESTIGATOR_REPORT_EMAIL_BAA_CONFIRMED)) {
    for (const key of ['INVESTIGATOR_EMAIL_ALLOWED_DOMAINS', 'RESEND_API_KEY', 'EMAIL_FROM'] as const) {
      if (!isPresent(env[key])) {
        errors.push(
          `${key} is required when FEATURE_WEEKLY_INVESTIGATOR_REPORT and INVESTIGATOR_REPORT_EMAIL_BAA_CONFIRMED are on.`
        );
      }
    }
  }
  // Office calls: phone menus, hold and voicemail (docs/office-calls/). Not
  // signed off for the pilot: shadow and on stay out until it is.
  if (isPresent(env.OFFICE_PHONE_NAV_MODE) && normalized(env.OFFICE_PHONE_NAV_MODE) !== 'off') {
    errors.push('OFFICE_PHONE_NAV_MODE must be off or unset in the wcm-pilot runtime until office phone navigation is signed off.');
  }
  if (isTrue(env.OFFICE_TEST_LINE_ENABLED)) {
    errors.push('OFFICE_TEST_LINE_ENABLED must be false or unset in the wcm-pilot runtime.');
  }
  if (isPresent(env.SECOND_READER_MODE) && normalized(env.SECOND_READER_MODE) !== 'off') {
    errors.push(
      'SECOND_READER_MODE must be off or unset: transcripts are PHI and TypeSafe has no signed BAA/ZDR for the wcm-pilot runtime.'
    );
  }

  return { profile, errors };
}

export function assertRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): RuntimeProfile {
  const result = validateRuntimeConfiguration(env);
  if (result.errors.length > 0) {
    throw new Error(
      `Invalid ${result.profile} runtime configuration:\n- ${result.errors.join('\n- ')}`
    );
  }
  return result.profile;
}
