/**
 * Which voice engine answers a phone call. GPT-Live (`ws/live.ts`) answers
 * every call in every runtime, the WCM pilot included (Royi, 2026-12-06).
 * The OpenAI Realtime engine (`ws/realtime.ts`) stays only as the rollback
 * until the first live calls are confirmed; then it is removed.
 *
 * Resolved once per call, when the TwiML is written: the engine is encoded in
 * the stream PATH (`/ws/voice-live` vs `/ws/voice`).
 *
 * Resolution order:
 *   1. Per-session override (`live` | `realtime`).
 *   2. `VOICE_ENGINE=realtime` (the rollback) or `live`.
 *   3. `live`.
 */

import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('voice-engine');

export type VoiceEngine = 'realtime' | 'live';

/** The stream path each engine listens on. */
export const VOICE_ENGINE_WS_PATHS: Record<VoiceEngine, string> = {
  realtime: '/ws/voice',
  live: '/ws/voice-live',
};

export function parseVoiceEngine(value: unknown): VoiceEngine | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'live' || v === 'gpt-live' || v === 'gpt_live') return 'live';
  if (v === 'realtime') return 'realtime';
  return undefined;
}

export interface ResolveVoiceEngineInput {
  perSessionOverride?: string | null;
  /** The streaming session id (logging only). */
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveVoiceEngine(input: ResolveVoiceEngineInput = {}): VoiceEngine {
  const env = input.env ?? process.env;

  const override = parseVoiceEngine(input.perSessionOverride);
  if (override) return override;

  const fromEnv = parseVoiceEngine(env.VOICE_ENGINE);
  if (fromEnv) {
    if (fromEnv === 'realtime') {
      logger.warn('VOICE_ENGINE=realtime: this call uses the rollback engine', { sessionId: input.sessionId });
    }
    return fromEnv;
  }

  return 'live';
}

/** Swap the engine path onto a `/ws/voice` stream endpoint. */
export function voiceStreamEndpointForEngine(realtimeEndpoint: string, engine: VoiceEngine): string {
  if (engine === 'realtime') return realtimeEndpoint;
  return realtimeEndpoint.replace(/\/ws\/voice$/, VOICE_ENGINE_WS_PATHS.live);
}
