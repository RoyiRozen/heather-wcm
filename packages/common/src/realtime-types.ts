/**
 * Type definitions for OpenAI Realtime API and Twilio Media Streams
 */

// ============================================================================
// Twilio Media Stream Types
// ============================================================================

export interface TwilioMediaStart {
  event: 'start';
  sequenceNumber: string;
  start: {
    streamSid: string;
    accountSid: string;
    callSid: string;
    tracks: ['inbound'] | ['outbound'] | ['inbound', 'outbound'];
    mediaFormat: {
      encoding: 'audio/x-mulaw';
      sampleRate: 8000;
      channels: 1;
    };
    customParameters: Record<string, string>;
  };
  streamSid: string;
}

export interface TwilioMediaPayload {
  event: 'media';
  sequenceNumber: string;
  media: {
    track: 'inbound' | 'outbound';
    chunk: string; // base64 encoded mulaw audio
    timestamp: string;
    payload: string; // base64 encoded mulaw audio (alternative field)
  };
  streamSid: string;
}

export interface TwilioMediaStop {
  event: 'stop';
  sequenceNumber: string;
  stop: {
    accountSid: string;
    callSid: string;
  };
  streamSid: string;
}

export interface TwilioMediaMark {
  event: 'mark';
  sequenceNumber: string;
  mark: {
    name: string;
  };
  streamSid: string;
}

export type TwilioMediaStreamMessage =
  | TwilioMediaStart
  | TwilioMediaPayload
  | TwilioMediaStop
  | TwilioMediaMark;

// Outbound messages to Twilio
export interface TwilioMediaOutbound {
  event: 'media';
  streamSid: string;
  media: {
    payload: string; // base64 encoded mulaw audio
  };
}

export interface TwilioMarkOutbound {
  event: 'mark';
  streamSid: string;
  mark: {
    name: string;
  };
}

export interface TwilioClearOutbound {
  event: 'clear';
  streamSid: string;
}

// ============================================================================
// OpenAI Realtime API Types
// ============================================================================

export type RealtimeVoiceName =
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

export type RealtimeInputAudioFormatConfig =
  | {
      type: 'audio/pcm';
      rate: 24000;
    }
  | {
      type: 'audio/pcmu';
    }
  | {
      type: 'audio/pcma';
    };

export type RealtimeOutputAudioFormatConfig =
  | {
      type: 'audio/pcm';
    }
  | {
      type: 'audio/pcmu';
    }
  | {
      type: 'audio/pcma';
    };

/**
 * Reasoning effort levels exposed by the GPT-Realtime-2 family.
 * Higher values produce more deliberate answers at the cost of latency.
 */
export type RealtimeReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/**
 * Native preamble configuration. When enabled, the model speaks short
 * conversational fillers (e.g. "let me check that") before tool calls so the
 * caller never hears dead air while a tool resolves.
 */
export interface RealtimePreamblesConfig {
  enabled: boolean;
  /** Optional explicit hint shown to the model when picking preamble phrases. */
  style?: string;
}

/** Additional voice tone hints layered on top of the named voice. */
export interface RealtimeVoiceStyle {
  /** Free-form descriptor (e.g. "warm, empathetic, unhurried"). */
  description?: string;
  /** Optional symbolic mood keyword used by per-phase wiring. */
  mood?: 'calm' | 'empathetic' | 'upbeat' | 'measured' | 'warm' | 'matter_of_fact';
}

/**
 * GPT-Realtime native voices. These are produced by the realtime model itself and
 * do NOT accept the legacy `audio.output.style` tone-shaping parameter — sending it
 * makes the API reject the entire session.update with
 * `Unknown parameter: 'session.audio.output.style'`, which silently drops every
 * stage/escalation/wrap-up config update on the call. Tone for these voices is
 * shaped through the prompt instructions instead.
 */
export const REALTIME_NATIVE_VOICES: ReadonlySet<RealtimeVoiceName> = new Set<RealtimeVoiceName>([
  'marin',
  'cedar',
]);

/** Whether the given voice accepts the legacy `audio.output.style` parameter. */
export function voiceSupportsStyle(voice: RealtimeVoiceName | string | undefined): boolean {
  if (!voice) return false;
  return !REALTIME_NATIVE_VOICES.has(voice as RealtimeVoiceName);
}

