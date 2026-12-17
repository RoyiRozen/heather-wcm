/**
 * How long a server being replaced waits before it exits (MED-41).
 *
 * Every live call's audio runs through the process that answered it. A deploy
 * starts a new container and sends the old one SIGTERM. Until Nov 2026 the old
 * one waited 390 s and then exited, cutting any call still in progress. Calls
 * are capped (VOICE_MAX_CALL_SECONDS, 40 minutes by default), so the fix is to
 * wait as long as the longest call can last: the old container finishes the
 * calls it holds while the new one takes everything new, and no call is cut.
 *
 * Pure: the numbers only. server.ts acts on them; railway.json must give the
 * platform at least `platformDrainSeconds` before SIGKILL (a test pins that).
 */
import { getVoiceMaxCallSeconds } from './call-length-cap';

/** Slack past the call cap for the fixed goodbye and the hang-up to complete. */
export const DRAIN_CALL_END_MARGIN_MS = 60_000;
/** Time for after-call work (care note, summaries, memory) once the last call ends. */
export const DEFAULT_POST_CALL_GRACE_MS = 90_000;
/** Slack between our own hard exit and the platform's SIGKILL. */
export const PLATFORM_DRAIN_MARGIN_SECONDS = 60;

export interface ShutdownTimings {
  /** Longest we wait for live calls to end. */
  drainTimeoutMs: number;
  /** How long after the last call ended we keep the process up for after-call work. */
  postCallGraceMs: number;
  /** Absolute failsafe: the process exits by then whatever is still running. */
  hardTimeoutMs: number;
  /** The least `drainingSeconds` the platform must allow. */
  platformDrainSeconds: number;
}

function positiveNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function resolveShutdownTimings(env: Record<string, string | undefined> = process.env): ShutdownTimings {
  const drainTimeoutMs =
    positiveNumber(env.SHUTDOWN_DRAIN_TIMEOUT_MS) ?? getVoiceMaxCallSeconds(env) * 1000 + DRAIN_CALL_END_MARGIN_MS;
  const postCallGraceMs = positiveNumber(env.SHUTDOWN_POST_CALL_GRACE_MS) ?? DEFAULT_POST_CALL_GRACE_MS;
  const hardTimeoutMs = positiveNumber(env.SHUTDOWN_HARD_TIMEOUT_MS) ?? drainTimeoutMs + postCallGraceMs + 10_000;
  return {
    drainTimeoutMs,
    postCallGraceMs,
    hardTimeoutMs,
    platformDrainSeconds: Math.ceil(hardTimeoutMs / 1000) + PLATFORM_DRAIN_MARGIN_SECONDS,
  };
}

/**
 * How much longer to stay up after the calls have drained. Zero when no call
 * ended on this process recently (the usual idle deploy exits at once).
 */
export function postCallGraceRemainingMs(input: {
  lastCallEndedAtMs: number | null;
  nowMs: number;
  graceMs: number;
}): number {
  if (input.lastCallEndedAtMs === null) return 0;
  const elapsed = input.nowMs - input.lastCallEndedAtMs;
  if (elapsed < 0) return input.graceMs;
  return Math.max(0, input.graceMs - elapsed);
}

/**
 * An open call or session younger than this can still be a real call, so no
 * "stranded" sweep may close it: the call cap plus ten minutes. Sweeps that ran
 * with 15 or 30 minutes marked long live calls as failed.
 */
export function liveCallMaxAgeMinutes(env: Record<string, string | undefined> = process.env): number {
  return Math.ceil(getVoiceMaxCallSeconds(env) / 60) + 10;
}
