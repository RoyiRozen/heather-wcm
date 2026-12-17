import type { VoicePipeline } from './voice-pipeline-flags';
const REALTIME_AUTO_SEMANTIC_VAD_EAGERNESS =
  (process.env.OPENAI_REALTIME_SEMANTIC_VAD_EAGERNESS as
    | 'low'
    | 'medium'
    | 'high'
    | 'auto'
    | undefined) || 'auto';

export function buildRealtimeTurnDetectionConfig(
  voicePipeline: VoicePipeline,
  threshold: number,
  silenceDurationMs: number,
  options: {
    /**
     * Voice noise guard (lib/voice-noise-guard.ts): the bridge decides when
     * Heather is interrupted (after VOICE_BARGE_IN_MIN_SPEECH_MS of speech),
     * so OpenAI must not stop her at the first sound. Absent = today's config.
     */
    serverOwnsInterruption?: boolean;
  } = {}
) {
  const realtimeAuto = voicePipeline === 'realtime-auto';
  if (realtimeAuto) {
    return {
      type: 'semantic_vad' as const,
      eagerness: REALTIME_AUTO_SEMANTIC_VAD_EAGERNESS,
      createResponse: true,
      // Let the realtime model own interruption semantics. The bridge only
      // clears Twilio's buffered playback when speech starts mid-response.
      // With the noise guard the bridge owns it instead (see above).
      interruptResponse: options.serverOwnsInterruption ? false : true,
    };
  }

  return {
    type: 'server_vad' as const,
    threshold,
    prefixPaddingMs: 300,
    silenceDurationMs,
    createResponse: false,
    interruptResponse: false,
  };
}
