/**
 * OpenAI Realtime API Client
 * WebSocket-based client for streaming ASR, LLM, and TTS
 */

import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import { createLogger } from '../../common/src/logger';
import { getOpenAiRealtimeWebSocketUrl } from '../../common/src/region-config';
import type {
  RealtimeSessionUpdate,
  RealtimeInputAudioBufferAppend,
  RealtimeInputAudioBufferClear,
  RealtimeResponseCancel,
  RealtimeConversationItemTruncate,
  RealtimeServerEvent,
  RealtimeClientEvent,
  RealtimeConversationItemCreate,
  RealtimeResponseCreate,
  RealtimeReasoningEffort,
  RealtimePreamblesConfig,
  RealtimeVoiceStyle,
} from '../../common/src/realtime-types';
import { voiceSupportsStyle } from '../../common/src/realtime-types';
import {
  getVoiceSilenceDurationMs,
  getVoiceVadThreshold,
} from '../../common/src/voice-vad-config';
import {
  OpenAIAgentsRealtimeClientAdapter,
  canUseAgentsRealtime,
} from './realtime-agents-client';

const logger = createLogger('realtime-client');
/** Default cap for realtime responses. 80/300 was too low for voice + rich patient context (truncated mid-sentence). */
const DEFAULT_REALTIME_MAX_OUTPUT_FALLBACK = 4096;

function fingerprintText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function getRealtimeToolNames(tools: Array<{ name: string }> | undefined): string[] {
  return tools?.map((tool) => tool.name) ?? [];
}

