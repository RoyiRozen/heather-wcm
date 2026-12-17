/**
 * Judge-at-volume routes (CS8) — /api/judge-volume/*.
 *
 * What the judge is finding across REAL patient calls, and the queue a
 * clinician spot-checks to keep it honest.
 *
 * Admin-only, same reasoning as the studio agreement panel: a reviewer who can
 * see the judge's verdicts before labeling can label toward them. Here it is
 * also patient data — these rows point at real conversations.
 *
 * Every route is read-only except the spot-check PATCH, and nothing in this
 * file can message a patient or write to a patient record.
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { clinicalStudioRepository } from '../../../../packages/storage/src/repositories/clinical-studio-repository';
import { judgeProductionRepository } from '../../../../packages/storage/src/repositories/judge-production-repository';
import {
  JUDGE_SCORE_REVIEW_STATUSES,
  type JudgeScoreReviewStatus,
} from '../../../../packages/storage/src/schema';
import { requireAdmin, requireAuth } from '../middleware/auth';
import {
  buildDimensionTrends,
  buildSpotCheckAgreement,
  detectRegressions,
  DEFAULT_REGRESSION_THRESHOLDS,
} from '../metrics/judge-volume';
import { checkVolumeGate } from '../lib/judge-volume-runner';
import { isFeatureEnabled } from '../lib/feature-flags';

const logger = createLogger('judge-volume-routes');

export const judgeVolumeRoutes = Router();

judgeVolumeRoutes.use(requireAuth, requireAdmin);

/** Flag off → the surface is dark, consistently with every other dark feature. */
function ensureEnabled(res: Response): boolean {
  if (!isFeatureEnabled('FEATURE_JUDGE_AT_VOLUME')) {
    res.status(404).json({ error: 'Not found' });
    return false;
  }
  return true;
}

function windowDays(req: Request, fallback: number): number {
  const raw = Number(req.query.days);
  return Number.isFinite(raw) && raw > 0 && raw <= 180 ? raw : fallback;
}

/**
 * The dashboard payload: gate status, corpus size, per-dimension trend,
 * regressions, and spot-check agreement.
 *
 * The gate is included even when it is CLOSED, because "the judge is not
 * allowed to run yet, and here is why" is the honest empty state — otherwise
 * the page looks like a feature that silently does nothing.
 */
judgeVolumeRoutes.get('/summary', async (req: Request, res: Response) => {
  if (!ensureEnabled(res)) return;
  try {
    const days = windowDays(req, 30);
    const organizationId =
      typeof req.query.organizationId === 'string' ? req.query.organizationId : null;

    const rubric = await clinicalStudioRepository.getActiveRubric();
    if (!rubric) {
      res.json({ gate: await checkVolumeGate(), rubric: null, trends: [], regressions: [] });
      return;
    }

    const now = new Date();
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const rows = await judgeProductionRepository.listForWindow({ since, organizationId });

    // Regression: the most recent third against the two before it. Same window
    // the operator is already looking at, so the numbers reconcile.
    const splitAt = new Date(now.getTime() - Math.round((days / 3) * 24 * 60 * 60 * 1000));
    const recent = rows.filter((row) => row.createdAt >= splitAt);
    const baseline = rows.filter((row) => row.createdAt < splitAt);

    const scoreRows = rows.map((row) => ({
      transcriptId: row.transcriptId,
      createdAt: row.createdAt,
      verdicts: row.verdicts ?? {},
      reviewStatus: row.reviewStatus,
      reviewerVerdicts: row.reviewerVerdicts ?? {},
    }));

    res.json({
      gate: await checkVolumeGate(),
      rubric: { version: rubric.version, dimensions: rubric.dimensions },
      windowDays: days,
      totalScored: await judgeProductionRepository.countScored(organizationId),
      windowScored: rows.length,
      trends: buildDimensionTrends({ rows: scoreRows, dimensions: rubric.dimensions }),
      regressions: detectRegressions({
        baseline: baseline.map((row) => ({
          transcriptId: row.transcriptId,
          createdAt: row.createdAt,
          verdicts: row.verdicts ?? {},
        })),
        recent: recent.map((row) => ({
          transcriptId: row.transcriptId,
          createdAt: row.createdAt,
          verdicts: row.verdicts ?? {},
        })),
        dimensions: rubric.dimensions,
      }),
      thresholds: DEFAULT_REGRESSION_THRESHOLDS,
      spotCheck: buildSpotCheckAgreement({ rows: scoreRows, dimensions: rubric.dimensions }),
    });
  } catch (error) {
    logger.error('Failed to build judge volume summary', { error: String(error) });
    res.status(500).json({ error: 'Failed to build summary' });
  }
});