export interface RealtimeSessionUpdate {
  type: 'session.update';
  session: {
    type?: 'realtime';
    model?: string;
    output_modalities?: Array<'text' | 'audio'>;
    instructions?: string;
    audio?: {
      input?: {
        format?: RealtimeInputAudioFormatConfig;
        transcription?: {
          model?:
            | 'whisper-1'
            | 'gpt-4o-transcribe-latest'
            | 'gpt-4o-mini-transcribe'
            | 'gpt-4o-transcribe'
            | 'gpt-realtime-whisper';
          language?: string;
          prompt?: string;
        };
        noise_reduction?: {
          type: 'near_field' | 'far_field';
        };
        turn_detection?:
          | {
              type: 'server_vad';
              threshold?: number;
              prefix_padding_ms?: number;
              silence_duration_ms?: number;
              interrupt_response?: boolean;
              create_response?: boolean;
              idle_timeout_ms?: number;
            }
          | {
              type: 'semantic_vad';
              eagerness?: 'low' | 'medium' | 'high' | 'auto';
              interrupt_response?: boolean;
              create_response?: boolean;
            }
          | null;
      };
      output?: {
        format?: RealtimeOutputAudioFormatConfig;
        voice?: RealtimeVoiceName;
        /**
         * Tone style for native OpenAI audio output. New in GPT-Realtime-2.
         * Forwarded as `audio.output.style` so the model can adjust delivery
         * without being instructed via the system prompt.
         */
        style?: RealtimeVoiceStyle;
      };
    };
    tools?: Array<{
      type: 'function';
      name: string;
      description: string;
      parameters: Record<string, any>;
    }>;
    tool_choice?: 'auto' | 'none' | 'required';
    /** Allow the model to call multiple tools in a single response. New in GPT-Realtime-2. */
    parallel_tool_calls?: boolean;
    /** Native preambles ("let me check that..."). New in GPT-Realtime-2. */
    preambles?: RealtimePreamblesConfig;
    /** Reasoning effort selector. New in GPT-Realtime-2. */
    reasoning?: {
      effort?: RealtimeReasoningEffort;
    };
    max_output_tokens?: number | 'inf';
    include?: string[];
  };
}

export interface RealtimeInputAudioBufferAppend {
  type: 'input_audio_buffer.append';
  audio: string; // base64 audio
}

export interface RealtimeInputAudioBufferCommit {
  type: 'input_audio_buffer.commit';
}

export interface RealtimeInputAudioBufferClear {
  type: 'input_audio_buffer.clear';
}

export interface RealtimeConversationItemCreate {
  type: 'conversation.item.create';
  item: {
    type: 'message' | 'function_call' | 'function_call_output';
    role?: 'user' | 'assistant' | 'system';
    content?: Array<{
      type: 'input_text' | 'input_audio' | 'text' | 'audio';
      text?: string;
      audio?: string;
      transcript?: string;
    }>;
    call_id?: string;
    output?: string;
  };
}

export interface RealtimeResponseCreate {
  type: 'response.create';
  response?: {
    output_modalities?: Array<'text' | 'audio'>;
    instructions?: string;
    audio?: {
      input?: {
        format?: RealtimeInputAudioFormatConfig;
      };
      output?: {
        format?: RealtimeOutputAudioFormatConfig;
        voice?: RealtimeVoiceName;
      };
    };
    tools?: Array<any>;
    tool_choice?: 'auto' | 'none' | 'required';
    max_output_tokens?: number | 'inf';
  };
}

export interface RealtimeResponseCancel {
  type: 'response.cancel';
  /** Cancel this response only (voice noise guard). Absent = the in-progress response. */
  response_id?: string;
}

export interface RealtimeConversationItemTruncate {
  type: 'conversation.item.truncate';
  item_id: string;
  content_index: number;
  audio_end_ms: number;
}

// Server events from OpenAI
export interface RealtimeError {
  type: 'error';
  error: {
    type: string;
    code: string;
    message: string;
    param?: string;
    event_id?: string;
  };
}

export interface RealtimeSessionCreated {
  type: 'session.created';
  session: {
    id: string;
    object: 'realtime.session';
    model: string;
    output_modalities?: string[];
    instructions?: string;
    audio?: {
      input?: {
        format?: {
          type: string;
          rate?: number;
        };
        transcription?: any;
        turn_detection?: any;
      };
      output?: {
        format?: {
          type: string;
          rate?: number;
        };
        voice?: string;
      };
    };
    tools?: any[];
    tool_choice?: string;
    max_output_tokens?: number | string;
  };
}

