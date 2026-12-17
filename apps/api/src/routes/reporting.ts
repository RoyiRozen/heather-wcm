/**
 * Reporting API (PACE pilot measurement + weekly IDT packet).
 *
 * Org-scoped, read-only aggregates over data that already exists (escalations,
 * call_records, weight_logs, messages) — no new tables. Two surfaces:
 *
 *   GET /api/reporting/escalations/summary — escalation volume by level/prompt/
 *       status, page-delivery health (notification_status), ack latency.
 *   GET /api/reporting/outcomes            — per-patient outcomes snapshot
 *       (calls, last contact, escalations, weight trend). format=csv for the
 *       IDT huddle / partner export.
 *
 * Scoping matches the rest of the API (middleware/org-scope.ts): staff with
 * org memberships see only their orgs; legacy unscoped staff see everything.
 * An explicit ?organizationId= narrows further (must be within scope).
 */

import express from 'express';
import type { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope } from '../middleware/org-scope';
import { db } from '../../../../packages/storage/src/db';

const logger = createLogger('reporting-api');
const router = express.Router();

router.use(requireAuth);
router.use(requireClinicalStaff);
router.use(resolveOrgScope);

function rowsOf(result: unknown): Record<string, unknown>[] {
  return (
    (result as { rows?: Record<string, unknown>[] }).rows ??
    (result as Record<string, unknown>[])
  );
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Resolve the window (default: last 7 days, max 366 days). */
function resolveWindow(req: Request): { start: Date; end: Date } {
  const end = req.query.end ? new Date(String(req.query.end)) : new Date();
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 366);
  const start = req.query.start
    ? new Date(String(req.query.start))
    : new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return { start, end };
}

/**
 * Effective org filter for this request:
 * - explicit ?organizationId= must be inside the user's scope (403 otherwise)
 * - scoped user without explicit param → all their orgs
 * - unscoped user without explicit param → null (no org filter, legacy)
 * Returns { ok:false } when the explicit org is out of scope.
 */
function resolveOrgFilter(req: Request): { ok: true; orgIds: string[] | null } | { ok: false } {
  const scope = req.orgScope?.organizationIds ?? null;
  const explicit = req.query.organizationId ? String(req.query.organizationId) : null;
  if (explicit) {
    if (scope && !scope.includes(explicit)) return { ok: false };
    return { ok: true, orgIds: [explicit] };
  }
  return { ok: true, orgIds: scope };
}

/** SQL fragment: restrict a patients alias to the org filter (no-op when null). */
function orgCondition(orgIds: string[] | null, alias = 'p') {
  return orgIds
    ? sql` AND ${sql.raw(alias)}.organization_id = ANY(${orgIds}::uuid[])`
    : sql``;
}

function toCsv(rows: Record<string, unknown>[], columns: string[]): string {
  const escape = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = v instanceof Date ? v.toISOString() : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.join(',');
  const body = rows.map((row) => columns.map((c) => escape(row[c])).join(',')).join('\n');
  return `${header}\n${body}\n`;
}

/**
 * GET /api/reporting/escalations/summary
 * Query: days | start | end, organizationId?, format=json (csv for byPromptType)
 */
