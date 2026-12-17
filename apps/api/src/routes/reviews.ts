import { Router, type Request, type Response } from 'express';
import { patientVisibleInScope, registerTranscriptParamScopeGuard } from '../middleware/org-scope';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireReviewAccess } from '../middleware/auth';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { conversationReviewRepository } from '../../../../packages/storage/src/repositories/conversation-review-repository';
import { notifyReviewCommentCreated } from '../lib/review-comment-notify';
import { dashboardNotificationRepository } from '../../../../packages/storage/src/repositories/dashboard-notification-repository';

const logger = createLogger('reviews-routes');
export const reviewRoutes = Router();
// Org isolation (doc 12): scoped users cannot open another org's
// transcript reviews by id.
registerTranscriptParamScopeGuard(reviewRoutes);


reviewRoutes.use(requireAuth, requireReviewAccess);

function normalizeLimit(value: unknown, fallback = 50): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(parsed)));
}

function normalizeOffset(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.floor(parsed));
}

function messageCount(messages: unknown): number {
  return Array.isArray(messages) ? messages.length : 0;
}

function hasRole(messages: unknown, role: string): boolean {
  return Array.isArray(messages) && messages.some((message) => message?.role === role);
}

const RATING_SEVERITY: Record<'bad' | 'not_great' | 'good', number> = {
  bad: 0,
  not_great: 1,
  good: 2,
};

/** Worst-of-four-categories summary rating, used for list-level filtering/sorting. */
function overallRatingOf(
  ratings: {
    safetyRating: 'bad' | 'not_great' | 'good';
    conversationErgonomicsRating: 'bad' | 'not_great' | 'good';
    humannessEmpathyRating: 'bad' | 'not_great' | 'good';
    informationGatheringResponseRating: 'bad' | 'not_great' | 'good';
  } | null
): 'bad' | 'not_great' | 'good' | null {
  if (!ratings) return null;
  const values = [
    ratings.safetyRating,
    ratings.conversationErgonomicsRating,
    ratings.humannessEmpathyRating,
    ratings.informationGatheringResponseRating,
  ];
  return values.reduce((worst, value) =>
    RATING_SEVERITY[value] < RATING_SEVERITY[worst] ? value : worst
  );
}

function chooseNearestRecording(
  transcriptStartedAt: Date | string | null | undefined,
  recordings: Awaited<ReturnType<typeof callRecordingRepository.findByPatientId>>
) {
  const stored = recordings.filter((recording) => recording.status === 'stored' && recording.blobUrl);
  if (stored.length === 0) return null;
  const startedMs = transcriptStartedAt ? new Date(transcriptStartedAt).getTime() : Number.NaN;
  if (!Number.isFinite(startedMs)) return stored[0];

  return [...stored].sort((left, right) => {
    const leftDelta = Math.abs(new Date(left.createdAt).getTime() - startedMs);
    const rightDelta = Math.abs(new Date(right.createdAt).getTime() - startedMs);
    return leftDelta - rightDelta;
  })[0];
}

reviewRoutes.get('/queue', async (req: Request, res: Response) => {
  try {
    const includeReviewed = req.query.includeReviewed === 'true';
    const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;
    const items = await conversationReviewRepository.listQueue({
      limit: normalizeLimit(req.query.limit),
      offset: normalizeOffset(req.query.offset),
      includeReviewed,
      channel: channel && channel !== 'all' ? channel : undefined,
    });

    // Org isolation (doc 12): scoped reviewers only see their orgs' queue.
    const scope = req.orgScope?.organizationIds;
    const scopedItems = scope
      ? items.filter(({ patient }) => patientVisibleInScope(req, patient as { organizationId?: string | null } | null))
      : items;

    res.json({
      items: scopedItems.map(
        ({ transcript, patient, escalationCount, recordingCount, reviewedAt, ratings, reviewNote }) => ({
          transcriptId: transcript.id,
          patientId: transcript.patientId,
          patient,
          channel: transcript.channel || 'unknown',
          startedAt: transcript.startedAt,
          updatedAt: transcript.updatedAt,
          messageCount: messageCount(transcript.messages),
          hasPatientTurn: hasRole(transcript.messages, 'user'),
          hasAssistantTurn: hasRole(transcript.messages, 'assistant'),
          escalationCount,
          recordingAvailable: recordingCount > 0,
          reviewedAt,
          ratings,
          overallRating: overallRatingOf(ratings),
          reviewNote,
        })
      ),
    });
  } catch (error) {
    logger.error('Failed to load review queue', error);
    res.status(500).json({ error: 'Failed to load review queue' });
  }
});

reviewRoutes.get('/metrics', async (_req: Request, res: Response) => {
  try {
    const metrics = await conversationReviewRepository.getMetrics();
    res.json(metrics);
  } catch (error) {
    logger.error('Failed to load review metrics', error);
    res.status(500).json({ error: 'Failed to load review metrics' });
  }
});

reviewRoutes.get('/:transcriptId', async (req: Request, res: Response) => {
  try {
    const { transcriptId } = req.params;
    const transcript = await transcriptRepository.findById(transcriptId);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    const [patient, escalations, existingReview, recordings, linkedCallRecord] = await Promise.all([
      transcript.patientId ? patientRepository.findById(transcript.patientId) : Promise.resolve(undefined),
      escalationRepository.findByTranscriptId(transcript.id),
      conversationReviewRepository.findByTranscriptId(transcript.id),
      transcript.patientId ? callRecordingRepository.findByPatientId(transcript.patientId) : Promise.resolve([]),
      // CC-4: exact transcript → call-record link (more precise than the
      // nearest-recording heuristic below) for the copyable call SID chip.
      callRecordRepository.findByTranscriptId(transcript.id).catch(() => undefined),
    ]);
    const recording = chooseNearestRecording(transcript.startedAt, recordings);

    res.json({
      transcript,
      callSid: linkedCallRecord?.twilioCallSid ?? recording?.callSid ?? null,
      patient: patient || null,
      escalations,
      recording: recording
        ? {
            id: recording.id,
            callSid: recording.callSid,
            sessionId: recording.sessionId,
            url: null,
            playbackPath: `/api/call-recordings/${recording.id}/playback`,
            durationSec: recording.durationSec,
            createdAt: recording.createdAt,
            status: recording.status,
          }
        : null,
      review: existingReview || null,
    });
  } catch (error) {
    logger.error('Failed to load review detail', error);
    res.status(500).json({ error: 'Failed to load review detail' });
  }
});