const DEFAULT_REALTIME_MAX_OUTPUT_TOKENS = (() => {
  const configured = process.env.OPENAI_REALTIME_MAX_OUTPUT_TOKENS?.trim();
  if (configured === 'inf') {
    return 'inf' as const;
  }

  const parsed = parseInt(configured || String(DEFAULT_REALTIME_MAX_OUTPUT_FALLBACK), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REALTIME_MAX_OUTPUT_FALLBACK;
})();
const MIN_REALTIME_AUDIO_OUTPUT_TOKENS = (() => {
  const configured = process.env.OPENAI_REALTIME_MIN_AUDIO_OUTPUT_TOKENS?.trim();
  const parsed = parseInt(configured || '300', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 300;
})();
const ALLOWED_REASONING_EFFORTS: ReadonlySet<RealtimeReasoningEffort> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);

function parseReasoningEffortEnv(raw?: string | null): RealtimeReasoningEffort | undefined {
  const trimmed = raw?.trim()?.toLowerCase();
  if (!trimmed) return undefined;
  return ALLOWED_REASONING_EFFORTS.has(trimmed as RealtimeReasoningEffort)
    ? (trimmed as RealtimeReasoningEffort)
    : undefined;
}

const DEFAULT_REALTIME_REASONING_EFFORT: RealtimeReasoningEffort | undefined =
  parseReasoningEffortEnv(process.env.OPENAI_REALTIME_REASONING_EFFORT) || 'low';

const DEFAULT_REALTIME_PREAMBLES: boolean = (() => {
  const configured = process.env.OPENAI_REALTIME_PREAMBLES?.trim()?.toLowerCase();
  if (configured === 'false' || configured === '0' || configured === 'no') return false;
  return true;
})();

const DEFAULT_REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2';

export type RealtimeOutputModality = 'text' | 'audio';
export type RealtimeInputNoiseReduction = 'off' | 'near_field' | 'far_field';

export interface RealtimeClientConfig {
  apiKey: string;
  model?: string;
  instructions: string;
  modalities?: RealtimeOutputModality[];
  inputAudioTranscriptionModel?:
    | 'whisper-1'
    | 'gpt-4o-transcribe-latest'
    | 'gpt-4o-mini-transcribe'
    | 'gpt-realtime-whisper'
    | 'gpt-4o-transcribe';
  /**
   * ISO-639-1 language hint (e.g. 'en', 'es') forwarded to input audio
   * transcription. Pinning this prevents per-utterance language auto-detect
   * drift (transcripts flipping into random languages on noisy audio).
   */
  transcriptionLanguage?: string;
  /**
   * Short domain/context bias prompt forwarded to input audio transcription
   * (patient name, clinical vocabulary, expected phrasing).
   */
  transcriptionPrompt?: string;
  voice?:
    | 'alloy'
    | 'echo'
    | 'shimmer'
    | 'fable'
    | 'onyx'
    | 'nova'
    | 'ash'
    | 'ballad'
    | 'cedar'
    | 'coral'
    | 'marin'
    | 'sage'
    | 'verse';
  inputAudioFormat?: 'pcm16' | 'g711_ulaw' | 'g711_alaw';
  outputAudioFormat?: 'pcm16' | 'g711_ulaw' | 'g711_alaw';
  inputNoiseReduction?: RealtimeInputNoiseReduction;
  turnDetection?: {
    type: 'server_vad' | 'semantic_vad';
    threshold?: number;
    prefixPaddingMs?: number;
    silenceDurationMs?: number;
    eagerness?: 'low' | 'medium' | 'high' | 'auto';
    createResponse?: boolean;
    /** When false, the app debounces barge-in before cancelling assistant audio. */
    interruptResponse?: boolean;
  } | null;
  tools?: Array<{
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, any>;
  }>;
  temperature?: number;
  maxOutputTokens?: number | 'inf';
  /** Allow the model to issue multiple tool calls in a single response. */
  parallelToolCalls?: boolean;
  /** Native preambles ("let me check that…"). */
  preambles?: RealtimePreamblesConfig;
  /** Reasoning effort selector for the GPT-Realtime-2 family. */
  reasoningEffort?: RealtimeReasoningEffort;
  /** Optional voice tone descriptor (forwarded as audio.output.style). */
  voiceStyle?: RealtimeVoiceStyle;
  /**
   * Bypass the Agents SDK adapter even when OPENAI_USE_AGENTS_REALTIME is set.
   * Used by phone realtime-auto where the direct websocket path matches the
   * production-grade playground call architecture.
   */
  forceDirectRealtimeTransport?: boolean;
}

export class OpenAIRealtimeClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private agentsAdapter: OpenAIAgentsRealtimeClientAdapter | null = null;
  private config: RealtimeClientConfig;
  private isConnected: boolean = false;
  private isConnecting: boolean = false;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private sessionReadyFallbackTimer: NodeJS.Timeout | null = null;
  private functionNames = new Map<string, string>();
  private sessionConfiguredResolve: (() => void) | null = null;
  private sessionConfiguredReject: ((error: Error) => void) | null = null;

  constructor(config: RealtimeClientConfig) {
    super();
    const transcriptionModel: RealtimeClientConfig['inputAudioTranscriptionModel'] =
      (process.env.OPENAI_REALTIME_TRANSCRIPTION_MODEL as
        | RealtimeClientConfig['inputAudioTranscriptionModel']
        | undefined) || 'gpt-4o-transcribe';

    this.config = {
      model: DEFAULT_REALTIME_MODEL,
      modalities: ['text', 'audio'],
      inputAudioTranscriptionModel: transcriptionModel,
      voice: 'cedar',
      inputAudioFormat: 'g711_ulaw',
      outputAudioFormat: 'g711_ulaw',
      inputNoiseReduction: 'off',
      turnDetection: {
        type: 'server_vad',
        threshold: getVoiceVadThreshold(),
        prefixPaddingMs: 300,
        silenceDurationMs: getVoiceSilenceDurationMs(),
        interruptResponse: false,
      },
      temperature: 0.8,
      maxOutputTokens: DEFAULT_REALTIME_MAX_OUTPUT_TOKENS,
      parallelToolCalls: true,
      preambles: { enabled: DEFAULT_REALTIME_PREAMBLES },
      reasoningEffort: DEFAULT_REALTIME_REASONING_EFFORT,
      ...config,
    };
  }

  async connect(): Promise<void> {
    // Bug 1 fix: Prevent concurrent connection attempts
    if (this.isConnecting) {
      logger.warn('Connection already in progress, ignoring duplicate connect() call');
      return Promise.resolve();
    }

    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      logger.info('Already connected, skipping connect()');
      return Promise.resolve();
    }

    this.isConnecting = true;

    if (canUseAgentsRealtime(this.config)) {
      this.agentsAdapter = new OpenAIAgentsRealtimeClientAdapter({
        emitter: this,
        config: this.config,
        getRealtimeOutputModalities: () => this.getRealtimeOutputModalities(),
        mapRealtimeInputAudioFormat: (format) => this.mapRealtimeInputAudioFormat(format),
        mapRealtimeOutputAudioFormat: (format) => this.mapRealtimeOutputAudioFormat(format),
        hasAudioOutputEnabled: () => this.hasAudioOutputEnabled(),
      });

      try {
        await this.agentsAdapter.connect();
        this.isConnected = true;
        this.isConnecting = false;
        return;
      } catch (error) {
        this.agentsAdapter = null;
        this.isConnecting = false;
        throw error;
      }
    }

    return new Promise((resolve, reject) => {
      const model = this.config.model ?? DEFAULT_REALTIME_MODEL;
      const url = getOpenAiRealtimeWebSocketUrl(model);

      logger.info('🔌 Connecting to OpenAI Realtime API', {
        urlHost: new URL(url).host,
        model,
        transcriptionModel: this.config.inputAudioTranscriptionModel,
        voice: this.config.voice,
        inputFormat: this.config.inputAudioFormat,
        outputFormat: this.config.outputAudioFormat,
        hasApiKey: !!this.config.apiKey,
        apiKeyLength: this.config.apiKey?.length || 0,
      });

      this.ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
        },
      });

      this.ws.on('open', () => {
        logger.info('✅ OpenAI Realtime API WebSocket opened');
        this.isConnected = true;
        this.sendSessionUpdate();
        this.startHeartbeat();

        // Wait for session to be configured before resolving
        // This prevents race conditions with createResponse()
        // Bug 2 fix: Store both resolve and reject for proper error handling
        this.sessionConfiguredResolve = resolve;
        this.sessionConfiguredReject = reject;

        // Fallback: resolve quickly even if session.updated not received.
        // We still send session.update immediately; this just avoids a long "dead air" wait
        // before the first assistant greeting can start.
        this.clearSessionReadyFallbackTimer();
        this.sessionReadyFallbackTimer = setTimeout(
          () => {
            if (this.sessionConfiguredResolve) {
              logger.warn('⚠️ session.updated not received quickly, resolving anyway');
              this.sessionConfiguredResolve();
              this.sessionConfiguredResolve = null;
              this.sessionConfiguredReject = null;
              this.isConnecting = false;
            }
          },
          parseInt(process.env.OPENAI_REALTIME_SESSION_READY_FALLBACK_MS || '300')
        );
      });

      this.ws.on('message', (data: WebSocket.Data) => {
        try {
          const message = JSON.parse(data.toString()) as RealtimeServerEvent;
          this.handleMessage(message);
        } catch (error) {
          logger.error('Failed to parse message from OpenAI', error);
        }
      });

      this.ws.on('error', (error) => {
        logger.error('❌ OpenAI Realtime API WebSocket error', error, {
          isConnected: this.isConnected,
          errorMessage: (error as Error).message,
        });
        this.isConnecting = false;
        this.emit('error', error);
        // Bug 2 fix: Reject pending promise if session not yet configured
        if (this.sessionConfiguredReject) {
          this.clearSessionReadyFallbackTimer();
          this.sessionConfiguredReject(error as Error);
          this.sessionConfiguredResolve = null;
          this.sessionConfiguredReject = null;
        } else if (!this.isConnected) {
          reject(error);
        }
      });

      this.ws.on('close', (code, reason) => {
        const reasonStr = reason.toString();
        logger.warn('⚠️ OpenAI Realtime API WebSocket closed', {
          code,
          reason: reasonStr,
          wasConnected: this.isConnected,
        });
        this.isConnected = false;
        this.isConnecting = false;
        this.stopHeartbeat();
        // Bug 2 fix: Reject pending promise if session not yet configured
        if (this.sessionConfiguredReject) {
          this.clearSessionReadyFallbackTimer();
          this.sessionConfiguredReject(
            new Error(`WebSocket closed before session configured: ${code} ${reasonStr}`)
          );
          this.sessionConfiguredResolve = null;
          this.sessionConfiguredReject = null;
        }
        this.emit('close', { code, reason: reasonStr });
      });

      // Add connection timeout
      const connectionTimeout = setTimeout(() => {
        if (!this.isConnected) {
          logger.error('❌ OpenAI Realtime API connection timeout (10s)');
          this.isConnecting = false;
          this.sessionConfiguredResolve = null;
          this.sessionConfiguredReject = null;
          this.ws?.close();
          reject(new Error('OpenAI Realtime API connection timeout'));
        }
      }, 10000);

      // Clear timeout on successful connection
      this.ws.once('open', () => {
        clearTimeout(connectionTimeout);
      });
    });
  }

  private hasAudioOutputEnabled(): boolean {
    return (this.config.modalities || []).includes('audio');
  }

  private getRealtimeOutputModalities(): Array<'text' | 'audio'> {
    return this.hasAudioOutputEnabled() ? ['audio'] : ['text'];
  }

  private getEffectiveMaxOutputTokens(maxOutputTokens?: number | 'inf'): number | 'inf' {
    const resolved = maxOutputTokens ?? this.config.maxOutputTokens ?? 'inf';
    if (resolved === 'inf' || !this.hasAudioOutputEnabled()) {
      return resolved;
    }

    return Math.max(resolved, MIN_REALTIME_AUDIO_OUTPUT_TOKENS);
  }

  private mapRealtimeInputAudioFormat(format: RealtimeClientConfig['inputAudioFormat']) {
    switch (format) {
      case 'g711_ulaw':
        return { type: 'audio/pcmu' as const };
      case 'g711_alaw':
        return { type: 'audio/pcma' as const };
      case 'pcm16':
      default:
        return {
          type: 'audio/pcm' as const,
          rate: 24000 as const,
        };
    }
  }

  private mapRealtimeOutputAudioFormat(format: RealtimeClientConfig['outputAudioFormat']) {
    switch (format) {
      case 'g711_ulaw':
        return { type: 'audio/pcmu' as const };
      case 'g711_alaw':
        return { type: 'audio/pcma' as const };
      case 'pcm16':
      default:
        return {
          type: 'audio/pcm' as const,
          rate: 24000 as const,
        };
    }
  }

  private buildServerVadTurnDetection(
    turnDetection: NonNullable<RealtimeClientConfig['turnDetection']>
  ) {
    if (turnDetection.type === 'semantic_vad') {
      return {
        type: 'semantic_vad' as const,
        eagerness: turnDetection.eagerness ?? 'auto',
        interrupt_response: turnDetection.interruptResponse ?? false,
        create_response: turnDetection.createResponse ?? true,
      };
    }

    return {
      type: 'server_vad' as const,
      threshold: turnDetection.threshold,
      prefix_padding_ms: turnDetection.prefixPaddingMs,
      silence_duration_ms: turnDetection.silenceDurationMs,
      interrupt_response: turnDetection.interruptResponse ?? false,
      create_response: turnDetection.createResponse ?? true,
    };
  }

  private buildInputNoiseReductionConfig(
    noiseReduction: RealtimeInputNoiseReduction | undefined
  ) {
    return noiseReduction === 'near_field' || noiseReduction === 'far_field'
      ? { type: noiseReduction }
      : undefined;
  }

  private sendSessionUpdate() {
    const effectiveMaxOutputTokens = this.getEffectiveMaxOutputTokens();
    const session: RealtimeSessionUpdate['session'] = {
      type: 'realtime',
      output_modalities: this.getRealtimeOutputModalities(),
      instructions: this.config.instructions,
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
          turn_detection: this.config.turnDetection
            ? this.buildServerVadTurnDetection(this.config.turnDetection)
            : null,
          noise_reduction: this.buildInputNoiseReductionConfig(this.config.inputNoiseReduction),
        },
      },
      tools: this.config.tools,
      tool_choice: this.config.tools && this.config.tools.length > 0 ? 'auto' : 'none',
      parallel_tool_calls: this.config.parallelToolCalls ?? true,
      max_output_tokens: effectiveMaxOutputTokens,
    };

    if (this.config.reasoningEffort) {
      session.reasoning = { effort: this.config.reasoningEffort };
    }

    if (this.hasAudioOutputEnabled()) {
      session.audio = {
        ...session.audio,
        output: {
          format: this.mapRealtimeOutputAudioFormat(this.config.outputAudioFormat),
          voice: this.config.voice,
          ...(this.config.voiceStyle && voiceSupportsStyle(this.config.voice)
            ? { style: this.config.voiceStyle }
            : {}),
        },
      };
    }

    const message: RealtimeSessionUpdate = {
      type: 'session.update',
      session,
    };

    this.send(message);
    logger.info('Sent session configuration', {
      outputModalities: this.getRealtimeOutputModalities(),
      voice: this.config.voice,
      model: this.config.model,
      inputNoiseReduction: session.audio?.input?.noise_reduction,
      transcriptionModel: this.config.inputAudioTranscriptionModel,
      transcriptionLanguage: this.config.transcriptionLanguage,
      transcriptionPromptLength: this.config.transcriptionPrompt?.length || 0,
      turnDetection: session.audio?.input?.turn_detection,
      inputAudioFormat: session.audio?.input?.format,
      outputAudioFormat: session.audio?.output?.format,
      instructionsLength: this.config.instructions.length,
      instructionsHash: fingerprintText(this.config.instructions),
      toolCount: this.config.tools?.length || 0,
      toolNames: getRealtimeToolNames(this.config.tools),
      maxOutputTokens: effectiveMaxOutputTokens,
      reasoningEffort: this.config.reasoningEffort,
      preamblesEnabled: this.config.preambles?.enabled,
      parallelToolCalls: this.config.parallelToolCalls,
      voiceStyleMood: this.config.voiceStyle?.mood,
    });
  }

  /**
   * The realtime model and voice this session runs (Nov 17, 2026: recorded
   * per call so a study record says exactly what a patient heard). Read-only.
   */
  getSessionIdentity(): { model: string; voice: string | null; transcriptionModel: string | null } {
    return {
      model: this.config.model ?? DEFAULT_REALTIME_MODEL,
      voice: this.config.voice ?? null,
      transcriptionModel: this.config.inputAudioTranscriptionModel ?? null,
    };
  }

  /**
   * Update the session configuration mid-call (e.g., to enrich instructions after greeting).
   * Sends a session.update to OpenAI Realtime API with only the provided fields.
   */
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
    inputNoiseReduction?: RealtimeInputNoiseReduction;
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

    if (!this.isConnected) {
      logger.info('Queued session update until realtime connection is ready', {
        hasInstructions: updates.instructions !== undefined,
        hasTools: updates.tools !== undefined,
        hasTurnDetection: updates.turnDetection !== undefined,
        outputModalities: this.config.modalities,
        voice: this.config.voice,
        maxOutputTokens: this.config.maxOutputTokens,
        reasoningEffort: this.config.reasoningEffort,
      });
      return;
    }

    if (this.agentsAdapter) {
      this.agentsAdapter.updateSession(updates);
      return;
    }

    const sessionPayload: Record<string, any> = {};
    sessionPayload.type = 'realtime';

    if (updates.instructions !== undefined) {
      sessionPayload.instructions = updates.instructions;
    }
    if (updates.tools !== undefined) {
      sessionPayload.tools = updates.tools;
      // Session updates are partial. The bootstrap realtime-auto session starts
      // without tools and therefore sets tool_choice to "none". When deferred
      // enrichment later installs Heather's tools, explicitly unlock tool use;
      // otherwise the old "none" value remains active and the model is unable
      // to call any of the newly registered tools.
      sessionPayload.tool_choice = updates.tools.length > 0 ? 'auto' : 'none';
    }
    if (updates.maxOutputTokens !== undefined) {
      sessionPayload.max_output_tokens = updates.maxOutputTokens;
    }
    if (updates.reasoningEffort !== undefined) {
      sessionPayload.reasoning = { effort: updates.reasoningEffort };
    }
    if (updates.parallelToolCalls !== undefined) {
      sessionPayload.parallel_tool_calls = updates.parallelToolCalls;
    }
    if (updates.turnDetection !== undefined) {
      sessionPayload.audio = sessionPayload.audio || {};
      sessionPayload.audio.input = sessionPayload.audio.input || {};
      sessionPayload.audio.input.turn_detection = updates.turnDetection
        ? this.buildServerVadTurnDetection(updates.turnDetection)
        : null;
    }
    if (
      updates.inputNoiseReduction !== undefined ||
      (updates.turnDetection !== undefined && this.config.inputNoiseReduction !== undefined)
    ) {
      sessionPayload.audio = sessionPayload.audio || {};
      sessionPayload.audio.input = sessionPayload.audio.input || {};
      const noiseReduction = this.buildInputNoiseReductionConfig(
        this.config.inputNoiseReduction
      );
      if (noiseReduction) {
        sessionPayload.audio.input.noise_reduction = noiseReduction;
      } else if (updates.inputNoiseReduction !== undefined) {
        sessionPayload.audio.input.noise_reduction = null;
      }
    }
    if (
      (updates.transcriptionLanguage !== undefined ||
        updates.transcriptionPrompt !== undefined) &&
      this.config.inputAudioTranscriptionModel
    ) {
      sessionPayload.audio = sessionPayload.audio || {};
      sessionPayload.audio.input = sessionPayload.audio.input || {};
      sessionPayload.audio.input.transcription = {
        model: this.config.inputAudioTranscriptionModel,
        ...(this.config.transcriptionLanguage
          ? { language: this.config.transcriptionLanguage }
          : {}),
        ...(this.config.transcriptionPrompt
          ? { prompt: this.config.transcriptionPrompt }
          : {}),
      };
    }
    if (
      updates.modalities !== undefined ||
      updates.voice !== undefined ||
      updates.outputAudioFormat !== undefined ||
      updates.voiceStyle !== undefined
    ) {
      sessionPayload.output_modalities = this.getRealtimeOutputModalities();
      sessionPayload.max_output_tokens = this.getEffectiveMaxOutputTokens();

      if (this.hasAudioOutputEnabled()) {
        sessionPayload.audio = sessionPayload.audio || {};
        sessionPayload.audio.output = {
          format: this.mapRealtimeOutputAudioFormat(this.config.outputAudioFormat),
          voice: this.config.voice,
          ...(this.config.voiceStyle && voiceSupportsStyle(this.config.voice)
            ? { style: this.config.voiceStyle }
            : {}),
        };
      }
    }

    const message: RealtimeSessionUpdate = {
      type: 'session.update',
      session: sessionPayload as any,
    };

    this.send(message);
    logger.info('Sent session update (mid-call enrichment)', {
      hasInstructions: updates.instructions !== undefined,
      instructionsLength: updates.instructions?.length,
      instructionsHash: fingerprintText(updates.instructions),
      hasTools: updates.tools !== undefined,
      toolCount: updates.tools?.length,
      toolNames: updates.tools ? getRealtimeToolNames(updates.tools) : undefined,
      toolChoice: sessionPayload.tool_choice,
      hasTurnDetection: updates.turnDetection !== undefined,
      turnDetection: sessionPayload.audio?.input?.turn_detection,
      inputNoiseReduction: sessionPayload.audio?.input?.noise_reduction,
      outputModalities: sessionPayload.output_modalities,
      voice: this.config.voice,
      maxOutputTokens: sessionPayload.max_output_tokens,
      reasoningEffort: this.config.reasoningEffort,
      preamblesEnabled: this.config.preambles?.enabled,
      parallelToolCalls: this.config.parallelToolCalls,
      voiceStyleMood: this.config.voiceStyle?.mood,
    });
  }

  sendAudio(audioChunk: string) {
    if (this.agentsAdapter) {
      this.agentsAdapter.sendAudio(audioChunk);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot send audio - not connected');
      return;
    }

    const message: RealtimeInputAudioBufferAppend = {
      type: 'input_audio_buffer.append',
      audio: audioChunk,
    };
    this.send(message);
  }

  sendUserTextMessage(text: string) {
    if (this.agentsAdapter) {
      this.agentsAdapter.sendUserTextMessage(text);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot send user text message - not connected');
      return;
    }

    const message: RealtimeConversationItemCreate = {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text,
          },
        ],
      },
    };
    this.send(message);
    logger.info('Sent user text message', { textPreview: text.substring(0, 50) });
  }

  /**
   * Adds a system message to the conversation without asking for a response.
   * Used to hand a fresh session (after a reconnect) the call so far.
   */
  sendSystemTextMessage(text: string) {
    if (this.agentsAdapter) {
      this.agentsAdapter.sendSystemTextItem(text);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot send system text message - not connected');
      return;
    }

    const message: RealtimeConversationItemCreate = {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [
          {
            type: 'input_text',
            text,
          },
        ],
      },
    };
    this.send(message);
    logger.info('Sent system text message', { textLength: text.length });
  }

  sendAssistantTextMessage(text: string) {
    if (this.agentsAdapter) {
      this.agentsAdapter.sendAssistantTextItem(text);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot send assistant text message - not connected');
      return;
    }

    const message: RealtimeConversationItemCreate = {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'text',
            text,
          },
        ],
      },
    };
    this.send(message);
    logger.info('Sent assistant text message', { textPreview: text.substring(0, 50) });
  }

  cancelResponse(responseId?: string) {
    if (this.agentsAdapter) {
      this.agentsAdapter.cancelResponse();
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot cancel response - not connected');
      return;
    }

    const message: RealtimeResponseCancel = {
      type: 'response.cancel',
      ...(responseId ? { response_id: responseId } : {}),
    };
    this.send(message);
    logger.info('Sent response cancellation', responseId ? { responseId } : undefined);
  }

  clearInputAudioBuffer() {
    if (this.agentsAdapter) {
      this.agentsAdapter.clearInputAudioBuffer();
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot clear input audio buffer - not connected');
      return;
    }

    const message: RealtimeInputAudioBufferClear = {
      type: 'input_audio_buffer.clear',
    };
    this.send(message);
    logger.info('Cleared OpenAI input audio buffer');
  }

  truncateResponse(itemId: string, contentIndex: number, audioEndMs: number) {
    if (this.agentsAdapter) {
      this.agentsAdapter.truncateResponse(itemId, contentIndex, audioEndMs);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot truncate response - not connected');
      return;
    }

    const message: RealtimeConversationItemTruncate = {
      type: 'conversation.item.truncate',
      item_id: itemId,
      content_index: contentIndex,
      audio_end_ms: audioEndMs,
    };
    this.send(message);
    logger.info('Sent conversation item truncate', { itemId, contentIndex, audioEndMs });
  }

  sendFunctionResult(callId: string, result: any) {
    if (this.agentsAdapter) {
      this.agentsAdapter.sendFunctionResult(callId, result);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot send function result - not connected');
      return;
    }

    const message: RealtimeConversationItemCreate = {
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(result),
      },
    };
    this.send(message);
    logger.info('Sent function result', { callId });
  }

  createResponse(options?: {
    maxOutputTokens?: number | 'inf';
    toolChoice?: 'auto' | 'none' | 'required';
    /**
     * Per-response instructions override (OpenAI Realtime `response.instructions`).
     * Used to pin a deterministic line for this one turn — e.g. the hard
     * dead-air fallback — without mutating the session-level prompt.
     */
    instructions?: string;
  }) {
    if (this.agentsAdapter) {
      this.agentsAdapter.createResponse(options);
      return;
    }

    if (!this.isConnected) {
      logger.warn('Cannot create response - not connected');
      return;
    }

    const response: NonNullable<RealtimeResponseCreate['response']> = {};
    response.max_output_tokens = this.getEffectiveMaxOutputTokens(options?.maxOutputTokens);

    if (options?.toolChoice) {
      response.tool_choice = options.toolChoice;
    }

    if (options?.instructions) {
      response.instructions = options.instructions;
    }

    const message: RealtimeResponseCreate = {
      type: 'response.create',
      response,
    };
    this.send(message);
    logger.info('Sent response creation request', {
      maxOutputTokens: response.max_output_tokens,
      toolChoice: response.tool_choice,
    });
  }

  private handleMessage(message: RealtimeServerEvent) {
    // Log all events for debugging (can be filtered later)
    if (message.type !== 'response.audio.delta' && message.type !== 'response.output_audio.delta') {
      // Don't log audio deltas (too verbose)
      logger.debug('Received event', { type: message.type });
    }

    switch (message.type) {
      case 'session.created':
        logger.info('Session created', { sessionId: message.session.id });
        this.emit('session.created', message.session);
        break;

      case 'session.updated':
        logger.info('Session updated - session is now configured');
        this.emit('session.updated', message.session);
        // Resolve the connect() promise now that session is configured
        if (this.sessionConfiguredResolve) {
          this.clearSessionReadyFallbackTimer();
          this.sessionConfiguredResolve();
          this.sessionConfiguredResolve = null;
          this.sessionConfiguredReject = null;
          this.isConnecting = false;
        }
        break;

      case 'error':
        logger.error('OpenAI Realtime API error event', {
          type: message.error.type,
          code: message.error.code,
          message: message.error.message,
        });
        if (this.sessionConfiguredReject) {
          this.clearSessionReadyFallbackTimer();
          this.sessionConfiguredReject(
            new Error(`${message.error.code}: ${message.error.message}`)
          );
          this.sessionConfiguredResolve = null;
          this.sessionConfiguredReject = null;
          this.isConnecting = false;
        }
        this.emit('error', new Error(`${message.error.code}: ${message.error.message}`));
        break;

      case 'input_audio_buffer.speech_started':
        logger.info('🎤 Speech started', {
          audioStartMs: message.audio_start_ms,
          itemId: message.item_id,
        });
        this.emit('speech_started', {
          audioStartMs: message.audio_start_ms,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'input_audio_buffer.speech_stopped':
        logger.info('🎤 Speech stopped', {
          audioEndMs: message.audio_end_ms,
          itemId: message.item_id,
        });
        this.emit('speech_stopped', {
          audioEndMs: message.audio_end_ms,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'conversation.item.input_audio_transcription.completed':
        logger.info('📝 Transcript completed', {
          transcript: message.transcript.substring(0, 100) + '...',
          itemId: message.item_id,
        });
        this.emit('transcript_complete', {
          transcript: message.transcript,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'conversation.item.input_audio_transcription.failed':
        logger.error('Transcription failed', {
          error: message.error,
          itemId: message.item_id,
        });
        this.emit('transcript_failed', {
          error: message.error,
          itemId: message.item_id,
        });
        break;

      case 'response.created':
        logger.info('🤖 Response created', {
          responseId: message.response.id,
          status: message.response.status,
        });
        this.emit('response_created', {
          responseId: message.response.id,
          timestamp: Date.now(),
        });
        break;

      case 'response.output_item.added':
      case 'response.output_item.created':
        logger.info('📦 Realtime output item event', {
          eventType: message.type,
          responseId: (message as any).response_id,
          outputIndex: (message as any).output_index,
          itemId: (message as any).item?.id,
          itemType: (message as any).item?.type,
          itemStatus: (message as any).item?.status,
          itemName: (message as any).item?.name,
          callId: (message as any).item?.call_id,
          rawItemPreview: JSON.stringify((message as any).item || {}).substring(0, 400),
        });

        // Store function name mapping
        if (message.item.type === 'function_call') {
          const item = message.item as any;
          if (item.name) {
            this.functionNames.set(item.id, item.name);
          }
          this.emit('function_call_started', {
            responseId: message.response_id,
            itemId: item.id,
            callId: item.call_id,
            name: item.name,
            status: item.status,
            timestamp: Date.now(),
          });
        }
        break;

      case 'response.done':
        if (message.response.status === 'failed') {
          logger.error('❌ Response FAILED', {
            responseId: message.response.id,
            status: message.response.status,
            statusDetails: message.response.status_details,
            usage: message.response.usage,
            output: message.response.output,
          });
        } else {
          logger.info('✅ Response done', {
            responseId: message.response.id,
            status: message.response.status,
            usage: message.response.usage,
          });
        }
        this.emit('response_done', {
          responseId: message.response.id,
          status: message.response.status,
          usage: message.response.usage,
          statusDetails: message.response.status_details,
          timestamp: Date.now(),
        });
        break;

      case 'response.audio_transcript.delta':
      case 'response.output_audio_transcript.delta':
        // Emit partial transcript (for ASR partials)
        this.emit('transcript_delta', {
          delta: message.delta,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done':
        logger.info('📝 Audio transcript done', {
          transcript: message.transcript.substring(0, 100) + '...',
          responseId: message.response_id,
        });
        this.emit('audio_transcript_done', {
          transcript: message.transcript,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.audio.delta':
      case 'response.output_audio.delta':
        // Emit audio chunk (for TTS streaming)
        this.emit('audio_delta', {
          delta: message.delta,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.audio.done':
      case 'response.output_audio.done':
        logger.info('🔊 Audio done', {
          responseId: message.response_id,
          itemId: message.item_id,
        });
        this.emit('audio_done', {
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.text.delta':
      case 'response.output_text.delta':
        // Emit text token (for LLM streaming)
        this.emit('text_delta', {
          delta: message.delta,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.text.done':
      case 'response.output_text.done':
        logger.info('📄 Text done', {
          text: message.text.substring(0, 100) + '...',
          responseId: message.response_id,
        });
        this.emit('text_done', {
          text: message.text,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'response.function_call_arguments.delta':
        this.emit('function_call_delta', {
          delta: message.delta,
          responseId: message.response_id,
          callId: message.call_id,
          itemId: message.item_id,
          name: this.functionNames.get(message.item_id),
          timestamp: Date.now(),
        });
        break;

      case 'response.function_call_arguments.done':
        const functionName = this.functionNames.get(message.item_id);
        logger.info('🔧 Function call completed', {
          callId: message.call_id,
          name: functionName,
          arguments: message.arguments.substring(0, 100) + '...',
        });
        this.emit('function_call_done', {
          callId: message.call_id,
          name: functionName,
          arguments: message.arguments,
          responseId: message.response_id,
          itemId: message.item_id,
          timestamp: Date.now(),
        });
        break;

      case 'rate_limits.updated':
        logger.debug('Rate limits updated', { rateLimits: message.rate_limits });
        this.emit('rate_limits_updated', message.rate_limits);
        break;

      default:
        // Log unhandled event types for debugging
        logger.debug('Unhandled event type', { type: (message as any).type });
    }
  }

  private send(message: RealtimeClientEvent) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    } else {
      logger.warn('Cannot send message - WebSocket not open', {
        readyState: this.ws?.readyState,
        messageType: message.type,
      });
    }
  }

  private startHeartbeat() {
    // Send periodic heartbeat to keep connection alive
    this.heartbeatInterval = setInterval(() => {
      if (this.isConnected && this.ws && this.ws.readyState === WebSocket.OPEN) {
        // OpenAI Realtime API doesn't require explicit ping, but we can check connection
        logger.debug('Heartbeat check - connection alive');
      }
    }, 30000); // Every 30 seconds
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private clearSessionReadyFallbackTimer() {
    if (this.sessionReadyFallbackTimer) {
      clearTimeout(this.sessionReadyFallbackTimer);
      this.sessionReadyFallbackTimer = null;
    }
  }

  close() {
    logger.info('Closing OpenAI Realtime API connection');
    this.stopHeartbeat();
    this.clearSessionReadyFallbackTimer();
    this.agentsAdapter?.close();
    this.agentsAdapter = null;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isConnected = false;
  }

  isActive(): boolean {
    if (this.agentsAdapter) {
      return this.agentsAdapter.isActive();
    }

    return this.isConnected && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }
}

export function createRealtimeClient(
  instructions: string,
  tools?: Array<{
    type: 'function';
    name: string;
    description: string;
    parameters: Record<string, any>;
  }>,
  config: Partial<RealtimeClientConfig> = {}
): OpenAIRealtimeClient {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('Missing OPENAI_API_KEY environment variable');
  }

  return new OpenAIRealtimeClient({
    apiKey,
    instructions,
    modalities: ['text', 'audio'],
    voice: 'cedar',
    tools,
    ...config,
  });
}
