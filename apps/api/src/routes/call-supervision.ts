/**
 * Live call supervision REST routes (FEATURE_LIVE_CALL_SUPERVISION; off: 404
 * except /status). Mounted at /api/call-supervision.
 *
 * Guards on every route: requireAuth (role re-read from the database),
 * requireClinicalStaff (admin | case_manager), resolveOrgScope, then the
 * patient's scope check AND the supervision access rules (access.ts: active
 * org membership always, whatever FEATURE_ORG_ISOLATION says; answering and
 * acknowledging only for the owning or covering case_manager). Out-of-scope
 * is 404. Every response is Cache-Control: no-store. Logs carry ids only.
 *
 *   GET    /status
 *   GET    /patients/:patientId/calls
 *   GET    /calls/:callId
 *   GET    /calls/:callId/transcript?afterCursor=&limit=
 *   GET    /calls/:callId/recording
 *   POST   /calls/:callId/end                 { requestKey, callId }
 *   POST   /questions/:questionId/answer      { submissionKey, choice, callId, expectedVersion? }
 *   POST   /handoffs/:handoffId/acknowledge   { callId }
 *   POST   /handoffs/:handoffId/close         { callId, resolution, note?, expectedVersion }
 *   DELETE /calls/:callId/transcript          { confirm: 'DELETE TRANSCRIPT' }   (admin)
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { callSupervisionStore, createDbRoutingPort } from '../../../../packages/triage/src/call-supervision/db-ports';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { resolveSupervisionActor, type SupervisionActor } from '../lib/call-supervision/access';
import { getCallSupervisionHub } from '../lib/call-supervision/hub';
import { getLiveSupervisedSession } from '../lib/call-supervision/live-session';
import { getTelephonyPort, staffNames, supervisionLog } from '../lib/call-supervision/runtime';
import * as service from '../lib/call-supervision/service';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('call-supervision-route');

/** The service dependencies for one request (patient scope from this request). */
export function serviceDepsFor(req: Request): service.ServiceDeps {
  return {
    store: callSupervisionStore,
    names: staffNames(),
    hub: getCallSupervisionHub(),
    telephony: getTelephonyPort(),
    getSession: getLiveSupervisedSession,
    now: () => new Date(),
    log: supervisionLog,
    routing: createDbRoutingPort(),
    patientVisible: async (patientId) => {
      const patient = await patientRepository.findById(patientId);
      return Boolean(patient) && patientVisibleInScope(req, patient);
    },
  };
}

async function actorFor(req: Request): Promise<SupervisionActor | null> {
  return resolveSupervisionActor(req.user, { listActiveOrgIdsForUser: (id) => organizationRepository.listActiveOrgIdsForUser(id) });
}

type Handler = (req: Request, actor: SupervisionActor | null, deps: service.ServiceDeps) => Promise<service.ServiceResult<unknown>>;

function route(name: string, handler: Handler) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const actor = await actorFor(req);
      const result = await handler(req, actor, serviceDepsFor(req));
      res.status(result.status).json(result.body);
    } catch (error) {
      logger.error('Call supervision route failed', error instanceof Error ? { name: error.name } : undefined, { route: name });
      res.status(500).json({ error: 'Call supervision request failed', code: 'server_error' });
    }
  };
}

const router = express.Router();

// First, so every response from this router is no-store: the guards' 401 and
// 403 and the flag-off 404 included, not only the handlers' own replies.
router.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/status', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ enabled: isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION') });
});

router.use((_req: Request, res: Response, next: NextFunction) => {
  if (!isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.use(requireAuth, requireClinicalStaff, resolveOrgScope);

router.get(
  '/patients/:patientId/calls',
  route('list', (req, actor, deps) => service.listCallsForPatient(String(req.params.patientId), actor, deps))
);
router.get(
  '/calls/:callId',
  route('get', (req, actor, deps) => service.getCallView(String(req.params.callId), actor, deps))
);
router.get(
  '/calls/:callId/transcript',
  route('transcript', (req, actor, deps) =>
    service.getTranscript(String(req.params.callId), actor, { afterCursor: req.query.afterCursor, limit: req.query.limit }, deps)
  )
);
router.get(
  '/calls/:callId/recording',
  route('recording', (req, actor, deps) => service.getRecording(String(req.params.callId), actor, deps))
);
router.post(
  '/calls/:callId/end',
  route('end', (req, actor, deps) => service.endCall(String(req.params.callId), actor, req.body, deps))
);
router.post(
  '/questions/:questionId/answer',
  route('answer', (req, actor, deps) => service.answer(String(req.params.questionId), actor, req.body, deps))
);
router.post(
  '/handoffs/:handoffId/acknowledge',
  route('acknowledge', (req, actor, deps) => service.acknowledge(String(req.params.handoffId), actor, req.body, deps))
);
router.post(
  '/handoffs/:handoffId/close',
  route('close', (req, actor, deps) => service.close(String(req.params.handoffId), actor, req.body, deps))
);
router.delete(
  '/calls/:callId/transcript',
  route('purge', (req, actor, deps) => service.purge(String(req.params.callId), actor, req.body, deps))
);

export const callSupervisionRoutes = router;
