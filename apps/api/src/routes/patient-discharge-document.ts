/**
 * GET /api/patients/:patientId/discharge-document — the patient's discharge
 * document for the profile's "Discharge document" card (P1-2: "how can I view
 * the discharge doc or know their clinical course in the ED?").
 *
 * Registered on the patients router (routes/patients.ts), after requireAuth,
 * requireClinicalStaff and resolveOrgScope, and keyed by `:patientId` so the
 * router's registerPatientParamScopeGuard runs first. The handler repeats the
 * scope check itself (the guard fails open on a lookup error), and answers 404
 * rather than 403 so a patient id cannot be confirmed by probing.
 *
 * Read-only. The document is PHI: it is never logged — only the patient id is.
 */
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { buildDischargeDocumentView } from '../lib/discharge-document-view';
import { patientVisibleInScope } from '../middleware/org-scope';

const logger = createLogger('patient-discharge-document');

export async function patientDischargeDocumentHandler(req: Request, res: Response): Promise<void> {
  const patientId = String(req.params.patientId ?? '');
  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    res.json(buildDischargeDocumentView(patient.caseContext, { patientId: patient.id }));
  } catch (error) {
    // Only the lookup can throw (the mapper never does), so the error carries
    // no document text.
    logger.error('Failed to load the discharge document', error, { patientId });
    res.status(500).json({ error: 'Failed to load the discharge document' });
  }
}
