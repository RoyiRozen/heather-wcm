import {
  OpenAIRealtimeWebSocket,
  type RealtimeSessionConfig,
  type TransportToolCallEvent,
} from '@openai/agents/realtime';
import type { JsonObjectSchema } from '@openai/agents-core/types';
import { createLogger } from '../../common/src/logger';
import type { EventEmitter } from 'events';
import type { RealtimeClientConfig, RealtimeOutputModality } from './realtime-client';
import type {
  RealtimeReasoningEffort,
  RealtimePreamblesConfig,
  RealtimeVoiceStyle,
} from '../../common/src/realtime-types';
import { voiceSupportsStyle } from '../../common/src/realtime-types';

const logger = createLogger('realtime-agents-client');

export const USE_OPENAI_AGENTS_REALTIME = (() => {
  const configured = process.env.OPENAI_USE_AGENTS_REALTIME?.trim()?.toLowerCase();
  return configured === '1' || configured === 'true' || configured === 'yes';
})();

type LegacyRealtimeEmitter = EventEmitter & {
  emit(eventName: string | symbol, ...args: any[]): boolean;
};

export interface RealtimeAgentsAdapterOptions {
  emitter: LegacyRealtimeEmitter;
  config: RealtimeClientConfig;
  getRealtimeOutputModalities: () => Array<'text' | 'audio'>;
  mapRealtimeInputAudioFormat: (
    format: RealtimeClientConfig['inputAudioFormat']
  ) => { type: 'audio/pcm'; rate: 24000 } | { type: 'audio/pcmu' } | { type: 'audio/pcma' };
  mapRealtimeOutputAudioFormat: (
    format: RealtimeClientConfig['outputAudioFormat']
  ) => { type: 'audio/pcm'; rate: 24000 } | { type: 'audio/pcmu' } | { type: 'audio/pcma' };
  hasAudioOutputEnabled: () => boolean;
}

type RealtimeFunctionToolDefinition = {
  type: 'function';
  name: string;
  description: string;
  parameters: JsonObjectSchema<any>;
  strict: boolean;
};

type StoredToolCallEvent = TransportToolCallEvent & {
  responseId?: string;
};

type PendingToolCallDoneEvent = {
  responseId?: string;
  itemId?: string;
  callId: string;
  arguments: string;
};

function normalizeRealtimeError(errorLike: unknown): Error {
  if (errorLike instanceof Error) {
    return errorLike;
  }

  if (
    errorLike &&
    typeof errorLike === 'object' &&
    'message' in errorLike &&
    typeof (errorLike as { message?: unknown }).message === 'string'
  ) {
    const details = errorLike as { message: string; code?: unknown; type?: unknown };
    const prefix = [details.type, details.code].filter(Boolean).join(': ');
    return new Error(prefix ? `${prefix}: ${details.message}` : details.message);
  }

  return new Error(typeof errorLike === 'string' ? errorLike : JSON.stringify(errorLike));
}

export function canUseAgentsRealtime(config: RealtimeClientConfig): boolean {
  if (config.forceDirectRealtimeTransport) {
    return false;
  }
  return USE_OPENAI_AGENTS_REALTIME;
}

export class OpenAIAgentsRealtimeClientAdapter {
  private readonly emitter: LegacyRealtimeEmitter;
  private readonly config: RealtimeClientConfig;
  private readonly getRealtimeOutputModalities: () => RealtimeOutputModality[];
  private readonly mapRealtimeInputAudioFormat: RealtimeAgentsAdapterOptions['mapRealtimeInputAudioFormat'];
  private readonly mapRealtimeOutputAudioFormat: RealtimeAgentsAdapterOptions['mapRealtimeOutputAudioFormat'];
  private readonly hasAudioOutputEnabled: () => boolean;
  private transport: OpenAIRealtimeWebSocket | null = null;
  private toolCalls = new Map<string, StoredToolCallEvent>();
  private pendingToolCallDoneEvents = new Map<string, PendingToolCallDoneEvent>();
  private responseDoneStatuses = new Set<string>();
  private connected = false;
  private currentResponseId: string | undefined;

