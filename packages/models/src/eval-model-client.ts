/**
 * One model client for evals, judges, patient simulators and demo scripts.
 *
 * It looks like the OpenAI SDK surface those scripts already call
 * (`responses.create`, `chat.completions.create`) and picks the provider per
 * call from the model name: a Claude model goes to the Anthropic Messages API
 * through the same adapter production uses (anthropic-text-client.ts); any
 * other model goes to OpenAI as before. So a script switches provider by
 * switching the model, and nothing else in it changes.
 *
 * Who gets which model by default:
 *   judge      → the deep Claude tier (ANTHROPIC_MODEL_DEEP, else ANTHROPIC_MODEL),
 *                with EVAL_JUDGE_EFFORT (default medium): a judge should reason.
 *   simulator  → the fast Claude tier (ANTHROPIC_MODEL_FAST, else ANTHROPIC_MODEL).
 *   text agent → the model production uses for that text task on Anthropic
 *                (anthropic-model-policy.ts). EVAL_AGENT_PROVIDER=openai
 *                evaluates the OpenAI model instead.
 *   voice proxy → stays on the OpenAI default the script had: production voice
 *                is OpenAI Realtime, so a Claude stand-in would measure a
 *                different model. EVAL_VOICE_PROXY_PROVIDER=anthropic uses the
 *                deep Claude tier.
 * A script's own model variable (ED_EVAL_JUDGE_MODEL, ...) always wins.
 * With no Claude setting at all, a role falls back to the script's old OpenAI
 * default and says so once on stderr, so nothing silently changes provider.
 */

import OpenAI from 'openai';
import { getOpenAiSdkOptions } from '../../common/src/region-config';
import { anthropicChat } from './anthropic-text-client';
import { anthropicTierModel, resolveAnthropicCall, type AnthropicTier } from './anthropic-model-policy';
import { resolveLlmModel } from './model-roles';
import type { LlmFeature } from './llm-features';
import { OpenAIClient, type ChatOptions, type ChatResult } from './openai-client';

// Light helpers for evals that run production code, in their own module so
// those scripts can refuse a run (missing key) before loading a model client.
export { applyEvalTextProviderDefault, missingProductionKeys, productionModelFor } from './eval-provider-defaults';

type Env = Record<string, string | undefined>;
type Effort = NonNullable<ChatOptions['reasoningEffort']>;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function firstEnv(env: Env, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = envValue(env, name);
    if (value) return value;
  }
  return undefined;
}

const warned = new Set<string>();
function warnFallback(label: string, model: string): void {
  if (warned.has(label)) return;
  warned.add(label);
  process.stderr.write(`[eval-model-client] ${label}: no Claude model set (ANTHROPIC_MODEL); using ${model}.\n`);
}

function tierOrFallback(tier: AnthropicTier, label: string, fallback: string, env: Env): string {
  try {
    return anthropicTierModel(tier, env);
  } catch {
    warnFallback(label, fallback);
    return fallback;
  }
}

/** True when this model goes to Anthropic: a claude- id or one of the configured Claude tiers. */
export function isClaudeModel(model: string | undefined, env: Env = process.env): boolean {
  const id = model?.trim();
  if (!id) return false;
  if (/^claude-/i.test(id)) return true;
  return ['ANTHROPIC_MODEL', 'ANTHROPIC_MODEL_DEEP', 'ANTHROPIC_MODEL_FAST'].some((name) => envValue(env, name) === id);
}

/** Judge model: a site variable, EVAL_JUDGE_MODEL, then the deep Claude tier. */
export function evalJudgeModel(siteEnv: readonly string[], fallback: string, env: Env = process.env): string {
  return firstEnv(env, [...siteEnv, 'EVAL_JUDGE_MODEL']) ?? tierOrFallback('deep', `judge (${siteEnv[0] ?? 'eval'})`, fallback, env);
}

/** Patient simulator model: a site variable, EVAL_SIMULATOR_MODEL, then the fast Claude tier. */
export function evalSimulatorModel(siteEnv: readonly string[], fallback: string, env: Env = process.env): string {
  return (
    firstEnv(env, [...siteEnv, 'EVAL_SIMULATOR_MODEL']) ??
    tierOrFallback('fast', `simulator (${siteEnv[0] ?? 'eval'})`, fallback, env)
  );
}

/**
 * The agent under test on a text surface: the model production uses for
 * `feature` on Anthropic, unless EVAL_AGENT_PROVIDER=openai.
 */
export function evalTextAgentModel(
  feature: LlmFeature,
  siteEnv: readonly string[],
  fallback: string,
  env: Env = process.env
): string {
  const site = firstEnv(env, [...siteEnv, 'EVAL_AGENT_MODEL']);
  if (site) return site;
  if (envValue(env, 'EVAL_AGENT_PROVIDER')?.toLowerCase() === 'openai') return resolveLlmModel(feature, env).model;
  try {
    return resolveAnthropicCall(feature, undefined, env).model;
  } catch {
    warnFallback(`agent (${feature})`, fallback);
    return fallback;
  }
}

