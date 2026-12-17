/**
 * Escalation SLA sweep (pilot P0-7) + after-hours prompt note (pilot P0-8).
 *
 * Protocol Aim 2 commits to clinician response within 15 min / 1 hr / 12 hr for
 * Priority 1/2/3. The sweep is invoked by the cron route
 * (`POST /api/cron/escalation-sla-sweep`) every few minutes.
 *
 * TWO behaviors live here, selected by ESCALATION_SLA_CADENCE_V2:
 *
 * OFF (default, legacy): P1 only, one-shot. An emergency escalation nobody has
 * acknowledged within `repageAfterMinutes` (10 min) is re-paged ONCE through
 * the same notification router as the original page. `repagedAt` guarantees at
 * most one re-page. Failed original pages are also retried.
 *
 * Both paths send through `buildGuardedClinicianPageSender` (P1-4, 2026-09-28),
 * the same guarded sender the original page uses. Before that the sweep passed
 * no sender, so every re-page was recorded as "no SMS provider" / failed.
 *
 * ON (cadence V2): all three levels, repeating until acknowledged.
 * - P1 was already paged at creation → re-notify every 10 min, up to 3 times,
 *   then advance a paging tier (the previous tier is not answering).
 * - P2/P3 are deliberately NOT paged at creation (dashboard task + courtesy
 *   notice by design). The SLA BREACH is what earns the first real page.
 * - Non-P1 notifications outside coverage hours are deferred: the sweep simply
 *   doesn't send, and picks the escalation up again on a later run once the
 *   window opens. A 1-hour P2 SLA must not page anyone at 3 AM.
 * - Acknowledgment stops everything instantly — `acknowledgedAt` is part of the
 *   candidate query, so an acked row is never a candidate again.
 *
 * Design notes:
 * - The cadence keeps NO state of its own: `escalation_notifications` (0070) is
 *   both the audit trail and the scheduler's memory.
 * - Concurrency: the log row is claimed BEFORE sending, and the unique
 *   (escalationId, sequence) index makes that first-writer-wins.
 * - The sweep NEVER creates escalation rows — it re-notifies existing ones.
 * - Never throws; returns a summary the cron route can report.
 */

import { createLogger } from '../../common/src/logger';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import type { Escalation } from '../../storage/src/db';
import { notifyEscalationContacts } from './escalation-notify';
import { buildGuardedClinicianPageSender } from './clinician-page-sender';
import { notificationStatusFromResult } from './clinician-sms';
import {
  ESCALATION_PRIORITY_POLICY,
  priorityForLevel,
  slaDeadlineForEscalation,
  type EscalationLevel,
} from './escalation-zones';
import { isWithinCoverageHours } from '../../common/src/coverage-hours';

/**
 * Has this escalation missed its clinician-response SLA? One definition, used
 * by the study-metrics "missed same-day" count and the population lens, so the
 * dashboard and the weekly pack can never disagree about what "missed" means.
 *
 * Breached = not acknowledged by the level's SLA deadline (still unacknowledged
 * past the deadline, or acknowledged after it). Deadline comes from
 * ESCALATION_PRIORITY_POLICY via escalation-zones (never re-derived here).
 */
export function isEscalationSlaBreached(
  escalation: Pick<Escalation, 'createdAt' | 'level' | 'acknowledgedAt'>,
  now: Date = new Date()
): boolean {
  const deadline = slaDeadlineForEscalation(
    new Date(escalation.createdAt),
    escalation.level as EscalationLevel
  );
  if (escalation.acknowledgedAt) {
    return new Date(escalation.acknowledgedAt).getTime() > deadline.getTime();
  }
  return now.getTime() > deadline.getTime();
}

/**
 * Verification action window (Laura's units, Wave 5): how long after the care
 * team confirms a disposition we wait before Heather calls back to ask whether
 * it happened. Per severity, because the destinations differ: an ER visit
 * takes hours; a same-day PCP slot is later the same day; a moderate-band plan
 * is typically next-day. Overridable per level via
 * VERIFICATION_ACTION_WINDOW_MINUTES_{EMERGENCY,URGENT,MODERATE}. The callback
 * itself is then clamped into the patient's calling window and the daily cap.
 */
export const VERIFICATION_ACTION_WINDOW_MINUTES: Record<EscalationLevel, number> = {
  emergency: 240, // 4 h — ED/911 visits resolve in hours, not minutes
  urgent: 360, //   6 h — same-day slot; ask that evening
  moderate: 1440, // 24 h — next-review-window plan; ask tomorrow
};