export interface RealtimeSessionUpdated {
  type: 'session.updated';
  session: RealtimeSessionCreated['session'];
}

export interface RealtimeInputAudioBufferCommitted {
  type: 'input_audio_buffer.committed';
  item_id: string;
}

export interface RealtimeInputAudioBufferCleared {
  type: 'input_audio_buffer.cleared';
}

export interface RealtimeInputAudioBufferSpeechStarted {
  type: 'input_audio_buffer.speech_started';
  audio_start_ms: number;
  item_id: string;
}

export interface RealtimeInputAudioBufferSpeechStopped {
  type: 'input_audio_buffer.speech_stopped';
  audio_end_ms: number;
  item_id: string;
}

export interface RealtimeConversationItemCreated {
  type: 'conversation.item.created';
  item: {
    id: string;
    object: 'realtime.item';
    type: 'message' | 'function_call' | 'function_call_output';
    status: 'in_progress' | 'completed';
    role: 'user' | 'assistant' | 'system';
    content: Array<any>;
  };
}

export interface RealtimeConversationItemInputAudioTranscriptionCompleted {
  type: 'conversation.item.input_audio_transcription.completed';
  item_id: string;
  content_index: number;
  transcript: string;
}

export interface RealtimeConversationItemInputAudioTranscriptionFailed {
  type: 'conversation.item.input_audio_transcription.failed';
  item_id: string;
  content_index: number;
  error: {
    type: string;
    code: string;
    message: string;
  };
}

export interface RealtimeResponseCreated {
  type: 'response.created';
  response: {
    id: string;
    object: 'realtime.response';
    status: 'in_progress' | 'completed' | 'cancelled' | 'failed' | 'incomplete';
    output: Array<any>;
  };
}

export interface RealtimeResponseDone {
  type: 'response.done';
  response: RealtimeResponseCreated['response'] & {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_token_details?: Record<string, unknown>;
      output_token_details?: Record<string, unknown>;
    };
    status_details?: {
      type?: string;
      reason?: string;
      error?: {
        type?: string;
        code?: string;
        message?: string;
      };
    };
  };
}

export interface RealtimeResponseOutputItemAdded {
  type: 'response.output_item.added';
  response_id: string;
  output_index: number;
  item: {
    id: string;
    object: 'realtime.item';
    type: 'message' | 'function_call';
    status: 'in_progress' | 'completed';
    role: 'assistant';
    content: Array<any>;
  };
}

export interface RealtimeResponseOutputItemCreated {
  type: 'response.output_item.created';
  response_id: string;
  output_index: number;
  item: RealtimeResponseOutputItemAdded['item'];
}

export interface RealtimeResponseOutputItemDone {
  type: 'response.output_item.done';
  response_id: string;
  output_index: number;
  item: RealtimeResponseOutputItemAdded['item'];
}

export interface RealtimeResponseContentPartAdded {
  type: 'response.content_part.added';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  part: {
    type: 'text' | 'audio';
    text?: string;
    audio?: string;
    transcript?: string;
  };
}

export interface RealtimeResponseContentPartDone {
  type: 'response.content_part.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  part: RealtimeResponseContentPartAdded['part'];
}