/** The effort production uses for `feature` on Anthropic (undefined = the model default). */
export function evalTextAgentEffort(feature: LlmFeature, env: Env = process.env): Effort | undefined {
  try {
    return resolveAnthropicCall(feature, undefined, env).effort;
  } catch {
    return undefined;
  }
}

/** Stand-in for realtime voice Heather: OpenAI unless EVAL_VOICE_PROXY_PROVIDER=anthropic. */
export function evalVoiceProxyModel(siteEnv: readonly string[], openAiDefault: string, env: Env = process.env): string {
  const site = firstEnv(env, siteEnv);
  if (site) return site;
  if (envValue(env, 'EVAL_VOICE_PROXY_PROVIDER')?.toLowerCase() === 'anthropic') {
    return tierOrFallback('deep', 'voice proxy', openAiDefault, env);
  }
  return openAiDefault;
}

/** Judge effort on Claude (EVAL_JUDGE_EFFORT, default medium). OpenAI judges keep their own. */
export function evalJudgeEffort(model: string, openAiEffort: Effort, env: Env = process.env): Effort {
  if (!isClaudeModel(model, env)) return openAiEffort;
  const value = envValue(env, 'EVAL_JUDGE_EFFORT')?.toLowerCase();
  return value === 'low' || value === 'medium' || value === 'high' ? value : 'medium';
}

/** Throws, naming what is missing, when a run's models need a key that is not set. */
export function assertEvalModelKeys(models: readonly string[], env: Env = process.env): void {
  const missing: string[] = [];
  if (models.some((m) => isClaudeModel(m, env)) && !envValue(env, 'ANTHROPIC_API_KEY')) missing.push('ANTHROPIC_API_KEY');
  if (models.some((m) => !isClaudeModel(m, env)) && !envValue(env, 'OPENAI_API_KEY')) missing.push('OPENAI_API_KEY');
  if (missing.length) {
    throw new Error(`${missing.join(' and ')} required for these eval models: ${[...new Set(models)].join(', ')}`);
  }
}

// ── Request shapes ───────────────────────────────────────────────────────

type ChatMessage = ChatOptions['messages'][number];

function effortFrom(value: unknown): Effort | undefined {
  if (value === 'none' || value === 'minimal') return 'low';
  return value === 'low' || value === 'medium' || value === 'high' ? value : undefined;
}

function partsToContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((part: any) => {
    if (part?.type === 'input_text' || part?.type === 'output_text') return { type: 'text', text: part.text };
    if (part?.type === 'input_image') return { type: 'image_url', image_url: { url: part.image_url } };
    return part;
  });
}

/** Responses API params → the Chat Completions shape the adapter takes. */
export function chatOptionsFromResponsesParams(params: Record<string, any>): Omit<ChatOptions, 'feature'> {
  const messages: ChatMessage[] = [];
  if (params.instructions) messages.push({ role: 'system', content: String(params.instructions) });
  const input = typeof params.input === 'string' ? [{ role: 'user', content: params.input }] : (params.input ?? []);
  for (const item of input as any[]) {
    if (item?.type === 'function_call') {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '{}' } }],
      });
    } else if (item?.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output),
      });
    } else if (item?.type === 'reasoning') {
      continue;
    } else if (item?.role) {
      messages.push({ role: item.role, content: partsToContent(item.content) });
    }
  }
  const format = params.text?.format;
  return {
    messages,
    maxTokens: params.max_output_tokens ?? 8000,
    reasoningEffort: effortFrom(params.reasoning?.effort),
    ...(Array.isArray(params.tools) && params.tools.length
      ? {
          tools: params.tools.map((t: any) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters ?? undefined, strict: t.strict },
          })),
        }
      : {}),
    ...(params.tool_choice === 'auto' || params.tool_choice === 'none' ? { toolChoice: params.tool_choice } : {}),
    ...(format?.type === 'json_schema'
      ? { response_format: { type: 'json_object' as const }, jsonSchema: { name: format.name ?? 'output', schema: format.schema } }
      : format?.type === 'json_object'
        ? { response_format: { type: 'json_object' as const } }
        : {}),
  };
}

/** Chat Completions params → ChatOptions. */
export function chatOptionsFromChatParams(params: Record<string, any>): Omit<ChatOptions, 'feature'> {
  const format = params.response_format;
  return {
    messages: params.messages ?? [],
    maxTokens: params.max_completion_tokens ?? params.max_tokens ?? 8000,
    reasoningEffort: effortFrom(params.reasoning_effort),
    ...(params.tools?.length ? { tools: params.tools } : {}),
    ...(params.tool_choice ? { toolChoice: params.tool_choice } : {}),
    ...(format?.type === 'json_schema'
      ? {
          response_format: { type: 'json_object' as const },
          jsonSchema: { name: format.json_schema?.name ?? 'output', schema: format.json_schema?.schema ?? {} },
        }
      : format?.type === 'json_object'
        ? { response_format: { type: 'json_object' as const } }
        : {}),
  };
}

