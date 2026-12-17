import express from 'express';
import type { Request, Response } from 'express';
import { isNavigationOutcomeKind, validateNavigationOutcome } from '../../../../packages/common/src/navigation-outcomes';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { patientNavigationRepository } from '../../../../packages/storage/src/repositories/patient-navigation-repository';
import { patientVisibleInScope } from '../middleware/org-scope';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('patient-navigation');
const router = express.Router({ mergeParams: true });

// Mounted below patients.ts workforce authentication and organization scope.
router.use(async (req, res, next) => {
  try {
    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    next();
  } catch (error) {
    logger.error('Navigation access lookup failed', error);
    res.status(500).json({ error: 'Unable to load navigation outcomes.' });
  }
});

router.get('/', async (req: Request, res: Response) => {
  try {
    res.json({ outcomes: await patientNavigationRepository.list(req.params.id) });
  } catch (error) {
    logger.error('Navigation outcome read failed', error);
    res.status(500).json({ error: 'Unable to load navigation outcomes.' });
  }
});

router.get('/:kind/history', async (req: Request, res: Response) => {
  if (!isNavigationOutcomeKind(req.params.kind)) {
    res.status(400).json({ error: 'Unknown navigation outcome.' });
    return;
  }
  try {
    res.json({ history: await patientNavigationRepository.history(req.params.id, req.params.kind) });
  } catch (error) {
    logger.error('Navigation history read failed', error);
    res.status(500).json({ error: 'Unable to load outcome history.' });
  }
});

router.put('/:kind', async (req: Request, res: Response) => {
  if (!isNavigationOutcomeKind(req.params.kind)) {
    res.status(400).json({ error: 'Unknown navigation outcome.' });
    return;
  }
  const parsed = validateNavigationOutcome(req.params.kind, req.body);
  if (parsed.error) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  try {
    const outcome = await patientNavigationRepository.record(req.params.id, req.params.kind, parsed.data!, {
      id: req.user.id, name: req.user.name || req.user.email || 'Clinical staff',
    });
    if (!outcome) {
      res.status(409).json({ error: 'Another team member updated this outcome. Reload before making further changes.' });
      return;
    }
    res.json({ outcome });
  } catch (error) {
    logger.error('Navigation outcome save failed', error);
    res.status(500).json({ error: 'Unable to save navigation outcome.' });
  }
});

export default router;
