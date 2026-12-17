/**
 * "What Heather had in mind" API (FEATURE_CALL_THINKING; off → 404 on
 * everything but /status). Read-only and org-scoped.
 *
 *   GET /api/call-thinking/status                       { enabled }
 *   GET /api/call-thinking/transcripts/:transcriptId    the call's prompts, and
 *        what changed before each of Heather's lines (keyed by the line's place
 *        among the transcript's non-system turns, the list the dashboard shows)
 *
 * Rows are written only by lib/call-thinking/recorder.ts during the call.
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { callThinkingRepository } from '../../../../packages/storage/src/repositories/call-thinking-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { buildCallThinkingView, type TranscriptTurnLike } from '../lib/call-thinking/model';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth, requireCareTeamOrDeveloper } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('call-thinking-route');
const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_CALL_THINKING') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_CALL_THINKING')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

function transcriptTurns(messages: unknown): TranscriptTurnLike[] {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m): m is { role: string; content: unknown } => !!m && typeof m === 'object' && typeof (m as { role?: unknown }).role === 'string')
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' }));
}

export async function transcriptCallThinkingHandler(req: Request, res: Response): Promise<void> {
  try {
    const transcriptId = req.params.transcriptId;
    if (!UUID.test(transcriptId)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const transcript = await transcriptRepository.findById(transcriptId);
    if (!transcript) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    // A scoped user sees a call only through a patient in one of their orgs.
    const scoped = Boolean(req.orgScope?.organizationIds);
    const patient = transcript.patientId ? await patientRepository.findById(transcript.patientId) : undefined;
    if ((scoped && !patient) || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const rows = await callThinkingRepository.listForTranscript(transcript.id);
    const view = buildCallThinkingView(rows, transcriptTurns(transcript.messages));
    res.json({ transcriptId: transcript.id, recorded: rows.length > 0, ...view });
  } catch (error) {
    logger.error('Error loading call thinking', error);
    res.status(500).json({ error: 'Failed to load what Heather had in mind' });
  }
}

router.get(
  '/transcripts/:transcriptId',
  requireAuth,
  requireCareTeamOrDeveloper,
  resolveOrgScope,
  transcriptCallThinkingHandler,
);

export const callThinkingRoutes = router;