  constructor(options: RealtimeAgentsAdapterOptions) {
    this.emitter = options.emitter;
    this.config = options.config;
    this.getRealtimeOutputModalities = options.getRealtimeOutputModalities;
    this.mapRealtimeInputAudioFormat = options.mapRealtimeInputAudioFormat;
    this.mapRealtimeOutputAudioFormat = options.mapRealtimeOutputAudioFormat;
    this.hasAudioOutputEnabled = options.hasAudioOutputEnabled;
  }

  private toRealtimeTools(): RealtimeFunctionToolDefinition[] {
    return (this.config.tools ?? []).map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as JsonObjectSchema<any>,
      strict: false,
    }));
  }

  private buildSessionConfig(): Partial<RealtimeSessionConfig> {
    return {
      model: this.config.model || 'gpt-realtime-2',
      instructions: this.config.instructions,
      outputModalities: this.getRealtimeOutputModalities(),
      audio: {
        input: {
          format: this.mapRealtimeInputAudioFormat(this.config.inputAudioFormat),
          transcription: this.config.inputAudioTranscriptionModel
            ? {
                model: this.config.inputAudioTranscriptionModel,
                ...(this.config.transcriptionLanguage
                  ? { language: this.config.transcriptionLanguage }
                  : {}),
                ...(this.config.transcriptionPrompt
                  ? { prompt: this.config.transcriptionPrompt }
                  : {}),
              }
            : undefined,
          ...(this.config.inputNoiseReduction === 'near_field' ||
          this.config.inputNoiseReduction === 'far_field'
            ? { noiseReduction: { type: this.config.inputNoiseReduction } }
            : {}),
          turnDetection: this.config.turnDetection
            ? this.config.turnDetection.type === 'semantic_vad'
              ? {
                  type: 'semantic_vad',
                  eagerness: this.config.turnDetection.eagerness ?? 'auto',
                  interruptResponse: this.config.turnDetection.interruptResponse ?? false,
                  createResponse: this.config.turnDetection.createResponse ?? true,
                }
              : {
                  type: 'server_vad',
                  threshold: this.config.turnDetection.threshold,
                  prefixPaddingMs: this.config.turnDetection.prefixPaddingMs,
                  silenceDurationMs: this.config.turnDetection.silenceDurationMs,
                  interruptResponse: this.config.turnDetection.interruptResponse ?? false,
                  createResponse: this.config.turnDetection.createResponse ?? true,
                }
            : null,
        },
        output: this.hasAudioOutputEnabled()
          ? {
              format: this.mapRealtimeOutputAudioFormat(this.config.outputAudioFormat),
              voice: this.config.voice,
              ...(this.config.voiceStyle && voiceSupportsStyle(this.config.voice)
                ? { style: this.config.voiceStyle }
                : {}),
            }
          : undefined,
      },
      toolChoice: this.config.tools?.length ? 'auto' : 'none',
      tools: this.toRealtimeTools(),
      // GPT-Realtime-2 fields. The @openai/agents 0.8.x type may not include them yet, so we cast.
      ...({
        parallelToolCalls: this.config.parallelToolCalls ?? true,
        ...(this.config.reasoningEffort
          ? { reasoning: { effort: this.config.reasoningEffort } }
          : {}),
      } as Record<string, unknown>),
    };
  }

  /**
   * Some GPT-Realtime-2 fields aren't yet in the strongly-typed `RealtimeSessionConfig`
   * surface exposed by @openai/agents. To keep type safety in the parent client while
   * still emitting them on the wire, we send a raw `session.update` event alongside the
   * SDK call. This is a no-op once the SDK ships native types and we can drop it.
   */
  private sendRawSessionUpdateForRealtime2Fields(updates: {
    reasoningEffort?: RealtimeReasoningEffort;
    preambles?: RealtimePreamblesConfig;
    parallelToolCalls?: boolean;
    voiceStyle?: RealtimeVoiceStyle;
  }) {
    if (!this.transport) return;

    const sessionPatch: Record<string, unknown> = { type: 'realtime' };
    let hasUpdate = false;

    if (updates.reasoningEffort !== undefined) {
      sessionPatch.reasoning = { effort: updates.reasoningEffort };
      hasUpdate = true;
    }
    if (updates.parallelToolCalls !== undefined) {
      sessionPatch.parallel_tool_calls = updates.parallelToolCalls;
      hasUpdate = true;
    }
    if (
      updates.voiceStyle !== undefined &&
      this.hasAudioOutputEnabled() &&
      voiceSupportsStyle(this.config.voice)
    ) {
      sessionPatch.audio = {
        output: {
          style: updates.voiceStyle,
        },
      };
      hasUpdate = true;
    }

    if (!hasUpdate) return;

    this.transport.sendEvent({
      type: 'session.update',
      session: sessionPatch,
    } as any);
  }

  private emitResponseDone(payload: {
    responseId?: string;
    status?: string;
    usage?: any;
    statusDetails?: any;
    timestamp?: number;
  }) {
    if (!payload.responseId) {
      return;
    }

    const dedupeKey = `${payload.responseId}:${payload.status || 'unknown'}`;
    if (this.responseDoneStatuses.has(dedupeKey)) {
      return;
    }

    this.responseDoneStatuses.add(dedupeKey);
    this.emitter.emit('response_done', {
      ...payload,
      timestamp: payload.timestamp ?? Date.now(),
    });
  }

  private wireEvents() {
    if (!this.transport) {
      return;
    }

    this.transport.on('connection_change', (status: string) => {
      this.connected = status === 'connected';

      if (status === 'connected') {
        this.emitter.emit('session.created', { id: 'agents-realtime-session' });
        this.emitter.emit('session.updated', { id: 'agents-realtime-session' });
      }
    });

    this.transport.on('error', (error: { error?: unknown } | unknown) => {
      const normalizedError = normalizeRealtimeError(
        typeof error === 'object' && error !== null && 'error' in error
          ? (error as { error?: unknown }).error
          : error
      );

      logger.error('Agents realtime transport error', normalizedError, {
        rawError: error,
      });

      if (this.emitter.listenerCount('error') > 0) {
        this.emitter.emit('error', normalizedError);
      }
    });

    this.transport.on('*', (event: Record<string, any>) => {
      if (event?.type && event.type !== 'response.output_audio.delta') {
        logger.debug('Received agents transport event', { type: event.type });
      }

      switch (event.type) {
        case 'input_audio_buffer.speech_started':
          this.emitter.emit('speech_started', {
            audioStartMs: event.audio_start_ms,
            itemId: event.item_id,
            timestamp: Date.now(),
          });
          break;
        case 'input_audio_buffer.speech_stopped':
          this.emitter.emit('speech_stopped', {
            audioEndMs: event.audio_end_ms,
            itemId: event.item_id,
            timestamp: Date.now(),
          });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          this.emitter.emit('transcript_complete', {
            transcript: event.transcript,
            itemId: event.item_id,
            timestamp: Date.now(),
          });
          break;
        case 'response.created':
          this.currentResponseId = event.response?.id;
          this.emitter.emit('response_created', {
            responseId: event.response?.id,
            timestamp: Date.now(),
          });
          break;
        case 'response.done':
          // The transport also emits `turn_done`, which carries richer usage data for successful
          // turns. Use `response.done` only for non-completed states so we avoid duplicate logs.
          if (event.response?.status === 'completed') {
            break;
          }

          this.emitResponseDone({
            responseId: event.response?.id,
            status: event.response?.status,
            usage: event.response?.usage,
            statusDetails: event.response?.status_details,
            timestamp: Date.now(),
          });
          break;
        case 'response.output_audio_transcript.done':
          this.emitter.emit('audio_transcript_done', {
            transcript: event.transcript,
            responseId: event.response_id,
            itemId: event.item_id,
          });
          break;
        case 'response.text.delta':
        case 'response.output_text.delta':
          this.emitter.emit('text_delta', {
            delta: event.delta,
            responseId: event.response_id,
            itemId: event.item_id,
            timestamp: Date.now(),
          });
          break;
        case 'response.output_text.done':
          this.emitter.emit('text_done', {
            text: event.text,
            responseId: event.response_id,
            itemId: event.item_id,
          });
          break;
        case 'response.function_call_arguments.done': {
          const existingToolCall = this.toolCalls.get(event.call_id);
          if (!existingToolCall?.name) {
            this.pendingToolCallDoneEvents.set(event.call_id, {
              responseId: event.response_id,
              itemId: event.item_id,
              callId: event.call_id,
              arguments: event.arguments,
            });
            logger.info('Buffering out-of-order function call completion until tool metadata arrives', {
              callId: event.call_id,
              responseId: event.response_id,
              itemId: event.item_id,
            });
            break;
          }

          this.toolCalls.set(event.call_id, {
            ...existingToolCall,
            arguments: event.arguments,
          });
          this.emitter.emit('function_call_done', {
            responseId: event.response_id,
            itemId: event.item_id,
            callId: event.call_id,
            name: existingToolCall.name,
            arguments: event.arguments,
            timestamp: Date.now(),
          });
          break;
        }
        case 'rate_limits.updated':
          this.emitter.emit('rate_limits_updated', event.rate_limits);
          break;
        default:
          break;
      }
    });

    this.transport.on('audio', (event: { data: ArrayBuffer; responseId: string }) => {
      this.emitter.emit('audio_delta', {
        delta: Buffer.from(event.data).toString('base64'),
        responseId: event.responseId,
      });
    });

    this.transport.on('audio_done', () => {
      this.emitter.emit('audio_done', {
        timestamp: Date.now(),
      });
    });

    this.transport.on(
      'audio_transcript_delta',
      (event: { delta: string; itemId?: string; responseId?: string }) => {
      this.emitter.emit('transcript_delta', {
        delta: event.delta,
        itemId: event.itemId,
        responseId: event.responseId,
        timestamp: Date.now(),
      });
      }
    );

    this.transport.on('function_call', (event: TransportToolCallEvent) => {
      const existingToolCall = this.toolCalls.get(event.callId);
      this.toolCalls.set(event.callId, {
        ...existingToolCall,
        ...event,
        arguments: event.arguments || existingToolCall?.arguments || '',
        responseId: existingToolCall?.responseId || this.currentResponseId,
      });
      const toolCall = this.toolCalls.get(event.callId);
      this.emitter.emit('function_call_started', {
        responseId: toolCall?.responseId,
        itemId: event.id,
        callId: event.callId,
        name: event.name,
        status: 'in_progress',
        timestamp: Date.now(),
      });

      const pendingDoneEvent = this.pendingToolCallDoneEvents.get(event.callId);
      if (pendingDoneEvent) {
        this.pendingToolCallDoneEvents.delete(event.callId);
        const currentToolCall = this.toolCalls.get(event.callId);
        if (currentToolCall) {
          this.toolCalls.set(event.callId, {
            ...currentToolCall,
            arguments: pendingDoneEvent.arguments,
          });
        }
        this.emitter.emit('function_call_done', {
          responseId: pendingDoneEvent.responseId,
          itemId: pendingDoneEvent.itemId,
          callId: pendingDoneEvent.callId,
          name: event.name,
          arguments: pendingDoneEvent.arguments,
          timestamp: Date.now(),
        });
      }
    });

    this.transport.on('turn_started', (event: Record<string, any>) => {
      this.emitter.emit('response_created', {
        responseId: event.response?.id || event.providerData?.response?.id,
        timestamp: Date.now(),
      });
    });

    this.transport.on(
      'turn_done',
      (event: {
        response: {
          id: string;
          usage: {
            inputTokens?: number;
            inputTokensDetails?: unknown;
            outputTokens?: number;
            outputTokensDetails?: unknown;
            totalTokens?: number;
          };
        };
      }) => {
      this.emitResponseDone({
        responseId: event.response.id,
        status: 'completed',
        usage: {
          input_tokens: event.response.usage.inputTokens,
          input_token_details: event.response.usage.inputTokensDetails,
          output_tokens: event.response.usage.outputTokens,
          output_token_details: event.response.usage.outputTokensDetails,
          total_tokens: event.response.usage.totalTokens,
        },
        timestamp: Date.now(),
      });
      }
    );

    this.transport.on('usage_update', (usage: unknown) => {
      this.emitter.emit('rate_limits_updated', [
        {
          name: 'tokens',
          limit: undefined,
          remaining: undefined,
          reset_seconds: undefined,
          usage,
        },
      ]);
    });

  }

  async connect(): Promise<void> {
    this.transport = new OpenAIRealtimeWebSocket({
      useInsecureApiKey: true,
    });

    this.wireEvents();

    logger.info('🔌 Connecting to OpenAI Realtime API via Agents SDK', {
      model: this.config.model,
      voice: this.config.voice,
      inputFormat: this.config.inputAudioFormat,
      outputFormat: this.config.outputAudioFormat,
      useTransportOnly: true,
      toolCount: this.config.tools?.length || 0,
    });

    await this.transport.connect({
      apiKey: this.config.apiKey,
      model: this.config.model,
      initialSessionConfig: this.buildSessionConfig(),
    });

    this.connected = true;
  }

  sendAudio(audioChunk: string) {
    if (!this.transport) {
      logger.warn('Cannot send audio via Agents SDK - not connected');
      return;
    }

    const buffer = Buffer.from(audioChunk, 'base64');
    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength
    ) as ArrayBuffer;
    this.transport.sendAudio(arrayBuffer, {});
  }

  sendAssistantTextItem(text: string) {
    if (!this.transport) {
      logger.warn('Cannot send assistant text item via Agents SDK - not connected');
      return;
    }

    this.transport.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      },
    });
    logger.info('Sent assistant text item via Agents SDK', { textPreview: text.substring(0, 50) });
  }

  sendSystemTextItem(text: string) {
    if (!this.transport) {
      logger.warn('Cannot send system text item via Agents SDK - not connected');
      return;
    }

    this.transport.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text }],
      },
    });
    logger.info('Sent system text item via Agents SDK', { textLength: text.length });
  }

  sendUserTextMessage(text: string) {
    if (!this.transport) {
      logger.warn('Cannot send user text message via Agents SDK - not connected');
      return;
    }

    this.transport.sendMessage(text, {}, { triggerResponse: false });
    logger.info('Sent user text message via Agents SDK', { textPreview: text.substring(0, 50) });
  }

  cancelResponse() {
    if (!this.transport) {
      logger.warn('Cannot cancel response via Agents SDK - not connected');
      return;
    }

    this.transport.interrupt();
    logger.info('Sent response cancellation via Agents SDK');
  }

  clearInputAudioBuffer() {
    if (!this.transport) {
      logger.warn('Cannot clear input audio buffer via Agents SDK - not connected');
      return;
    }

    this.transport.sendEvent({
      type: 'input_audio_buffer.clear',
    });
    logger.info('Cleared OpenAI input audio buffer via Agents SDK transport');
  }

  truncateResponse(itemId: string, contentIndex: number, audioEndMs: number) {
    if (!this.transport) {
      logger.warn('Cannot truncate response via Agents SDK - not connected');
      return;
    }

    this.transport.sendEvent({
      type: 'conversation.item.truncate',
      item_id: itemId,
      content_index: contentIndex,
      audio_end_ms: audioEndMs,
    });
    logger.info('Sent conversation item truncate via Agents SDK transport', {
      itemId,
      contentIndex,
      audioEndMs,
    });
  }

  sendFunctionResult(callId: string, result: any) {
    if (!this.transport) {
      logger.warn('Cannot send function result via Agents SDK - not connected');
      return;
    }

    const toolCall = this.toolCalls.get(callId);
    if (!toolCall) {
      logger.warn('Cannot send function result via Agents SDK - tool call not found', { callId });
      return;
    }

    // Let the websocket server coordinate when a follow-up response should start.
    // Auto-continuing here can race with pendingResponseDone/playback gating and
    // produce suppressed concurrent responses after tools finish.
    this.transport.sendFunctionCallOutput(toolCall, JSON.stringify(result), false);
    logger.info('Sent function result via Agents SDK without auto-continuation', { callId });
  }

  createResponse(options?: {
    maxOutputTokens?: number | 'inf';
    toolChoice?: 'auto' | 'none' | 'required';
    /** Per-response instructions override (e.g. the hard dead-air fallback line). */
    instructions?: string;
  }) {
    if (!this.transport) {
      logger.warn('Cannot create response via Agents SDK - not connected');
      return;
    }

    this.transport.requestResponse({
      ...(options?.maxOutputTokens ? { max_output_tokens: options.maxOutputTokens } : {}),
      ...(options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
      ...(options?.instructions ? { instructions: options.instructions } : {}),
    });
    logger.info('Sent response creation request via Agents SDK', {
      maxOutputTokens: options?.maxOutputTokens,
      toolChoice: options?.toolChoice,
      hasInstructions: !!options?.instructions,
    });
  }

  updateSession(updates: {
    instructions?: string;
    tools?: Array<{
      type: 'function';
      name: string;
      description: string;
      parameters: Record<string, any>;
    }>;
    turnDetection?: {
      type: 'server_vad' | 'semantic_vad';
      threshold?: number;
      prefixPaddingMs?: number;
      silenceDurationMs?: number;
      eagerness?: 'low' | 'medium' | 'high' | 'auto';
      createResponse?: boolean;
      interruptResponse?: boolean;
    } | null;
    modalities?: RealtimeOutputModality[];
    voice?: RealtimeClientConfig['voice'];
    outputAudioFormat?: RealtimeClientConfig['outputAudioFormat'];
    inputNoiseReduction?: RealtimeClientConfig['inputNoiseReduction'];
    maxOutputTokens?: number | 'inf';
    reasoningEffort?: RealtimeReasoningEffort;
    preambles?: RealtimePreamblesConfig;
    parallelToolCalls?: boolean;
    voiceStyle?: RealtimeVoiceStyle;
    transcriptionLanguage?: string;
    transcriptionPrompt?: string;
  }) {
    if (updates.instructions !== undefined) {
      this.config.instructions = updates.instructions;
    }
    if (updates.transcriptionLanguage !== undefined) {
      this.config.transcriptionLanguage = updates.transcriptionLanguage;
    }
    if (updates.transcriptionPrompt !== undefined) {
      this.config.transcriptionPrompt = updates.transcriptionPrompt;
    }
    if (updates.tools !== undefined) {
      this.config.tools = updates.tools;
    }
    if (updates.turnDetection !== undefined) {
      this.config.turnDetection = updates.turnDetection;
    }
    if (updates.modalities !== undefined) {
      this.config.modalities = updates.modalities;
    }
    if (updates.voice !== undefined) {
      this.config.voice = updates.voice;
    }
    if (updates.outputAudioFormat !== undefined) {
      this.config.outputAudioFormat = updates.outputAudioFormat;
    }
    if (updates.inputNoiseReduction !== undefined) {
      this.config.inputNoiseReduction = updates.inputNoiseReduction;
    }
    if (updates.maxOutputTokens !== undefined) {
      this.config.maxOutputTokens = updates.maxOutputTokens;
    }
    if (updates.reasoningEffort !== undefined) {
      this.config.reasoningEffort = updates.reasoningEffort;
    }
    if (updates.preambles !== undefined) {
      this.config.preambles = updates.preambles;
    }
    if (updates.parallelToolCalls !== undefined) {
      this.config.parallelToolCalls = updates.parallelToolCalls;
    }
    if (updates.voiceStyle !== undefined) {
      this.config.voiceStyle = updates.voiceStyle;
    }

    if (!this.transport) {
      logger.info('Queued Agents SDK session update until connection is ready', {
        hasInstructions: updates.instructions !== undefined,
        hasTools: updates.tools !== undefined,
        reasoningEffort: this.config.reasoningEffort,
      });
      return;
    }

    this.transport.updateSessionConfig(this.buildSessionConfig());
    this.sendRawSessionUpdateForRealtime2Fields({
      reasoningEffort: updates.reasoningEffort,
      preambles: updates.preambles,
      parallelToolCalls: updates.parallelToolCalls,
      voiceStyle: updates.voiceStyle,
    });
    logger.info('Sent session update via Agents SDK transport', {
      hasInstructions: updates.instructions !== undefined,
      hasTools: updates.tools !== undefined,
      toolCount: this.config.tools?.length || 0,
      outputModalities: this.getRealtimeOutputModalities(),
      voice: this.config.voice,
      maxOutputTokens: this.config.maxOutputTokens,
      reasoningEffort: this.config.reasoningEffort,
      preamblesEnabled: this.config.preambles?.enabled,
      parallelToolCalls: this.config.parallelToolCalls,
      voiceStyleMood: this.config.voiceStyle?.mood,
    });
  }

  close() {
    this.transport?.close();
    this.transport = null;
    this.toolCalls.clear();
    this.responseDoneStatuses.clear();
    this.connected = false;
  }

  isActive(): boolean {
    return this.connected;
  }
}
