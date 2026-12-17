/**
 * Cadence recommendation routes (post-call reasoning, 2026-07-07 plan;
 * conviction-gated autopilot 2026-07-13).
 *
 * Strong-conviction recommendations are auto-applied by the orchestrator;
 * these routes are the care team's monitoring/override surface:
 * - decision  — apply or dismiss a recommendation still held for review
 *               (below the conviction floor, tier proposals, autopilot off).
 * - adjust    — move an applied change to a clinician-chosen time.
 * - revert    — restore the original timeline (or remove a created call).
 * Every decision row doubles as labeled data for the reasoning model.
 */

import express from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { sendIfOutreachStopped } from '../lib/contact-refusal';
import { cadenceRecommendationRepository } from '../../../../packages/storage/src/repositories/cadence-recommendation-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import {
  computeProposedScheduledAt,
  isCadenceRecommendationsEnabled,
  type CadenceRecommendationValue,
} from '../../../../packages/scheduler/src/cadence-recommendation';
import { isCadenceAutopilotEnabled } from '../../../../packages/scheduler/src/cadence-orchestrator';
import { applyTierChange } from '../../../../packages/scheduler/src/cadence-tier-autopilot';

const logger = createLogger('cadence-recommendation-routes');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);


router.get('/recent', requireAuth, async (req: Request, res: Response) => {
  try {
    const parsedLimit = Number.parseInt(String(req.query.limit ?? '25'), 10);
    const limit = Math.min(100, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 25));
    const activity = await cadenceRecommendationRepository.findRecentActivity({ limit });
    res.json({
      enabled: isCadenceRecommendationsEnabled(),
      autopilot: isCadenceAutopilotEnabled(),
      items: activity.map((item) => ({
        id: item.id,
        patientId: item.patientId,
        patientFirstName: item.patientFirstName,
        patientLastName: item.patientLastName,
        recommendation: item.recommendation,
        appliedAction: item.appliedAction,
        rationale: item.rationale,
        keySignals: item.keySignals,
        confidence: item.confidence,
        appliedScheduledAt: item.appliedScheduledAt,
        previousScheduledAt: item.previousScheduledAt,
        appliedAt: item.appliedAt,
        status: item.status,
        revertedAt: item.revertedAt,
        revertNote: item.revertNote,
        createdAt: item.createdAt,
      })),
    });
  } catch (error) {
    logger.error('Failed to list recent cadence activity', error);
    res.status(500).json({ error: 'Failed to list recent cadence activity' });
  }
});

/**
 * GET /api/cadence-recommendations/patient/:patientId
 * Recent recommendations for a patient (proposed first). Also reports the
 * feature flag so the dashboard can hide the card entirely when off.
 */
router.get('/patient/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const recommendations = await cadenceRecommendationRepository.findByPatientId(patientId, {
      limit: 10,
    });
    res.json({
      enabled: isCadenceRecommendationsEnabled(),
      recommendations,
    });
  } catch (error) {
    logger.error('Failed to list cadence recommendations', error);
    res.status(500).json({ error: 'Failed to list cadence recommendations' });
  }
});

/**
 * POST /api/cadence-recommendations/:id/decision
 * Body: { action: 'accept' | 'keep_protocol', note?: string }
 *
 * accept        → reschedule the patient's next pending call touchpoint to the
 *                 proposed time (recomputed if stale) and mark accepted.
 * keep_protocol → mark overridden; protocol cadence stands. Note captured.
 */
