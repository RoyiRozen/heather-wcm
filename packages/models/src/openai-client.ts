import OpenAI from 'openai';
import { createLogger } from '../../common/src/logger';
import { getOpenAiBackofficeApiKey, getOpenAiSdkOptions } from '../../common/src/region-config';
import { HFPromptBuilder } from './prompt-builder';
import { usesBackofficeKey, type LlmFeature } from './llm-features';
import { recordLlmUsage, usageFromChatCompletion, type LlmUsageContext } from './llm-usage';
import { notifyProviderFailure } from './provider-failure';
import { resolveLlmModel } from './model-roles';
import { resolveTextLlmProvider } from './text-llm-provider';
import { resolveAnthropicCall } from './anthropic-model-policy';
import { anthropicChat } from './anthropic-text-client';

const logger = createLogger('openai-client');

export interface PatientContext {
  name?: string;
  firstName?: string;
  lastName?: string;
  age?: number;
  condition?: string;
  medications?: string[];
  history?: string;
  rawDocument?: string;
  baselineWeight?: number;
  dischargeDate?: string;
  patientMemoryContext?: string;
  structuredProfile?: Record<string, unknown>;
}

export interface ChatOptions {
  /**
   * Which product feature is calling (llm-features.ts). Required so every call
   * site is named in `llm_usage_events` and bills to the right API key.
   */
  feature: LlmFeature;
  /** Ids only, for joining usage to a call. Never text. */
  usageContext?: LlmUsageContext;
  messages: Array<{
    role: 'system' | 'user' | 'assistant' | 'tool' | 'developer' | 'function';
    content?: any;
    name?: string; // name is required for function/tool messages in some contexts
    tool_calls?: any[];
    tool_call_id?: string;
  }>;
  temperature?: number;
  maxTokens?: number;
  tools?: any[];
  toolChoice?: 'auto' | 'none' | { type: 'function'; function: { name: string } };
  response_format?: { type: 'json_object' | 'text' };
  /**
   * Anthropic only: constrain the reply to this JSON schema (structured output,
   * output_config.format). Every object in it needs additionalProperties: false.
   * The OpenAI path ignores it and keeps `response_format` exactly as before.
   */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
}

/**
 * The reasoning_effort a Chat Completions request actually sends (null = the
 * field is left out).
 *
 * Chat Completions refuses function tools on GPT-5 models unless the effort
 * is 'none'. Probed live 2026-10-14: gpt-5.6-sol and gpt-5.6-terra return 400
 * with no effort or with 'low'; gpt-5.5 returns 400 with 'low'. Heather's text
 * replies sent tools with no effort, so every reply 400'd and the patient got
 * no answer. A turn that carries tools therefore always sends 'none'. A turn
 * without tools (including the reply after a tool result) keeps the caller's
 * effort, and no effort still means the API default.
 */
export function chatCompletionsReasoningEffort(
  model: string,
  requested: ChatOptions['reasoningEffort'] | undefined,
  hasTools: boolean
): NonNullable<ChatOptions['reasoningEffort']> | null {
  if (!model.includes('gpt-5')) return null;
  if (hasTools) return 'none';
  return requested ?? null;
}

export interface ChatResult {
  message: {
    role: 'assistant';
    content: string | null;
  };
  finishReason: string;
  /** The model that answered (an OpenAI or a Claude model id). */
  model?: string;
  toolCalls?: any[];
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  diagnostics?: {
    requestId: string;
    responseId?: string;
    providerRequestId?: string | null;
    refusal?: string | null;
  };
}

export class OpenAIClient {
  private client: OpenAI;
  private backofficeClient: OpenAI | null | undefined;
  private readonly apiKey: string;
  public model: string;

  constructor(apiKey: string, model?: string) {
    const sdkOptions = getOpenAiSdkOptions(apiKey);
    this.client = new OpenAI(sdkOptions);
    this.apiKey = apiKey;
    this.model = model || process.env.OPENAI_MODEL || 'gpt-5.6-sol';

    logger.info('OpenAI Client initialized', {
      model: this.model,
      baseURL: sdkOptions.baseURL,
      source: process.env.OPENAI_MODEL ? 'env' : model ? 'constructor' : 'default',
    });
  }

