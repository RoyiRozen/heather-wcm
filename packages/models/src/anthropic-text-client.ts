/**
 * Text tasks on the Anthropic Messages API (official SDK, no OpenAI shim).
 *
 * OpenAIClient.chat() hands a call here when text-llm-provider.ts picks
 * Anthropic for its feature. The request arrives in the Chat Completions shape
 * every call site already builds, and the reply goes back as the same
 * ChatResult, tool calls included, so no call site changes how it reads it.
 *
 * How each piece is carried over:
 * - system / developer messages, wherever they sit in the thread, are joined in
 *   order into the top-level `system` field.
 * - tools become { name, description, input_schema }; tool calls become
 *   tool_use blocks; tool messages become tool_result blocks in one user turn.
 * - images must be data: URLs and go in as base64 image blocks; PDFs (`file`
 *   parts) as base64 document blocks. A remote URL is refused: nothing is ever
 *   fetched or written to disk here.
 * - JSON: with `jsonSchema` the reply is constrained by structured output
 *   (output_config.format). With only response_format json_object (no schema,
 *   which is every caller today) the system prompt asks for one JSON object,
 *   the reply is parsed and checked, and a reply that is not one object gets
 *   one corrective retry. The caller's own validator still runs after.
 * - max_tokens is always sent: the caller's budget plus THINKING_HEADROOM_TOKENS,
 *   because current Claude models always think and thinking counts against it.
 * - no temperature: current Claude models reject sampling parameters (and
 *   gpt-5.6-sol ignored them, so nothing changes).
 * - reasoningEffort none|low|medium|high becomes output_config.effort
 *   (none → low, the lowest level). Unset means the model's default.
 * - thinking blocks are not replayed between a tool call and its follow-up;
 *   Chat Completions does not carry reasoning across turns either.
 *
 * Refusals: a safety-classifier decline (stop_reason refusal) would leave a
 * patient with no reply, so every call opts into Anthropic's server-side
 * fallback (`fallbacks: "default"`, beta server-side-fallback-2026-07-01): the
 * API re-runs a declined request on the model Anthropic recommends for that
 * refusal category, inside the same call. ANTHROPIC_REFUSAL_FALLBACK=off
 * turns it off. The answering model is what ChatResult.model and usage record.
 *
 * Privacy: logs and usage rows carry ids, counts and codes only. The SDK's own
 * logging and OpenTelemetry spans are switched off in code, so ANTHROPIC_LOG
 * or a registered tracer can never write a prompt or a reply.
 */

import Anthropic, { APIError, APIConnectionError, APIConnectionTimeoutError } from '@anthropic-ai/sdk';
import { createLogger } from '../../common/src/logger';
import type { ChatOptions, ChatResult } from './openai-client';
import { recordLlmUsage, usageFromAnthropic } from './llm-usage';
import { notifyProviderFailure } from './provider-failure';

const logger = createLogger('anthropic-text-client');

/** Added to every max_tokens: room for the thinking current Claude models always do. */
export const THINKING_HEADROOM_TOKENS = 4000;

/** Appended to the system prompt when a caller asks for JSON without a schema. */
export const JSON_ONLY_INSTRUCTION =
  'Reply with exactly one JSON object and nothing else: no words before or after it and no Markdown code fences.';

/** Sent once when a JSON reply did not parse as one object. */
export const JSON_RETRY_INSTRUCTION =
  'Your last reply was not a single valid JSON object. Reply again with only the JSON object.';

/** First turn the API needs when a thread starts with Heather's own message. */
export const LEADING_ASSISTANT_PLACEHOLDER = '(The conversation below begins with a message you sent.)';

/** Added when a thread ends on an assistant turn: current models refuse assistant prefill. */
export const TRAILING_ASSISTANT_PLACEHOLDER = '(Continue.)';

const STUB_TOOL_DESCRIPTION = 'Used earlier in this conversation. Not available on this turn.';

const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

// ── SDK client ───────────────────────────────────────────────────────────

type Env = Record<string, string | undefined>;

/** The part of the SDK client this file uses (tests pass a fake; one without `beta` gets no fallback). */
export interface AnthropicMessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
  };
  beta?: {
    messages: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's beta params type; built from `params` below
      create(params: any): Promise<unknown>;
    };
  };
}

export const REFUSAL_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Server-side refusal fallback is on unless ANTHROPIC_REFUSAL_FALLBACK=off. */
export function refusalFallbackEnabled(env: Env = process.env): boolean {
  return env.ANTHROPIC_REFUSAL_FALLBACK?.trim().toLowerCase() !== 'off';
}