router.get('/escalations/summary', async (req: Request, res: Response) => {
  try {
    const { start, end } = resolveWindow(req);
    const filter = resolveOrgFilter(req);
    if (!filter.ok) {
      res.status(403).json({ error: 'organizationId outside your access scope' });
      return;
    }
    const orgCond = orgCondition(filter.orgIds);

    const totalsRows = rowsOf(
      await db.execute(sql`
        SELECT
          count(*) AS total,
          count(*) FILTER (WHERE e.level = 'emergency') AS emergency,
          count(*) FILTER (WHERE e.level = 'urgent') AS urgent,
          count(*) FILTER (WHERE e.level = 'moderate') AS moderate,
          count(*) FILTER (WHERE e.status = 'unreviewed') AS unreviewed,
          count(*) FILTER (WHERE e.status = 'reviewed') AS reviewed,
          count(*) FILTER (WHERE e.status = 'resolved') AS resolved,
          count(*) FILTER (WHERE e.after_hours) AS after_hours,
          count(*) FILTER (WHERE e.notification_status = 'failed') AS pages_failed,
          count(*) FILTER (WHERE e.notification_status = 'pending') AS pages_pending,
          count(*) FILTER (WHERE e.notification_status = 'skipped') AS pages_skipped,
          count(*) FILTER (WHERE e.clinically_warranted IS TRUE) AS labeled_warranted,
          count(*) FILTER (WHERE e.clinically_warranted IS FALSE) AS labeled_unwarranted,
          avg(EXTRACT(EPOCH FROM (e.acknowledged_at - e.created_at)))
            FILTER (WHERE e.acknowledged_at IS NOT NULL) AS ack_latency_avg_seconds,
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (e.acknowledged_at - e.created_at))
          ) FILTER (WHERE e.acknowledged_at IS NOT NULL) AS ack_latency_p50_seconds
        FROM escalations e
        JOIN patients p ON p.id = e.patient_id
        WHERE e.created_at >= ${start} AND e.created_at < ${end}${orgCond}
      `)
    );
    const totals = totalsRows[0] ?? {};

    const byPromptType = rowsOf(
      await db.execute(sql`
        SELECT
          e.prompt_type AS "promptType",
          e.level,
          count(*) AS count,
          count(*) FILTER (WHERE e.notification_status = 'failed') AS "pagesFailed",
          count(*) FILTER (WHERE e.notification_status = 'skipped') AS "pagesSkipped"
        FROM escalations e
        JOIN patients p ON p.id = e.patient_id
        WHERE e.created_at >= ${start} AND e.created_at < ${end}${orgCond}
        GROUP BY e.prompt_type, e.level
        ORDER BY count DESC
      `)
    );

    const labeledTotal = num(totals.labeled_warranted) + num(totals.labeled_unwarranted);

    const payload = {
      window: { start, end },
      organizationIds: filter.orgIds,
      totals: {
        total: num(totals.total),
        byLevel: {
          emergency: num(totals.emergency),
          urgent: num(totals.urgent),
          moderate: num(totals.moderate),
        },
        byStatus: {
          unreviewed: num(totals.unreviewed),
          reviewed: num(totals.reviewed),
          resolved: num(totals.resolved),
        },
        afterHours: num(totals.after_hours),
      },
      pageDelivery: {
        failed: num(totals.pages_failed),
        pending: num(totals.pages_pending),
        // R2 P2-4: ED alerts nobody was paged for on purpose (after hours, no
        // ED roster). Not delivered, so reported; always 0 for heart failure.
        skipped: num(totals.pages_skipped),
      },
      ackLatencySeconds: {
        avg: totals.ack_latency_avg_seconds === null ? null : num(totals.ack_latency_avg_seconds),
        p50: totals.ack_latency_p50_seconds === null ? null : num(totals.ack_latency_p50_seconds),
      },
      escalationPrecision: {
        labeled: labeledTotal,
        clinicallyWarranted: num(totals.labeled_warranted),
        precision: labeledTotal > 0 ? num(totals.labeled_warranted) / labeledTotal : null,
      },
      byPromptType,
    };

    if (String(req.query.format).toLowerCase() === 'csv') {
      res
        .type('text/csv')
        .attachment(`escalations-summary-${start.toISOString().slice(0, 10)}.csv`)
        .send(toCsv(byPromptType, ['promptType', 'level', 'count', 'pagesFailed', 'pagesSkipped']));
      return;
    }

    res.json(payload);
  } catch (error) {
    logger.error('Escalation summary failed', error);
    res.status(500).json({ error: 'Failed to build escalation summary' });
  }
});

/**
 * GET /api/reporting/outcomes
 * Per-patient outcomes snapshot for the window.
 * Query: days | start | end, organizationId?, format=json|csv
 */
