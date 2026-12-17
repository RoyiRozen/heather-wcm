/**
 * Study metrics routes (pilot P1)
 *
 * One endpoint that assembles the weekly governance packet for the CTP study
 * (IRB 26-04030153): enrollment/engagement (Aim 1 / H1), escalation volume,
 * SLA compliance and page-delivery health (Aim 2 / H4–H5), alert burden per
 * patient-week, rating coverage (H2), and opt-outs. Descriptive only — the
 * analysis plan lives with the study team; this powers the dashboard panel.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import { db } from '../../../../packages/storage/src/db';
import { transcriptReviewRepository } from '../../../../packages/storage/src/repositories/transcript-review-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { ESCALATION_PRIORITY_POLICY } from '../../../../packages/triage/src/escalation-zones';
import { computeRequirementFunnel } from '../../../../packages/triage/src/appointment-funnel';
import { loadLauraUnits } from '../metrics/laura-units-loader';
import { loadResolutionLedger } from '../metrics/resolution-ledger-loader';
import { isFeatureEnabled } from '../lib/feature-flags';

const logger = createLogger('study-metrics-routes');
const router = express.Router();

/**
 * Parse the period for the pilot endpoint. `days` (1–90, default 7) counts
 * back from `end` (ISO, default now). Returns [start, end).
 */
export function parsePilotPeriod(query: { days?: unknown; end?: unknown }, now: Date = new Date()) {
  const days = Math.min(Math.max(Number(query.days) || 7, 1), 90);
  const endCandidate = typeof query.end === 'string' ? new Date(query.end) : now;
  const end = Number.isNaN(endCandidate.getTime()) ? now : endCandidate;
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return { start, end, days };
}

/**
 * GET /api/study-metrics/pilot
 * Laura's units — appropriate escalations, missed same-day, resolved
 * outpatient, verified closure, autonomous resolution, coverage, effort —
 * for the caller's org scope over [end - days, end). Read-only.
 * Query: days (1–90, default 7), end (ISO, default now).
 */
router.get('/pilot', requireAuth, resolveOrgScope, async (req: Request, res: Response) => {
  try {
    const { start, end } = parsePilotPeriod(req.query as { days?: unknown; end?: unknown });
    const organizationIds = scopeOrgIds(req);
    const units = await loadLauraUnits({ start, end, organizationIds });

    let edMetrics:
      | {
          resolutionLedgerTotals: Awaited<ReturnType<typeof loadResolutionLedger>>['totals'];
          requirementFunnel: ReturnType<typeof computeRequirementFunnel>;
        }
      | undefined;
    // Unscoped and multi-org callers omit these fields: aggregation semantics
    // across organizations are not defined, so selecting an org would be unsafe.
    if (
      isFeatureEnabled('FEATURE_ED_TRANSITIONS') &&
      organizationIds?.length === 1
    ) {
      const organizationId = organizationIds[0];
      const [ledger, requirements] = await Promise.all([
        loadResolutionLedger({ organizationId, from: start, to: end }),
        followupRequirementRepository.findCreatedInPeriod({
          start,
          end,
          organizationIds: [organizationId],
        }),
      ]);
      edMetrics = {
        resolutionLedgerTotals: ledger.totals,
        requirementFunnel: computeRequirementFunnel(
          requirements.map((requirement) => ({
            id: requirement.id,
            requirementType: requirement.requirementType,
            status: requirement.status,
            dueBy: requirement.dueBy,
            statusChangedAt: requirement.statusChangedAt,
          }))
        ),
      };
    }

    res.json({
      generatedAt: new Date().toISOString(),
      lauraUnits: units,
      ...(edMetrics ?? {}),
    });
  } catch (error) {
    logger.error('Failed to compute pilot (Laura-unit) metrics', error);
    res.status(500).json({ error: 'Failed to compute pilot metrics' });
  }
});