async function createMessage(
  client: AnthropicMessagesClient,
  params: Anthropic.MessageCreateParamsNonStreaming
): Promise<Anthropic.Message> {
  if (client.beta && refusalFallbackEnabled()) {
    return (await client.beta.messages.create({
      ...params,
      betas: [REFUSAL_FALLBACK_BETA],
      fallbacks: 'default',
    })) as Anthropic.Message;
  }
  return client.messages.create(params);
}

export function anthropicClientOptions(env: Env = process.env): ConstructorParameters<typeof Anthropic>[0] {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY is required when a text task runs on Anthropic (TEXT_LLM_PROVIDER).');
  }
  const baseURL = env.ANTHROPIC_BASE_URL?.trim();
  return {
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    maxRetries: 2,
    // Never log or trace request bodies, whatever ANTHROPIC_LOG or a tracer says.
    logLevel: 'off',
    openTelemetry: { traces: false, propagation: false },
  };
}

let sdkClient: AnthropicMessagesClient | null = null;

function getAnthropicMessagesClient(): AnthropicMessagesClient {
  if (!sdkClient) sdkClient = new Anthropic(anthropicClientOptions());
  return sdkClient;
}

/** Tests only: swap the SDK client (null = build a real one on next use). */
export function setAnthropicMessagesClientForTests(client: AnthropicMessagesClient | null): void {
  sdkClient = client;
}

// ── Request translation (pure) ───────────────────────────────────────────

type ChatMessage = ChatOptions['messages'][number];
type Block = Anthropic.ContentBlockParam;
type JsonMode = 'none' | 'object' | 'schema';

export interface AnthropicRequest {
  params: Anthropic.MessageCreateParamsNonStreaming;
  json: JsonMode;
}

/** Plain text of a Chat Completions content value (string or text parts). */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as any).text === 'string' ? (part as any).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function parseDataUrl(url: unknown): { mediaType: string; data: string } {
  if (typeof url !== 'string' || !url.startsWith('data:')) {
    // Never fetch: photos and papers stay in memory, so only inline data is accepted.
    throw new Error('anthropic-text-client: only inline data: URLs are accepted for images and files');
  }
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!match) throw new Error('anthropic-text-client: a data: URL must be base64');
  return { mediaType: match[1].toLowerCase(), data: match[2].replace(/\s+/g, '') };
}

function partToBlock(part: unknown): Block | null {
  if (typeof part === 'string') return part.trim() ? { type: 'text', text: part } : null;
  if (!part || typeof part !== 'object') return null;
  const p = part as Record<string, any>;
  switch (p.type) {
    case 'text':
      return typeof p.text === 'string' && p.text.trim() ? { type: 'text', text: p.text } : null;
    case 'image_url': {
      const { mediaType, data } = parseDataUrl(p.image_url?.url);
      if (!IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new Error(`anthropic-text-client: image type ${mediaType} is not accepted (jpeg, png, gif, webp)`);
      }
      return {
        type: 'image',
        source: { type: 'base64', media_type: mediaType as Anthropic.Base64ImageSource['media_type'], data },
      };
    }
    case 'file': {
      const { mediaType, data } = parseDataUrl(p.file?.file_data);
      if (mediaType !== 'application/pdf') {
        throw new Error(`anthropic-text-client: file type ${mediaType} is not accepted (pdf)`);
      }
      return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    }
    default:
      throw new Error(`anthropic-text-client: content part type ${String(p.type)} is not supported`);
  }
}

function userBlocks(content: unknown): Block[] {
  if (Array.isArray(content)) return content.map(partToBlock).filter((b): b is Block => b !== null);
  const text = contentText(content);
  return text.trim() ? [{ type: 'text', text }] : [];
}