router.post('/:id/decision', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { action, note } = req.body ?? {};
    const userId = req.user?.id ?? null;

    if (action !== 'accept' && action !== 'keep_protocol') {
      res.status(400).json({ error: "action must be 'accept' or 'keep_protocol'" });
      return;
    }

    const recommendation = await cadenceRecommendationRepository.findById(id);
    if (!recommendation) {
      res.status(404).json({ error: 'Cadence recommendation not found' });
      return;
    }
    if (recommendation.status !== 'proposed') {
      res.status(409).json({
        error: `Recommendation already ${recommendation.status}`,
        recommendation,
      });
      return;
    }

    if (action === 'keep_protocol') {
      const updated = await cadenceRecommendationRepository.decide(id, {
        status: 'overridden',
        decidedByUserId: userId,
        decisionNote: typeof note === 'string' ? note : null,
      });
      res.json({ recommendation: updated });
      return;
    }

    // action === 'accept'
    if (recommendation.recommendation === 'keep_protocol') {
      // Accepting "keep protocol" changes nothing on the calendar.
      const updated = await cadenceRecommendationRepository.decide(id, {
        status: 'accepted',
        decidedByUserId: userId,
        decisionNote: typeof note === 'string' ? note : null,
      });
      res.json({ recommendation: updated });
      return;
    }

    if (
      recommendation.recommendation === 'propose_tier_up' ||
      recommendation.recommendation === 'propose_tier_down'
    ) {
      // 2026-08-20: accepting a tier proposal now PERFORMS the move (protocol
      // reassignment to the target cascade tier, day-aligned) via the same
      // mechanism the tier autopilot uses. The clinician's click is the
      // authorization, so no conviction gate applies here.
      const tierResult = await applyTierChange(recommendation, {
        initiatedBy: 'clinician',
        decidedByUserId: userId,
      });
      if (tierResult.outcome === 'skipped') {
        res.status(409).json({
          error: `Tier change could not be applied: ${tierResult.reason}`,
          recommendation,
        });
        return;
      }
      const updated = await cadenceRecommendationRepository.decide(id, {
        status: 'accepted',
        decidedByUserId: userId,
        decisionNote: [
          typeof note === 'string' ? note : null,
          `Tier change applied: ${tierResult.fromTier} → ${tierResult.toTier} (new protocol ${tierResult.patientProtocolId}).`,
        ]
          .filter(Boolean)
          .join(' '),
      });
      res.json({
        recommendation: updated,
        tierProposal: recommendation.recommendation,
        tierApplied: { fromTier: tierResult.fromTier, toTier: tierResult.toTier },
      });
      return;
    }

    const nextCall = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(
      recommendation.patientId
    );
    const patientProtocol =
      nextCall?.patientProtocol ??
      (await patientProtocolRepository.findActiveByPatientId(recommendation.patientId))[0] ??
      null;
    if (!patientProtocol || patientProtocol.status !== 'active') {
      res.status(409).json({
        error: 'No active protocol to schedule against — plan the call from the calendar instead.',
      });
      return;
    }

    // Use the proposed time; recompute from now if it has gone stale/past.
    let targetAt = recommendation.proposedScheduledAt
      ? new Date(recommendation.proposedScheduledAt)
      : null;
    if (!targetAt || targetAt.getTime() <= Date.now()) {
      targetAt = computeProposedScheduledAt(
        recommendation.recommendation as CadenceRecommendationValue,
        new Date(),
        nextCall?.scheduledTouchpoint.scheduledAt
          ? new Date(nextCall.scheduledTouchpoint.scheduledAt)
          : null
      );
    }
    if (!targetAt) {
      res.status(400).json({ error: 'Recommendation has no target time to apply' });
      return;
    }

    let appliedTouchpoint;
    let appliedAction: 'rescheduled' | 'created';
    let previousScheduledAt: Date | null;
    const insertMove =
      recommendation.recommendation === 'add_recheck_tomorrow'
        ? { purpose: 'orchestrator_recheck', callVariant: 'recheck' }
        : recommendation.recommendation === 'add_med_change_safety'
          ? { purpose: 'med_change_safety', callVariant: 'med_change_safety' }
          : null;
    if (insertMove) {
      // Insert moves ADD a call alongside the cadence — never reschedule.
      previousScheduledAt = null;
      appliedTouchpoint = await patientProtocolRepository.addTouchpointToProtocol(
        patientProtocol.id,
        {
          channel: 'call',
          scheduledAt: targetAt,
          purpose: insertMove.purpose,
          promptOverride: recommendation.rationale || undefined,
          callVariant: insertMove.callVariant,
        }
      );
      appliedAction = 'created';
    } else if (nextCall) {
      previousScheduledAt = new Date(nextCall.scheduledTouchpoint.scheduledAt);
      appliedTouchpoint = await patientProtocolRepository.rescheduleTouchpoint(
        nextCall.scheduledTouchpoint.id,
        targetAt
      );
      appliedAction = 'rescheduled';
    } else {
      // No pending call left (e.g. the recommendation came off the final
      // protocol call) — create the follow-up instead, as autopilot does.
      previousScheduledAt = null;
      appliedTouchpoint = await patientProtocolRepository.addTouchpointToProtocol(
        patientProtocol.id,
        {
          channel: 'call',
          scheduledAt: targetAt,
          purpose: 'follow_up_call',
        }
      );
      appliedAction = 'created';
    }

    const updated = await cadenceRecommendationRepository.decide(id, {
      status: 'accepted',
      decidedByUserId: userId,
      decisionNote: typeof note === 'string' ? note : null,
      appliedAction,
      appliedTouchpointId: appliedTouchpoint.id,
      appliedScheduledAt: targetAt,
      previousScheduledAt,
    });

    logger.info('Cadence recommendation accepted; touchpoint applied', {
      recommendationId: id,
      patientId: recommendation.patientId,
      touchpointId: appliedTouchpoint.id,
      appliedAction,
      newScheduledAt: targetAt.toISOString(),
      decidedByUserId: userId,
    });

    res.json({ recommendation: updated, rescheduledTouchpoint: appliedTouchpoint });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Failed to record cadence decision', error);
    res.status(500).json({ error: 'Failed to record cadence decision' });
  }
});

