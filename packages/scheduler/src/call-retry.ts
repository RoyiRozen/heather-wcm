/**
 * Adaptive call-retry ladder
 * ==========================
 * When an outbound protocol call does not reach the patient (no answer, busy,
 * voicemail, or carrier failure) we re-attempt on a benchmark back-off schedule
 * before giving up. The DEFAULT benchmark run today is 4 total tries:
 *
 *   initial call fails → attempt 2 in 10 minutes
 *   attempt 2 fails    → attempt 3 in 20 minutes
 *   attempt 3 fails    → attempt 4 in 60 minutes
 *   attempt 4 fails    → stop and raise an "unsuccessful contact" escalation
 *
 * The benchmark is a POLICY object (RetryBenchmark), not a hard-coded table, so
 * it can be expanded per protocol day from research (RETRY_BENCHMARK_BY_DAY) —
 * e.g. different cadences or preferred call windows on specific days of the
 * journey. Days without an override use DEFAULT_RETRY_BENCHMARK. A learned
 * per-patient rubric (best-time-scheduling.ts) can further shape the exact time.
 *
 * A retry is just another `scheduledProtocolTouchpoints` row cloned from the
 * failed call and scheduled in the future, so the existing protocol cron picks
 * it up and dials at the right time — no new execution path.
 */

import { and, eq } from 'drizzle-orm';
import { createLogger } from '../../common/src/logger';
import { db } from '../../storage/src/db';
import { scheduledProtocolTouchpoints } from '../../storage/src/schema';
import { withTelephonyOffSkip } from '../../storage/src/lib/telephony-off-touchpoints';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { callRubricRepository } from '../../storage/src/repositories/call-rubric-repository';
import { devPatientTestingRepository } from '../../storage/src/repositories/dev-patient-testing-repository';
import { maybeSendMissedCallSMS } from './missed-call-sms';
import {
  isBestTimeSchedulingEnabled,
  parseRubricWindows,
  shapeRetryTime,
} from './best-time-scheduling';

const logger = createLogger('call-retry');

/**
 * A retry "benchmark" = the call-back policy for a not-reached call: how many
 * total attempts to make and how long to wait before each one.
 *
 * `backoffMinutes` is keyed by how many attempts have already failed: `1` → the
 * initial call failed, so attempt 2 goes out after that many minutes.
 * `maxAttempts` is the total number of calls (initial + retries) before we give
 * up and raise an unsuccessful-contact escalation.
 *
 * `preferredWindows` is a forward-looking, per-day placeholder for the local
 * time-of-day a patient is most reachable on a given protocol day (from
 * research). It is NOT applied yet — the learned per-patient rubric in
 * best-time-scheduling.ts still does time-of-day shaping.
 */
export interface RetryBenchmark {
  maxAttempts: number;
  backoffMinutes: Record<number, number>;
  preferredWindows?: Array<{ startHour: number; endHour: number }>;
}

/**
 * The default benchmark run today: 4 total tries with a 10 / 20 / 60-minute
 * back-off, then escalate.
 *
 *   initial call fails → attempt 2 in 10 minutes
 *   attempt 2 fails    → attempt 3 in 20 minutes
 *   attempt 3 fails    → attempt 4 in 60 minutes
 *   attempt 4 fails    → stop and raise an "unsuccessful contact" escalation
 */
export const DEFAULT_RETRY_BENCHMARK: RetryBenchmark = {
  maxAttempts: 4,
  // ⚠️ TEMP TESTING OVERRIDE — fast 2/4/6-minute back-off so retries can be
  // verified quickly. Revert to the real benchmark { 1: 10, 2: 20, 3: 60 }
  // before shipping. (Requested 2026-07-17.)
  backoffMinutes: { 1: 2, 2: 4, 3: 6 },
};

/**
 * Per-protocol-day benchmark overrides, keyed by day index (0 = protocol start
 * / discharge day). EMPTY for now: this is the single place a future,
 * research-driven policy plugs in a different call-back cadence (and preferred
 * call windows) for specific days of the journey. Any day without an entry
 * falls back to DEFAULT_RETRY_BENCHMARK.
 *
 * Example (once research lands):
 *   RETRY_BENCHMARK_BY_DAY[0] = { maxAttempts: 4, backoffMinutes: { 1: 5, 2: 15, 3: 45 },
 *                                 preferredWindows: [{ startHour: 10, endHour: 12 }] };
 */
export const RETRY_BENCHMARK_BY_DAY: Record<number, RetryBenchmark> = {};

/** Select the benchmark for a given protocol day, defaulting when unmapped. */
export function getRetryBenchmark(protocolDay?: number | null): RetryBenchmark {
  if (protocolDay != null && RETRY_BENCHMARK_BY_DAY[protocolDay]) {
    return RETRY_BENCHMARK_BY_DAY[protocolDay];
  }
  return DEFAULT_RETRY_BENCHMARK;
}

