/**
 * Typed client and server events for OpenAI's GPT-Live-1 API (`/v1/live/sessions`).
 *
 * STATUS: checked 2026-09-25 against a real `gpt-live-1` session (preflight +
 * speech probe) and against the Live types shipped in `openai@7.23.0`
 * (`resources/live/live.ts`), which is the authoritative spec. Where the
 * 2026-09-11 execution prompt disagreed, the API won — see
 * `docs/GPT_LIVE_PROTOCOL_NOTES.md` → "Verified findings".
 *
 * Deliberately separate from `realtime-types.ts`: that file describes
 * `/v1/realtime`, a different protocol that stays in service as the rollback
 * path. The Twilio media-stream types live there and are NOT duplicated here —
 * import them from `realtime-types.ts`.
 *
 * Shape notes that drive the design:
 *  - Sessions are configured ONCE. `instructions`, `voice`, audio format,
 *    `model`, `input` and `store` are immutable after `session.start`; changing
 *    them mid-session is rejected with `immutable_field_update`. Only the
 *    delegation sub-config can be updated.
 *  - There is no `response.create` for the VOICE model, no `response.cancel`,
 *    no `conversation.item.*`, no `input_audio_buffer.*`, no VAD/noise settings
 *    and no per-response "done" event. The model decides when to speak.
 *  - Backend (delegation) events arrive WRAPPED in `response.event`, carrying a
 *    nested Responses-API event.
 */

/** The two delegation backends. Only `responses` is implemented today. */
export type LiveDelegationType = 'responses' | 'client';

export type LiveReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** A Responses-API function tool, as handed to the delegated backend. */
export interface LiveFunctionTool {
  type: 'function';
  name: string;
  description?: string;
  parameters?: Record<string, unknown> | null;
  strict?: boolean;
}

/** `delegation.responses` — the backend that does the thinking and the tool calls. */
export interface LiveResponsesDelegationConfig {
  model: string;
  instructions?: string;
  tools?: LiveFunctionTool[];
  tool_choice?: 'auto' | 'none' | 'required';
  parallel_tool_calls?: boolean;
  max_output_tokens?: number;
  reasoning?: { effort: LiveReasoningEffort };
}

export interface LiveDelegationConfig {
  type: LiveDelegationType;
  responses?: LiveResponsesDelegationConfig;
}

/**
 * Audio format. The phone path is 8 kHz G.711 µ-law (what Twilio streams);
 * the browser-side Voice Lab sandbox uses 24 kHz linear PCM.
 */
export interface LiveAudioFormat {
  type: 'audio/pcmu' | 'audio/pcm';
  rate: number;
}

/**
 * VERIFIED: there is no transcription configuration. `input_audio_transcription`
 * is rejected with `unknown_parameter`, so today's transcription hints
 * (`apps/api/src/asr/transcription-hint.ts`) do not carry over; the prompt's
 * digit read-back rule does that work alone on this engine.
 */
export interface LiveAudioConfig {
  format: LiveAudioFormat;
  output?: { voice?: string };
}

/** Text history seeded at startup (reconnect path). One text part per message. */
export interface LiveInitialItem {
  type?: 'message';
  role: 'developer' | 'user' | 'assistant';
  content: Array<{ type?: 'input_text' | 'output_text' | 'text'; text: string }>;
}

export interface LiveSessionConfig {
  model: string;
  instructions: string;
  audio: LiveAudioConfig;
  delegation?: LiveDelegationConfig;
  /** At most 128 messages and 8,192 rendered tokens in total. */
  input?: LiveInitialItem[];
  /** Must stay false for the BAA / zero-data-retention posture. */
  store?: boolean;
}

// ---------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------

export interface LiveSessionStart {
  type: 'session.start';
  event_id?: string;
  session: LiveSessionConfig;
}

export interface LiveInputAudioAppend {
  type: 'session.input_audio.append';
  /** base64-encoded audio in the session's input format. */
  audio: string;
}

export interface LiveInputAudioMute {
  type: 'session.input_audio.mute';
  event_id?: string;
}

export interface LiveInputAudioUnmute {
  type: 'session.input_audio.unmute';
  event_id?: string;
}

/**
 * Steer the VOICE model mid-call. Cumulative and NOT retractable, so every
 * append must read as a durable state ("the alert is recorded"), never as a
 * temporary mode that would later need undoing. Cap: 500 tokens.
 *
 * VERIFIED: `delegation_id` is REQUIRED on all three append channels and must
 * be `null` under Responses delegation (non-null ids are only for client-owned
 * delegations). Omitting it is `missing_required_parameter`.
 */
export interface LiveInstructionsAppend {
  type: 'session.instructions.append';
  event_id?: string;
  delegation_id: string | null;
  content: string;
}

/** Silent facts for the voice model. Influences later speech; not a secrecy boundary. */
export interface LiveThinkingAppend {
  type: 'session.thinking.append';
  event_id?: string;
  delegation_id: string | null;
  content: string;
}

/** Speakable context: something the voice model should communicate to the caller. */
export interface LiveCommentaryAppend {
  type: 'session.commentary.append';
  event_id?: string;
  delegation_id: string | null;
  content: string;
}

/**
 * Only the delegation sub-config may be updated. VERIFIED: `delegation.type`
 * is required on every update (`missing_required_parameter` otherwise), and a
 * top-level `instructions` key is `unknown_parameter`, not `immutable_field_update`.
 */
export interface LiveSessionUpdate {
  type: 'session.update';
  event_id?: string;
  session: {
    delegation: { type: 'responses'; responses?: Partial<LiveResponsesDelegationConfig> };
  };
}