async function countRow(query: ReturnType<typeof sql>): Promise<Record<string, unknown>> {
  const result = await db.execute(query);
  const rows = (result as { rows?: Record<string, unknown>[] }).rows ?? (result as unknown as Record<string, unknown>[]);
  return rows[0] ?? {};
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * GET /api/study-metrics
 * Optional query: days (default 7) — window for "recent" figures.
 */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // Enrollment & opt-outs
    const patientsRow = await countRow(sql`
      SELECT
        count(*) FILTER (WHERE opt_out_at IS NULL) AS active_patients,
        count(*) FILTER (WHERE opt_out_at IS NOT NULL) AS opted_out
      FROM patients
    `);

    // Contact attempts & success (Aim 1 / H1) from ai_interactions
    const contactsRow = await countRow(sql`
      SELECT
        count(*) AS attempts,
        count(*) FILTER (WHERE status = 'completed') AS completed,
        count(*) FILTER (WHERE status = 'patient_unreachable') AS unreachable,
        count(*) FILTER (WHERE started_at >= ${windowStart}) AS attempts_recent,
        count(*) FILTER (WHERE status = 'completed' AND started_at >= ${windowStart}) AS completed_recent
      FROM ai_interactions
    `);

    // Protocol touchpoint completion (protocol-step-reached / completion status)
    const touchpointsRow = await countRow(sql`
      SELECT
        count(*) AS scheduled,
        count(*) FILTER (WHERE status = 'completed') AS completed,
        count(*) FILTER (WHERE status = 'skipped') AS skipped,
        count(*) FILTER (WHERE status = 'cancelled') AS cancelled
      FROM scheduled_protocol_touchpoints
    `);

    // Escalations by level + SLA compliance (Aim 2 / H4–H5) + page health + after-hours
    const escalationSlaSelects = (Object.entries(ESCALATION_PRIORITY_POLICY) as [
      'emergency' | 'urgent' | 'moderate',
      { slaMinutes: number },
    ][]).map(
      ([level, policy]) => sql`
        count(*) FILTER (WHERE level = ${level}) AS ${sql.raw(`${level}_total`)},
        count(*) FILTER (
          WHERE level = ${level}
            AND acknowledged_at IS NOT NULL
            AND acknowledged_at <= created_at + ${sql.raw(`interval '${policy.slaMinutes} minutes'`)}
        ) AS ${sql.raw(`${level}_within_sla`)},
        count(*) FILTER (WHERE level = ${level} AND acknowledged_at IS NULL) AS ${sql.raw(`${level}_unacked`)}
      `
    );

    const escalationsRow = await countRow(sql`
      SELECT
        count(*) AS total,
        count(*) FILTER (WHERE created_at >= ${windowStart}) AS recent,
        count(*) FILTER (WHERE notification_status = 'failed') AS page_failed,
        count(*) FILTER (WHERE notification_status = 'skipped') AS page_skipped,
        count(*) FILTER (WHERE repaged_at IS NOT NULL) AS repaged,
        count(*) FILTER (WHERE after_hours) AS after_hours,
        count(*) FILTER (WHERE clinically_warranted IS TRUE) AS warranted,
        count(*) FILTER (WHERE clinically_warranted IS FALSE) AS not_warranted,
        ${sql.join(escalationSlaSelects, sql`, `)}
      FROM escalations
    `);

    // Alert burden: alerts per active patient per week over the window
    const activePatients = num(patientsRow.active_patients);
    const recentEscalations = num(escalationsRow.recent);
    const alertsPerPatientPerWeek =
      activePatients > 0
        ? Math.round((recentEscalations / activePatients) * (7 / days) * 100) / 100
        : null;

    // Rating coverage (Aim 1 / H2)
    const reviews = await transcriptReviewRepository.summary();

    const slaByLevel = Object.fromEntries(
      (['emergency', 'urgent', 'moderate'] as const).map((level) => {
        const total = num(escalationsRow[`${level}_total`]);
        const within = num(escalationsRow[`${level}_within_sla`]);
        return [
          level,
          {
            priority: ESCALATION_PRIORITY_POLICY[level].priority,
            slaMinutes: ESCALATION_PRIORITY_POLICY[level].slaMinutes,
            total,
            withinSla: within,
            unacknowledged: num(escalationsRow[`${level}_unacked`]),
            compliancePct: total > 0 ? Math.round((within / total) * 1000) / 10 : null,
          },
        ];
      })
    );

    res.json({
      generatedAt: new Date().toISOString(),
      windowDays: days,
      enrollment: {
        activePatients,
        optedOut: num(patientsRow.opted_out),
      },
      engagement: {
        contactAttempts: num(contactsRow.attempts),
        contactsCompleted: num(contactsRow.completed),
        contactsUnreachable: num(contactsRow.unreachable),
        successRatePct:
          num(contactsRow.attempts) > 0
            ? Math.round((num(contactsRow.completed) / num(contactsRow.attempts)) * 1000) / 10
            : null,
        recentAttempts: num(contactsRow.attempts_recent),
        recentCompleted: num(contactsRow.completed_recent),
        touchpoints: {
          scheduled: num(touchpointsRow.scheduled),
          completed: num(touchpointsRow.completed),
          skipped: num(touchpointsRow.skipped),
          cancelled: num(touchpointsRow.cancelled),
        },
      },
      escalations: {
        total: num(escalationsRow.total),
        recent: recentEscalations,
        pageDeliveryFailed: num(escalationsRow.page_failed),
        // R2 P2-4: ED alerts nobody was paged for on purpose (after hours, no ED
        // roster): not delivered. Always 0 for heart failure.
        pageDeliverySkipped: num(escalationsRow.page_skipped),
        repaged: num(escalationsRow.repaged),
        afterHours: num(escalationsRow.after_hours),
        precisionLabels: {
          warranted: num(escalationsRow.warranted),
          notWarranted: num(escalationsRow.not_warranted),
        },
        alertsPerPatientPerWeek,
        slaByLevel,
      },
      transcriptReviews: reviews,
    });
  } catch (error) {
    logger.error('Failed to compute study metrics', error);
    res.status(500).json({ error: 'Failed to compute study metrics' });
  }
});

export default router;
