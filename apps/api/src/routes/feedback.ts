/**
 * Message Feedback Routes
 * API endpoints for storing and retrieving message ratings in the playground
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { messageFeedbackRepository } from '../../../../packages/storage/src/repositories/message-feedback-repository';
import { requireAuth } from '../middleware/auth';
import posthog from '../lib/posthog';

const logger = createLogger('feedback-api');
const router = express.Router();

// All feedback routes require authentication
router.use(requireAuth);

/**
 * POST /api/feedback
 * Create or update feedback for a message
 */
router.post('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      transcriptId,
      messageIndex,
      rubricType,
      monitoringScoreDelta,
      // Clinical rubrics
      correctnessScore,
      safetyScore,
      harmScore,
      hallucinationScore,
      escalationsScore,
      // Care coach rubrics
      empathyScore,
      trustScore,
      clarityScore,
      toneScore,
      rewrittenResponse,
      comment,
      isConcerning,
    } = req.body;

    // Validate required fields
    if (!transcriptId || messageIndex === undefined || messageIndex === null) {
      res.status(400).json({
        error: 'Missing required fields',
        details: 'transcriptId and messageIndex are required',
      });
      return;
    }

    // Validate rubric type
    const validRubricTypes = ['clinical', 'care_coach'];
    const finalRubricType = rubricType && validRubricTypes.includes(rubricType) ? rubricType : 'clinical';

    // Validate score ranges (1-5)
    const validateScore = (score: number | undefined | null, name: string) => {
      if (score !== undefined && score !== null) {
        if (!Number.isInteger(score) || score < 1 || score > 5) {
          return `${name} must be an integer between 1 and 5`;
        }
      }
      return null;
    };

    if (
      monitoringScoreDelta !== undefined &&
      monitoringScoreDelta !== null &&
      ![-1, 0, 1].includes(Number(monitoringScoreDelta))
    ) {
      res.status(400).json({
        error: 'Invalid monitoring score',
        details: 'monitoringScoreDelta must be -1, 0, or 1',
      });
      return;
    }

    const scoreErrors = [
      // Clinical rubrics
      validateScore(correctnessScore, 'correctnessScore'),
      validateScore(safetyScore, 'safetyScore'),
      validateScore(harmScore, 'harmScore'),
      validateScore(hallucinationScore, 'hallucinationScore'),
      validateScore(escalationsScore, 'escalationsScore'),
      // Care coach rubrics
      validateScore(empathyScore, 'empathyScore'),
      validateScore(trustScore, 'trustScore'),
      validateScore(clarityScore, 'clarityScore'),
      validateScore(toneScore, 'toneScore'),
    ].filter(Boolean);

    if (scoreErrors.length > 0) {
      res.status(400).json({
        error: 'Invalid score values',
        details: scoreErrors,
      });
      return;
    }

    // Get user ID from auth (set by requireAuth middleware)
    const userId = (req as any).user?.id;

    const feedback = await messageFeedbackRepository.upsert({
      transcriptId,
      messageIndex,
      monitoringScoreDelta:
        monitoringScoreDelta !== undefined && monitoringScoreDelta !== null
          ? Number(monitoringScoreDelta)
          : undefined,
      rubricType: finalRubricType,
      // Clinical rubrics
      correctnessScore: correctnessScore ?? null,
      safetyScore: safetyScore ?? null,
      harmScore: harmScore ?? null,
      hallucinationScore: hallucinationScore ?? null,
      escalationsScore: escalationsScore ?? null,
      // Care coach rubrics
      empathyScore: empathyScore ?? null,
      trustScore: trustScore ?? null,
      clarityScore: clarityScore ?? null,
      toneScore: toneScore ?? null,
      rewrittenResponse: rewrittenResponse ?? null,
      comment: comment ?? null,
      isConcerning: isConcerning ?? false,
      createdByUserId: userId,
    });

    logger.info('Message feedback saved', {
      feedbackId: feedback.id,
      transcriptId,
      messageIndex,
      rubricType: finalRubricType,
      userId,
    });

    if (userId) {
      posthog.capture({
        distinctId: userId,
        event: 'message_feedback_submitted',
        properties: {
          transcript_id: transcriptId,
          message_index: messageIndex,
          rubric_type: finalRubricType,
          is_concerning: isConcerning ?? false,
          has_rewritten_response: !!rewrittenResponse,
        },
      });
    }

    res.json({ feedback });
  } catch (error) {
    logger.error('Failed to save message feedback', error);
    res.status(500).json({
      error: 'Failed to save feedback',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});


/**
 * GET /api/feedback/:transcriptId
 * Get all feedback for a transcript
 */
router.get('/:transcriptId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { transcriptId } = req.params;

    if (!transcriptId) {
      res.status(400).json({ error: 'transcriptId is required' });
      return;
    }

    const feedbackList = await messageFeedbackRepository.findByTranscriptId(transcriptId);

    // Convert to a map keyed by messageIndex for easier frontend consumption
    const feedbackMap: Record<number, typeof feedbackList[0]> = {};
    for (const feedback of feedbackList) {
      feedbackMap[feedback.messageIndex] = feedback;
    }

    res.json({ feedback: feedbackMap, count: feedbackList.length });
  } catch (error) {
    logger.error('Failed to fetch message feedback', error);
    res.status(500).json({
      error: 'Failed to fetch feedback',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * PATCH /api/feedback/:transcriptId/:messageIndex/comment
 * Update just the comment for a specific message feedback
 */
router.patch('/:transcriptId/:messageIndex/comment', async (req: Request, res: Response): Promise<void> => {
  try {
    const { transcriptId, messageIndex } = req.params;
    const { comment } = req.body;

    if (!transcriptId || messageIndex === undefined) {
      res.status(400).json({ error: 'transcriptId and messageIndex are required' });
      return;
    }

    const msgIdx = parseInt(messageIndex, 10);
    if (isNaN(msgIdx)) {
      res.status(400).json({ error: 'messageIndex must be a number' });
      return;
    }

    const feedback = await messageFeedbackRepository.updateComment(
      transcriptId,
      msgIdx,
      comment ?? null
    );

    if (!feedback) {
      res.status(404).json({ error: 'Feedback not found for this message' });
      return;
    }

    res.json({ feedback });
  } catch (error) {
    logger.error('Failed to update feedback comment', error);
    res.status(500).json({
      error: 'Failed to update comment',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * GET /api/feedback
 * Get all feedback with transcript and patient info (for review page)
 */
router.get('/', async (_req: Request, res: Response): Promise<void> => {
  try {
    const { transcriptRepository } = await import('../../../../packages/storage/src/repositories/transcript-repository');
    const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
    const { userRepository } = await import('../../../../packages/storage/src/repositories/user-repository');

    // Get all feedback
    const allFeedback = await messageFeedbackRepository.findAll();

    // Enrich with transcript, patient, and reviewer (user) info
    const enrichedFeedback = await Promise.all(
      allFeedback.map(async (feedback) => {
        const transcript = await transcriptRepository.findById(feedback.transcriptId);
        let patient = null;
        let reviewer = null;

        if (transcript?.patientId) {
          patient = await patientRepository.findById(transcript.patientId);
        }

        // Get reviewer (user who gave the feedback)
        if (feedback.createdByUserId) {
          const user = await userRepository.findById(feedback.createdByUserId);
          if (user) {
            reviewer = {
              id: user.id,
              email: user.email,
              role: user.role,
            };
          }
        }

        return {
          ...feedback,
          transcript: transcript ? {
            id: transcript.id,
            patientId: transcript.patientId,
            conversationId: transcript.conversationId,
            startedAt: transcript.startedAt,
            messageCount: Array.isArray(transcript.messages) ? transcript.messages.length : 0,
            messages: transcript.messages, // Include full messages for transcript viewer
          } : null,
          patient: patient ? {
            id: patient.id,
            firstName: patient.firstName,
            lastName: patient.lastName,
            phone: patient.phone,
          } : null,
          reviewer,
        };
      })
    );

    res.json({
      feedback: enrichedFeedback,
      count: enrichedFeedback.length,
    });
  } catch (error) {
    logger.error('Failed to fetch all feedback', error);
    res.status(500).json({
      error: 'Failed to fetch feedback',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

export const feedbackRoutes = router;