export function verificationActionWindowMinutes(level: EscalationLevel): number {
  const override = process.env[`VERIFICATION_ACTION_WINDOW_MINUTES_${level.toUpperCase()}`];
  const parsed = override ? Number.parseInt(override, 10) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return VERIFICATION_ACTION_WINDOW_MINUTES[level] ?? VERIFICATION_ACTION_WINDOW_MINUTES.urgent;
}

/** Minutes until breach (negative = already breached); null when acknowledged in time. */
export function slaMinutesRemaining(
  escalation: Pick<Escalation, 'createdAt' | 'level' | 'acknowledgedAt'>,
  now: Date = new Date()
): number | null {
  if (escalation.acknowledgedAt) return null;
  const deadline = slaDeadlineForEscalation(
    new Date(escalation.createdAt),
    escalation.level as EscalationLevel
  );
  return Math.round((deadline.getTime() - now.getTime()) / 60_000);
}

const logger = createLogger('escalation-sla');

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** SLA cadence V2 — see module doc. Default OFF = legacy one-shot P1 re-page. */
export function isSlaCadenceV2Enabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.ESCALATION_SLA_CADENCE_V2 || '').trim().toLowerCase()
  );
}

export interface SlaSweepSummary {
  scanned: number;
  repaged: number;
  repageFailures: number;
  errors: number;
  /** V2 only: notifications skipped because the coverage window is closed. */
  deferredAfterHours?: number;
  /** V2 only: cadence exhausted on a tier, so the next tier was paged. */
  tierAdvances?: number;
  /** ED pilot program: re-pages where nobody was paged on purpose (after hours, no ED roster). */
  repageSkipped?: number;
  /**
   * FEATURE_VERIFICATION_CALLBACK only: the verification-window pass that
   * rides on this same cron (no second cron). Absent when the flag is off.
   */
  verification?: VerificationSweepSummary;
  /**
   * FEATURE_ED_TRANSITIONS only: promise-at-risk bells raised on this tick.
   * Absent when the flag is off.
   */
  promisesAtRisk?: number;
}

/** Shape owned by escalation-verification.ts; mirrored here for the summary type. */
export interface VerificationSweepSummary {
  scanned: number;
  windowsElapsed: number;
  callbacksScheduled: number;
  callbacksDeferred: number;
  confirmed: number;
  exceptions: number;
  errors: number;
}

const ALL_LEVELS = ['emergency', 'urgent', 'moderate'] as const;
type SweepLevel = (typeof ALL_LEVELS)[number];

/**
 * ED pilot program (R1-16): a re-page that paged nobody on purpose (after
 * hours, no ED roster) records 'skipped' only over 'pending' or an earlier
 * 'skipped'. A page that landed ('sent') or really failed ('failed') keeps its
 * status, so a failed page never loses its red banner.
 */
export function skippedRepageMayOverwrite(current: string | null | undefined): boolean {
  return current !== 'sent' && current !== 'failed';
}

/**
 * R2 P2-4: when a re-page lands, which earlier statuses become 'sent'. Before
 * this program the legacy sweep repaired 'failed' and the cadence V2 sweep
 * 'failed' and 'pending'; both now also repair 'skipped' (an ED page held after
 * hours or for an empty ED roster that lands later must not still read "Not
 * paged"). 'skipped' only exists for ED patients, so heart failure is unchanged.
 */
export function repageLandedMayRepair(
  current: string | null | undefined,
  sweep: 'legacy' | 'cadence_v2'
): boolean {
  if (current === 'failed' || current === 'skipped') return true;
  return sweep === 'cadence_v2' && current === 'pending';
}

/**
 * Re-page unacknowledged escalations that are past their notification
 * threshold. Invoked by cron; safe to run concurrently at low frequency.
 *
 * With FEATURE_VERIFICATION_CALLBACK on, the verification-window pass runs
 * after the paging sweep on the same cron tick (additive; flag off → not
 * entered, summary unchanged).
 */
