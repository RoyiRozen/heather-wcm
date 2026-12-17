/**
 * Feature flag helpers for the GPT-Realtime-2 rollout.
 *
 * The flag is consulted at session creation time (Twilio inbound/outbound and
 * web client) so we can canary the new model on a subset of traffic before
 * flipping the global default. When disabled for a session, the realtime
 * client falls back to the legacy GPT-Realtime-1.5 model name.
 */

import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('realtime-flags');

const FALLBACK_LEGACY_MODEL = 'gpt-realtime-1.5';
const TARGET_V2_MODEL = process.env.OPENAI_REALTIME_MODEL?.trim() || 'gpt-realtime-2';

function parseBoolEnv(value: string | undefined): boolean | undefined {
  const v = value?.trim()?.toLowerCase();
  if (!v) return undefined;
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  return undefined;
}

export interface RealtimeV2FlagInputs {
  /** Optional per-session override (e.g. Twilio custom param or web query string). */
  perSessionOverride?: string | boolean | null;
  /** Used for hashed canary roll percentages; typically the streaming session id. */
  sessionId?: string;
}

/**
 * Returns true when this session should use GPT-Realtime-2.
 *
 * Resolution order:
 * 1. Explicit per-session override (`v2=true|false`) — wins if set.
 * 2. Hard env switch `REALTIME_V2_ENABLED=true|false`.
 * 3. Canary percent `REALTIME_V2_CANARY_PERCENT` (0-100, hashed by sessionId).
 * 4. Default: enabled (we ship 2.0 as the new default).
 */
export function shouldUseRealtimeV2(inputs: RealtimeV2FlagInputs = {}): boolean {
  const override = parseBoolEnv(
    typeof inputs.perSessionOverride === 'boolean'
      ? String(inputs.perSessionOverride)
      : inputs.perSessionOverride || undefined
  );
  if (override !== undefined) return override;

  const envFlag = parseBoolEnv(process.env.REALTIME_V2_ENABLED);
  if (envFlag !== undefined) return envFlag;

  const canaryPctRaw = process.env.REALTIME_V2_CANARY_PERCENT?.trim();
  if (canaryPctRaw) {
    const canaryPct = Math.min(100, Math.max(0, parseInt(canaryPctRaw, 10) || 0));
    if (inputs.sessionId) {
      const bucket = stableHashPercent(inputs.sessionId);
      const enabled = bucket < canaryPct;
      logger.debug('Resolved Realtime V2 from canary percent', {
        sessionId: inputs.sessionId,
        canaryPct,
        bucket,
        enabled,
      });
      return enabled;
    }
  }

  return true;
}

/** Returns the realtime model that should be applied for this session. */
export function getRealtimeModelForSession(inputs: RealtimeV2FlagInputs = {}): string {
  return shouldUseRealtimeV2(inputs) ? TARGET_V2_MODEL : FALLBACK_LEGACY_MODEL;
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