/** Hand one tool result back to the delegated backend. */
export interface LiveResponseItemCreate {
  type: 'response.item.create';
  event_id?: string;
  item: {
    type: 'function_call_output' | 'message';
    call_id?: string;
    /** JSON-encoded string for a function_call_output. */
    output?: string;
    role?: 'user' | 'assistant' | 'system';
    content?: unknown;
  };
}

/** Resume the backend after the last pending tool result of a delegation. */
export interface LiveResponseCreate {
  type: 'response.create';
  event_id?: string;
}

export interface LiveSessionClose {
  type: 'session.close';
  event_id?: string;
}

export type LiveClientEvent =
  | LiveSessionStart
  | LiveInputAudioAppend
  | LiveInputAudioMute
  | LiveInputAudioUnmute
  | LiveInstructionsAppend
  | LiveThinkingAppend
  | LiveCommentaryAppend
  | LiveSessionUpdate
  | LiveResponseItemCreate
  | LiveResponseCreate
  | LiveSessionClose;

// ---------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------

/** VERIFIED: the session id is `session.id` (prefix `live_`); expiry is `session.expires_at`. */
export interface LiveSessionStarted {
  type: 'session.started';
  event_id?: string;
  session?: { id?: string; expires_at?: number; [key: string]: unknown };
}

export interface LiveOutputAudioDelta {
  type: 'session.output_audio.delta';
  /** base64 audio in the session's output format. */
  delta: string;
}

export interface LiveInputTranscriptDelta {
  type: 'session.input_transcript.delta';
  delta: string;
  start_ms?: number;
  end_ms?: number;
}

export interface LiveOutputTranscriptDelta {
  type: 'session.output_transcript.delta';
  delta: string;
  start_ms?: number;
  end_ms?: number;
}

/**
 * The voice model handed a task to the backend. Forces a stable
 * `reportedTranscript` in the ledger (the transcript as of this offset is what
 * the tools acted on). Per the SDK spec the id and target are nested under
 * `delegation`; `readDelegationId` still tolerates a top-level `delegation_id`.
 */
export interface LiveDelegationCreated {
  type: 'session.delegation.created';
  delegation_id?: string;
  delegation?: { id?: string; target?: 'client' | 'responses'; response_id?: string };
  target?: string;
  offset_ms?: number;
}

/** Envelope carrying a nested Responses-API event from the delegated backend. */
export interface LiveResponseEventEnvelope {
  type: 'response.event';
  delegation_id?: string;
  delegation?: { id?: string };
  event: {
    type: string;
    item?: {
      type?: string;
      call_id?: string;
      name?: string;
      arguments?: string;
      [key: string]: unknown;
    };
    response?: { usage?: LiveBackendUsage; [key: string]: unknown };
    delta?: string;
    [key: string]: unknown;
  };
}

export interface LiveBackendUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

/** Snapshots, NOT increments — do not sum these across a session. */
export interface LiveUsageUpdated {
  type: 'session.usage.updated';
  usage?: { seconds?: number };
  context_window?: { usage_ratio?: number };
}

export interface LiveSessionUpdated {
  type: 'session.updated';
  event_id?: string;
  client_event_id?: string;
  session?: Record<string, unknown>;
}

export interface LiveAppendAck {
  type:
    | 'session.instructions.appended'
    | 'session.thinking.appended'
    | 'session.commentary.appended';
  event_id?: string;
  client_event_id?: string;
}

export interface LiveMuteAck {
  type: 'session.input_audio.muted' | 'session.input_audio.unmuted';
  event_id?: string;
  client_event_id?: string;
}

/**
 * `reason`: close_requested | expired (duration limit) | content (safety filter)
 * | remote_hangup | connection_lost. A socket that closes WITHOUT this event did
 * not finalize.
 */
export interface LiveSessionClosed {
  type: 'session.closed';
  reason?: string;
  usage?: { seconds?: number };
}

/** Informational notice (e.g. `data_channel_permissions`). Logged, never acted on. */
export interface LiveInfoEvent {
  type: 'info';
  code?: string;
  message?: string;
}

export interface LiveErrorEvent {
  type: 'error';
  error: {
    type?: string;
    code?: string;
    message?: string;
    param?: string;
    client_event_id?: string;
  };
}

export type LiveServerEvent =
  | LiveSessionStarted
  | LiveOutputAudioDelta
  | LiveInputTranscriptDelta
  | LiveOutputTranscriptDelta
  | LiveDelegationCreated
  | LiveResponseEventEnvelope
  | LiveUsageUpdated
  | LiveSessionUpdated
  | LiveAppendAck
  | LiveMuteAck
  | LiveSessionClosed
  | LiveInfoEvent
  | LiveErrorEvent;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Documented per-append ceiling. The client hard-fails below this, for margin. */
export const LIVE_APPEND_MAX_TOKENS = 500;

/** Rough token estimate (chars/4), the same heuristic the prompt builders use. */
export function estimateLiveTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Read the delegation id from either documented placement. */
export function readDelegationId(
  event: { delegation_id?: string; delegation?: { id?: string } } | undefined
): string | undefined {
  return event?.delegation_id ?? event?.delegation?.id;
}

/** True when an envelope carries a completed function call from the backend. */
export function isFunctionCallEnvelope(event: LiveServerEvent): event is LiveResponseEventEnvelope {
  if (event.type !== 'response.event') return false;
  const inner = event.event;
  return inner?.type === 'response.output_item.done' && inner.item?.type === 'function_call';
}
