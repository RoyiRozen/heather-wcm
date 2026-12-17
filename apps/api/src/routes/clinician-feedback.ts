/**
 * Clinician input layer — capture + Product Feedback board endpoints.
 *
 * Clinicians (review-access roles, plus the Test Lab's technical_team users)
 * submit feedback about a call — typed or voice memo — linked to the exact
 * run/step/transcript. Submission fires a background triage run
 * (feedback-triage-agent) and returns immediately; the modal polls
 * GET /:feedbackId until the status flips.
 *
 * Developers approve/edit/reject the resulting product_dev_items. Approval
 * never auto-applies anything (prompt_revision_proposals doctrine).
 *
 * Voice memos follow the call-recording storage pattern: Vercel Blob when a
 * token is configured, tmp/ fallback locally, and playback only through the
 * authenticated proxy below — the storage URL never reaches the browser.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { createLogger } from '../../../../packages/common/src/logger';
import { getOpenAiSdkOptions } from '../../../../packages/common/src/region-config';
import { requireAuth, requireDeveloperAccess } from '../middleware/auth';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import {
  clinicianFeedbackRepository,
} from '../../../../packages/storage/src/repositories/clinician-feedback-repository';
import {
  devPatientTestingRepository,
} from '../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { isEdDiagnosisKey } from '../lib/ed-diagnosis-modules';
import type {
  FeedbackReferencedMessage,
  FeedbackStepContext,
} from '../../../../packages/storage/src/db';
import { startFeedbackTriageRun } from '../llm/feedback-triage-agent';
import { renderFeedbackTasksMarkdown } from '../../../../packages/storage/src/lib/feedback-tasks-markdown';
import { readStoredAudio, storePrivateAudio, TWILIO_RECORDING_PREFIX } from '../lib/private-audio-store';

const logger = createLogger('clinician-feedback');
const router = express.Router();

router.use(requireAuth);
// Org isolation: the :patientId context route 404s for scoped users when the
// patient is outside their organizations.
registerPatientParamScopeGuard(router);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MEMO_BODY_CHARS = 20_000;

/**
 * Submission gate: review-access roles (admin/reviewer/developer — the real
 * clinician reviewers this expands to) PLUS the Test Lab's own audience
 * ('dev' role, technical_team professional role), which requireReviewAccess
 * alone would 403.
 */
export function requireFeedbackSubmitAccess(req: Request, res: Response, next: NextFunction) {
  const role = req.user?.role;
  const professionalRole = req.user?.professionalRole;
  if (
    role === 'admin' ||
    role === 'reviewer' ||
    role === 'developer' ||
    role === 'dev' ||
    professionalRole === 'technical_team'
  ) {
    next();
    return;
  }
  res.status(403).json({ error: 'Review access required' });
}

// ---------------------------------------------------------------------------
// Voice memo storage (call-recording pattern: blob or local tmp + authed proxy)
// ---------------------------------------------------------------------------

const LOCAL_AUDIO_PREFIX = 'local-feedback-audio:';
const LOCAL_AUDIO_DIR = () => path.join(process.cwd(), 'tmp', 'feedback-audio');

export async function storeFeedbackAudio(buffer: Buffer, contentType: string): Promise<string> {
  const extension = contentType.includes('ogg') ? 'ogg' : contentType.includes('mp4') ? 'm4a' : 'webm';
  const filename = `clinician-feedback-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extension}`;
  const useBlob = !!process.env.BLOB_READ_WRITE_TOKEN || !!process.env.VERCEL;

  if (useBlob) {
    // Nov 17, 2026: private (was public); a clinician's spoken note can name
    // a patient. Played only through the authenticated proxy below.
    return storePrivateAudio({ pathname: `feedback-audio/${filename}`, buffer, contentType });
  }

  // Local fallback stays off the static web surface; only the authenticated
  // proxy below resolves this internal locator.
  const dir = LOCAL_AUDIO_DIR();
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, filename), buffer);
  return `${LOCAL_AUDIO_PREFIX}${filename}`;
}

