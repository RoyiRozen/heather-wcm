/**
 * Cadence lens + review sampling (Block 29, 2026-08-18).
 *
 *   GET  /api/cadence/metrics                 process metrics (dashboard "Cadence" lens)
 *   GET  /api/cadence/review-sample?limit=N   N unreviewed decision records + the one question
 *   POST /api/cadence/decisions/:id/review    { verdict, note? } — stored on the record, turn-anchored via inputs/decision
 *
 * Read-only except the review. Ids only in the metrics; the review sample
 * returns the record's own reasoning/agenda (already de-identified prose).
 */
import express from 'express';
import type { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { db } from '../../../../packages/storage/src/db';
import { cadenceDecisionRepository } from '../../../../packages/storage/src/repositories/patient-needs-repository';
import {
  computeCadenceMetrics,
  CADENCE_REVIEW_QUESTION,
  isCadenceReviewVerdict,
  type NeedRow,
  type DecisionRow,
  type ContactRow,
} from '../../../../packages/scheduler/src/cadence-metrics';

const logger = createLogger('cadence-routes');
const router = express.Router();
router.use(requireAuth);

/** Load the raw rows the metrics need. ED patients only (those with any needs/decisions). */
export async function loadCadenceMetricInputs(): Promise<Parameters<typeof computeCadenceMetrics>[0]> {
  const needs = (await db.execute(sql`SELECT id, patient_id, need_type, status, assessed_at, resolved_at, evidence FROM patient_needs`)).rows as any[];
  const decisions = (await db.execute(sql`SELECT id, patient_id, decided_at, decision, review_verdict FROM cadence_decisions`)).rows as any[];
  // Contacts: ED protocol touchpoints; PRN = our reasoner's purpose, anchors = everything else on the ED preset.
  const contacts = (await db.execute(sql`
    SELECT t.id, pp.patient_id, t.scheduled_at, t.outcome, t.status,
           COALESCE(pt.purpose, t.definition_snapshot->>'purpose') AS purpose,
           EXISTS (SELECT 1 FROM escalations e WHERE e.patient_id = pp.patient_id AND e.created_at BETWEEN t.scheduled_at AND t.scheduled_at + interval '2 hours') AS had_escalation,
           EXISTS (SELECT 1 FROM patient_needs n WHERE n.patient_id = pp.patient_id AND n.assessed_at BETWEEN t.scheduled_at AND t.scheduled_at + interval '2 hours') AS had_need
    FROM scheduled_protocol_touchpoints t
    JOIN patient_protocols pp ON pp.id = t.patient_protocol_id
    LEFT JOIN protocol_touchpoints pt ON pt.id = t.touchpoint_id
    WHERE t.status IN ('completed','failed') AND (COALESCE(pt.channel, t.definition_snapshot->>'channel') = 'call')
  `)).rows as any[];
  const anchors = (await db.execute(sql`SELECT patient_id, MIN(created_at) AS anchor FROM patient_protocols GROUP BY patient_id`)).rows as any[];
  const anchorStartByPatient: Record<string, Date> = {};
  for (const a of anchors) anchorStartByPatient[String(a.patient_id)] = new Date(a.anchor);
  return {
    needs: needs.map((n): NeedRow => ({ id: n.id, patientId: n.patient_id, needType: n.need_type, status: n.status, assessedAt: new Date(n.assessed_at), resolvedAt: n.resolved_at ? new Date(n.resolved_at) : null, evidence: n.evidence })),
    decisions: decisions.map((d): DecisionRow => ({ id: d.id, patientId: d.patient_id, decidedAt: new Date(d.decided_at), decision: d.decision ?? {}, reviewVerdict: d.review_verdict })),
    contacts: contacts.map((c): ContactRow => ({ id: c.id, patientId: c.patient_id, kind: c.purpose === 'ed_prn_followup' ? 'prn' : 'anchor', scheduledAt: new Date(c.scheduled_at), outcome: c.outcome, actionable: !!(c.had_escalation || c.had_need) })),
    anchorStartByPatient,
  };
}

router.get('/metrics', async (_req: Request, res: Response) => {
  try {
    const metrics = computeCadenceMetrics(await loadCadenceMetricInputs());
    res.json({ metrics, computedAt: new Date().toISOString() });
  } catch (error) {
    logger.error('Failed to compute cadence metrics', error);
    res.status(500).json({ error: 'Failed to compute cadence metrics' });
  }
});

router.get('/review-sample', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 10)));
    const records = await cadenceDecisionRepository.listUnreviewed(limit);
    res.json({ question: CADENCE_REVIEW_QUESTION, records });
  } catch (error) {
    logger.error('Failed to load cadence review sample', error);
    res.status(500).json({ error: 'Failed to load review sample' });
  }
});

router.post('/decisions/:id/review', async (req: Request, res: Response) => {
  try {
    const { verdict, note } = req.body ?? {};
    if (!isCadenceReviewVerdict(verdict)) {
      res.status(400).json({ error: 'verdict must be one of right_time, too_early, too_late, should_not_have_happened, missing' });
      return;
    }
    await cadenceDecisionRepository.review(req.params.id, verdict, typeof note === 'string' ? note.slice(0, 500) : null, req.user?.id ?? null);
    res.json({ ok: true });
  } catch (error) {
    logger.error('Failed to store cadence review', error, { id: req.params.id });
    res.status(500).json({ error: 'Failed to store review' });
  }
});

export const cadenceRoutes = router;
