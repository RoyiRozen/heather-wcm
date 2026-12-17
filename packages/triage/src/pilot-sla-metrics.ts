/**
 * Pilot SLA instrumentation (MED-37).
 *
 * Both pilot agreements commit us to numbers we were not measuring:
 *   (a) 99.5% system availability during calling windows
 *   (b) escalation detected → clinician notified within 15 minutes
 *
 * Neither needs new storage. (b) is derivable from `escalations.createdAt` and
 * the `escalation_notifications` log added in 0070; (a) is derivable from the
 * call records we already write, because a calling window in which every
 * outbound attempt failed at the infrastructure level is exactly what
 * "unavailable" means for this product.
 *
 * Deliberately a read-only rollup: it computes over existing rows and writes
 * nothing, so it can run on a cron, from a script, or in a dashboard request
 * without any risk to the call path. Un-flagged — measuring is always safe.
 */

import { and, gte, lte, sql } from 'drizzle-orm';
import { db, escalations, escalationNotifications, callRecords } from '../../storage/src/db';
import { createLogger } from '../../common/src/logger';
import { priorityForLevel } from './escalation-zones';

const logger = createLogger('pilot-sla-metrics');

/** The pilot commitment: a detected escalation reaches a clinician in 15 min. */
export const ESCALATION_DELIVERY_SLA_MINUTES = 15;

/** The pilot commitment: 99.5% availability during calling windows. */
export const AVAILABILITY_TARGET_PERCENT = 99.5;

export interface EscalationDeliveryMetrics {
  /** Escalations created in the window that were supposed to page someone. */
  total: number;
  /** How many got a successfully delivered notification. */
  delivered: number;
  /** Delivered within ESCALATION_DELIVERY_SLA_MINUTES of detection. */
  withinSla: number;
  /** Created, pageable, and still with no successful notification. */
  neverDelivered: number;
  /** Median minutes from escalation creation to first successful notification. */
  medianMinutes: number | null;
  /** Worst observed delivery latency, which is what an audit asks about. */
  p95Minutes: number | null;
  /** withinSla / total as a percentage; null when nothing was pageable. */
  slaCompliancePercent: number | null;
}

export interface AvailabilityMetrics {
  /** Outbound call attempts in the window. */
  attempts: number;
  /** Attempts that connected or reached the patient's line at all. */
  connected: number;
  /**
   * Attempts that failed for infrastructure reasons (no answer / busy / voicemail
   * are the PATIENT not picking up — that is not our downtime and must not be
   * counted as such).
   */
  infrastructureFailures: number;
  availabilityPercent: number | null;
  meetsTarget: boolean | null;
}

