/**
 * Developer demo of live call supervision (SYNTHETIC; fake adapters only).
 *
 *   POST /api/dev/call-supervision/synthetic-calls  { patientId }
 *
 * Starts one clearly labelled synthetic supervised call for a patient so a
 * person can watch the live transcript on the patient profile, answer
 * Heather's question as the care manager (or let it time out), press End
 * Call, and acknowledge and close the handoff. The call runs through the real
 * bridge, hub, socket gateway and routes with a fake Twilio, a fake realtime
 * model and fake telephony: nothing is dialed or texted and no model is
 * called. The rows (supervision tables, one routed pending item and
 * notification for the patient) are written to the database the server uses,
 * so this refuses anything but a LOCAL database and a production-looking
 * environment, with no override.
 *
 * Mounted only with the dev-tools surface (never wcm-pilot) and the same
 * development condition as /api/dev, and it 404s with the flag off. The
 * caller must be a case manager in the patient's organization (they become
 * the named owner); one live synthetic call per patient at a time.
 */
import express, { type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { isWithinCoverageHours } from '../../../../packages/common/src/coverage-hours';
import { callSupervisionStore, createDbHeartbeatPort, createDbRoutingPort } from '../../../../packages/triage/src/call-supervision/db-ports';
import { isTerminalLifecycle } from '../../../../packages/triage/src/call-supervision/types';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { randomUUID } from 'crypto';
import { resolveSupervisionActor } from '../lib/call-supervision/access';
import { getCallSupervisionHub } from '../lib/call-supervision/hub';
import { supervisionLog } from '../lib/call-supervision/runtime';
import { RealClock } from '../lib/call-supervision/synthetic/clock';
import { startSyntheticCall } from '../lib/call-supervision/synthetic/runner';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('dev-call-supervision');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal']);

/**
 * The database URL points at this machine, judged on the host the driver will
 * really connect to. node-postgres lets a `host` (or `hostaddr`) query
 * parameter override the URL's host, so any such parameter is refused. This
 * is stricter than scripts/lib/db-guards.ts isLocalDatabaseUrl, which does
 * not check the query (restated here: the API does not import scripts).
 */
export function isLocalDatabase(url: string | undefined): boolean {
  // Judge the exact string the driver gets: node-postgres does not trim, and a
  // URL with surrounding whitespace parses relative to its own placeholder host.
  if (!url || url !== url.trim()) return false;
  try {
    const parsed = new URL(url);
    for (const key of parsed.searchParams.keys()) {
      if (/^(host|hostaddr)$/i.test(key.trim())) return false;
    }
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function syntheticDemoRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isFeatureEnabled('FEATURE_LIVE_CALL_SUPERVISION')) return 'disabled';
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return 'production_environment';
  if (/prod/i.test(env.DATABASE_URL ?? '')) return 'production_database';
  if (!isLocalDatabase(env.DATABASE_URL)) return 'remote_database';
  return null;
}

const router = express.Router();

router.use((_req: Request, res: Response, next) => {
  const refusal = syntheticDemoRefusal();
  if (refusal) {
    res.status(404).json({ error: 'Not found', code: refusal });
    return;
  }
  next();
});

router.post('/synthetic-calls', requireAuth, requireClinicalStaff, resolveOrgScope, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const body = req.body as { patientId?: unknown } | undefined;
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    if (!body || keys.some((k) => k !== 'patientId') || typeof body.patientId !== 'string') {
      res.status(400).json({ error: 'Send { patientId } only.', code: 'bad_body' });
      return;
    }
    const patient = await patientRepository.findById(body.patientId);
    if (!patient || !patientVisibleInScope(req, patient) || !patient.organizationId) {
      res.status(404).json({ error: 'Patient not found', code: 'not_found' });
      return;
    }
    const actor = await resolveSupervisionActor(req.user, { listActiveOrgIdsForUser: (id) => organizationRepository.listActiveOrgIdsForUser(id) });
    if (!actor || actor.role !== 'case_manager' || !actor.orgIds.includes(patient.organizationId)) {
      res.status(403).json({ error: 'Start the synthetic call as a case manager in this patient\'s organization (you become its owner).', code: 'forbidden' });
      return;
    }
    const existing = await callSupervisionStore.listSupervisedCallsForPatient(patient.id, 5);
    if (existing.some((c) => c.synthetic && !isTerminalLifecycle(c.lifecycle))) {
      res.status(409).json({ error: 'A synthetic call is already running for this patient.', code: 'already_running' });
      return;
    }
    const heartbeat = createDbHeartbeatPort();
    const handle = await startSyntheticCall(
      { organizationId: patient.organizationId, patientId: patient.id, ownerUserId: actor.userId, scenario: 'interactive' },
      {
        store: callSupervisionStore,
        hub: getCallSupervisionHub(),
        routing: createDbRoutingPort(),
        readHeartbeat: () => heartbeat.read(),
        isWithinCoverage: (date) => isWithinCoverageHours(date),
        clock: new RealClock(),
        log: supervisionLog,
        newId: randomUUID,
        beatMs: 2_500,
      }
    );
    void handle.done.then((result) => supervisionLog('call_supervision.synthetic_finished', { callId: handle.callId, reason: result.reason }));
    supervisionLog('call_supervision.synthetic_started', { callId: handle.callId });
    res.status(202).json({ callId: handle.callId, synthetic: true });
  } catch (error) {
    logger.error('Synthetic supervised call failed to start', error instanceof Error ? { name: error.name } : undefined);
    res.status(500).json({ error: 'Could not start the synthetic call', code: 'server_error' });
  }
});

export const devCallSupervisionRoutes = router;
