/**
 * The symptom check on the patient profile (FEATURE_SYMPTOM_CHECK, sibling
 * Wave 6.3). Read-only, clinical staff, org-scoped; off: 404 on everything but
 * /status.
 *
 *   GET /api/symptom-checks/status               { enabled }
 *   GET /api/symptom-checks/patients/:patientId  the chip: the open check
 *        ("Checking: chest pain, question 2 of up to 7") and the recent
 *        decisions ("Noted, no alert" for a GREEN)
 *
 * Rows are written only by packages/triage/src/symptom-check/state.ts. Fixed
 * words only: never the patient's words or the answers. Logs carry ids only.
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { symptomCheckRepository } from '../../../../packages/storage/src/repositories/symptom-check-repository';
import { loadSymptomCheckConfig } from '../../../../packages/triage/src/symptom-check/config';
import { isFeatureEnabled } from '../lib/feature-flags';
import { buildSymptomCheckView } from '../lib/symptom-check/view';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('symptom-checks-route');
const router = express.Router();

/** Rows read per patient (the view keeps the open check and the last few days). */
const ROWS_PER_PATIENT = 25;

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_SYMPTOM_CHECK') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

export async function patientSymptomChecksHandler(req: Request, res: Response): Promise<void> {
  try {
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const rows = await symptomCheckRepository.listSymptomChecksForPatient(patient.id, ROWS_PER_PATIENT);
    const loaded = loadSymptomCheckConfig();
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSymptomCheckView(patient.id, rows, loaded.ok ? loaded.config : null, new Date()));
  } catch (error) {
    logger.error('Error loading the symptom check chip', error instanceof Error ? { name: error.name } : undefined, {
      patientId: req.params.patientId,
    });
    res.status(500).json({ error: 'Failed to load symptom checks' });
  }
}

router.get('/patients/:patientId', requireAuth, requireClinicalStaff, resolveOrgScope, patientSymptomChecksHandler);

export const symptomCheckRoutes = router;
