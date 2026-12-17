/**
 * Live call supervision settings. Read per call, never at import. The flag is
 * parsed exactly like apps/api/src/lib/feature-flags.ts isFeatureEnabled
 * (1/true/yes/on, trimmed, case-insensitive, default OFF) so packages code
 * (the sweep in the protocol executor) and the API agree; a test pins that.
 */
export const CALL_SUPERVISION_FLAG = 'FEATURE_LIVE_CALL_SUPERVISION';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isCallSupervisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUE_VALUES.has((env[CALL_SUPERVISION_FLAG] ?? '').trim().toLowerCase());
}

/** The configured bounded wait for a care-manager answer (seconds). */
export const QUESTION_WAIT_MIN_SECONDS = 15;
export const QUESTION_WAIT_MAX_SECONDS = 300;

export function questionWaitSeconds(workflowDefault: number, env: NodeJS.ProcessEnv = process.env): number {
  const fallback = Number.isFinite(workflowDefault) ? workflowDefault : QUESTION_WAIT_MIN_SECONDS;
  const raw = (env.CALL_SUPERVISION_QUESTION_WAIT_SECONDS ?? '').trim();
  const parsed = raw === '' ? fallback : Number(raw);
  const value = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
  return Math.min(QUESTION_WAIT_MAX_SECONDS, Math.max(QUESTION_WAIT_MIN_SECONDS, Math.round(value)));
}

/**
 * Transcript retention. NO default on purpose: the retention period is a
 * policy decision that has not been made. Unset (or invalid) = keep, and the
 * sweep purges nothing. A whole number of days in [1, 3650] turns it on.
 */
export function transcriptRetentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env.CALL_SUPERVISION_TRANSCRIPT_RETENTION_DAYS ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 1 && days <= 3650 ? days : null;
}

/** systemSettings key the every-minute sweep stamps; questions are offered only while it is fresh. */
export const SWEEP_HEARTBEAT_KEY = 'call_supervision_sweep_heartbeat';
export const SWEEP_HEARTBEAT_FRESH_MS = 3 * 60_000;

/** A live call whose media heartbeat is older than this is reconciled as "not confirmed". */
export const MEDIA_HEARTBEAT_STALE_MS = 90_000;
/** How often the bridge refreshes media_last_seen_at while audio flows. */
export const MEDIA_TOUCH_INTERVAL_MS = 10_000;
/** An End Call (or Heather's goodbye) not confirmed by telephony within this is "not confirmed". */
export const ENDING_CONFIRM_STALE_MS = 2 * 60_000;
/** Dialing or ringing with no stream and no Twilio status for this long is "not confirmed". */
export const DIALING_STALE_MS = 3 * 60_000;
/** A call still unconfirmed after this gets its observed outcome and handoff anyway. */
export const UNCERTAIN_FINALIZE_MS = 30 * 60_000;
/** A routing or notification claim older than this may be re-claimed. */
export const CLAIM_STALE_MS = 2 * 60_000;
/** The live bridge re-reads a pending question this often (an answer submitted on another process). */
export const QUESTION_POLL_MS = 2_000;
/** Quiet time after the other party stops speaking before Heather may speak an answer unprompted. */
export const SPEAK_GRACE_MS = 1_500;

export function isHeartbeatFresh(heartbeatIso: string | null | undefined, now: Date): boolean {
  if (!heartbeatIso) return false;
  const at = Date.parse(heartbeatIso);
  return Number.isFinite(at) && now.getTime() - at <= SWEEP_HEARTBEAT_FRESH_MS && at <= now.getTime() + 60_000;
}