/** Whole days elapsed since the protocol start date (0 = start day). */
export function protocolDayFromStart(startDate: Date, now: Date = new Date()): number {
  const ms = now.getTime() - startDate.getTime();
  return Math.max(0, Math.floor(ms / 86_400_000));
}

/**
 * Back-compat aliases for the default benchmark (used by tests and older
 * callers). New code should read the benchmark via getRetryBenchmark().
 */
export const MAX_CALL_ATTEMPTS = DEFAULT_RETRY_BENCHMARK.maxAttempts;
export const RETRY_BACKOFF_MINUTES = DEFAULT_RETRY_BENCHMARK.backoffMinutes;

/** Call outcomes that mean we did NOT reach the patient and should retry. */
const NOT_REACHED_OUTCOMES = new Set(['no_answer', 'busy', 'voicemail', 'failed', 'wrong_number']);

export function isNotReachedOutcome(outcome: string | null | undefined): boolean {
  return !!outcome && NOT_REACHED_OUTCOMES.has(outcome);
}

export type RetryPlan =
  | { action: 'retry'; attemptNumber: number; delayMinutes: number }
  | { action: 'exhaust'; attemptNumber: number };

/**
 * Pure policy: given how many attempts have already failed and the active
 * benchmark, decide whether to schedule another attempt and when. Exhausts once
 * the benchmark's cap is hit or no back-off is defined for the next step.
 */
export function computeRetryPlan(
  attemptsSoFar: number,
  benchmark: RetryBenchmark = DEFAULT_RETRY_BENCHMARK
): RetryPlan {
  const delayMinutes = benchmark.backoffMinutes[attemptsSoFar];
  if (attemptsSoFar >= benchmark.maxAttempts || delayMinutes === undefined) {
    return { action: 'exhaust', attemptNumber: attemptsSoFar };
  }
  return { action: 'retry', attemptNumber: attemptsSoFar + 1, delayMinutes };
}

type ScheduledTouchpointRow = typeof scheduledProtocolTouchpoints.$inferSelect;

/** Identify the same logical call across attempts (template touchpoint, else purpose). */
function sameCall(a: ScheduledTouchpointRow, b: ScheduledTouchpointRow): boolean {
  if (a.touchpointId && b.touchpointId) return a.touchpointId === b.touchpointId;
  const ap = (a.definitionSnapshot as { purpose?: string } | null)?.purpose;
  const bp = (b.definitionSnapshot as { purpose?: string } | null)?.purpose;
  return !!ap && ap === bp;
}

/**
 * Handle a not-reached call outcome: schedule the next attempt on the back-off
 * ladder, or raise an "unsuccessful contact" escalation once attempts are
 * exhausted. No-op for outcomes that reached the patient.
 *
 * Call this AFTER the failed touchpoint's outcome has been recorded (so it is
 * counted as a completed, not-reached attempt).
 */