router.get('/outcomes', async (req: Request, res: Response) => {
  try {
    const { start, end } = resolveWindow(req);
    const filter = resolveOrgFilter(req);
    if (!filter.ok) {
      res.status(403).json({ error: 'organizationId outside your access scope' });
      return;
    }
    const orgCond = orgCondition(filter.orgIds);

    const rows = rowsOf(
      await db.execute(sql`
        WITH calls AS (
          SELECT
            patient_id,
            count(*) AS calls_attempted,
            count(*) FILTER (WHERE call_status = 'completed') AS calls_completed,
            coalesce(sum(duration) FILTER (WHERE call_status = 'completed'), 0) AS call_seconds,
            max(completed_at) AS last_call_at
          FROM call_records
          WHERE created_at >= ${start} AND created_at < ${end}
          GROUP BY patient_id
        ),
        esc AS (
          SELECT
            patient_id,
            count(*) AS escalations_total,
            count(*) FILTER (WHERE level = 'emergency') AS escalations_emergency,
            count(*) FILTER (WHERE level = 'urgent') AS escalations_urgent,
            count(*) FILTER (WHERE notification_status = 'failed') AS pages_failed,
            count(*) FILTER (WHERE notification_status = 'skipped') AS pages_skipped
          FROM escalations
          WHERE created_at >= ${start} AND created_at < ${end}
          GROUP BY patient_id
        ),
        wt AS (
          SELECT DISTINCT ON (patient_id) patient_id,
            first_value(weight_lbs) OVER w AS first_weight_lbs,
            last_value(weight_lbs) OVER w AS last_weight_lbs
          FROM weight_logs
          WHERE logged_at >= ${start} AND logged_at < ${end}
          WINDOW w AS (
            PARTITION BY patient_id ORDER BY logged_at
            ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
          )
        ),
        msg AS (
          SELECT patient_id, max(created_at) AS last_message_at
          FROM messages
          WHERE created_at >= ${start} AND created_at < ${end}
          GROUP BY patient_id
        )
        SELECT
          p.id AS "patientId",
          trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) AS "patientName",
          p.risk_score AS "riskScore",
          p.condition_route AS "conditionRoute",
          p.created_at AS "enrolledAt",
          (p.opt_out_at IS NOT NULL) AS "optedOut",
          coalesce(calls.calls_attempted, 0) AS "callsAttempted",
          coalesce(calls.calls_completed, 0) AS "callsCompleted",
          coalesce(calls.call_seconds, 0) AS "callSeconds",
          greatest(calls.last_call_at, msg.last_message_at) AS "lastContactAt",
          coalesce(esc.escalations_total, 0) AS "escalationsTotal",
          coalesce(esc.escalations_emergency, 0) AS "escalationsEmergency",
          coalesce(esc.escalations_urgent, 0) AS "escalationsUrgent",
          coalesce(esc.pages_failed, 0) AS "pagesFailed",
          coalesce(esc.pages_skipped, 0) AS "pagesSkipped",
          wt.first_weight_lbs AS "firstWeightLbs",
          wt.last_weight_lbs AS "lastWeightLbs",
          (wt.last_weight_lbs - wt.first_weight_lbs) AS "weightDeltaLbs"
        FROM patients p
        LEFT JOIN calls ON calls.patient_id = p.id
        LEFT JOIN esc ON esc.patient_id = p.id
        LEFT JOIN wt ON wt.patient_id = p.id
        LEFT JOIN msg ON msg.patient_id = p.id
        WHERE true${orgCond}
        ORDER BY "escalationsTotal" DESC, "patientName" ASC
      `)
    );

    const columns = [
      'patientId',
      'patientName',
      'riskScore',
      'conditionRoute',
      'enrolledAt',
      'optedOut',
      'callsAttempted',
      'callsCompleted',
      'callSeconds',
      'lastContactAt',
      'escalationsTotal',
      'escalationsEmergency',
      'escalationsUrgent',
      'pagesFailed',
      'firstWeightLbs',
      'lastWeightLbs',
      'weightDeltaLbs',
      // R2 P2-4: appended last so the earlier columns keep their places.
      'pagesSkipped',
    ];

    if (String(req.query.format).toLowerCase() === 'csv') {
      res
        .type('text/csv')
        .attachment(`patient-outcomes-${start.toISOString().slice(0, 10)}.csv`)
        .send(toCsv(rows, columns));
      return;
    }

    res.json({
      window: { start, end },
      organizationIds: filter.orgIds,
      patientCount: rows.length,
      patients: rows,
    });
  } catch (error) {
    logger.error('Outcomes report failed', error);
    res.status(500).json({ error: 'Failed to build outcomes report' });
  }
});

export default router;