function parseToolArguments(raw: unknown): unknown {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function assistantBlocks(message: ChatMessage): Block[] {
  const blocks: Block[] = [];
  const text = contentText(message.content);
  if (text.trim()) blocks.push({ type: 'text', text });
  for (const call of message.tool_calls ?? []) {
    const fn = call?.function ?? {};
    if (!call?.id || !fn.name) continue;
    blocks.push({ type: 'tool_use', id: String(call.id), name: String(fn.name), input: parseToolArguments(fn.arguments) });
  }
  return blocks;
}

function toolResultBlock(message: ChatMessage): Block {
  const text = contentText(message.content);
  return {
    type: 'tool_result',
    tool_use_id: String(message.tool_call_id ?? ''),
    ...(text ? { content: text } : {}),
  };
}

/** Consecutive turns of one role become one turn; tool results stay first in a user turn. */
function pushTurn(turns: Anthropic.MessageParam[], role: 'user' | 'assistant', blocks: Block[]): void {
  if (blocks.length === 0) return;
  const last = turns[turns.length - 1];
  if (last && last.role === role) {
    (last.content as Block[]).push(...blocks);
  } else {
    turns.push({ role, content: [...blocks] });
  }
}

function mapTools(tools: ChatOptions['tools']): Anthropic.Tool[] {
  return (tools ?? [])
    .map((tool: any) => {
      const fn = tool?.function ?? tool;
      if (!fn?.name) return null;
      const parameters = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : {};
      const mapped: Anthropic.Tool = {
        name: String(fn.name),
        ...(fn.description ? { description: String(fn.description) } : {}),
        input_schema: { type: 'object', ...parameters },
      };
      if (fn.strict === true) mapped.strict = true;
      return mapped;
    })
    .filter((t): t is Anthropic.Tool => t !== null);
}

function mapToolChoice(toolChoice: ChatOptions['toolChoice']): Anthropic.ToolChoice | undefined {
  if (!toolChoice) return undefined;
  if (toolChoice === 'auto') return { type: 'auto' };
  if (toolChoice === 'none') return { type: 'none' };
  if (typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name) {
    return { type: 'tool', name: toolChoice.function.name };
  }
  return undefined;
}

export function mapReasoningEffort(effort: ChatOptions['reasoningEffort']): Anthropic.OutputConfig['effort'] | undefined {
  if (!effort) return undefined;
  return effort === 'none' ? 'low' : effort;
}

/** Keywords structured output does not take; dropped before sending (the caller's validator still runs). */
const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

/** A copy of a JSON schema without the keywords structured output refuses. */
export function structuredOutputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(structuredOutputSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_SCHEMA_KEYWORDS.has(key) && typeof value !== 'object') continue;
    // `properties` maps names to schemas: recurse into the values, keep every name.
    out[key] = structuredOutputSchema(value);
  }
  return out;
}

/**
 * Prompt caching. `cacheSystem` puts a breakpoint on the system prompt (one
 * long prompt resent many times). `cacheConversation` adds two more: one on
 * the last tool (the tool list is the same across conversations even when the
 * system prompt carries a different patient) and the whole request up to its
 * last block (top-level cache_control), so the next turn reads everything
 * before it from the cache. For multi-turn evals and sims, where Heather's
 * prompt and tools are resent every turn. Three breakpoints at most (limit 4).
 */
export interface CacheOptions {
  cacheSystem?: boolean;
  cacheConversation?: boolean;
}

