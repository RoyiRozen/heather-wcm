/**
 * Billing simulation routes — mounted at /api/billing-simulation.
 *
 *   GET /status            { enabled } — always answers, so the dashboard can
 *                          decide whether to show the nav tab (same contract as
 *                          /api/clinical-studio/status).
 *   GET /                  the archetype list
 *   GET /:archetypeId      one full simulation run
 *
 * FEATURE_BILLING_SIMULATION off → everything except /status is a 404.
 *
 * The simulation is a pure function over fictional data
 * (`lib/billing-simulation.ts`): these routes read no patient, write nothing,
 * and need no org scoping. Auth is still required — it is a staff surface.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import { listBillingArchetypes, runBillingSimulation } from '../lib/billing-simulation';

const logger = createLogger('billing-simulation-routes');
const router = express.Router();

router.use(requireAuth);

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_BILLING_SIMULATION') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_BILLING_SIMULATION')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.get('/', (_req: Request, res: Response) => {
  res.json({ archetypes: listBillingArchetypes() });
});

router.get('/:archetypeId', (req: Request, res: Response) => {
  try {
    const result = runBillingSimulation(req.params.archetypeId);
    if (!result) {
      res.status(404).json({ error: 'Unknown archetype' });
      return;
    }
    res.json(result);
  } catch (error) {
    logger.error('Billing simulation failed', error);
    res.status(500).json({ error: 'Billing simulation failed' });
  }
});

export const billingSimulationRoutes = router;
