import { createLogger } from '../../../../packages/common/src/logger';
import {
  cadenceOrchestratorEvents,
  type CadenceAppliedEvent,
} from '../../../../packages/scheduler/src/cadence-orchestrator';
import { dashboardEvents } from '../ws/dashboard';

const logger = createLogger('cadence-orchestrator-notify');

export const CADENCE_ORCHESTRATOR_EVENT = 'cadence:orchestrator_applied';

const RECENT_BUFFER_MAX = 50;
const RECENT_BUFFER_WINDOW_MS = 15 * 60 * 1000;
const recentNotifications: CadenceAppliedEvent[] = [];

function pruneBuffer(now: number) {
  const cutoff = now - RECENT_BUFFER_WINDOW_MS;
  while (
    recentNotifications.length > 0 &&
    new Date(recentNotifications[0].createdAt).getTime() < cutoff
  ) {
    recentNotifications.shift();
  }
  while (recentNotifications.length > RECENT_BUFFER_MAX) {
    recentNotifications.shift();
  }
}

export function getRecentCadenceOrchestratorNotifications(
  since?: Date | null
): CadenceAppliedEvent[] {
  pruneBuffer(Date.now());
  if (!since || Number.isNaN(since.getTime())) {
    return [...recentNotifications];
  }
  const sinceMs = since.getTime();
  return recentNotifications.filter((item) => new Date(item.createdAt).getTime() > sinceMs);
}

export function __clearCadenceOrchestratorBufferForTests() {
  recentNotifications.length = 0;
}

cadenceOrchestratorEvents.on('cadence:applied', (payload: CadenceAppliedEvent) => {
  try {
    recentNotifications.push(payload);
    pruneBuffer(Date.now());
    dashboardEvents.emit(CADENCE_ORCHESTRATOR_EVENT, payload);
    logger.info('Rebroadcast cadence orchestrator notification', {
      recommendationId: payload.recommendationId,
      patientId: payload.patientId,
    });
  } catch (error) {
    logger.error('Failed to rebroadcast cadence orchestrator notification', error);
  }
});
