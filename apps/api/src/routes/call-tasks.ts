/**
 * Live task checklist API (FEATURE_CALL_TASK_CHECKLIST — off → 404 on
 * everything but /status). Read-only and org-scoped; care managers may read.
 *
 *   GET /api/call-tasks/status                          { enabled }
 *   GET /api/call-tasks/patients/:patientId[?sessionId] the checklist for the
 *        patient's latest call (or the named one), with alert delivery folded in
 *
 * Rows are written only by lib/call-tasks/tracker.ts during the call. This
 * route adds what happened afterwards (did the page land?) by reading the
 * escalation rows, and adds any alert raised on the call without a tool row
 * (escalation listener, safety net, wound check).
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { callTaskRepository } from '../../../../packages/storage/src/repositories/call-task-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import type { CallTask, Escalation } from '../../../../packages/storage/src/schema';
import {
  buildCallTaskView,
  type CallTaskReason,
  type CallTaskRefType,
  type CallTaskState,
  type EscalationDelivery,
} from '../lib/call-tasks/model';
import { defaultDetailOptions } from '../lib/call-tasks/tracker';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';

const logger = createLogger('call-tasks-route');
const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A call with no session row still reads as live while its tasks keep moving. */
const LIVE_WITHOUT_SESSION_MS = 2 * 60 * 1000;
/** A session row that never recorded its end stops reading as live after this. */
const MAX_LIVE_SESSION_MS = 2 * 60 * 60 * 1000;

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_CALL_TASK_CHECKLIST') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_CALL_TASK_CHECKLIST')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

export function rowToState(row: CallTask): CallTaskState {
  return {
    taskKey: row.taskKey,
    toolName: row.toolName,
    label: row.label,
    detail: row.detail ?? null,
    status: row.status,
    reason: row.reason as CallTaskReason,
    attempts: row.attempts,
    failures: row.failures,
    refType: (row.refType as CallTaskRefType | null) ?? null,
    refId: row.refId ?? null,
    level: row.level ?? null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? null,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

function toDelivery(e: Escalation): EscalationDelivery {
  return {
    id: e.id,
    level: e.level,
    promptType: e.promptType,
    notificationStatus: e.notificationStatus,
    notificationSkipReason: e.notificationSkipReason ?? null,
    afterHours: e.afterHours,
    createdAt: e.createdAt,
    transcriptId: e.transcriptId ?? null,
  };
}

async function loadEscalations(rows: CallTask[]): Promise<EscalationDelivery[]> {
  const transcriptIds = [...new Set(rows.map((r) => r.transcriptId).filter((id): id is string => Boolean(id)))];
  const byId = new Map<string, Escalation>();
  for (const transcriptId of transcriptIds) {
    for (const e of await escalationRepository.findByTranscriptId(transcriptId)) byId.set(e.id, e);
  }
  const referenced = rows
    .filter((r) => r.refType === 'escalation' && r.refId && !byId.has(r.refId))
    .map((r) => r.refId as string);
  for (const id of new Set(referenced)) {
    const e = await escalationRepository.findById(id);
    if (e) byId.set(e.id, e);
  }
  return [...byId.values()].map(toDelivery);
}

async function isLive(sessionId: string, rows: CallTask[], now: Date): Promise<boolean> {
  const lastUpdate = rows.reduce((max, r) => Math.max(max, r.updatedAt.getTime()), 0);
  if (UUID.test(sessionId)) {
    const session = await streamingSessionRepository.findById(sessionId).catch(() => undefined);
    if (session) return !session.endedAt && now.getTime() - session.startedAt.getTime() < MAX_LIVE_SESSION_MS;
  }
  return lastUpdate > 0 && now.getTime() - lastUpdate < LIVE_WITHOUT_SESSION_MS;
}

export async function patientCallTasksHandler(req: Request, res: Response): Promise<void> {
  try {
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const calls = await callTaskRepository.recentSessionsForPatient(patient.id, 5);
    const requested = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    const sessionId = calls.some((c) => c.sessionId === requested) ? requested : calls[0]?.sessionId;
    const callList = calls.map((c) => ({ sessionId: c.sessionId, channel: c.channel, startedAt: c.startedAt.toISOString() }));

    if (!sessionId) {
      res.json({ patientId: patient.id, call: null, calls: [], tasks: [], counts: { done: 0, pending: 0, failed: 0 } });
      return;
    }

    const rows = await callTaskRepository.listForSession(patient.id, sessionId);
    const escalations = await loadEscalations(rows);
    const view = buildCallTaskView({
      sessionId,
      tasks: rows.map(rowToState),
      escalations,
      options: defaultDetailOptions,
    });
    const meta = calls.find((c) => c.sessionId === sessionId);
    res.json({
      patientId: patient.id,
      call: {
        sessionId,
        channel: meta?.channel ?? rows[0]?.channel ?? 'voice',
        transcriptId: rows.find((r) => r.transcriptId)?.transcriptId ?? null,
        startedAt: (meta?.startedAt ?? rows[0]?.startedAt ?? new Date()).toISOString(),
        live: await isLive(sessionId, rows, new Date()),
      },
      calls: callList,
      tasks: view.tasks,
      counts: view.counts,
    });
  } catch (error) {
    logger.error('Error loading the call task checklist', error);
    res.status(500).json({ error: 'Failed to load the call checklist' });
  }
}

router.get('/patients/:patientId', requireAuth, resolveOrgScope, patientCallTasksHandler);

export const callTaskRoutes = router;