export function buildAnthropicRequest(
  options: ChatOptions,
  model: string,
  extras: CacheOptions = {}
): AnthropicRequest {
  const json: JsonMode = options.jsonSchema ? 'schema' : options.response_format?.type === 'json_object' ? 'object' : 'none';

  const systemParts: string[] = [];
  const turns: Anthropic.MessageParam[] = [];
  for (const message of options.messages) {
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = contentText(message.content).trim();
        if (text) systemParts.push(text);
        break;
      }
      case 'user':
        pushTurn(turns, 'user', userBlocks(message.content));
        break;
      case 'assistant':
        pushTurn(turns, 'assistant', assistantBlocks(message));
        break;
      case 'tool':
        pushTurn(turns, 'user', [toolResultBlock(message)]);
        break;
      default:
        throw new Error(`anthropic-text-client: message role ${String(message.role)} is not supported`);
    }
  }
  if (json === 'object') systemParts.push(JSON_ONLY_INSTRUCTION);

  if (turns.length === 0 || turns[0].role !== 'user') {
    turns.unshift({ role: 'user', content: [{ type: 'text', text: LEADING_ASSISTANT_PLACEHOLDER }] });
  }
  if (turns[turns.length - 1].role === 'assistant') {
    turns.push({ role: 'user', content: [{ type: 'text', text: TRAILING_ASSISTANT_PLACEHOLDER }] });
  }

  let tools = mapTools(options.tools);
  let toolChoice = tools.length > 0 ? mapToolChoice(options.toolChoice) : undefined;
  if (tools.length === 0) {
    // A follow-up with no tools still carries the earlier tool_use blocks, and
    // the API needs those names declared. Declare them, unusable on this turn.
    const usedNames = new Set<string>();
    for (const turn of turns) {
      for (const block of turn.content as Block[]) {
        if (block.type === 'tool_use') usedNames.add(block.name);
      }
    }
    if (usedNames.size > 0) {
      tools = [...usedNames].map((name) => ({
        name,
        description: STUB_TOOL_DESCRIPTION,
        input_schema: { type: 'object', properties: {} },
      }));
      toolChoice = { type: 'none' };
    }
  }

  const effort = mapReasoningEffort(options.reasoningEffort);
  const outputConfig: Anthropic.OutputConfig = {
    ...(effort ? { effort } : {}),
    ...(options.jsonSchema
      ? { format: { type: 'json_schema', schema: structuredOutputSchema(options.jsonSchema.schema) as Record<string, unknown> } }
      : {}),
  };

  if (extras.cacheConversation && tools.length > 0) {
    tools = [...tools.slice(0, -1), { ...tools[tools.length - 1], cache_control: { type: 'ephemeral' } }];
  }

  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: Math.max(1, Math.floor(options.maxTokens ?? 2000)) + THINKING_HEADROOM_TOKENS,
    messages: turns,
    ...(systemParts.length > 0
      ? {
          system: extras.cacheSystem || extras.cacheConversation
            ? [{ type: 'text' as const, text: systemParts.join('\n\n'), cache_control: { type: 'ephemeral' as const } }]
            : systemParts.join('\n\n'),
        }
      : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
    ...(extras.cacheConversation ? { cache_control: { type: 'ephemeral' as const } } : {}),
  };
  return { params, json };
}

// ── Reply translation (pure) ─────────────────────────────────────────────

/**
 * The reply as one JSON object's text, or null. Accepts the bare object, one
 * fenced block, or the outermost {...} span; anything that does not parse to a
 * plain object (array, null, number) is rejected, as json_object mode would.
 */
export function extractJsonObjectText(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    // Valid JSON as a whole: it is the answer, object or not.
    const whole = JSON.parse(trimmed);
    return whole && typeof whole === 'object' && !Array.isArray(whole) ? trimmed : null;
  } catch {
    // not bare JSON: look for a fenced block or a {...} span
  }
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return candidate;
    } catch {
      // try the next shape
    }
  }
  return null;
}