export async function resolveFeedbackAudio(
  locator: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  // Twilio locators are call recordings only; a memo locator is never one.
  if (locator.startsWith(TWILIO_RECORDING_PREFIX)) return null;
  return readStoredAudio(locator, {
    localPrefix: LOCAL_AUDIO_PREFIX,
    localDir: LOCAL_AUDIO_DIR(),
    defaultContentType: 'audio/webm',
  });
}

/**
 * The one voice-memo transcription path (also reused by the Clinical Studio's
 * voice annotations, CS4): whisper via the same SDK options the voice stack
 * uses. Returns the raw text for the human to edit — never authoritative.
 */
export async function transcribeVoiceMemo(buffer: Buffer, contentType: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('Transcription is not configured (missing OPENAI_API_KEY)');
  const { default: OpenAI, toFile } = await import('openai');
  const client = new OpenAI(getOpenAiSdkOptions(apiKey));
  const extension = contentType.includes('ogg') ? 'ogg' : contentType.includes('mp4') ? 'm4a' : 'webm';
  const transcription = await client.audio.transcriptions.create({
    model: process.env.FEEDBACK_STT_MODEL || 'whisper-1',
    file: await toFile(buffer, `memo.${extension}`, { type: contentType }),
  });
  return transcription.text ?? '';
}

// ---------------------------------------------------------------------------
// Input sanitizers (pure, exported for tests)
// ---------------------------------------------------------------------------

export function sanitizeReferencedMessages(value: unknown): FeedbackReferencedMessage[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is Record<string, unknown> =>
        !!entry &&
        typeof entry === 'object' &&
        typeof (entry as Record<string, unknown>).startIndex === 'number' &&
        typeof (entry as Record<string, unknown>).endIndex === 'number' &&
        typeof (entry as Record<string, unknown>).quote === 'string'
    )
    .slice(0, 50)
    .map((entry) => ({
      startIndex: Math.max(0, Math.floor(entry.startIndex as number)),
      endIndex: Math.max(0, Math.floor(entry.endIndex as number)),
      quote: (entry.quote as string).slice(0, 2000),
      label:
        entry.label === 'good' || entry.label === 'note'
          ? (entry.label as 'good' | 'note')
          : 'bad',
    }));
}

export function sanitizeStepContext(value: unknown): FeedbackStepContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const context: FeedbackStepContext = {};
  if (typeof raw.protocolDay === 'number' && Number.isFinite(raw.protocolDay)) {
    context.protocolDay = Math.floor(raw.protocolDay);
  }
  if (typeof raw.variant === 'string' && raw.variant.trim()) context.variant = raw.variant.trim().slice(0, 80);
  if (typeof raw.label === 'string' && raw.label.trim()) context.label = raw.label.trim().slice(0, 160);
  return Object.keys(context).length > 0 ? context : null;
}

function optionalUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_REGEX.test(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Capture endpoints
// ---------------------------------------------------------------------------

/**
 * POST /audio — store a voice memo and transcribe it. Returns the opaque
 * locator plus the raw transcription for the clinician to edit/confirm in the
 * modal (the edited text is what triage consumes).
 */
router.post(
  '/audio',
  requireFeedbackSubmitAccess,
  upload.single('audio'),
  async (req: Request, res: Response) => {
    try {
      const file = req.file;
      if (!file || !file.buffer?.length) {
        res.status(400).json({ error: 'An audio file is required' });
        return;
      }
      if (!process.env.OPENAI_API_KEY) {
        res.status(503).json({ error: 'Transcription is not configured (missing OPENAI_API_KEY)' });
        return;
      }

      const contentType = file.mimetype || 'audio/webm';
      const audioLocator = await storeFeedbackAudio(file.buffer, contentType);
      const transcription = await transcribeVoiceMemo(file.buffer, contentType);

      res.json({ audioLocator, transcription });
    } catch (error) {
      logger.error('Voice memo upload/transcription failed', error);
      res.status(500).json({ error: 'Failed to process the voice memo' });
    }
  }
);

/**
 * POST / — create a feedback row and fire the background triage run.
 * Returns immediately (same non-blocking shape as memory extraction).
 */
router.post('/', requireFeedbackSubmitAccess, async (req: Request, res: Response) => {
  try {
    const {
      patientId,
      runId,
      stepId,
      transcriptId,
      inputMode,
      body,
      audioLocator,
      audioTranscriptionRaw,
      referencedMessages,
      stepContext,
    } = req.body || {};

    const mode = inputMode === 'voice' ? 'voice' : 'text';
    const trimmedBody = typeof body === 'string' ? body.trim().slice(0, MAX_MEMO_BODY_CHARS) : '';
    if (!trimmedBody && !(mode === 'voice' && typeof audioLocator === 'string' && audioLocator)) {
      res.status(400).json({ error: 'Feedback text (or a voice memo) is required' });
      return;
    }

    const feedback = await clinicianFeedbackRepository.createFeedback({
      patientId: optionalUuid(patientId),
      runId: optionalUuid(runId),
      stepId: optionalUuid(stepId),
      transcriptId: optionalUuid(transcriptId),
      source: 'test_lab',
      inputMode: mode,
      body: trimmedBody || null,
      audioLocator: typeof audioLocator === 'string' && audioLocator ? audioLocator : null,
      audioTranscriptionRaw:
        typeof audioTranscriptionRaw === 'string' && audioTranscriptionRaw
          ? audioTranscriptionRaw.slice(0, MAX_MEMO_BODY_CHARS)
          : null,
      referencedMessages: sanitizeReferencedMessages(referencedMessages),
      stepContext: sanitizeStepContext(stepContext),
      submittedByUserId: req.user?.id ?? null,
      status: 'submitted',
    });

    // Fire-and-forget: a triage failure must never break feedback capture.
    void startFeedbackTriageRun(feedback.id);

    res.json({ feedback });
  } catch (error) {
    logger.error('Failed to create clinician feedback', error);
    res.status(500).json({ error: 'Failed to submit feedback' });
  }
});

/**
 * GET /context/:patientId — the active run's completed steps with their
 * transcripts, for the modal's evidence picker.
 */
router.get(
  '/context/:patientId',
  requireFeedbackSubmitAccess,
  async (req: Request, res: Response) => {
    try {
      const review = await devPatientTestingRepository.getProtocolReview(req.params.patientId);
      if (!review) {
        res.json({ run: null, steps: [] });
        return;
      }
      const completed = review.steps.filter(
        (step: { status: string; transcript_id: string | null }) =>
          step.status === 'completed' && step.transcript_id
      );
      const steps = await Promise.all(
        completed.map(async (step: Record<string, unknown>) => {
          const transcript = await transcriptRepository
            .findById(step.transcript_id as string)
            .catch(() => undefined);
          return {
            id: step.id,
            stepOrder: step.step_order,
            protocolDay: step.protocol_day,
            variant: step.variant,
            label: step.label,
            transcriptId: step.transcript_id,
            messages: Array.isArray(transcript?.messages) ? transcript.messages : [],
          };
        })
      );
      res.json({ run: { id: review.run.id }, steps });
    } catch (error) {
      logger.error('Failed to load feedback context', error, { patientId: req.params.patientId });
      res.status(500).json({ error: 'Failed to load context' });
    }
  }
);

/**
 * GET / — cross-patient feedback list, filterable by protocol lane (ED pilot).
 *
 * Doubles as the study's provider adoption/acceptability instrument (Aim 2):
 * `?conditionRoute=general` narrows to ED-lane calls, `?edDiagnosis=` to one
 * study diagnosis, and `?submittedByUserId=` gives submissions per provider —
 * the three cuts the adoption measure needs.
 *
 * Developer/admin only, matching the rest of the board surface: this reads
 * across every patient, so it is not a care-team view.
 */
router.get('/', requireDeveloperAccess, async (req: Request, res: Response) => {
  try {
    const conditionRoute =
      req.query.conditionRoute === 'hf' || req.query.conditionRoute === 'general'
        ? req.query.conditionRoute
        : undefined;

    const feedback = await clinicianFeedbackRepository.listFeedback({
      conditionRoute,
      edDiagnosis:
        typeof req.query.edDiagnosis === 'string' && isEdDiagnosisKey(req.query.edDiagnosis)
          ? req.query.edDiagnosis
          : undefined,
      submittedByUserId:
        typeof req.query.submittedByUserId === 'string' ? req.query.submittedByUserId : undefined,
      limit: Math.min(Number(req.query.limit) || 200, 500),
    });

    res.json({ feedback, count: feedback.length });
  } catch (error) {
    logger.error('Failed to list clinician feedback', error);
    res.status(500).json({ error: 'Failed to list feedback' });
  }
});

// ---------------------------------------------------------------------------
// Board endpoints (developer/admin)
// ---------------------------------------------------------------------------

/** GET /items — the board list. Filter by status/kind/severity. */
router.get('/items', requireDeveloperAccess, async (req: Request, res: Response) => {
  try {
    const items = await clinicianFeedbackRepository.listItems({
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
      severity: typeof req.query.severity === 'string' ? req.query.severity : undefined,
    });
    res.json({ items });
  } catch (error) {
    logger.error('Failed to list product dev items', error);
    res.status(500).json({ error: 'Failed to list items' });
  }
});

/** GET /items/export.md — rendered markdown of approved items (same renderer as the export script). */
router.get('/items/export.md', requireDeveloperAccess, async (_req: Request, res: Response) => {
  try {
    const approved = await clinicianFeedbackRepository.listItems({ status: 'approved' });
    const exported = await clinicianFeedbackRepository.listItems({ status: 'exported' });
    res
      .type('text/markdown')
      .send(renderFeedbackTasksMarkdown([...approved, ...exported], { generatedAt: new Date() }));
  } catch (error) {
    logger.error('Failed to render tasks export', error);
    res.status(500).json({ error: 'Failed to render export' });
  }
});

const ITEM_EDITABLE_STATUSES = new Set([
  'proposed',
  'approved',
  'rejected',
  'exported',
  'in_progress',
  'done',
]);

/** PATCH /items/:itemId — approve / reject / edit. Never applies anything. */
router.patch('/items/:itemId', requireDeveloperAccess, async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params;
    if (!UUID_REGEX.test(itemId)) {
      res.status(400).json({ error: 'Invalid item id' });
      return;
    }
    const {
      status,
      reviewNote,
      plan,
      severity,
      title,
      summary,
      affectedWorkflow,
      priorityRank,
      duplicateOfItemId,
    } = req.body || {};

    const changes: Record<string, unknown> = {};
    if (status !== undefined) {
      if (typeof status !== 'string' || !ITEM_EDITABLE_STATUSES.has(status)) {
        res.status(400).json({ error: 'Invalid status' });
        return;
      }
      if (status === 'rejected' && !(typeof reviewNote === 'string' && reviewNote.trim())) {
        res.status(400).json({ error: 'Rejecting an item requires a review note' });
        return;
      }
      changes.status = status;
      changes.reviewedByUserId = req.user?.id ?? null;
      changes.reviewedAt = new Date();
    }
    if (reviewNote !== undefined) {
      changes.reviewNote = typeof reviewNote === 'string' && reviewNote.trim() ? reviewNote.trim() : null;
    }
    if (plan !== undefined && plan && typeof plan === 'object' && !Array.isArray(plan)) {
      changes.plan = plan;
    }
    if (severity !== undefined) {
      if (!['critical', 'high', 'medium', 'low'].includes(severity)) {
        res.status(400).json({ error: 'Invalid severity' });
        return;
      }
      changes.severity = severity;
    }
    if (title !== undefined && typeof title === 'string' && title.trim()) {
      changes.title = title.trim().slice(0, 200);
    }
    if (summary !== undefined && typeof summary === 'string' && summary.trim()) {
      changes.summary = summary.trim();
    }
    if (affectedWorkflow !== undefined) {
      changes.affectedWorkflow =
        typeof affectedWorkflow === 'string' && affectedWorkflow.trim()
          ? affectedWorkflow.trim().slice(0, 120)
          : null;
    }
    if (priorityRank !== undefined) {
      changes.priorityRank =
        typeof priorityRank === 'number' && Number.isFinite(priorityRank)
          ? Math.max(1, Math.round(priorityRank))
          : null;
    }
    if (duplicateOfItemId !== undefined) {
      changes.duplicateOfItemId = optionalUuid(duplicateOfItemId);
    }

    if (Object.keys(changes).length === 0) {
      res.status(400).json({ error: 'No valid changes provided' });
      return;
    }

    const updated = await clinicianFeedbackRepository.updateItem(itemId, changes);
    if (!updated) {
      res.status(404).json({ error: 'Item not found' });
      return;
    }
    res.json({ item: updated });
  } catch (error) {
    logger.error('Failed to update product dev item', error, { itemId: req.params.itemId });
    res.status(500).json({ error: 'Failed to update item' });
  }
});

