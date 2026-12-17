/**
 * Care loops API (close the loop, C5.6; FEATURE_CARE_LOOPS — off → 404 on
 * everything but /status). Org-scoped; care-manager allowed for reads.
 *
 *   GET   /api/care-loops/status                     { enabled }
 *   GET   /api/care-loops/metrics?from&to&org        per-kind metrics
 *   GET   /api/care-loops/patients/:patientId        the Discharge plan card
 *   PATCH /api/care-loops/:id                        care team: close with evidence,
 *                                                    waive (note), or hand back to Heather
 *   POST  /api/care-loops/actions/:actionId/approve  one tap on a care-loop proposal
 *   POST  /api/care-loops/actions/:actionId/decline
 *
 * Every status change goes through transitionLoopState (the one writer); an
 * edge not in plan §5.3 is refused with 409. Writes require clinical staff.
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { careLoopRepository } from '../../../../packages/storage/src/repositories/care-loop-repository';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { callRubricRepository } from '../../../../packages/storage/src/repositories/call-rubric-repository';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../packages/storage/src/lib/local-time';
import { transitionLoopState } from '../../../../packages/triage/src/care-loop-state';
import { approveAction, markActionExecuted } from '../../../../packages/triage/src/heather-actions';
import { buildDischargePlanView } from '../lib/care-loops/view';
import { isFeatureEnabled } from '../lib/feature-flags';
import { computeCareLoopMetrics } from '../metrics/care-loops';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';

const logger = createLogger('care-loops-route');
const router = express.Router();

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_CARE_LOOPS') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_CARE_LOOPS')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

function dateParam(value: unknown, fallback: Date): Date {
  const d = typeof value === 'string' ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d : fallback;
}

export async function metricsHandler(req: Request, res: Response): Promise<void> {
  try {
    const to = dateParam(req.query.to, new Date());
    const from = dateParam(req.query.from, new Date(to.getTime() - 30 * 86_400_000));
    const scope = scopeOrgIds(req);
    const requested = typeof req.query.org === 'string' && req.query.org ? [req.query.org] : null;
    const orgIds = requested ? (scope === undefined ? requested : requested.filter((id) => scope.includes(id))) : scope ?? null;
    const loops = (await careLoopRepository.listForOrgs({ organizationIds: orgIds, since: from })).filter((l) => l.createdAt < to);
    const approvals = loops.length ? await Promise.all(loops.map((l) => heatherActionRepository.listByRef('care_loop', l.id))) : [];
    const metrics = computeCareLoopMetrics(
      loops.map((l, i) => ({
        id: l.id,
        patientId: l.patientId,
        kind: l.kind,
        status: l.status,
        verifiedBy: l.closure?.verifiedBy ?? null,
        patientAsks: l.patientAsks,
        oneTapApprovals: (approvals[i] ?? []).filter((a) => a.approvalRequired && a.approvedAt).length,
        createdAt: l.createdAt,
        closedAt: l.closedAt,
      }))
    );
    res.json({ period: { from, to }, ...metrics });
  } catch (error) {
    logger.error('Error computing care-loop metrics', error);
    res.status(500).json({ error: 'Failed to compute care-loop metrics' });
  }
}

export async function patientLoopsHandler(req: Request, res: Response): Promise<void> {
  try {
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const [loops, actions, rubric] = await Promise.all([
      careLoopRepository.listByPatient(patient.id),
      heatherActionRepository.listForPatient(patient.id),
      callRubricRepository.findByPatientId(patient.id).catch(() => undefined),
    ]);
    const view = buildDischargePlanView(loops, actions as never);
    // The card shows next-check times in the patient's local time.
    res.json({ patientId: patient.id, timeZone: rubric?.timezone || DEFAULT_PATIENT_TIMEZONE, loops: view });
  } catch (error) {
    logger.error('Error loading the discharge plan', error);
    res.status(500).json({ error: 'Failed to load the discharge plan' });
  }
}

type PatchAction = 'close' | 'waive' | 'hand_back';

export async function patchLoopHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as { action?: unknown; note?: unknown; expectedVersion?: unknown };
    const action = body.action as PatchAction;
    if (!['close', 'waive', 'hand_back'].includes(action)) {
      res.status(400).json({ error: 'action must be close, waive or hand_back' });
      return;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
    if (action === 'waive' && !note) {
      res.status(400).json({ error: 'waiving needs a note' });
      return;
    }
    const loop = await careLoopRepository.getById(req.params.id);
    const patient = loop ? await patientRepository.findById(loop.patientId) : undefined;
    if (!loop || !patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Care loop not found' });
      return;
    }
    const to = action === 'close' ? 'closed_verified' : action === 'waive' ? 'waived' : 'working';
    const at = new Date();
    const result = await transitionLoopState({
      loopId: loop.id,
      from: loop.status,
      to,
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : loop.version,
      actor: { type: 'care_team', userId: req.user?.id ?? null },
      ...(action === 'close' ? { closure: { verifiedBy: 'care_team' as const, evidenceKey: 'care_team_attested', at: at.toISOString(), refType: 'user', refId: req.user?.id ?? null } } : {}),
      ...(action === 'waive' ? { note } : {}),
      at,
    });
    if (!result.ok) {
      res.status(result.reason === 'not_found' ? 404 : 409).json({ error: `Refused: ${result.reason}${result.detail ? ` (${result.detail})` : ''}` });
      return;
    }
    res.json({ loop: buildDischargePlanView([result.loop], [])[0] });
  } catch (error) {
    logger.error('Error updating a care loop', error);
    res.status(500).json({ error: 'Failed to update the care loop' });
  }
}

async function loadCareLoopAction(req: Request, res: Response) {
  const action = await heatherActionRepository.getById(req.params.actionId);
  if (!action || action.refType !== 'care_loop' || !action.approvalRequired) {
    res.status(404).json({ error: 'Proposal not found' });
    return null;
  }
  const patient = await patientRepository.findById(action.patientId);
  if (!patient || !patientVisibleInScope(req, patient)) {
    res.status(404).json({ error: 'Proposal not found' });
    return null;
  }
  return action;
}

export async function approveHandler(req: Request, res: Response): Promise<void> {
  try {
    const action = await loadCareLoopAction(req, res);
    if (!action) return;
    const approved = await approveAction(action.id, req.user!.id);
    if (!approved) {
      res.status(409).json({ error: 'Already decided' });
      return;
    }
    res.json({ action: { id: approved.id, outcome: approved.outcome, approvedAt: approved.approvedAt } });
  } catch (error) {
    logger.error('Error approving a care-loop proposal', error);
    res.status(500).json({ error: 'Failed to approve' });
  }
}

export async function declineHandler(req: Request, res: Response): Promise<void> {
  try {
    const action = await loadCareLoopAction(req, res);
    if (!action) return;
    if (action.approvedAt || action.executedAt) {
      res.status(409).json({ error: 'Already decided' });
      return;
    }
    const declined = await markActionExecuted(action.id, 'declined', 'superseded');
    if (!declined) {
      res.status(409).json({ error: 'Already decided' });
      return;
    }
    // The loop's ladder sees the declined proposal on its next pass and hands off.
    const loop = action.refId ? await careLoopRepository.getById(action.refId) : undefined;
    if (loop && ['open', 'working', 'waiting_external'].includes(loop.status)) {
      const { recordLoopAttempt } = await import('../../../../packages/triage/src/care-loop-state');
      await recordLoopAttempt({ loopId: loop.id, rung: 'proposal', outcome: 'declined_by_care_team', nextCheckAt: new Date() });
    }
    res.json({ action: { id: declined.id, outcome: declined.outcome } });
  } catch (error) {
    logger.error('Error declining a care-loop proposal', error);
    res.status(500).json({ error: 'Failed to decline' });
  }
}

router.get('/metrics', requireAuth, resolveOrgScope, metricsHandler);
router.get('/patients/:patientId', requireAuth, resolveOrgScope, patientLoopsHandler);
router.patch('/:id', requireAuth, requireClinicalStaff, resolveOrgScope, patchLoopHandler);
router.post('/actions/:actionId/approve', requireAuth, requireClinicalStaff, resolveOrgScope, approveHandler);
router.post('/actions/:actionId/decline', requireAuth, requireClinicalStaff, resolveOrgScope, declineHandler);

export const careLoopRoutes = router;
