/**
 * Shared voice-input-client contract.
 *
 * `realtime.ts` orchestrates a call against a single object it calls
 * `openaiClient`: an {@link OpenAIRealtimeClient} (OpenAI Realtime over
 * WebSocket).
 *
 * This interface is the seam: it captures exactly the methods and events the
 * orchestrator uses. {@link OpenAIRealtimeClient} satisfies it structurally.
 *
 * The three INPUT events (`speech_started`, `speech_stopped`,
 * `transcript_complete`) are the load-bearing ones — every downstream consumer
 * (asrAdapter, turnManager, llmRouter, identity gate, escalation gate,
 * barge-in) hangs off them.
 */

import type { EventEmitter } from 'events';

export interface VoiceInputSpeechStartedEvent {
  audioStartMs: number;
  itemId?: string;
  timestamp: number;
}

export interface VoiceInputSpeechStoppedEvent {
  audioEndMs: number;
  itemId?: string;
  timestamp: number;
}

export interface VoiceInputTranscriptCompleteEvent {
  transcript: string;
  itemId?: string;
  timestamp: number;
}

/** Response-create options shared with {@link OpenAIRealtimeClient.createResponse}. */
export interface VoiceInputCreateResponseOptions {
  maxOutputTokens?: number | 'inf';
  toolChoice?: 'auto' | 'none' | 'required';
  /** Per-response pinned instructions (e.g. the hard dead-air fallback line). */
  instructions?: string;
}

/**
 * The orchestrator-facing surface of a voice-input client.
 *
 * Extends EventEmitter so existing `.on('speech_started', ...)` wiring is typed
 * without changing any call sites in realtime.ts.
 */
export interface VoiceInputClient extends EventEmitter {
  /** Establish the upstream connection (realtime WS / warm up local engine). */
  connect(): Promise<void>;
  /** Is the client live and able to accept audio right now? */
  isActive(): boolean;
  /** Forward a base64-encoded inbound audio chunk (g711_ulaw from Twilio). */
  sendAudio(audioChunk: string): void;
  /** Tear down the client. */
  close(): void;

  // --- Response-side. ---
  createResponse(options?: VoiceInputCreateResponseOptions): void;
  /** responseId: cancel that response only (voice noise guard); absent = today's cancel. */
  cancelResponse(responseId?: string): void;
  truncateResponse(itemId: string, contentIndex: number, audioEndMs: number): void;
  sendAssistantTextMessage(text: string): void;
  sendUserTextMessage(text: string): void;
  /** Add a system message without a response. */
  sendSystemTextMessage?(text: string): void;
  sendFunctionResult(callId: string, result: unknown): void;
  clearInputAudioBuffer(): void;
  updateSession(updates: Record<string, unknown>): void;
}