  /**
   * Back-office features bill to OPENAI_API_KEY_BACKOFFICE when it is set
   * (LLM cost plan 0.2). Only when this client was built with the primary
   * key: an explicitly passed key is never swapped.
   */
  private clientFor(feature: LlmFeature): { client: OpenAI; backoffice: boolean } {
    if (!usesBackofficeKey(feature) || this.apiKey !== process.env.OPENAI_API_KEY) {
      return { client: this.client, backoffice: false };
    }
    if (this.backofficeClient === undefined) {
      const backofficeKey = getOpenAiBackofficeApiKey();
      this.backofficeClient = backofficeKey
        ? new OpenAI(getOpenAiSdkOptions(this.apiKey, 'backoffice'))
        : null;
    }
    return this.backofficeClient
      ? { client: this.backofficeClient, backoffice: true }
      : { client: this.client, backoffice: false };
  }

  /**
   * Send a text request. The provider comes from config per feature
   * (text-llm-provider.ts): Anthropic's Messages API, or OpenAI Chat
   * Completions as before. Callers get the same ChatResult either way.
   */
  async chat(options: ChatOptions): Promise<ChatResult> {
    if (resolveTextLlmProvider(options.feature) === 'anthropic') {
      // Tier, effort and caching come from the task's policy, not the OpenAI
      // effort the caller computed (anthropic-model-policy.ts).
      const call = resolveAnthropicCall(options.feature, this.model);
      return anthropicChat(
        { ...options, reasoningEffort: call.effort },
        {
          model: call.model,
          requestId: `chat-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
          cacheSystem: call.cacheSystem,
        }
      );
    }
    return this.chatOpenAI(options);
  }

  /**
   * OpenAI Chat Completions directly, skipping the provider switch. Only for
   * eval scripts whose model choice already picked OpenAI (eval-model-client.ts);
   * product code calls chat().
   */
  async chatOpenAI(options: ChatOptions): Promise<ChatResult> {
    const {
      feature,
      usageContext,
      messages,
      temperature = 0.7,
      maxTokens = 2000,
      tools,
      toolChoice,
      response_format,
      reasoningEffort,
    } = options;

    // Generate a request ID for correlation in logs
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;

    logger.info('OpenAI chat request starting', {
      requestId,
      model: this.model,
      messageCount: messages.length,
      maxTokens,
      temperature,
    });

    const startTime = Date.now();
    const { client, backoffice } = this.clientFor(feature);
    const hasTools = Array.isArray(tools) && tools.length > 0;
    const sentReasoningEffort = chatCompletionsReasoningEffort(this.model, reasoningEffort, hasTools);
    if (reasoningEffort && reasoningEffort !== 'none' && sentReasoningEffort === 'none') {
      logger.warn('Tool turn sent with reasoning effort none; the requested effort is not allowed with tools', {
        requestId,
        feature,
        model: this.model,
        requestedEffort: reasoningEffort,
      });
    }

    try {
      // GPT-5 and later (gpt-5.x, gpt-6.x) only support temperature 1 (default).
      const shouldIncludeTemperature = !/gpt-(?:[5-9]|\d{2,})(?:\b|[.-])/.test(this.model);

      const response = await client.chat.completions.create({
        model: this.model,
        messages: messages as any,
        ...(shouldIncludeTemperature && { temperature }),
        max_completion_tokens: maxTokens,
        tools: tools as any,
        tool_choice: toolChoice as any,
        response_format,
        ...(sentReasoningEffort && {
          // GPT-5.6 supports `none`; the pinned SDK's union has not caught up yet.
          reasoning_effort: sentReasoningEffort as any,
        }),
      });

      const durationMs = Date.now() - startTime;
      const choice = response.choices[0];
      const message = choice.message;

      const result: ChatResult = {
        message: {
          role: 'assistant',
          content: message.content,
        },
        finishReason: choice.finish_reason,
        model: this.model,
        usage: response.usage
          ? {
              promptTokens: response.usage.prompt_tokens,
              completionTokens: response.usage.completion_tokens,
              totalTokens: response.usage.total_tokens,
            }
          : undefined,
        diagnostics: {
          requestId,
          responseId: response.id,
          providerRequestId: response._request_id,
          refusal: message.refusal ?? null,
        },
      };

      if (message.tool_calls) {
        result.toolCalls = message.tool_calls.map((tc) => ({
          id: tc.id,
          type: tc.type,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments,
          },
        }));
        logger.info('Tool calls detected', { requestId, count: result.toolCalls.length });
      }

      const tokenUsage = usageFromChatCompletion(response.usage);
      logger.info('OpenAI chat request completed', {
        requestId,
        feature,
        model: this.model,
        durationMs,
        finishReason: result.finishReason,
        totalTokens: result.usage?.totalTokens,
        cachedTokens: tokenUsage?.cachedInputTokens,
        reasoningTokens: tokenUsage?.reasoningTokens,
      });
      recordLlmUsage({
        feature,
        model: this.model,
        reasoningEffort: sentReasoningEffort,
        usage: tokenUsage,
        finishReason: choice.finish_reason,
        emptyOutput: !message.content && !message.tool_calls?.length,
        latencyMs: durationMs,
        backofficeKey: backoffice,
        ...usageContext,
      });

      if (!message.content) {
        logger.warn('OpenAI chat completion returned no text content', {
          requestId,
          responseId: response.id,
          providerRequestId: response._request_id,
          model: this.model,
          finishReason: choice.finish_reason,
          refusal: message.refusal,
          toolCallCount: message.tool_calls?.length || 0,
          totalTokens: result.usage?.totalTokens,
        });
      }

      return result;
    } catch (error) {
      const durationMs = Date.now() - startTime;
      logger.error('OpenAI chat request failed', error, {
        requestId,
        feature,
        model: this.model,
        durationMs,
      });
      recordLlmUsage({
        feature,
        model: this.model,
        reasoningEffort: sentReasoningEffort,
        status: 'error',
        latencyMs: durationMs,
        backofficeKey: backoffice,
        ...usageContext,
      });
      // Out of credits: tell the ops watchdog (Nov 17, 2026). Never throws.
      notifyProviderFailure(error, { feature, model: this.model });
      throw error;
    }
  }

  /**
   * Generate system prompt for HF Care Companion
   */
  static getSystemPrompt(language: 'en' | 'es' = 'en'): string {
    return HFPromptBuilder.build({
      language,
      channel: 'web',
      includeTools: true,
    });
  }

  /**
   * Build enhanced system prompt with patient context
   */
  static buildPatientContextPrompt(
    basePrompt: string,
    caseContext: {
      name?: string;
      firstName?: string;
      lastName?: string;
      age?: number;
      condition?: string;
      medications?: string[];
      history?: string;
      rawDocument?: string;
      baselineWeight?: number;
      dischargeDate?: string;
      patientMemoryContext?: string;
      structuredProfile?: Record<string, unknown>;
    }
  ): string {
    const language: 'en' | 'es' =
      /\bIDIOMA DE SALIDA: ESPAÑOL\b|Eres Heather|Compañera de Cuidado/i.test(basePrompt)
        ? 'es'
        : 'en';

    return `${basePrompt}

${HFPromptBuilder.buildPatientContextPromptSection(
      {
        firstName: caseContext.firstName || caseContext.name,
        lastName: caseContext.lastName,
        age: caseContext.age,
        condition: caseContext.condition,
        medications: caseContext.medications,
        history: caseContext.history || caseContext.rawDocument,
        rawDocument: caseContext.rawDocument,
        baselineWeight: caseContext.baselineWeight,
        dischargeDate: caseContext.dischargeDate,
        patientMemoryContext: caseContext.patientMemoryContext,
        structuredProfile: caseContext.structuredProfile,
      },
      language
    )}`;
  }
}

/**
 * Create an OpenAI client from environment variables. The model comes from
 * the feature's policy (model-roles.ts). The default, Heather's SMS reply, is
 * the patient_text role: OPENAI_MODEL, else gpt-5.6-sol, exactly as before.
 * Back-office callers pass their own feature so they no longer follow
 * OPENAI_MODEL (LLM cost plan 2.1).
 */
export function createOpenAIClient(feature: LlmFeature = 'sms_reply'): OpenAIClient {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error('Missing required environment variable: OPENAI_API_KEY');
  }

  return new OpenAIClient(apiKey, resolveLlmModel(feature).model);
}