/** ChatResult → the Responses API object the eval scripts read. */
export function responseFromChatResult(result: ChatResult, model: string): Record<string, unknown> {
  const output: unknown[] = [];
  if (result.message.content) {
    output.push({
      type: 'message',
      id: `msg_${result.diagnostics?.responseId ?? 'claude'}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: result.message.content, annotations: [] }],
    });
  }
  for (const call of result.toolCalls ?? []) {
    output.push({
      type: 'function_call',
      id: `fc_${call.id}`,
      call_id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
      status: 'completed',
    });
  }
  const incomplete = result.finishReason === 'length' || result.finishReason === 'content_filter';
  return {
    id: result.diagnostics?.responseId ?? 'claude-response',
    object: 'response',
    model,
    status: incomplete ? 'incomplete' : 'completed',
    incomplete_details: incomplete ? { reason: result.finishReason === 'length' ? 'max_output_tokens' : 'content_filter' } : null,
    output,
    output_text: result.message.content ?? '',
    usage: {
      input_tokens: result.usage?.promptTokens ?? 0,
      output_tokens: result.usage?.completionTokens ?? 0,
      total_tokens: result.usage?.totalTokens ?? 0,
    },
  };
}

/** ChatResult → the Chat Completions object the eval scripts read. */
export function completionFromChatResult(result: ChatResult, model: string): Record<string, unknown> {
  return {
    id: result.diagnostics?.responseId ?? 'claude-completion',
    object: 'chat.completion',
    model,
    choices: [
      {
        index: 0,
        finish_reason: result.finishReason,
        message: {
          role: 'assistant',
          content: result.message.content,
          refusal: result.diagnostics?.refusal ?? null,
          ...(result.toolCalls?.length ? { tool_calls: result.toolCalls } : {}),
        },
      },
    ],
    usage: {
      prompt_tokens: result.usage?.promptTokens ?? 0,
      completion_tokens: result.usage?.completionTokens ?? 0,
      total_tokens: result.usage?.totalTokens ?? 0,
    },
  };
}

// ── The client ───────────────────────────────────────────────────────────

/** The OpenAI SDK surface eval scripts call. */
export interface EvalModelClient {
  responses: { create(params: any): Promise<any> };
  chat: { completions: { create(params: any): Promise<any> } };
}

/**
 * Every Claude eval call caches its prompt: sims resend Heather's ~15k-token
 * prompt on every turn, and a cache read costs a tenth of fresh input. A prompt
 * used only once pays the 25% write premium on that call; the multi-turn runs
 * that dominate eval cost save most of their input bill.
 */
const EVAL_CACHE = { cacheSystem: true, cacheConversation: true } as const;

let requestCounter = 0;
function evalRequestId(): string {
  requestCounter += 1;
  return `eval-${Date.now()}-${requestCounter}`;
}

/**
 * The dispatching client. `openai` lets a test pass a fake; by default the
 * OpenAI SDK client is built only when a non-Claude model is first used, so an
 * all-Claude run needs no OPENAI_API_KEY.
 */
export function createEvalModelClient(options: { openai?: Pick<OpenAI, 'responses' | 'chat'>; env?: Env } = {}): EvalModelClient {
  const env = options.env ?? process.env;
  let openai = options.openai;
  const openaiClient = (): Pick<OpenAI, 'responses' | 'chat'> => {
    if (openai) return openai;
    const apiKey = envValue(env, 'OPENAI_API_KEY');
    if (!apiKey) throw new Error('OPENAI_API_KEY is required for a non-Claude eval model');
    openai = new OpenAI(getOpenAiSdkOptions(apiKey));
    return openai;
  };
  const viaClaude = (model: string, chatOptions: Omit<ChatOptions, 'feature'>) =>
    anthropicChat({ feature: 'eval_script', ...chatOptions }, { model, requestId: evalRequestId(), ...EVAL_CACHE });

  return {
    responses: {
      async create(params: any) {
        if (!isClaudeModel(params?.model, env)) return openaiClient().responses.create(params);
        return responseFromChatResult(await viaClaude(params.model, chatOptionsFromResponsesParams(params)), params.model);
      },
    },
    chat: {
      completions: {
        async create(params: any) {
          if (!isClaudeModel(params?.model, env)) return openaiClient().chat.completions.create(params);
          return completionFromChatResult(await viaClaude(params.model, chatOptionsFromChatParams(params)), params.model);
        },
      },
    },
  };
}

/**
 * For scripts that build ChatOptions (OpenAIClient style): a Claude model goes
 * to Anthropic, anything else through OpenAIClient as before. Unlike
 * OpenAIClient.chat(), the model, not TEXT_LLM_PROVIDER, picks the provider.
 */
export async function evalChat(model: string, chatOptions: ChatOptions, env: Env = process.env): Promise<ChatResult> {
  if (isClaudeModel(model, env)) {
    return anthropicChat(chatOptions, { model, requestId: evalRequestId(), ...EVAL_CACHE });
  }
  const apiKey = envValue(env, 'OPENAI_API_KEY');
  if (!apiKey) throw new Error('OPENAI_API_KEY is required for a non-Claude eval model');
  return new OpenAIClient(apiKey, model).chatOpenAI(chatOptions);
}