// ---------------------------------------------------------------------------
// Feedback status + audio (keep the :feedbackId params LAST so they can't
// shadow /items or /context)
// ---------------------------------------------------------------------------

/** GET /:feedbackId — feedback + latest triage run + produced item ids (the poll target). */
router.get('/:feedbackId', requireFeedbackSubmitAccess, async (req: Request, res: Response) => {
  try {
    const { feedbackId } = req.params;
    if (!UUID_REGEX.test(feedbackId)) {
      res.status(400).json({ error: 'Invalid feedback id' });
      return;
    }
    const feedback = await clinicianFeedbackRepository.findFeedbackById(feedbackId);
    if (!feedback) {
      res.status(404).json({ error: 'Feedback not found' });
      return;
    }
    const triageRun = await clinicianFeedbackRepository.latestTriageRunForFeedback(feedbackId);
    let itemIds: string[] = [];
    if (triageRun?.status === 'completed') {
      const items = await clinicianFeedbackRepository.listItemsByTriageRunId(triageRun.id);
      itemIds = items.map((item) => item.id);
    }
    res.json({
      feedback,
      triage: triageRun
        ? { id: triageRun.id, status: triageRun.status, error: triageRun.error, model: triageRun.model }
        : null,
      itemIds,
    });
  } catch (error) {
    logger.error('Failed to load feedback', error, { feedbackId: req.params.feedbackId });
    res.status(500).json({ error: 'Failed to load feedback' });
  }
});

