/**
 * Transcript Review routes (pilot P0-5)
 *
 * Clinician Likert rubric over the six protocol-defined domains (IRB 26-04030153,
 * Aim 1 / H2): clinical relevance, communication style, completeness of
 * elicitation, barrier identification, escalation appropriateness, and
 * missed/unnecessary escalation — plus a single overall item (>=4 counts toward
 * the "highly appropriate/excellent" benchmark). Two reviewers per transcript;
 * re-submission updates the reviewer's own row.
 */

import express from 'express';
import { registerTranscriptParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import {
  transcriptReviewRepository,
  REVIEW_DOMAINS,
} from '../../../../packages/storage/src/repositories/transcript-review-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';

const logger = createLogger('transcript-review-routes');
const router = express.Router();
// Org isolation (doc 12): scoped users cannot open another org's
// transcript reviews by id.
registerTranscriptParamScopeGuard(router);


const RATED_DOMAINS = REVIEW_DOMAINS;

function parseRating(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 5) return null;
  return num;
}

/**
 * POST /api/transcript-reviews/:transcriptId
 * Body: { clinicalRelevance, communicationStyle, completeness,
 *         barrierIdentification, escalationAppropriateness,
 *         missedUnnecessaryEscalation, overall, comment? }  (all ratings 1–5)
 */
router.post('/:transcriptId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { transcriptId } = req.params;
    const reviewerUserId = req.user?.id;
    if (!reviewerUserId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const transcript = await transcriptRepository.findById(transcriptId);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    const ratings: Record<string, number> = {};
    for (const domain of RATED_DOMAINS) {
      const parsed = parseRating(req.body?.[domain]);
      if (parsed === null) {
        res.status(400).json({
          error: 'Invalid rating',
          message: `"${domain}" must be an integer 1–5`,
        });
        return;
      }
      ratings[domain] = parsed;
    }

    const comment =
      typeof req.body?.comment === 'string' && req.body.comment.trim() !== ''
        ? req.body.comment.trim().slice(0, 4000)
        : null;

    const review = await transcriptReviewRepository.upsert({
      transcriptId,
      reviewerUserId,
      clinicalRelevance: ratings.clinicalRelevance,
      communicationStyle: ratings.communicationStyle,
      completeness: ratings.completeness,
      barrierIdentification: ratings.barrierIdentification,
      escalationAppropriateness: ratings.escalationAppropriateness,
      missedUnnecessaryEscalation: ratings.missedUnnecessaryEscalation,
      overall: ratings.overall,
      comment,
    });

    res.status(201).json({ success: true, review });
  } catch (error) {
    logger.error('Failed to save transcript review', error);
    res.status(500).json({ error: 'Failed to save review' });
  }
});

/**
 * GET /api/transcript-reviews/:transcriptId
 * All reviews for a transcript + the requesting reviewer's own review.
 */
router.get('/:transcriptId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { transcriptId } = req.params;
    const reviews = await transcriptReviewRepository.findByTranscriptId(transcriptId);
    res.json({
      reviews,
      mine: reviews.find((r) => r.reviewerUserId === req.user?.id) ?? null,
    });
  } catch (error) {
    logger.error('Failed to fetch transcript reviews', error);
    res.status(500).json({ error: 'Failed to fetch reviews' });
  }
});

/**
 * GET /api/transcript-reviews/summary/study
 * Study-level rating coverage + H2 benchmark progress + dual-review agreement.
 */
router.get('/summary/study', requireAuth, async (_req: Request, res: Response) => {
  try {
    const summary = await transcriptReviewRepository.summary();
    res.json(summary);
  } catch (error) {
    logger.error('Failed to compute review summary', error);
    res.status(500).json({ error: 'Failed to compute summary' });
  }
});

export default router;