export async function handleCallAttemptOutcome(params: {
  patientProtocolId: string;
  scheduledTouchpointId: string;
  outcome: string;
}): Promise<{ action: 'retry_scheduled' | 'exhausted' | 'ignored'; attemptNumber?: number; nextAt?: Date }> {
  const { patientProtocolId, scheduledTouchpointId, outcome } = params;

  if (!isNotReachedOutcome(outcome)) {
    return { action: 'ignored' };
  }

  // Only retry while the protocol is still active.
  const protocol = await patientProtocolRepository.findById(patientProtocolId);
  if (!protocol || protocol.status !== 'active') {
    return { action: 'ignored' };
  }

  const [failed] = await db
    .select()
    .from(scheduledProtocolTouchpoints)
    .where(eq(scheduledProtocolTouchpoints.id, scheduledTouchpointId))
    .limit(1);
  if (!failed) {
    return { action: 'ignored' };
  }

  // Count failed attempts for THIS call (includes the just-recorded one).
  const completed = await db
    .select()
    .from(scheduledProtocolTouchpoints)
    .where(
      and(
        eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId),
        eq(scheduledProtocolTouchpoints.status, 'completed')
      )
    );
  const attemptsSoFar = completed.filter(
    (t) => isNotReachedOutcome(t.outcome) && sameCall(t, failed)
  ).length;

  // Schedule the retry relative to the patient's OWN clock. In production this is
  // real wall-clock time; only the dev time-travel harness sets a per-patient
  // simulated clock (the Simulated-time bar on the profile), and a real patient
  // never has one — so a production retry is unchanged. Without this, a retry
  // queued while a patient is being fast-forwarded lands on real "today" instead
  // of the simulated day, which drags every fired call onto Day 0 in the
  // Care-stage timeline. A row created under the sim clock is tagged so resetting
  // the clock can cancel it (leaving no real calls queued after a test).
  const simOverride = await devPatientTestingRepository
    .getTimeOverride(protocol.patientId)
    .catch(() => null);
  const patientNow = simOverride?.simulatedNow ?? new Date();

  // Pick the benchmark for the patient's current protocol day. Today every day
  // resolves to DEFAULT_RETRY_BENCHMARK (10/20/60, 4 tries); RETRY_BENCHMARK_BY_DAY
  // is where per-day research overrides will slot in.
  const protocolDay = protocol.startDate
    ? protocolDayFromStart(new Date(protocol.startDate), patientNow)
    : null;
  const benchmark = getRetryBenchmark(protocolDay);

  const plan = computeRetryPlan(attemptsSoFar, benchmark);

  if (plan.action === 'exhaust') {
    await createUnsuccessfulContactEscalation(protocol.patientId, attemptsSoFar, benchmark);
    logger.warn('Call attempts exhausted — unsuccessful contact escalation raised', {
      callflowEvent: 'schedule.retry.exhausted',
      patientProtocolId,
      patientId: protocol.patientId,
      attempts: attemptsSoFar,
    });
    return { action: 'exhausted', attemptNumber: attemptsSoFar };
  }

  let nextAt = new Date(patientNow.getTime() + plan.delayMinutes * 60_000);

  // CC-15: under FEATURE_BEST_TIME_SCHEDULING, clamp retries to calling hours
  // and snap late attempts (4-5) into the patient's learned answer window.
  // Flag OFF → nextAt is exactly the ladder time above. Best-effort: a rubric
  // read failure must never block the ladder.
  if (isBestTimeSchedulingEnabled()) {
    try {
      const rubric = await callRubricRepository.findByPatientId(protocol.patientId);
      const shaped = shapeRetryTime({
        baseline: nextAt,
        attemptNumber: plan.attemptNumber,
        windows: parseRubricWindows(rubric?.recommendedWindows),
        confidence: rubric?.confidence !== null && rubric?.confidence !== undefined
          ? Number(rubric.confidence)
          : null,
        timezone: rubric?.timezone,
      });
      if (shaped.shaped) {
        logger.info('Retry time shaped by best-time rubric', {
          callflowEvent: 'schedule.retry.best_time_shaped',
          patientProtocolId,
          patientId: protocol.patientId,
          attemptNumber: plan.attemptNumber,
          ladderAt: nextAt.toISOString(),
          shapedAt: shaped.at.toISOString(),
          reasons: shaped.reasons,
        });
        nextAt = shaped.at;
      }
    } catch (error) {
      logger.warn('Best-time shaping failed; using ladder time', {
        patientProtocolId,
        error: (error as Error)?.message,
      });
    }
  }

  await db.insert(scheduledProtocolTouchpoints).values(
    withTelephonyOffSkip({
      patientProtocolId,
      touchpointId: failed.touchpointId,
      scheduledAt: nextAt,
      status: 'pending' as const,
      attemptNumber: plan.attemptNumber,
      definitionSnapshot: failed.definitionSnapshot,
      isBlocked: false,
      ...(simOverride?.simulatedNow ? { result: { simClockCreated: true } } : {}),
    })
  );

  // CC-9: one courtesy "sorry I missed you" SMS per retry episode, on the FIRST
  // retryable outcome only (attemptsSoFar === 1). The snapshot marker on the
  // failed touchpoint guards against double-sends if this outcome is
  // re-processed (e.g. a webhook retry). Fully gated inside
  // maybeSendMissedCallSMS (flag + opt-out + TCPA); never blocks the ladder.
  if (attemptsSoFar === 1) {
    const snapshot = (failed.definitionSnapshot ?? {}) as Record<string, unknown>;
    if (!snapshot.missedCallSmsSentAt) {
      const smsOutcome = await maybeSendMissedCallSMS(protocol.patientId);
      if (smsOutcome === 'sent') {
        await db
          .update(scheduledProtocolTouchpoints)
          .set({
            definitionSnapshot: { ...snapshot, missedCallSmsSentAt: new Date().toISOString() },
          })
          .where(eq(scheduledProtocolTouchpoints.id, failed.id));
      }
    }
  }

  logger.info('Scheduled adaptive call retry', {
    callflowEvent: 'schedule.retry.armed',
    patientProtocolId,
    attemptNumber: plan.attemptNumber,
    delayMinutes: plan.delayMinutes,
    protocolDay,
    maxAttempts: benchmark.maxAttempts,
    nextAt: nextAt.toISOString(),
  });

  return { action: 'retry_scheduled', attemptNumber: plan.attemptNumber, nextAt };
}

async function createUnsuccessfulContactEscalation(
  patientId: string,
  attempts: number,
  benchmark: RetryBenchmark = DEFAULT_RETRY_BENCHMARK
): Promise<void> {
  try {
    const ladder = Object.values(benchmark.backoffMinutes).join(' / ');
    await escalationRepository.create({
      patientId,
      transcriptId: null,
      promptType: 'unsuccessful_contact',
      level: 'urgent',
      reason: `Unable to reach patient after ${attempts} call attempts (no answer). Automated retries exhausted.`,
      patientMessage: null,
      aiResponse: `Adaptive call-retry ladder exhausted after ${attempts} attempts (${ladder}-minute back-off).`,
      status: 'unreviewed',
      createdAt: new Date(),
    });
  } catch (error) {
    logger.error('Failed to create unsuccessful-contact escalation', error);
  }
}
