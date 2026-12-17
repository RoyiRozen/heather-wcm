/**
 * /api/patient-summaries: the "Visit summaries" queue and the patient card
 * (FEATURE_PATIENT_SUMMARY; off → 404 except /status). Care team only
 * (admin, case manager), org-scoped: a row is visible when its patient is.
 *
 *   GET  /status                   { enabled }
 *   GET  /?status=needs_review     the queue (needs_review | ready | approved |
 *                                  sent | closed | all), with the waiting count
 *   GET  /patients/:patientId      one patient's summaries, newest first
 *   GET  /:id                      one summary with its citations
 *   POST /:id/approve              { text?, note? }  approve as is, or the edit
 *   POST /:id/dismiss              { reason, note? } don't send
 *
 * Never logs summary text.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';
import { isPatientSummaryEnabled } from '../../../../packages/triage/src/patient-summary/settings';
import type { PatientSummaryStore, SummaryStatus } from '../../../../packages/triage/src/patient-summary/store';
import type { Patient } from '../../../../packages/storage/src/schema';
import { approvePatientSummaryReview, dismissPatientSummaryReview } from '../lib/patient-summary/review';
import { buildPatientSummaryView } from '../lib/patient-summary/view';

const logger = createLogger('patient-summary-routes');

const STATUS_GROUPS: Record<string, readonly SummaryStatus[]> = {
  needs_review: ['needs_review'],
  ready: ['ready', 'approved', 'sending'],
  approved: ['approved'],
  sent: ['sent'],
  closed: ['sent', 'send_failed', 'dismissed', 'expired', 'skipped', 'failed', 'superseded'],
  all: ['queued', 'drafting', 'needs_review', 'ready', 'approved', 'sending', 'sent', 'send_failed', 'dismissed', 'expired', 'skipped', 'failed', 'superseded'],
};

const LIST_LIMIT = 200;

export interface PatientSummaryRouteDeps {
  store(): Promise<PatientSummaryStore>;
  findPatient(id: string): Promise<Patient | null>;
  findPatients(ids: string[]): Promise<Map<string, Patient>>;
  now(): Date;
}

const realDeps: PatientSummaryRouteDeps = {
  async store() {
    const { patientSummaryRepository } = await import('../../../../packages/storage/src/repositories/patient-summary-repository');
    return patientSummaryRepository as unknown as PatientSummaryStore;
  },
  async findPatient(id) {
    const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
    return (await patientRepository.findById(id)) ?? null;
  },
  async findPatients(ids) {
    const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
    return patientRepository.findByIds(ids);
  },
  now: () => new Date(),
};

function displayName(patient: Patient | null | undefined): string | null {
  const name = [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim();
  return name || null;
}

export function createPatientSummaryRouter(deps: PatientSummaryRouteDeps = realDeps): express.Router {
  const router = express.Router();
  router.use(requireAuth);
  router.use(resolveOrgScope);

  router.get('/status', (_req: Request, res: Response) => {
    res.json({ enabled: isPatientSummaryEnabled() });
  });

  router.use((_req: Request, res: Response, next) => {
    if (!isPatientSummaryEnabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    next();
  });
  router.use(requireClinicalStaff);

  /** The row and its patient, when the caller may see them; else null (404). */
  async function loadVisible(req: Request) {
    const store = await deps.store();
    const row = await store.findPatientSummaryById(String(req.params.id ?? ''));
    if (!row) return null;
    const patient = await deps.findPatient(row.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) return null;
    return { store, row, patient };
  }

  router.get('/', async (req: Request, res: Response) => {
    const key = typeof req.query.status === 'string' && req.query.status ? req.query.status : 'needs_review';
    const statuses = STATUS_GROUPS[key];
    if (!statuses) {
      res.status(400).json({ error: `status must be one of ${Object.keys(STATUS_GROUPS).join(', ')}` });
      return;
    }
    try {
      const store = await deps.store();
      const scope = req.orgScope?.organizationIds ?? null;
      const [rows, waiting] = await Promise.all([
        store.listPatientSummariesByStatus(statuses, scope, LIST_LIMIT),
        key === 'needs_review' ? Promise.resolve(null) : store.listPatientSummariesByStatus(['needs_review'], scope, LIST_LIMIT),
      ]);
      const patients = await deps.findPatients([...new Set([...rows, ...(waiting ?? [])].map((r) => r.patientId))]);
      const visible = rows.filter((r) => patientVisibleInScope(req, patients.get(r.patientId)));
      const waitingCount = (waiting ?? rows).filter((r) => patientVisibleInScope(req, patients.get(r.patientId))).length;
      res.json({
        status: key,
        waitingForReview: waitingCount,
        summaries: visible.map((r) => buildPatientSummaryView(r, displayName(patients.get(r.patientId)))),
      });
    } catch (error) {
      logger.error('Failed to list patient summaries', error as Error);
      res.status(500).json({ error: 'Failed to load summaries' });
    }
  });

  router.get('/patients/:patientId', async (req: Request, res: Response) => {
    try {
      const patient = await deps.findPatient(String(req.params.patientId ?? ''));
      if (!patient || !patientVisibleInScope(req, patient)) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }
      const store = await deps.store();
      const rows = await store.listPatientSummariesForPatient(patient.id, 20);
      res.json({ summaries: rows.map((r) => buildPatientSummaryView(r, displayName(patient))) });
    } catch (error) {
      logger.error('Failed to load patient summaries', error as Error);
      res.status(500).json({ error: 'Failed to load summaries' });
    }
  });

  router.get('/:id', async (req: Request, res: Response) => {
    try {
      const found = await loadVisible(req);
      if (!found) {
        res.status(404).json({ error: 'Summary not found' });
        return;
      }
      res.json({ summary: buildPatientSummaryView(found.row, displayName(found.patient)) });
    } catch (error) {
      logger.error('Failed to load patient summary', error as Error);
      res.status(500).json({ error: 'Failed to load summary' });
    }
  });

  router.post('/:id/approve', async (req: Request, res: Response) => {
    try {
      const found = await loadVisible(req);
      if (!found) {
        res.status(404).json({ error: 'Summary not found' });
        return;
      }
      const result = await approvePatientSummaryReview(found.store, found.row, {
        userId: req.user?.id ? String(req.user.id) : null,
        text: req.body?.text,
        note: req.body?.note,
        now: deps.now(),
      });
      if (!result.ok) {
        // `code` (the first one) because the dashboard client keeps only a string code.
        res.status(result.status).json({
          error: result.error,
          ...(result.codes?.length ? { code: result.codes[0], codes: result.codes } : {}),
          ...(result.current ? { current: result.current } : {}),
        });
        return;
      }
      logger.info('Patient summary approved', {
        callflowEvent: 'patient_summary.approved',
        summaryId: result.row.id,
        edited: result.row.reviewerAction === 'edited',
      });
      res.json({ summary: buildPatientSummaryView(result.row, displayName(found.patient)) });
    } catch (error) {
      logger.error('Failed to approve patient summary', error as Error);
      res.status(500).json({ error: 'Failed to approve summary' });
    }
  });

  router.post('/:id/dismiss', async (req: Request, res: Response) => {
    try {
      const found = await loadVisible(req);
      if (!found) {
        res.status(404).json({ error: 'Summary not found' });
        return;
      }
      const result = await dismissPatientSummaryReview(found.store, found.row, {
        userId: req.user?.id ? String(req.user.id) : null,
        reason: req.body?.reason,
        note: req.body?.note,
        now: deps.now(),
      });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error, ...(result.current ? { current: result.current } : {}) });
        return;
      }
      logger.info('Patient summary dismissed', { callflowEvent: 'patient_summary.dismissed', summaryId: result.row.id, reason: result.row.reviewerReason });
      res.json({ summary: buildPatientSummaryView(result.row, displayName(found.patient)) });
    } catch (error) {
      logger.error('Failed to dismiss patient summary', error as Error);
      res.status(500).json({ error: 'Failed to dismiss summary' });
    }
  });

  return router;
}

export default createPatientSummaryRouter();