/**
 * POST /api/cadence-recommendations/:id/adjust
 * Body: { scheduledAt: ISO string }
 *
 * Care-team monitoring control: move an auto-applied (or manually applied)
 * calendar change to a clinician-chosen time. previousScheduledAt is kept so
 * "restore original timeline" (revert) still works afterwards.
 */
router.post('/:id/adjust', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { scheduledAt } = req.body ?? {};
    const recommendation = await cadenceRecommendationRepository.findById(id);
    if (!recommendation) {
      res.status(404).json({ error: 'Cadence recommendation not found' });
      return;
    }
    if (recommendation.status !== 'applied' && recommendation.status !== 'accepted') {
      res.status(409).json({
        error: `Recommendation is ${recommendation.status}; only an applied change can be adjusted`,
        recommendation,
      });
      return;
    }
    if (!recommendation.appliedTouchpointId) {
      res.status(409).json({ error: 'Applied recommendation has no touchpoint to adjust.' });
      return;
    }
    const targetAt = typeof scheduledAt === 'string' ? new Date(scheduledAt) : null;
    if (!targetAt || Number.isNaN(targetAt.getTime())) {
      res.status(400).json({ error: 'scheduledAt must be a valid ISO date-time' });
      return;
    }
    if (targetAt.getTime() <= Date.now()) {
      res.status(400).json({ error: 'scheduledAt must be in the future' });
      return;
    }

    const rescheduled = await patientProtocolRepository.rescheduleTouchpointIfPending(
      recommendation.appliedTouchpointId,
      targetAt
    );
    if (!rescheduled) {
      res.status(409).json({
        error: 'Touchpoint already fired — plan from the calendar instead.',
      });
      return;
    }
    const updated = await cadenceRecommendationRepository.updateAppliedSchedule(id, targetAt);
    logger.info('Cadence applied change adjusted by care team', {
      recommendationId: id,
      patientId: recommendation.patientId,
      touchpointId: recommendation.appliedTouchpointId,
      newScheduledAt: targetAt.toISOString(),
      adjustedByUserId: req.user?.id ?? null,
    });
    res.json({ recommendation: updated ?? recommendation, rescheduledTouchpoint: rescheduled });
  } catch (error) {
    logger.error('Failed to adjust cadence recommendation', error);
    res.status(500).json({ error: 'Failed to adjust cadence recommendation' });
  }
});

router.post('/:id/revert', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { note } = req.body ?? {};
    const userId = req.user?.id ?? null;
    const recommendation = await cadenceRecommendationRepository.findById(id);
    if (!recommendation) {
      res.status(404).json({ error: 'Cadence recommendation not found' });
      return;
    }
    if (recommendation.status !== 'applied' && recommendation.status !== 'accepted') {
      res.status(409).json({
        error: `Recommendation already ${recommendation.status}`,
        recommendation,
      });
      return;
    }
    if (!recommendation.appliedTouchpointId) {
      res.status(409).json({ error: 'Applied recommendation has no touchpoint to revert.' });
      return;
    }

    if (recommendation.appliedAction === 'rescheduled') {
      if (!recommendation.previousScheduledAt) {
        res.status(409).json({ error: 'Applied recommendation has no prior schedule to restore.' });
        return;
      }
      const restored = await patientProtocolRepository.rescheduleTouchpointIfPending(
        recommendation.appliedTouchpointId,
        new Date(recommendation.previousScheduledAt)
      );
      if (!restored) {
        res.status(409).json({
          error: 'Touchpoint already fired — plan from the calendar instead.',
        });
        return;
      }
    } else if (recommendation.appliedAction === 'created') {
      const cancelled = await patientProtocolRepository.cancelTouchpointIfPending(
        recommendation.appliedTouchpointId
      );
      if (!cancelled) {
        res.status(409).json({
          error: 'Touchpoint already fired — plan from the calendar instead.',
        });
        return;
      }
    } else {
      res.status(409).json({ error: 'Applied recommendation has no reversible action.' });
      return;
    }

    const updated = await cadenceRecommendationRepository.markReverted(id, {
      revertedByUserId: userId,
      revertNote: typeof note === 'string' ? note : null,
    });
    if (!updated) {
      const current = await cadenceRecommendationRepository.findById(id);
      res.status(409).json({
        error: current ? `Recommendation already ${current.status}` : 'Recommendation changed',
      });
      return;
    }
    res.json({ recommendation: updated });
  } catch (error) {
    logger.error('Failed to revert cadence recommendation', error);
    res.status(500).json({ error: 'Failed to revert cadence recommendation' });
  }
});

export { router as cadenceRecommendationRoutes };
