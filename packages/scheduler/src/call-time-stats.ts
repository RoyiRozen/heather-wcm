/**
 * Deterministic call-time statistics (CC-15, layer 1 of 2).
 *
 * Buckets a patient's historical call attempts by patient-local weekday and
 * daypart, tracking answer rate AND post-pickup engagement quality
 * (`engagementScore` from interaction checklists). This auditable layer is the
 * only quantitative input the Fable rubric engine (layer 2) reasons over — the
 * model never re-derives numbers from raw rows, so every rubric can be traced
 * back to the exact stats snapshot stored on the row.
 */

import { and, desc, eq, gte, isNotNull, or, isNull } from 'drizzle-orm';
import { db } from '../../storage/src/db';
import { interactionChecklists } from '../../storage/src/schema';
import { localParts } from './cadence-guardrails';

export const DEFAULT_PATIENT_TIMEZONE = 'America/New_York';

export const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

export const DAYPARTS = [
  { key: 'morning', startHour: 8, endHour: 12 },
  { key: 'afternoon', startHour: 12, endHour: 17 },
  { key: 'evening', startHour: 17, endHour: 21 },
] as const;
export type DaypartKey = (typeof DAYPARTS)[number]['key'];

/** Checklist outcomes where the patient picked up (engagement is measurable). */
const REACHED_OUTCOMES = new Set(['completed', 'partial', 'escalated', 'refused']);

export interface CallAttemptSample {
  at: Date;
  outcome: string; // interaction_outcome: completed|partial|no_answer|voicemail|refused|escalated
  engagementScore: number | null; // 0-100, null when not scored
  engagementNote: string | null; // scoreExplanation.engagement, when present
}

export interface CallTimeBucket {
  weekday: WeekdayKey;
  daypart: DaypartKey;
  attempts: number;
  reached: number;
  answerRate: number; // 0-1
  avgEngagement: number | null; // mean engagementScore of reached+scored calls
}

export interface CallTimeStats {
  timezone: string;
  totalAttempts: number;
  totalReached: number;
  overallAnswerRate: number;
  overallAvgEngagement: number | null;
  outsideQuietHoursAttempts: number; // attempts landing outside 8:00-21:00 local
  buckets: CallTimeBucket[]; // only non-empty buckets, sorted best-first
  lastAttemptAt: string | null;
}

export function isReachedOutcome(outcome: string | null | undefined): boolean {
  return !!outcome && REACHED_OUTCOMES.has(outcome);
}

export function daypartForHour(hour: number): DaypartKey | null {
  const part = DAYPARTS.find((d) => hour >= d.startHour && hour < d.endHour);
  return part?.key ?? null;
}

function weekdayFromLocal(year: number, month: number, day: number): WeekdayKey {
  return WEEKDAY_KEYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

/**
 * Pure bucketing over attempt samples. Attempts outside the 8:00-21:00 local
 * calling window are counted (`outsideQuietHoursAttempts`) but excluded from
 * buckets — they should never have happened and would poison the rubric.
 */
export function bucketCallAttempts(
  samples: CallAttemptSample[],
  timezone: string = DEFAULT_PATIENT_TIMEZONE
): CallTimeStats {
  const map = new Map<string, CallTimeBucket & { engagementSum: number; engagementCount: number }>();
  let totalReached = 0;
  let engagementSum = 0;
  let engagementCount = 0;
  let outsideQuietHoursAttempts = 0;
  let lastAttemptAt: Date | null = null;

  for (const sample of samples) {
    if (!lastAttemptAt || sample.at.getTime() > lastAttemptAt.getTime()) {
      lastAttemptAt = sample.at;
    }
    const reached = isReachedOutcome(sample.outcome);
    if (reached) {
      totalReached++;
      if (sample.engagementScore !== null && Number.isFinite(sample.engagementScore)) {
        engagementSum += sample.engagementScore;
        engagementCount++;
      }
    }

    const local = localParts(sample.at, timezone);
    const daypart = daypartForHour(local.hour);
    if (!daypart) {
      outsideQuietHoursAttempts++;
      continue;
    }
    const weekday = weekdayFromLocal(local.year, local.month, local.day);
    const key = `${weekday}:${daypart}`;
    const bucket =
      map.get(key) ??
      ({
        weekday,
        daypart,
        attempts: 0,
        reached: 0,
        answerRate: 0,
        avgEngagement: null,
        engagementSum: 0,
        engagementCount: 0,
      } as CallTimeBucket & { engagementSum: number; engagementCount: number });
    bucket.attempts++;
    if (reached) {
      bucket.reached++;
      if (sample.engagementScore !== null && Number.isFinite(sample.engagementScore)) {
        bucket.engagementSum += sample.engagementScore;
        bucket.engagementCount++;
      }
    }
    map.set(key, bucket);
  }

  const buckets: CallTimeBucket[] = Array.from(map.values())
    .map((b) => ({
      weekday: b.weekday,
      daypart: b.daypart,
      attempts: b.attempts,
      reached: b.reached,
      answerRate: b.attempts > 0 ? Number((b.reached / b.attempts).toFixed(3)) : 0,
      avgEngagement:
        b.engagementCount > 0 ? Number((b.engagementSum / b.engagementCount).toFixed(1)) : null,
    }))
    // Best-first: answer rate, then engagement, then evidence volume.
    .sort(
      (a, b) =>
        b.answerRate - a.answerRate ||
        (b.avgEngagement ?? -1) - (a.avgEngagement ?? -1) ||
        b.attempts - a.attempts
    );

  return {
    timezone,
    totalAttempts: samples.length,
    totalReached,
    overallAnswerRate:
      samples.length > 0 ? Number((totalReached / samples.length).toFixed(3)) : 0,
    overallAvgEngagement:
      engagementCount > 0 ? Number((engagementSum / engagementCount).toFixed(1)) : null,
    outsideQuietHoursAttempts,
    buckets,
    lastAttemptAt: lastAttemptAt ? lastAttemptAt.toISOString() : null,
  };
}

/**
 * Load a patient's recent call-attempt history from interaction checklists
 * (one row per call attempt, carrying outcome + engagement score). SMS rows
 * are excluded; legacy rows with a null channel are kept.
 */
export async function collectCallAttemptSamples(
  patientId: string,
  options: { lookbackDays?: number; limit?: number } = {}
): Promise<CallAttemptSample[]> {
  const lookbackDays = options.lookbackDays ?? 90;
  const limit = options.limit ?? 200;
  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({
      startedAt: interactionChecklists.startedAt,
      outcome: interactionChecklists.outcome,
      engagementScore: interactionChecklists.engagementScore,
      scoreExplanation: interactionChecklists.scoreExplanation,
      channel: interactionChecklists.channel,
    })
    .from(interactionChecklists)
    .where(
      and(
        eq(interactionChecklists.patientId, patientId),
        isNotNull(interactionChecklists.outcome),
        gte(interactionChecklists.startedAt, since),
        or(eq(interactionChecklists.channel, 'call'), isNull(interactionChecklists.channel))
      )
    )
    .orderBy(desc(interactionChecklists.startedAt))
    .limit(limit);

  return rows.map((row) => {
    const explanation = (row.scoreExplanation ?? {}) as Record<string, unknown>;
    const engagementNote =
      typeof explanation.engagement === 'string' && explanation.engagement.trim()
        ? explanation.engagement.trim()
        : null;
    const score = row.engagementScore !== null ? Number(row.engagementScore) : null;
    return {
      at: row.startedAt,
      outcome: row.outcome as string,
      engagementScore: score !== null && Number.isFinite(score) ? score : null,
      engagementNote,
    };
  });
}
