/**
 * Defaults for evals that run production code (paper facts, scans, photos,
 * the post-call judge): send its text tasks to Claude, and name the model and
 * the API key production will use. No model client is imported here, so a
 * script can refuse a run before anything that could reach a model is loaded.
 */

import { resolveAnthropicCall } from './anthropic-model-policy';
import type { LlmFeature } from './llm-features';
import { resolveLlmModel } from './model-roles';
import { resolveTextLlmProvider } from './text-llm-provider';

type Env = Record<string, string | undefined>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Before an eval runs production code (paper facts, scans, summaries...):
 * send its text tasks to Claude unless the caller set a provider already or
 * EVAL_AGENT_PROVIDER=openai. Returns the provider in effect.
 */
export function applyEvalTextProviderDefault(env: Env = process.env): string {
  if (!envValue(env, 'TEXT_LLM_PROVIDER')) {
    env.TEXT_LLM_PROVIDER = envValue(env, 'EVAL_AGENT_PROVIDER')?.toLowerCase() === 'openai' ? 'openai' : 'anthropic';
  }
  return env.TEXT_LLM_PROVIDER as string;
}

/** The model production code runs for `feature` with the current settings (for cost guards and reports). */
export function productionModelFor(feature: LlmFeature, env: Env = process.env): string {
  const openaiModel = resolveLlmModel(feature, env).model;
  if (resolveTextLlmProvider(feature, env) !== 'anthropic') return openaiModel;
  try {
    return resolveAnthropicCall(feature, openaiModel, env).model;
  } catch {
    return 'claude (ANTHROPIC_MODEL unset)';
  }
}

/** The API keys production code needs for these features with the current settings, missing ones only. */
export function missingProductionKeys(features: readonly LlmFeature[], env: Env = process.env): string[] {
  const needs = new Set(features.map((feature) => (resolveTextLlmProvider(feature, env) === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY')));
  return [...needs].filter((name) => !envValue(env, name)).sort();
}