export async function sweepEscalationSlas(now: Date = new Date()): Promise<SlaSweepSummary> {
  const summary = isSlaCadenceV2Enabled()
    ? await sweepEscalationSlasV2(now)
    : await sweepEscalationSlasLegacy(now);

  try {
    // Lazy import: escalation-verification imports the action-window table
    // from this module, so a static import here would be a cycle.
    const { isVerificationCallbackEnabled, sweepVerificationWindows } = await import(
      './escalation-verification'
    );
    if (isVerificationCallbackEnabled()) {
      summary.verification = await sweepVerificationWindows(now);
    }
  } catch (error) {
    logger.error('Verification window sweep failed (non-blocking)', error);
    summary.errors += 1;
  }

  // ED transitions (ADD-A2 §5): the promise-at-risk pass rides this same cron
  // tick — no second cron, exactly like the verification sweep above. Additive
  // and non-blocking: it reads the action ledger and writes at most one bell
  // notification per handoff, and never touches an escalation, its paging, its
  // dedup or its notificationStatus.
  try {
    // The bell is check-then-create (hasPromiseAtRisk, then create), so two
    // sweeps at the same moment (Vercel Cron beside the in-process sweep) could
    // ring it twice. One sweep at a time for this pass only: paging above is
    // claimed row by row and never waits on this lease. A lease that cannot be
    // checked lets the pass run, as before.
    const { tryAcquireLease, releaseLease } = await import('../../storage/src/lib/job-lease');
    const owner = `sweep-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;
    const lease = await tryAcquireLease({ name: 'promise_at_risk_sweep', owner, ttlMs: 2 * 60_000 });
    if (lease !== 'held') {
      try {
        summary.promisesAtRisk = await sweepPromisesAtRisk(now);
      } finally {
        if (lease === 'acquired') await releaseLease({ name: 'promise_at_risk_sweep', owner });
      }
    }
  } catch (error) {
    logger.error('Promise-at-risk sweep failed (non-blocking)', error);
  }
  return summary;
}

/**
 * Raise ONE `promise_at_risk` bell for every handoff where Heather told the
 * patient a person would follow up, nobody has closed the linked item, and the
 * reason's window has elapsed (`PROMISE_AT_RISK_AFTER_MINUTES`: immediate for
 * an emergency red flag, 2h for urgent, 24h otherwise).
 *
 * Deduped per action id through `hasPromiseAtRisk`, the same payload-keyed
 * approach `hasTeachBackReview` uses, so a handoff that stays open across many
 * sweeps rings the bell once. Returns how many were raised; never throws.
 */
async function sweepPromisesAtRisk(now: Date): Promise<number> {
  const { isEdTransitionsEnabled } = await import('./coverage-status-tool');
  if (!isEdTransitionsEnabled()) return 0;

  const [
    { heatherActionRepository },
    { dashboardNotificationRepository },
    { PROMISE_AT_RISK_AFTER_MINUTES, isExceptionReason },
  ] = await Promise.all([
    import('../../storage/src/repositories/heather-action-repository'),
    import('../../storage/src/repositories/dashboard-notification-repository'),
    import('./exceptions'),
  ]);

  const open = await heatherActionRepository.listOpenPromisedHandoffs();
  let raised = 0;
  for (const action of open) {
    try {
      if (!action.promisedToPatientAt || action.promiseKeptAt) continue;
      if (!isExceptionReason(action.reason)) continue;
      const afterMinutes = PROMISE_AT_RISK_AFTER_MINUTES[action.reason];
      const dueAt = new Date(action.promisedToPatientAt).getTime() + afterMinutes * 60_000;
      if (now.getTime() < dueAt) continue;
      if (await dashboardNotificationRepository.hasPromiseAtRisk(action.id)) continue;

      const patient = await patientRepository.findById(action.patientId).catch(() => undefined);
      await dashboardNotificationRepository.create({
        type: 'promise_at_risk',
        title: 'A promise to a patient is at risk',
        // The row's own de-identified proposed action is what the navigator
        // needs; no patient-identifying text is added here.
        body: `Heather told a patient someone would follow up (${action.reason}) and nobody has closed it yet. ${action.proposedAction ?? ''}`.trim(),
        link: `/clinician-dashboard/patient/${action.patientId}`,
        recipientRole: 'case_manager',
        actorName: 'Heather',
        payload: {
          organizationId: patient?.organizationId ?? null,
          patientId: action.patientId,
          actionId: action.id,
          reason: action.reason,
        },
      });
      raised += 1;
    } catch (error) {
      logger.error('Failed to raise one promise-at-risk notification (non-blocking)', error, {
        actionId: action.id,
      });
    }
  }
  if (raised > 0) logger.info('Promise-at-risk notifications raised', { raised });
  return raised;
}

/* -------------------------------------------------------------------------
 * Legacy one-shot P1 sweep (flag OFF). Behavior is intentionally unchanged,
 * except that re-pages now carry the guarded sender (P1-4).
 * ---------------------------------------------------------------------- */

async function sweepEscalationSlasLegacy(now: Date): Promise<SlaSweepSummary> {
  const summary: SlaSweepSummary = { scanned: 0, repaged: 0, repageFailures: 0, errors: 0 };

  const repageAfterMinutes = ESCALATION_PRIORITY_POLICY.emergency.repageAfterMinutes ?? 10;
  const cutoff = new Date(now.getTime() - repageAfterMinutes * 60_000);

  let candidates;
  try {
    candidates = await escalationRepository.findEmergenciesNeedingRepage(cutoff);
  } catch (error) {
    logger.error('SLA sweep: failed to load candidates', error);
    summary.errors += 1;
    return summary;
  }

  summary.scanned = candidates.length;

  for (const escalation of candidates) {
    try {
      // Claim first (idempotency) — if another sweep instance already claimed
      // this row, skip it.
      const claimed = await escalationRepository.markRepaged(escalation.id, now);
      if (!claimed) continue;

      const patient = await patientRepository.findById(escalation.patientId);
      if (!patient) {
        logger.error('SLA sweep: escalation patient not found', {
          escalationId: escalation.id,
          patientId: escalation.patientId,
        });
        summary.errors += 1;
        continue;
      }

      const patientName =
        [patient.firstName, patient.lastName].filter(Boolean).join(' ') || 'Patient';

      // P1-4: the same guarded sender the original page used (demo dial guard
      // + sendSMSWithRetry). Without it every re-page was "no SMS provider".
      const sendSMS = await buildGuardedClinicianPageSender({
        patientId: patient.id,
        organizationId: patient.organizationId,
        escalationId: escalation.id,
        logger,
      });

      const result = await notifyEscalationContacts({
        patientId: patient.id,
        patientName,
        patientPhone: patient.phone ?? '',
        level: escalation.level,
        reason: `[RE-PAGE — unacknowledged for ${repageAfterMinutes}+ min] ${escalation.reason}`,
        sendSMS,
      });

      const status = notificationStatusFromResult(result);
      if (status === 'skipped') {
        // ED pilot program: nobody paged on purpose (after hours, or no ED
        // roster). Not a delivery failure; a status that already says the
        // page landed is never downgraded.
        summary.repageSkipped = (summary.repageSkipped ?? 0) + 1;
        if (skippedRepageMayOverwrite(escalation.notificationStatus)) {
          await escalationRepository.setNotificationStatus(escalation.id, 'skipped', result.skipReason ?? null);
        }
      } else if (status === 'sent') {
        summary.repaged += 1;
        // A successful re-page also repairs a previously failed page status so
        // the dashboard banner reflects reality. R2 P2-4: a page that was
        // skipped (after hours, no ED roster) and lands now is "sent" too, not
        // "Not paged". Heart failure rows are never skipped, so HF is unchanged.
        if (repageLandedMayRepair(escalation.notificationStatus, 'legacy')) {
          await escalationRepository.setNotificationStatus(escalation.id,'sent');
        }
      } else {
        summary.repageFailures += 1;
        // A failed RE-page never downgrades a page that already landed: the
        // escalation WAS paged, so a `sent` status stays `sent` (P1-4). The
        // failure is still counted and logged below.
        const keptSent = escalation.notificationStatus === 'sent';
        if (!keptSent) {
          await escalationRepository.setNotificationStatus(escalation.id,'failed');
        }
        logger.error('SLA sweep: re-page delivery failed — P1 escalation still unacknowledged', {
          escalationId: escalation.id,
          patientId: escalation.patientId,
          notificationStatusKeptSent: keptSent,
        });
      }
    } catch (error) {
      summary.errors += 1;
      logger.error('SLA sweep: error processing escalation', {
        escalationId: escalation.id,
        error,
      });
    }
  }

  if (summary.scanned > 0) {
    logger.info('SLA sweep complete', { ...summary });
  }
  return summary;
}

/* -------------------------------------------------------------------------
 * Cadence V2 (flag ON).
 * ---------------------------------------------------------------------- */

/**
 * When the Nth cadence notification for an escalation becomes due.
 *
 * P1 was paged at creation, so notification #0 is due one renotify interval
 * after creation. P2/P3 were not paged at all, so their notification #0 is due
 * at the SLA breach; subsequent ones follow the renotify interval.
 */
export function nextNotificationDueAt(
  createdAt: Date,
  level: SweepLevel,
  sentCount: number
): Date | null {
  const policy = ESCALATION_PRIORITY_POLICY[level];
  if (!policy) return null;
  if (sentCount >= policy.maxRenotifies) return null;

  const priority = priorityForLevel(level);
  const interval = policy.renotifyEveryMinutes;

  // First notification: P1 one interval after creation; P2/P3 at SLA breach.
  const firstOffsetMinutes = priority === 1 ? (interval ?? policy.slaMinutes) : policy.slaMinutes;

  if (sentCount === 0) {
    return new Date(createdAt.getTime() + firstOffsetMinutes * 60_000);
  }

  // Subsequent notifications need a repeat interval; without one the level is
  // single-shot (P3) and `sentCount >= maxRenotifies` above already stopped it.
  if (interval == null) return null;
  return new Date(createdAt.getTime() + (firstOffsetMinutes + interval * sentCount) * 60_000);
}

async function sweepEscalationSlasV2(now: Date): Promise<SlaSweepSummary> {
  const summary: SlaSweepSummary = {
    scanned: 0,
    repaged: 0,
    repageFailures: 0,
    errors: 0,
    deferredAfterHours: 0,
    tierAdvances: 0,
  };

  const withinCoverage = isWithinCoverageHours(now);

  for (const level of ALL_LEVELS) {
    const policy = ESCALATION_PRIORITY_POLICY[level];
    if (!policy) continue;

    // Cheapest possible pre-filter: nothing created after the earliest
    // possible due time can be due yet. The exact per-row decision happens
    // below against the notification log.
    const priority = priorityForLevel(level);
    const earliestOffsetMinutes =
      priority === 1 ? (policy.renotifyEveryMinutes ?? policy.slaMinutes) : policy.slaMinutes;
    const cutoff = new Date(now.getTime() - earliestOffsetMinutes * 60_000);

    let candidates: Escalation[];
    try {
      candidates = await escalationRepository.findEscalationsPastNotifyThreshold(level, cutoff);
    } catch (error) {
      logger.error('SLA sweep V2: failed to load candidates', error, { level });
      summary.errors += 1;
      continue;
    }

    summary.scanned += candidates.length;

    for (const escalation of candidates) {
      try {
        const handled = await processCadenceCandidate(escalation, level, now, withinCoverage, summary);
        if (!handled) continue;
      } catch (error) {
        summary.errors += 1;
        logger.error('SLA sweep V2: error processing escalation', {
          escalationId: escalation.id,
          error,
        });
      }
    }
  }

  if (summary.scanned > 0) {
    logger.info('SLA sweep V2 complete', { ...summary });
  }
  return summary;
}

/** Returns true when a notification was attempted for this escalation. */
async function processCadenceCandidate(
  escalation: Escalation,
  level: SweepLevel,
  now: Date,
  withinCoverage: boolean,
  summary: SlaSweepSummary
): Promise<boolean> {
  const priority = priorityForLevel(level);

  const state = await escalationRepository.getNotificationState(escalation.id);
  const dueAt = nextNotificationDueAt(escalation.createdAt, level, state.count);
  if (!dueAt) {
    // Cadence exhausted for this tier. P1 advances to the next paging tier once;
    // lower priorities stop (the dashboard task carries them from here).
    if (priority === 1 && state.count > 0 && state.maxTier === 0) {
      return await sendCadenceNotification({
        escalation,
        level,
        sequence: state.count,
        kind: 'tier_advance',
        tier: state.maxTier + 1,
        now,
        summary,
      });
    }
    return false;
  }

  if (dueAt.getTime() > now.getTime()) return false;

  // After-hours deferral: P1 pages regardless (a red flag at 3 AM is why the
  // on-call phone exists); P2/P3 wait for the next coverage window. No state is
  // written, so the next in-hours sweep finds the row and sends then.
  if (priority !== 1 && !withinCoverage) {
    summary.deferredAfterHours = (summary.deferredAfterHours ?? 0) + 1;
    return false;
  }

  return await sendCadenceNotification({
    escalation,
    level,
    sequence: state.count,
    kind: state.count === 0 && priority !== 1 ? 'initial' : 'renotify',
    tier: state.maxTier,
    now,
    summary,
  });
}

async function sendCadenceNotification(opts: {
  escalation: Escalation;
  level: SweepLevel;
  sequence: number;
  kind: 'initial' | 'renotify' | 'tier_advance';
  tier: number;
  now: Date;
  summary: SlaSweepSummary;
}): Promise<boolean> {
  const { escalation, level, sequence, kind, tier, now, summary } = opts;

  // Claim BEFORE sending — a concurrent sweep computing the same sequence loses
  // the unique-index race and skips, so nobody is paged twice.
  const claim = await escalationRepository.claimNotification({
    escalationId: escalation.id,
    sequence,
    kind,
    channel: 'sms',
    tier,
    sentAt: now,
  });
  if (!claim) return false;

  const patient = await patientRepository.findById(escalation.patientId);
  if (!patient) {
    logger.error('SLA sweep V2: escalation patient not found', {
      escalationId: escalation.id,
      patientId: escalation.patientId,
    });
    await escalationRepository.settleNotification(claim.id, 'failed', 'patient not found');
    summary.errors += 1;
    return true;
  }

  const patientName = [patient.firstName, patient.lastName].filter(Boolean).join(' ') || 'Patient';
  const policy = ESCALATION_PRIORITY_POLICY[level];

  // P1-4: same guarded sender as the original page (see the legacy sweep).
  const sendSMS = await buildGuardedClinicianPageSender({
    patientId: patient.id,
    organizationId: patient.organizationId,
    escalationId: escalation.id,
    logger,
  });

  const result = await notifyEscalationContacts({
    patientId: patient.id,
    patientName,
    patientPhone: patient.phone ?? '',
    level: escalation.level,
    reason: `${cadencePrefix(kind, policy.slaMinutes, tier)} ${escalation.reason}`,
    startTier: tier,
    sendSMS,
  });

  const status = notificationStatusFromResult(result);
  const recipientSummary = result.skipReason
    ? `not paged: ${result.skipReason} (tier ${tier})`
    : `${result.sent}/${result.attempted} delivered (tier ${tier})`;
  await escalationRepository.settleNotification(claim.id, status, recipientSummary);

  if (status === 'skipped') {
    // ED pilot program: nobody paged on purpose. Not a failure, never a
    // downgrade of a page that already landed.
    summary.repageSkipped = (summary.repageSkipped ?? 0) + 1;
    if (skippedRepageMayOverwrite(escalation.notificationStatus)) {
      await escalationRepository.setNotificationStatus(escalation.id, 'skipped', result.skipReason ?? null);
    }
  } else if (status === 'sent') {
    summary.repaged += 1;
    if (kind === 'tier_advance') {
      summary.tierAdvances = (summary.tierAdvances ?? 0) + 1;
    }
    // A successful page repairs a previously failed status so the dashboard
    // banner reflects reality (R2 P2-4: and a skipped one).
    if (repageLandedMayRepair(escalation.notificationStatus, 'cadence_v2')) {
      await escalationRepository.setNotificationStatus(escalation.id, 'sent');
    }
  } else {
    summary.repageFailures += 1;
    // Never downgrade a `sent` status (P1-4): an earlier page landed. The
    // failure stays visible on the notification log row settled above.
    const keptSent = escalation.notificationStatus === 'sent';
    if (!keptSent) {
      await escalationRepository.setNotificationStatus(escalation.id, 'failed');
    }
    logger.error('SLA sweep V2: notification delivery failed — escalation still unacknowledged', {
      escalationId: escalation.id,
      patientId: escalation.patientId,
      level,
      kind,
      tier,
      notificationStatusKeptSent: keptSent,
    });
  }
  return true;
}

function cadencePrefix(
  kind: 'initial' | 'renotify' | 'tier_advance',
  slaMinutes: number,
  tier: number
): string {
  if (kind === 'initial') {
    const window = slaMinutes >= 60 ? `${Math.round(slaMinutes / 60)}h` : `${slaMinutes} min`;
    return `[SLA BREACH — unacknowledged for ${window}]`;
  }
  if (kind === 'tier_advance') {
    return `[ESCALATED TO BACKUP ON-CALL (tier ${tier}) — still unacknowledged]`;
  }
  return '[RE-PAGE — still unacknowledged]';
}

/** Re-exports so triage consumers get coverage utilities from one place (P0-8). */
export { isWithinCoverageHours };
export { AFTER_HOURS_PROMPT_NOTE, getCoverageConfig } from '../../common/src/coverage-hours';