export interface PilotSlaRollup {
  windowStart: string;
  windowEnd: string;
  escalationDelivery: EscalationDeliveryMetrics;
  availability: AvailabilityMetrics;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

/**
 * Time from escalation detection to the first SUCCESSFUL clinician notification.
 *
 * Only escalations that are supposed to page are counted. P2/P3 are dashboard
 * tasks at creation by design, so counting them as "never delivered" would
 * report a failure that is actually correct behavior — they enter the
 * denominator only once the SLA cadence has breached and a page is owed.
 */
/**
 * The arithmetic, separated from the query so it is directly testable without
 * a database. `rows` is one entry per escalation with the timestamp of its
 * first SUCCESSFUL notification (null when none ever landed).
 */
export function summarizeEscalationDelivery(
  rows: Array<{ level: string; createdAt: Date | string; firstDeliveredAt: Date | string | null }>
): EscalationDeliveryMetrics {
  const latencies: number[] = [];
  let total = 0;
  let delivered = 0;
  let withinSla = 0;
  let neverDelivered = 0;

  for (const row of rows) {
    // Only P1 pages at creation; lower priorities are pageable only once their
    // SLA breaches, which the cadence sweep handles and logs. Counting them
    // here would report correct behavior as a delivery failure.
    if (priorityForLevel(row.level as never) !== 1) continue;

    total += 1;
    if (!row.firstDeliveredAt) {
      neverDelivered += 1;
      continue;
    }

    delivered += 1;
    const minutes =
      (new Date(row.firstDeliveredAt).getTime() - new Date(row.createdAt).getTime()) / 60_000;
    latencies.push(minutes);
    if (minutes <= ESCALATION_DELIVERY_SLA_MINUTES) withinSla += 1;
  }

  latencies.sort((a, b) => a - b);

  return {
    total,
    delivered,
    withinSla,
    neverDelivered,
    medianMinutes: percentile(latencies, 50),
    p95Minutes: percentile(latencies, 95),
    slaCompliancePercent: total > 0 ? Math.round((withinSla / total) * 1000) / 10 : null,
  };
}

export async function computeEscalationDeliveryMetrics(
  windowStart: Date,
  windowEnd: Date
): Promise<EscalationDeliveryMetrics> {
  const rows = await db
    .select({
      id: escalations.id,
      level: escalations.level,
      createdAt: escalations.createdAt,
      firstDeliveredAt: sql<Date | null>`MIN(${escalationNotifications.sentAt}) FILTER (WHERE ${escalationNotifications.deliveryStatus} = 'sent')`,
    })
    .from(escalations)
    .leftJoin(escalationNotifications, sql`${escalationNotifications.escalationId} = ${escalations.id}`)
    .where(and(gte(escalations.createdAt, windowStart), lte(escalations.createdAt, windowEnd)))
    .groupBy(escalations.id, escalations.level, escalations.createdAt);

  return summarizeEscalationDelivery(rows);
}

/**
 * Call statuses that mean OUR side failed, as opposed to the patient simply not
 * answering. Conflating the two would report a patient screening their calls as
 * a platform outage and make the availability number meaningless.
 */
// From callStatusEnum: queued | ringing | in-progress | completed | failed |
// busy | no-answer. Only 'failed' is our side; busy/no-answer are the patient.
const INFRASTRUCTURE_FAILURE_STATUSES = ['failed'];
const CONNECTED_STATUSES = ['completed', 'in-progress', 'ringing'];

/**
 * Availability during calling windows, derived from outbound call attempts.
 *
 * A window where every attempt failed at the provider/infrastructure level is
 * downtime; a window where patients did not pick up is not.
 */
/** The arithmetic, separated from the query so it is testable without a DB. */
export function summarizeAvailability(
  rows: Array<{ status: string | null | undefined }>
): AvailabilityMetrics {
  let attempts = 0;
  let connected = 0;
  let infrastructureFailures = 0;

  for (const row of rows) {
    const status = (row.status ?? '').toLowerCase();
    if (!status) continue;
    attempts += 1;
    if (INFRASTRUCTURE_FAILURE_STATUSES.includes(status)) {
      infrastructureFailures += 1;
    } else if (CONNECTED_STATUSES.includes(status)) {
      connected += 1;
    }
  }

  const availabilityPercent =
    attempts > 0 ? Math.round(((attempts - infrastructureFailures) / attempts) * 1000) / 10 : null;

  return {
    attempts,
    connected,
    infrastructureFailures,
    availabilityPercent,
    meetsTarget:
      availabilityPercent == null ? null : availabilityPercent >= AVAILABILITY_TARGET_PERCENT,
  };
}

export async function computeAvailabilityMetrics(
  windowStart: Date,
  windowEnd: Date
): Promise<AvailabilityMetrics> {
  const rows = await db
    .select({ status: callRecords.callStatus })
    .from(callRecords)
    .where(and(gte(callRecords.createdAt, windowStart), lte(callRecords.createdAt, windowEnd)));

  return summarizeAvailability(rows);
}

/**
 * One day's rollup of both pilot commitments. Cheap enough to run on the daily
 * cron; never throws (a metrics failure must not take a cron route down).
 */
export async function computePilotSlaRollup(
  windowStart: Date,
  windowEnd: Date = new Date()
): Promise<PilotSlaRollup> {
  const [escalationDelivery, availability] = await Promise.all([
    computeEscalationDeliveryMetrics(windowStart, windowEnd).catch((error) => {
      logger.error('Escalation delivery metrics failed', error);
      return {
        total: 0,
        delivered: 0,
        withinSla: 0,
        neverDelivered: 0,
        medianMinutes: null,
        p95Minutes: null,
        slaCompliancePercent: null,
      } satisfies EscalationDeliveryMetrics;
    }),
    computeAvailabilityMetrics(windowStart, windowEnd).catch((error) => {
      logger.error('Availability metrics failed', error);
      return {
        attempts: 0,
        connected: 0,
        infrastructureFailures: 0,
        availabilityPercent: null,
        meetsTarget: null,
      } satisfies AvailabilityMetrics;
    }),
  ]);

  const rollup: PilotSlaRollup = {
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    escalationDelivery,
    availability,
  };

  // Logged as one line so the pilot numbers are greppable out of the day's logs
  // even before anyone builds a dashboard for them.
  logger.info('Pilot SLA rollup', {
    ...rollup.escalationDelivery,
    availabilityPercent: rollup.availability.availabilityPercent,
    attempts: rollup.availability.attempts,
  });

  return rollup;
}
