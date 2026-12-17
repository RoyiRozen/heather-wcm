/**
 * SDOH code bank routes — mounted at /api/sdoh-codes.
 *
 *   GET   /status            { enabled } — always answers, so the dashboard can
 *                            decide whether to show the tab.
 *   GET   /                  the bank: open suggestions plus everything touched
 *                            in the last 90 days, with a summary
 *   GET   /export.csv        the same rows as CSV (PHI; org-scoped like the board)
 *   GET   /catalog           the closed code catalog + the rules it is checked against
 *   GET   /patients/:id      one patient's captures + the "copy all accepted" bundle
 *   PATCH /:id/review        accept | dismiss | retract (dismiss/retract need a note)
 *
 * FEATURE_SDOH_CODE_CAPTURE off → everything except /status is a 404.
 * Org-scoped: a scoped user only sees captures for patients in their orgs.
 * The PATCH goes through transitionSdohCaptureStatus — the single writer.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';
import { isFeatureEnabled } from '../lib/feature-flags';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { sdohCodeRepository } from '../../../../packages/storage/src/repositories/sdoh-code-repository';
import { transitionSdohCaptureStatus, type SdohReviewDecision } from '../../../../packages/triage/src/sdoh-code-review';
import { loadSdohCodeBank } from '../../../../packages/triage/src/sdoh-code-capture';
import type { Patient, SdohCodeCapture } from '../../../../packages/storage/src/schema';
import {
  buildAcceptedBundle,
  buildSdohCaptureView,
  sdohBoardCsv,
  summarizeSdohBoard,
  type SdohCaptureView,
} from '../lib/sdoh-code-bank-view';

const logger = createLogger('sdoh-code-routes');
const router = express.Router();

/** Reviewed rows stay on the board this long; open suggestions always show. */
const BOARD_LOOKBACK_DAYS = 90;

router.use(requireAuth);
router.use(resolveOrgScope);

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_SDOH_CODE_CAPTURE') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_SDOH_CODE_CAPTURE')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

function displayName(patient: Patient | undefined): string {
  return [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim() || 'Name not recorded';
}

async function loadBoard(req: Request): Promise<SdohCaptureView[]> {
  const since = new Date(Date.now() - BOARD_LOOKBACK_DAYS * 86_400_000);
  const [open, recent] = await Promise.all([
    sdohCodeRepository.listForBoard({ statuses: ['suggested'] }),
    sdohCodeRepository.listForBoard({ since }),
  ]);
  const byId = new Map<string, SdohCodeCapture>();
  for (const row of [...open, ...recent]) byId.set(row.id, row);
  const rows = [...byId.values()];
  const patients = await patientRepository.findByIds([...new Set(rows.map((r) => r.patientId))]);
  return rows
    .filter((row) => {
      const patient = patients.get(row.patientId);
      return patient && patientVisibleInScope(req, patient);
    })
    .map((row) => buildSdohCaptureView(row, displayName(patients.get(row.patientId))));
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const captures = await loadBoard(req);
    const { catalog } = loadSdohCodeBank();
    res.json({
      summary: summarizeSdohBoard(captures),
      captures,
      lookbackDays: BOARD_LOOKBACK_DAYS,
      catalog: { version: catalog.version, status: catalog.status, codeSet: catalog.codeSet },
    });
  } catch (error) {
    logger.error('Failed to load SDOH code bank', error);
    res.status(500).json({ error: 'Failed to load the SDOH code bank' });
  }
});

router.get('/export.csv', async (req: Request, res: Response) => {
  try {
    const captures = await loadBoard(req);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sdoh-code-bank.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(sdohBoardCsv(captures));
  } catch (error) {
    logger.error('Failed to export SDOH code bank', error);
    res.status(500).json({ error: 'Failed to export the SDOH code bank' });
  }
});

router.get('/catalog', (_req: Request, res: Response) => {
  try {
    res.json(loadSdohCodeBank());
  } catch (error) {
    logger.error('Failed to load SDOH catalog', error);
    res.status(500).json({ error: 'Failed to load the SDOH catalog' });
  }
});

router.get('/patients/:id', async (req: Request, res: Response) => {
  try {
    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const rows = await sdohCodeRepository.listForPatient(patient.id);
    res.json({
      captures: rows.map((row) => buildSdohCaptureView(row, displayName(patient))),
      acceptedBundle: buildAcceptedBundle(rows),
    });
  } catch (error) {
    logger.error('Failed to load patient SDOH captures', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to load SDOH captures' });
  }
});

const DECISIONS: SdohReviewDecision[] = ['accept', 'dismiss', 'retract'];

router.patch('/:id/review', requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const { decision, note } = (req.body ?? {}) as { decision?: string; note?: string };
    if (!DECISIONS.includes(decision as SdohReviewDecision)) {
      res.status(400).json({ error: 'decision must be "accept", "dismiss" or "retract"' });
      return;
    }
    const row = await sdohCodeRepository.findById(req.params.id);
    const patient = row ? await patientRepository.findById(row.patientId) : undefined;
    if (!row || !patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Capture not found' });
      return;
    }
    const result = await transitionSdohCaptureStatus({
      id: row.id,
      decision: decision as SdohReviewDecision,
      reviewer: { userId: req.user?.id ?? null, name: req.user?.name || 'Care team member' },
      note: typeof note === 'string' ? note.slice(0, 500) : null,
    });
    if (!result.ok) {
      const status = result.error === 'not_found' ? 404 : result.error === 'reason_required' ? 400 : 409;
      const message =
        result.error === 'reason_required'
          ? 'Add a short reason to dismiss or retract.'
          : result.error === 'not_found'
            ? 'Capture not found'
            : `This capture is already ${result.from ?? 'reviewed'}.`;
      res.status(status).json({ error: message });
      return;
    }
    res.json({ capture: buildSdohCaptureView(result.row, displayName(patient)) });
  } catch (error) {
    logger.error('Failed to review SDOH capture', error, { captureId: req.params.id });
    res.status(500).json({ error: 'Failed to save the review' });
  }
});

export const sdohCodeRoutes = router;
