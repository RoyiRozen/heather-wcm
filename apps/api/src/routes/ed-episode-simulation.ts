/**
 * ED episode simulation routes — mounted at /api/ed-episode-simulation.
 *
 *   GET /status              { enabled } — always answers, so the dashboard can
 *                            decide whether to show the nav tab (same contract
 *                            as /api/billing-simulation/status).
 *   GET /archetypes          the archetype list
 *   GET /run/:key            one full simulation run
 *   GET /run/:key/receipt    that run's de-identified HTML receipt
 *
 * FEATURE_ED_TRANSITIONS off → everything except /status is a 404.
 *
 * The simulation is a pure function over fictional data
 * (`lib/ed-episode-simulation.ts`): these routes read no patient, write
 * nothing, and need no org scoping. Auth is still required — it is a staff
 * surface, care-manager (navigator) included.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth } from '../middleware/auth';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  listEdEpisodeArchetypes,
  runEdEpisodeSimulation,
} from '../lib/ed-episode-simulation';
import type { ArchetypeKey } from '../lib/ed-episode-archetypes';
import { renderEpisodeReceiptHtml } from '../reporting/episode-receipt';

const logger = createLogger('ed-episode-simulation-routes');
const router = express.Router();

router.use(requireAuth);

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_ED_TRANSITIONS') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.get('/archetypes', (_req: Request, res: Response) => {
  res.json({ archetypes: listEdEpisodeArchetypes() });
});

function isKnownArchetype(key: string): key is ArchetypeKey {
  return listEdEpisodeArchetypes().some((entry) => entry.key === key);
}

router.get('/run/:key', (req: Request, res: Response) => {
  const key = req.params.key;
  if (!isKnownArchetype(key)) {
    res.status(404).json({ error: 'Unknown archetype' });
    return;
  }
  try {
    const result = runEdEpisodeSimulation(key);
    res.json({
      archetypeKey: result.archetype.key,
      label: result.archetype.label,
      episode: result.episode,
      narrative: result.narrative,
      routing: result.routing,
      scheduling: result.scheduling,
      diagnosisModule: result.diagnosisModule,
    });
  } catch (error) {
    logger.error('ED episode simulation failed', error);
    res.status(500).json({ error: 'ED episode simulation failed' });
  }
});

router.get('/run/:key/receipt', (req: Request, res: Response) => {
  const key = req.params.key;
  if (!isKnownArchetype(key)) {
    res.status(404).json({ error: 'Unknown archetype' });
    return;
  }
  try {
    const result = runEdEpisodeSimulation(key);
    res.type('html').send(renderEpisodeReceiptHtml(result.episode));
  } catch (error) {
    logger.error('ED episode receipt failed', error);
    res.status(500).json({ error: 'ED episode receipt failed' });
  }
});

export const edEpisodeSimulationRoutes = router;