export interface RealtimeResponseTextDelta {
  type: 'response.text.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

export interface RealtimeResponseOutputTextDelta {
  type: 'response.output_text.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

export interface RealtimeResponseTextDone {
  type: 'response.text.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  text: string;
}

export interface RealtimeResponseOutputTextDone {
  type: 'response.output_text.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  text: string;
}

export interface RealtimeResponseAudioTranscriptDelta {
  type: 'response.audio_transcript.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

export interface RealtimeResponseOutputAudioTranscriptDelta {
  type: 'response.output_audio_transcript.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

export interface RealtimeResponseAudioTranscriptDone {
  type: 'response.audio_transcript.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  transcript: string;
}

export interface RealtimeResponseOutputAudioTranscriptDone {
  type: 'response.output_audio_transcript.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  transcript: string;
}

export interface RealtimeResponseAudioDelta {
  type: 'response.audio.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string; // base64 audio chunk
}

export interface RealtimeResponseOutputAudioDelta {
  type: 'response.output_audio.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

export interface RealtimeResponseAudioDone {
  type: 'response.audio.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
}

export interface RealtimeResponseOutputAudioDone {
  type: 'response.output_audio.done';
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
}

export interface RealtimeResponseFunctionCallArgumentsDelta {
  type: 'response.function_call_arguments.delta';
  response_id: string;
  item_id: string;
  output_index: number;
  call_id: string;
  delta: string;
}

export interface RealtimeResponseFunctionCallArgumentsDone {
  type: 'response.function_call_arguments.done';
  response_id: string;
  item_id: string;
  output_index: number;
  call_id: string;
  arguments: string;
}

export interface RealtimeRateLimitsUpdated {
  type: 'rate_limits.updated';
  rate_limits: Array<{
    name: string;
    limit: number;
    remaining: number;
    reset_seconds: number;
  }>;
}

export type RealtimeServerEvent =
  | RealtimeError
  | RealtimeSessionCreated
  | RealtimeSessionUpdated
  | RealtimeInputAudioBufferCommitted
  | RealtimeInputAudioBufferCleared
  | RealtimeInputAudioBufferSpeechStarted
  | RealtimeInputAudioBufferSpeechStopped
  | RealtimeConversationItemCreated
  | RealtimeConversationItemInputAudioTranscriptionCompleted
  | RealtimeConversationItemInputAudioTranscriptionFailed
  | RealtimeResponseCreated
  | RealtimeResponseDone
  | RealtimeResponseOutputItemAdded
  | RealtimeResponseOutputItemCreated
  | RealtimeResponseOutputItemDone
  | RealtimeResponseContentPartAdded
  | RealtimeResponseContentPartDone
  | RealtimeResponseTextDelta
  | RealtimeResponseOutputTextDelta
  | RealtimeResponseTextDone
  | RealtimeResponseOutputTextDone
  | RealtimeResponseAudioTranscriptDelta
  | RealtimeResponseOutputAudioTranscriptDelta
  | RealtimeResponseAudioTranscriptDone
  | RealtimeResponseOutputAudioTranscriptDone
  | RealtimeResponseAudioDelta
  | RealtimeResponseOutputAudioDelta
  | RealtimeResponseAudioDone
  | RealtimeResponseOutputAudioDone
  | RealtimeResponseFunctionCallArgumentsDelta
  | RealtimeResponseFunctionCallArgumentsDone
  | RealtimeRateLimitsUpdated;

export type RealtimeClientEvent =
  | RealtimeSessionUpdate
  | RealtimeInputAudioBufferAppend
  | RealtimeInputAudioBufferCommit
  | RealtimeInputAudioBufferClear
  | RealtimeConversationItemCreate
  | RealtimeConversationItemTruncate
  | RealtimeResponseCreate
  | RealtimeResponseCancel;

// ============================================================================
// Internal Event Bus Types
// ============================================================================

export type VoiceEvent =
  | { type: 'asr_partial'; sessionId: string; text: string; timestamp: number }
  | { type: 'asr_final'; sessionId: string; text: string; timestamp: number }
  | { type: 'llm_token'; sessionId: string; token: string; timestamp: number }
  | { type: 'tts_chunk'; sessionId: string; audio: Buffer; timestamp: number }
  | { type: 'turn_start'; sessionId: string; timestamp: number }
  | { type: 'turn_end'; sessionId: string; timestamp: number }
  | { type: 'barge_in'; sessionId: string; timestamp: number }
  | { type: 'speech_started'; sessionId: string; timestamp: number }
  | { type: 'speech_stopped'; sessionId: string; timestamp: number }
  | { type: 'error'; sessionId: string; error: Error; timestamp: number };

// ============================================================================
// Session State Types
// ============================================================================

export interface StreamingSession {
  id: string;
  callSid: string;
  streamSid?: string;
  patientId?: string;
  direction: 'inbound' | 'outbound';
  status: 'connecting' | 'active' | 'completed' | 'failed' | 'fallback_mode';
  startedAt: Date;
  endedAt?: Date;
  totalTurns: number;
  errorCount: number;
}

export interface TurnMetrics {
  sessionId: string;
  turnIndex: number;
  micToPartialMs?: number;
  partialToFinalMs?: number;
  finalToFirstTokenMs?: number;
  firstTokenToAudioMs?: number;
  bargeInReactionMs?: number;
  totalTurnMs?: number;
  hadBargeIn: boolean;
}
