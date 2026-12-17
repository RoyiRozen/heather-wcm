/**
 * Live call hints API (FEATURE_LIVE_CALL_HINTS; off → 404 on everything but
 * /status). Read-only and org-scoped; care managers may read.
 *
 *   GET /api/call-hints/status                 { enabled }
 *   GET /api/call-hints/patients/:patientId    { hints: LiveCallHintsView | null }
 *
 * Nothing is stored: the view comes from the in-memory tracker of the
 * patient's current (or just-ended) call. Live updates arrive on the dashboard
 * socket as `call_hints:update`; this route fills the card when the page is
 * opened mid-call.
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { getLiveCallHints } from '../lib/call-hints/tracker';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('call-hints-route');
const router = express.Router();

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_LIVE_CALL_HINTS') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_LIVE_CALL_HINTS')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

export async function patientCallHintsHandler(req: Request, res: Response): Promise<void> {
  try {
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    res.json({ hints: getLiveCallHints(patient.id) });
  } catch (error) {
    logger.error('Error loading live call hints', error);
    res.status(500).json({ error: 'Failed to load live call hints' });
  }
}

router.get('/patients/:patientId', requireAuth, resolveOrgScope, patientCallHintsHandler);

export const callHintRoutes = router;
