/**
 * Patient summary switches (FEATURE_PATIENT_SUMMARY, off by default). Read per
 * call, never at import. Pure apart from reading the environment.
 *
 *   FEATURE_PATIENT_SUMMARY            the feature (off = no row, no I/O)
 *   PATIENT_SUMMARY_ORG_SLUGS          orgs that get summaries (default "demo")
 *   PATIENT_SUMMARY_SEND_ONLY_TO       test mode: only these phones get a text
 *   PATIENT_SUMMARY_REVIEW_TTL_HOURS   an unsent draft expires after this (18)
 *   PATIENT_SUMMARY_VOICE_DELAY_MS     wait after a call before drafting (3 min)
 *   systemSettings patient_summary_mode:<orgId>   review (default) | auto
 */
import { isFeatureEnabled } from '../../../../apps/api/src/lib/feature-flags';
import { localDateTimeToDate, localParts } from '../../../storage/src/lib/local-time';
import type { SummaryMode } from './types';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const DEFAULT_ORG_SLUG = 'demo';

export const DEFAULT_REVIEW_TTL_HOURS = 18;
export const DEFAULT_VOICE_DELAY_MS = 3 * 60 * 1000;
/** A drafting claim older than this is taken over (the worker died). */
export const STALE_DRAFT_CLAIM_MS = 10 * 60 * 1000;
/** A sending claim older than this is recorded send_failed:interrupted, never re-sent. */
export const STALE_SEND_CLAIM_MS = 10 * 60 * 1000;
/** Patient-local hours a summary may go out (9 am to 8 pm: inside both the 8-8 text window and the ED 9-9 hours). */
export const SUMMARY_SEND_WINDOW = { startHour: 9, endHour: 20 } as const;
/** How long after a send Heather's SMS replies carry the summary as context. */
export const SMS_CONTEXT_HOURS = 48;
/** Fewer patient turns than this, or a shorter call, is too short to summarize. */
export const MIN_PATIENT_TURNS = 3;
export const MIN_CALL_SECONDS = 60;

export function summaryModeSettingKey(organizationId: string): string {
  return `patient_summary_mode:${organizationId}`;
}

export function isPatientSummaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env) return isFeatureEnabled('FEATURE_PATIENT_SUMMARY');
  const raw = env.FEATURE_PATIENT_SUMMARY;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

/** Comma-separated org slugs, trimmed and lowercased. Unset or blank = demo only. */
export function summaryOrgSlugs(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const tokens = (env.PATIENT_SUMMARY_ORG_SLUGS ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return new Set(tokens.length ? tokens : [DEFAULT_ORG_SLUG]);
}

/** Last 10 digits of each listed phone, or null when unset (no test mode). */
export function sendOnlyTo(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = (env.PATIENT_SUMMARY_SEND_ONLY_TO ?? '').trim();
  if (!raw) return null;
  const phones = raw
    .split(',')
    .map((p) => p.replace(/\D/g, '').slice(-10))
    .filter((p) => p.length === 10);
  return phones;
}

function positive(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? '').trim());
  return (raw ?? '').trim() !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
}

export function reviewTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return positive(env.PATIENT_SUMMARY_REVIEW_TTL_HOURS, DEFAULT_REVIEW_TTL_HOURS) * 60 * 60 * 1000;
}

export function voiceDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  return positive(env.PATIENT_SUMMARY_VOICE_DELAY_MS, DEFAULT_VOICE_DELAY_MS);
}

/** Anything but exactly "auto" is review. */
export function parseSummaryMode(raw: string | null | undefined): SummaryMode {
  return (raw ?? '').trim().toLowerCase() === 'auto' ? 'auto' : 'review';
}

/** Inside 9 am to 8 pm patient-local? If not, when the window next opens. */
export function sendWindow(now: Date, timeZone: string): { inside: boolean; nextStart: Date } {
  const local = localParts(now, timeZone);
  const { startHour, endHour } = SUMMARY_SEND_WINDOW;
  if (local.hour >= startHour && local.hour < endHour) return { inside: true, nextStart: now };
  if (local.hour < startHour) {
    return { inside: false, nextStart: localDateTimeToDate({ ...local, hour: startHour, minute: 0, second: 0 }, timeZone) };
  }
  // Tomorrow's calendar date, then 9 am local (safe across a DST change).
  const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  const nextStart = localDateTimeToDate(
    { year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate(), hour: startHour, minute: 0, second: 0 },
    timeZone
  );
  return { inside: false, nextStart };
}