/** Anthropic stop_reason → the Chat Completions finish_reason callers check. */
export function finishReasonFromStopReason(stopReason: Anthropic.StopReason | null | undefined): string {
  switch (stopReason) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** True when the API answered on a fallback model after a refusal. */
export function usedRefusalFallback(message: Anthropic.Message): boolean {
  const blocks = message.content as Array<{ type: string }>;
  const iterations = (message.usage as { iterations?: Array<{ type?: string }> | null } | undefined)?.iterations;
  return blocks.some((b) => b.type === 'fallback') || Boolean(iterations?.some((i) => i.type === 'fallback_message'));
}

export function toChatResult(message: Anthropic.Message, requestId: string, requestedModel: string): ChatResult {
  // After a refusal fallback the answer comes from another model: record that one.
  const model = typeof message.model === 'string' && message.model ? message.model : requestedModel;
  const text = message.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const toolUses = message.content.filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use');
  const usage = usageFromAnthropic(message.usage);
  const result: ChatResult = {
    message: { role: 'assistant', content: text || null },
    finishReason: finishReasonFromStopReason(message.stop_reason),
    model,
    usage: usage
      ? {
          promptTokens: usage.inputTokens,
          completionTokens: usage.outputTokens,
          totalTokens: usage.inputTokens + usage.outputTokens,
        }
      : undefined,
    diagnostics: {
      requestId,
      responseId: message.id,
      providerRequestId: (message as { _request_id?: string | null })._request_id ?? null,
      // A category code only: the explanation is free text and stays out of logs.
      refusal:
        message.stop_reason === 'refusal' ? `refusal${message.stop_details?.category ? `:${message.stop_details.category}` : ''}` : null,
    },
  };
  if (toolUses.length > 0) {
    result.toolCalls = toolUses.map((block) => ({
      id: block.id,
      type: 'function',
      function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
    }));
  }
  return result;
}

// ── The call ─────────────────────────────────────────────────────────────

/** Error fields that are safe to log: no message text (it can echo request content). */
export function safeErrorFields(error: unknown): Record<string, unknown> {
  // Subclasses first: both connection errors extend APIError.
  if (error instanceof APIConnectionTimeoutError) return { errorName: 'APIConnectionTimeoutError' };
  if (error instanceof APIConnectionError) return { errorName: 'APIConnectionError' };
  if (error instanceof APIError) {
    return {
      errorName: error.constructor?.name || 'APIError',
      status: error.status ?? null,
      errorType: error.type ?? null,
      providerRequestId: error.requestID ?? null,
    };
  }
  return { errorName: error instanceof Error ? error.name : 'unknown' };
}

export async function anthropicChat(
  options: ChatOptions,
  context: { model: string; requestId: string } & CacheOptions
): Promise<ChatResult> {
  const { feature, usageContext } = options;
  const { model, requestId } = context;
  const { params, json } = buildAnthropicRequest(options, model, {
    cacheSystem: context.cacheSystem,
    cacheConversation: context.cacheConversation,
  });
  const effort = params.output_config?.effort ?? null;
  const client = getAnthropicMessagesClient();

  logger.info('Anthropic chat request starting', {
    requestId,
    feature,
    model,
    messageCount: params.messages.length,
    maxTokens: params.max_tokens,
    toolCount: params.tools?.length ?? 0,
    json,
  });

  const send = async (request: Anthropic.MessageCreateParamsNonStreaming, attempt: number): Promise<ChatResult> => {
    const startedAt = Date.now();
    try {
      const message = await createMessage(client, request);
      const result = toChatResult(message, requestId, model);
      const answeredBy = result.model ?? model;
      const fallbackUsed = usedRefusalFallback(message);
      const durationMs = Date.now() - startedAt;
      const tokenUsage = usageFromAnthropic(message.usage);
      logger.info('Anthropic chat request completed', {
        requestId,
        feature,
        model,
        attempt,
        durationMs,
        finishReason: result.finishReason,
        totalTokens: result.usage?.totalTokens,
        cachedTokens: tokenUsage?.cachedInputTokens,
        thinkingTokens: tokenUsage?.reasoningTokens,
        toolCallCount: result.toolCalls?.length ?? 0,
        providerRequestId: result.diagnostics?.providerRequestId,
        ...(answeredBy !== model ? { answeredBy } : {}),
        ...(fallbackUsed ? { refusalFallbackUsed: true } : {}),
      });
      recordLlmUsage({
        feature,
        model: answeredBy,
        reasoningEffort: effort,
        usage: tokenUsage,
        finishReason: result.finishReason,
        emptyOutput: !result.message.content && !result.toolCalls?.length,
        latencyMs: durationMs,
        backofficeKey: false,
        ...usageContext,
      });
      return result;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      logger.error('Anthropic chat request failed', undefined, {
        requestId,
        feature,
        model,
        attempt,
        durationMs,
        ...safeErrorFields(error),
      });
      recordLlmUsage({
        feature,
        model,
        reasoningEffort: effort,
        status: 'error',
        latencyMs: durationMs,
        backofficeKey: false,
        ...usageContext,
      });
      notifyProviderFailure(error, { feature, model });
      throw error;
    }
  };

  const first = await send(params, 1);
  if (json === 'none' || first.toolCalls?.length) return first;

  const jsonText = extractJsonObjectText(first.message.content);
  if (jsonText !== null) return { ...first, message: { ...first.message, content: jsonText } };
  // A cut-off or refused reply is not retried: callers already handle 'length'.
  if (first.finishReason === 'length' || first.finishReason === 'content_filter') return first;

  logger.warn('Anthropic reply was not one JSON object; retrying once', { requestId, feature, model, json });
  const badText = first.message.content?.trim();
  const retryParams: Anthropic.MessageCreateParamsNonStreaming = badText
    ? {
        ...params,
        messages: [
          ...params.messages,
          { role: 'assistant', content: [{ type: 'text', text: badText }] },
          { role: 'user', content: [{ type: 'text', text: JSON_RETRY_INSTRUCTION }] },
        ],
      }
    : params;
  const second = await send(retryParams, 2);
  const retriedJson = extractJsonObjectText(second.message.content);
  if (retriedJson !== null) return { ...second, message: { ...second.message, content: retriedJson } };
  logger.warn('Anthropic reply was still not one JSON object; returning it for the caller to reject', {
    requestId,
    feature,
    model,
    json,
  });
  return second;
}
