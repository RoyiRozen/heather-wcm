/**
 * The study assessment export (WS-C, PLAN 6.3.4; ED_STUDY_ASSESSMENT, off -> 404).
 *
 *   GET /api/study-assessment/status -> { enabled } (any signed-in user; the
 *     enrollment page's study checkbox).
 *   GET /api/study-assessment/export.csv -> one row per recorded answer in the
 *     caller's org scope: participant id, timepoint, domain, kind, likert, words,
 *     recorded_at. No names or phone numbers. Optional ?since= / ?until= (ISO).
 *
 * Study staff (clinical staff roles), behind the existing auth and org scope.
 * Logs counts only.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import { studyAssessmentRepository } from '../../../../packages/storage/src/repositories/study-assessment-repository';
import { isEdStudyAssessmentEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { buildStudyAssessmentCsv } from '../lib/study-assessment/export';

const logger = createLogger('study-assessment-routes');
const router = express.Router();

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export async function exportStudyAssessmentHandler(
  req: Request,
  res: Response,
  deps: { listForExport?: typeof studyAssessmentRepository.listForExport } = {}
): Promise<void> {
  if (!isEdStudyAssessmentEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    const list = deps.listForExport ?? ((opts) => studyAssessmentRepository.listForExport(opts));
    const rows = await list({
      organizationIds: scopeOrgIds(req) ?? null,
      since: parseDate(req.query.since),
      until: parseDate(req.query.until),
    });
    logger.info('Study assessment export', { callflowEvent: 'study_assessment.export', rows: rows.length });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="study-assessment.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buildStudyAssessmentCsv(rows));
  } catch (error) {
    logger.error('Study assessment export failed', error);
    res.status(500).json({ error: 'Export failed' });
  }
}

/** Whether the enrollment page shows the "WCM ED study participant" checkbox. */
router.get('/status', requireAuth, (_req, res) => {
  res.json({ enabled: isEdStudyAssessmentEnabled() });
});

router.get('/export.csv', requireAuth, resolveOrgScope, requireClinicalStaff, (req, res) => exportStudyAssessmentHandler(req, res));

export const studyAssessmentRoutes = router;
