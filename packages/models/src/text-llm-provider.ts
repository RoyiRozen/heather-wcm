/**
 * Which provider answers a text task: OpenAI (today) or Anthropic.
 *
 * Resolution, per feature (llm-features.ts):
 *   1. Voice features never move: every `patient_voice` feature, plus the two
 *      legacy TwiML replies that answer on a live phone call, stay on OpenAI.
 *   2. LLM_ROLE_<ROLE>_PROVIDER, the same per-group convention as
 *      LLM_ROLE_<ROLE>_MODEL in model-roles.ts. Lets back-office jobs move
 *      first and patient texts last.
 *   3. TEXT_LLM_PROVIDER.
 *   4. 'openai'.
 *
 * An unknown value is ignored (with one warning per name), so a typo never
 * takes Heather's texts down in the default runtime. The wcm-pilot runtime
 * refuses unknown values at boot (apps/api/src/lib/pilot-runtime.ts).
 *
 * The Claude model and effort per task come from anthropic-model-policy.ts
 * (tiers set by ANTHROPIC_MODEL / _DEEP / _FAST; no model name in code).
 */

import { createLogger } from '../../common/src/logger';
import { getLlmFeatureRole, type LlmFeature, type LlmRole } from './llm-features';
import { ANTHROPIC_FEATURE_POLICIES } from './anthropic-model-policy';

const logger = createLogger('text-llm-provider');

export type TextLlmProvider = 'openai' | 'anthropic';

export const TEXT_LLM_PROVIDERS: readonly TextLlmProvider[] = ['openai', 'anthropic'];

/** Text-model features that answer on a live phone call. They stay with the call path. */
export const CALL_PATH_TEXT_FEATURES: ReadonlySet<LlmFeature> = new Set<LlmFeature>([
  'voice_webhook_reply',
  'voice_fallback_reply',
]);

type Env = Record<string, string | undefined>;

export function roleProviderEnvName(role: LlmRole): string {
  return `LLM_ROLE_${role.toUpperCase()}_PROVIDER`;
}

/** The env names that pick a provider: TEXT_LLM_PROVIDER plus one per role. */
export function textLlmProviderEnvNames(roles: readonly LlmRole[]): string[] {
  return ['TEXT_LLM_PROVIDER', ...roles.map(roleProviderEnvName)];
}

export function parseTextLlmProvider(value: string | undefined): TextLlmProvider | 'unset' | 'invalid' {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return 'unset';
  return (TEXT_LLM_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as TextLlmProvider)
    : 'invalid';
}

/**
 * True for features that may never leave OpenAI: realtime voice and speech,
 * the replies that answer on a live call, and the two with no Claude
 * equivalent (audio transcription, embeddings).
 */
export function isOpenAiOnlyFeature(feature: LlmFeature): boolean {
  return (
    getLlmFeatureRole(feature) === 'patient_voice' ||
    CALL_PATH_TEXT_FEATURES.has(feature) ||
    ANTHROPIC_FEATURE_POLICIES[feature] === null
  );
}

const warnedInvalid = new Set<string>();

function warnInvalidOnce(name: string): void {
  if (warnedInvalid.has(name)) return;
  warnedInvalid.add(name);
  // Names only, never the value.
  logger.warn('Unknown text model provider setting ignored', { setting: name, allowed: TEXT_LLM_PROVIDERS.join(',') });
}

export function resolveTextLlmProvider(feature: LlmFeature, env: Env = process.env): TextLlmProvider {
  if (isOpenAiOnlyFeature(feature)) return 'openai';
  for (const name of [roleProviderEnvName(getLlmFeatureRole(feature)), 'TEXT_LLM_PROVIDER']) {
    const parsed = parseTextLlmProvider(env[name]);
    if (parsed === 'invalid') {
      warnInvalidOnce(name);
      continue;
    }
    if (parsed !== 'unset') return parsed;
  }
  return 'openai';
}

/** True when at least one text task is set to run on Anthropic. */
export function anyTextTaskUsesAnthropic(env: Env, roles: readonly LlmRole[]): boolean {
  return textLlmProviderEnvNames(roles).some((name) => parseTextLlmProvider(env[name]) === 'anthropic');
}