/** POST /:feedbackId/retry-triage — re-run a failed triage pass. */
router.post(
  '/:feedbackId/retry-triage',
  requireFeedbackSubmitAccess,
  async (req: Request, res: Response) => {
    try {
      const { feedbackId } = req.params;
      if (!UUID_REGEX.test(feedbackId)) {
        res.status(400).json({ error: 'Invalid feedback id' });
        return;
      }
      const feedback = await clinicianFeedbackRepository.findFeedbackById(feedbackId);
      if (!feedback) {
        res.status(404).json({ error: 'Feedback not found' });
        return;
      }
      if (feedback.status === 'triaging') {
        res.status(409).json({ error: 'Triage is already running' });
        return;
      }
      void startFeedbackTriageRun(feedbackId);
      res.json({ ok: true });
    } catch (error) {
      logger.error('Failed to retry triage', error, { feedbackId: req.params.feedbackId });
      res.status(500).json({ error: 'Failed to retry triage' });
    }
  }
);

/**
 * GET /:feedbackId/audio — authenticated voice-memo playback proxy.
 * The storage URL never reaches the browser.
 */
router.get('/:feedbackId/audio', requireFeedbackSubmitAccess, async (req: Request, res: Response) => {
  try {
    const { feedbackId } = req.params;
    if (!UUID_REGEX.test(feedbackId)) {
      res.status(400).json({ error: 'Invalid feedback id' });
      return;
    }
    const feedback = await clinicianFeedbackRepository.findFeedbackById(feedbackId);
    if (!feedback?.audioLocator) {
      res.status(404).json({ error: 'No audio for this feedback' });
      return;
    }
    const resolved = await resolveFeedbackAudio(feedback.audioLocator);
    if (!resolved) {
      res.status(502).json({ error: 'Audio storage unavailable' });
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', resolved.contentType);
    res.setHeader('Content-Length', String(resolved.bytes.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(resolved.bytes);
  } catch (error) {
    logger.error('Failed to proxy feedback audio', error, { feedbackId: req.params.feedbackId });
    if (!res.headersSent) res.status(500).json({ error: 'Failed to play audio' });
  }
});

export default router;
