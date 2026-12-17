/**
 * Feature flag helpers for the voice-pipeline A/B test.
 *
 * Two pipelines share the same staged voice flow, tools, escalation listener,
 * and metrics, but differ in how a turn's response is produced:
 *
 * - `realtime-auto` (default): OpenAI Realtime speech-to-speech with server VAD
 *   configured to create and interrupt responses automatically. The setup
 *   follows the Realtime VAD and client-events docs:
 *   https://developers.openai.com/api/docs/guides/realtime-vad
 *   https://developers.openai.com/api/reference/resources/realtime/client-events
 * - `realtime`: legacy manual OpenAI Realtime speech-to-speech. The server
 *   explicitly sends normal `response.create` requests, making it a rollback
 *   comparison path for `realtime-auto`.
 *
 * The flag is consulted once at session creation (Twilio inbound/outbound and
 * web client) so a call runs entirely on one pipeline and turn_metrics rows are
 * cleanly attributable to it.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { isWcmPilotRuntime } from './pilot-runtime';

const logger = createLogger('voice-pipeline-flags');

export type VoicePipeline = 'realtime-auto' | 'realtime';

const DEFAULT_PIPELINE: VoicePipeline = 'realtime-auto';

function parsePipeline(value: string | undefined | null): VoicePipeline | undefined {
  const v = value?.trim()?.toLowerCase();
  if (!v) return undefined;
  if (v === 'realtime-auto' || v === 'realtime_auto' || v === 'rt-auto' || v === 'auto') {
    return 'realtime-auto';
  }
  if (v === 'realtime' || v === 'rt') return 'realtime';
  return undefined;
}

export interface VoicePipelineFlagInputs {
  /** Per-session override (Twilio custom param `voicePipeline` or web query string). */
  perSessionOverride?: string | null;
  /** Used for hashed canary roll percentages; typically the streaming session id. */
  sessionId?: string;
}

/**
 * Resolve the voice pipeline for this session.
 *
 * Resolution order:
 * 1. Explicit per-session override (`voicePipeline=realtime-auto|realtime`) wins.
 * 2. Hard env switch `VOICE_PIPELINE=realtime-auto|realtime`.
 * 3. Realtime holdback can keep a stable fraction on legacy manual `realtime`
 *    while the default moves to `realtime-auto`.
 * 4. Default: `realtime-auto` (Realtime server VAD owns normal patient turns).
 */
export function resolveVoicePipeline(inputs: VoicePipelineFlagInputs = {}): VoicePipeline {
  // The WCM deployment is not an A/B surface. Ignore query/custom-parameter
  // overrides as defense in depth; startup validation also rejects nonzero
  // canaries, holdbacks, and non-realtime-auto environment selection.
  if (isWcmPilotRuntime()) return 'realtime-auto';

  const override = parsePipeline(inputs.perSessionOverride);
  if (override) {
    logger.debug('Resolved voice pipeline from per-session override', {
      sessionId: inputs.sessionId,
      pipeline: override,
    });
    return override;
  }

  const envPipeline = parsePipeline(process.env.VOICE_PIPELINE);
  if (envPipeline) return envPipeline;

  const realtimeHoldbackRaw = process.env.VOICE_PIPELINE_REALTIME_HOLDBACK_PERCENT?.trim();
  if (realtimeHoldbackRaw && inputs.sessionId) {
    const holdbackPct = Math.min(100, Math.max(0, parseInt(realtimeHoldbackRaw, 10) || 0));
    if (holdbackPct > 0) {
      const bucket = stableHashPercent(inputs.sessionId);
      const pipeline: VoicePipeline = bucket < holdbackPct ? 'realtime' : DEFAULT_PIPELINE;
      logger.debug('Resolved voice pipeline from realtime holdback percent', {
        sessionId: inputs.sessionId,
        holdbackPct,
        bucket,
        pipeline,
      });
      return pipeline;
    }
  }

  return DEFAULT_PIPELINE;
}

export function shouldManuallyCreateResponseForReason(
  voicePipeline: VoicePipeline,
  reason: string
): boolean {
  return !(voicePipeline === 'realtime-auto' && reason === 'user_turn_complete');
}

function stableHashPercent(input: string): number {
  // Tiny FNV-1a; not cryptographic, just a stable bucketing hash.
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash % 100;
}