reviewRoutes.post('/:transcriptId', async (req: Request, res: Response) => {
  try {
    const { transcriptId } = req.params;
    const transcript = await transcriptRepository.findById(transcriptId);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    const {
      safetyRating,
      conversationErgonomicsRating,
      humannessEmpathyRating,
      informationGatheringResponseRating,
      note,
      flags,
      escalationLabels,
    } = req.body || {};

    // Protocol step 8: ratings are optional — the simplified clinician review
    // is comments-only. When a rating IS provided it must be a valid value.
    const validRatings = new Set(['bad', 'not_great', 'good']);
    type ReviewRating = 'bad' | 'not_great' | 'good';
    const normalizeRating = (value: unknown): ReviewRating | null => {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value === 'string' && validRatings.has(value)) return value as ReviewRating;
      throw new Error('Ratings must be one of bad, not_great, good');
    };
    const normalizedRatings = {
      safetyRating: normalizeRating(safetyRating),
      conversationErgonomicsRating: normalizeRating(conversationErgonomicsRating),
      humannessEmpathyRating: normalizeRating(humannessEmpathyRating),
      informationGatheringResponseRating: normalizeRating(informationGatheringResponseRating),
    };

    const validLabels = new Set([
      'correct',
      'missed',
      'unnecessary',
      'wrong_level',
      'wrong_prompt_type',
      'wrong_level_and_prompt_type',
    ]);
    const validLevels = new Set(['moderate', 'urgent', 'emergency']);
    const normalizedEscalationLabels = Array.isArray(escalationLabels)
      ? escalationLabels.map((label) => {
          if (!validLabels.has(label.label)) {
            throw new Error(`Invalid escalation label: ${label.label}`);
          }
          if (label.expectedLevel && !validLevels.has(label.expectedLevel)) {
            throw new Error(`Invalid expected level: ${label.expectedLevel}`);
          }
          return {
            escalationId: label.escalationId || null,
            label: label.label,
            expectedLevel: label.expectedLevel || null,
            expectedPromptType: label.expectedPromptType || null,
            startMessageIndex:
              typeof label.startMessageIndex === 'number' ? label.startMessageIndex : null,
            endMessageIndex: typeof label.endMessageIndex === 'number' ? label.endMessageIndex : null,
            note: label.note || null,
          };
        })
      : [];

    const normalizedFlags = Array.isArray(flags)
      ? flags.map((flag) => ({
          startMessageIndex: Number(flag.startMessageIndex),
          endMessageIndex: Number(flag.endMessageIndex),
          tags: Array.isArray(flag.tags) ? flag.tags : [],
          note: flag.note || null,
        }))
      : [];

    if (
      normalizedFlags.some(
        (flag) =>
          !Number.isInteger(flag.startMessageIndex) ||
          !Number.isInteger(flag.endMessageIndex) ||
          flag.startMessageIndex < 0 ||
          flag.endMessageIndex < flag.startMessageIndex
      )
    ) {
      res.status(400).json({ error: 'Invalid flag message range' });
      return;
    }

    const bundle = await conversationReviewRepository.upsertReview({
      review: {
        transcriptId,
        patientId: transcript.patientId,
        reviewerUserId: req.user?.id,
        ...normalizedRatings,
        note: typeof note === 'string' ? note : null,
        status: 'submitted',
        submittedAt: new Date(),
      },
      flags: normalizedFlags,
      escalationLabels: normalizedEscalationLabels,
    });

    // CC-11: comment → developer ping (in-app WS event + optional Slack leg).
    // Fire-and-forget: notification failures must never break the review save.
    // This router sits behind requireReviewAccess, so the commenter is always
    // a clinical role (admin/reviewer).
    void (async () => {
      const linkedCallRecord = await callRecordRepository
        .findByTranscriptId(transcriptId)
        .catch(() => undefined);
      await notifyReviewCommentCreated({
        transcriptId,
        callSid: linkedCallRecord?.twilioCallSid ?? null,
        commenterName: req.user?.name ?? null,
      });
      // Durable leg: survives until the developer's next login (the WS/poll
      // buffer above only lasts 15 minutes).
      const commentNotes = normalizedFlags
        .map((flag) => flag.note)
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
      await dashboardNotificationRepository.create({
        type: 'review_comment',
        title: `${req.user?.name?.split(' ')[0] || 'A clinician'} commented on a transcript`,
        body: commentNotes[0] ?? (typeof note === 'string' && note.trim() ? note.trim() : null),
        link: `/reviews/${transcriptId}`,
        recipientRole: 'developer',
        actorName: req.user?.name ?? null,
        payload: { transcriptId, flagCount: normalizedFlags.length },
      });
    })().catch((error) => {
      logger.warn('Review comment notification failed', { error: (error as Error)?.message });
    });

    res.json(bundle);
  } catch (error) {
    logger.error('Failed to save conversation review', error);
    res.status(400).json({ error: (error as Error).message || 'Failed to save review' });
  }
});