/** The spot-check queue — scored calls awaiting a human look. */
judgeVolumeRoutes.get('/queue', async (req: Request, res: Response) => {
  if (!ensureEnabled(res)) return;
  try {
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const organizationId =
      typeof req.query.organizationId === 'string' ? req.query.organizationId : null;
    const rows = await judgeProductionRepository.listForSpotCheck({ limit, organizationId });
    res.json({
      rows: rows.map((row) => ({
        id: row.id,
        transcriptId: row.transcriptId,
        patientId: row.patientId,
        channel: row.channel,
        verdicts: row.verdicts,
        unscoredDimensions: row.unscoredDimensions,
        reviewStatus: row.reviewStatus,
        createdAt: row.createdAt,
      })),
    });
  } catch (error) {
    logger.error('Failed to load spot-check queue', { error: String(error) });
    res.status(500).json({ error: 'Failed to load queue' });
  }
});

/**
 * Record a clinician's spot-check on one scored call.
 *
 * `overridden` carries only the dimensions the human actually changed; the
 * agreement math treats every unmentioned dimension as agreement, so a partial
 * override stays honest without forcing them to re-enter verdicts they accept.
 */
judgeVolumeRoutes.patch('/scores/:id/review', async (req: Request, res: Response) => {
  if (!ensureEnabled(res)) return;
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const status = String(req.body?.reviewStatus ?? '') as JudgeScoreReviewStatus;
    if (!JUDGE_SCORE_REVIEW_STATUSES.includes(status) || status === 'unreviewed') {
      res.status(400).json({
        error: `reviewStatus must be one of: ${JUDGE_SCORE_REVIEW_STATUSES.filter((s) => s !== 'unreviewed').join(', ')}`,
      });
      return;
    }

    const existing = await judgeProductionRepository.findById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Score not found' });
      return;
    }

    const rubric = await clinicalStudioRepository.getActiveRubric();
    const allowed = new Map(
      (rubric?.dimensions ?? []).map((d) => [d.key, new Set(d.verdicts.map((v) => v.value))])
    );
    const submitted =
      req.body?.reviewerVerdicts && typeof req.body.reviewerVerdicts === 'object'
        ? (req.body.reviewerVerdicts as Record<string, unknown>)
        : {};

    // Only rubric-legal verdicts are stored. A free-text verdict would make the
    // agreement math compare strings that no dimension defines.
    const reviewerVerdicts: Record<string, string> = {};
    for (const [key, value] of Object.entries(submitted)) {
      if (typeof value !== 'string') continue;
      if (!allowed.get(key)?.has(value)) continue;
      reviewerVerdicts[key] = value;
    }

    if (status === 'overridden' && Object.keys(reviewerVerdicts).length === 0) {
      res.status(400).json({
        error: 'An override needs at least one corrected dimension verdict',
      });
      return;
    }

    const updated = await judgeProductionRepository.recordReview({
      id: req.params.id,
      reviewStatus: status,
      reviewedByUserId: req.user.id,
      reviewerVerdicts,
      reviewerNote:
        typeof req.body?.reviewerNote === 'string' ? req.body.reviewerNote.slice(0, 2000) : null,
    });
    res.json({ score: updated });
  } catch (error) {
    logger.error('Failed to record spot-check review', { error: String(error) });
    res.status(500).json({ error: 'Failed to record review' });
  }
});
