/**
 * Live call supervision: the real ports (database, existing routing tables,
 * heartbeat) and the sweep entry point the every-minute scheduler calls.
 *
 * Routing reuses what the care team already works from: a pending_items row
 * (type supervised_call_follow_up, care-team owned, no patient action) and a
 * role-addressed dashboard notification for case managers scoped by
 * payload.organizationId, with the named owner's user id in the payload.
 * Flag first: with FEATURE_LIVE_CALL_SUPERVISION off the entry point returns
 * before any I/O.
 */
import { callSupervisionRepository } from '../../../storage/src/repositories/call-supervision-repository';
import { dashboardNotificationRepository } from '../../../storage/src/repositories/dashboard-notification-repository';
import { pendingItemRepository } from '../../../storage/src/repositories/pending-item-repository';
import { systemSettingsRepository } from '../../../storage/src/repositories/system-settings-repository';
import { userRepository } from '../../../storage/src/repositories/user-repository';
import { SUPERVISED_CALL_FOLLOW_UP_ITEM_TYPE, type SupervisionRoutingPort } from './handoff';
import { SWEEP_HEARTBEAT_KEY, isCallSupervisionEnabled, transcriptRetentionDays } from './settings';
import type { CallSupervisionStore } from './store';
import { sweepCallSupervision, type SweepSummary } from './sweep';

/** Compile-time check: the repository IS the store port (no wrapper). */
export const callSupervisionStore: CallSupervisionStore = callSupervisionRepository;

export const NOTIFICATION_TYPE = 'supervised_call';

export function createDbRoutingPort(): SupervisionRoutingPort {
  return {
    async createFollowUpItem({ patientId, description }) {
      const row = await pendingItemRepository.create({
        patientId,
        itemType: SUPERVISED_CALL_FOLLOW_UP_ITEM_TYPE,
        description,
        resolutionOwner: 'care_team',
        requiresPatientAction: false,
        source: 'call',
      });
      return { id: row.id };
    },
    async notifyOwner(input) {
      const saved = await dashboardNotificationRepository.create({
        type: NOTIFICATION_TYPE,
        title: input.title.slice(0, 300),
        body: input.body,
        link: input.link.slice(0, 500),
        recipientRole: 'case_manager',
        payload: {
          kind: input.kind,
          patientId: input.patientId,
          organizationId: input.organizationId,
          callId: input.callId,
          questionId: input.questionId,
          handoffId: input.handoffId,
          ownerUserId: input.ownerUserId,
          synthetic: input.synthetic,
        },
      });
      // create() never throws; a null means nothing was saved, so the caller retries later.
      if (!saved) throw new Error('notification_not_saved');
    },
    async ownerDisplayName(userId) {
      if (!userId) return null;
      const user = await userRepository.findById(userId);
      return user?.name?.trim() || user?.email || null;
    },
  };
}

export function createDbHeartbeatPort(): { stamp(now: Date): Promise<void>; read(): Promise<string | null> } {
  return {
    stamp: (now) => systemSettingsRepository.set(SWEEP_HEARTBEAT_KEY, now.toISOString()),
    read: () => systemSettingsRepository.get(SWEEP_HEARTBEAT_KEY),
  };
}

/** The every-minute pass. Flag first (no I/O when off); never throws. */
export async function runCallSupervisionSweepWithDatabase(opts: { now?: Date } = {}): Promise<SweepSummary | null> {
  if (!isCallSupervisionEnabled()) return null;
  try {
    return await sweepCallSupervision(
      {
        store: callSupervisionStore,
        routing: createDbRoutingPort(),
        heartbeat: createDbHeartbeatPort(),
        retentionDays: transcriptRetentionDays(),
      },
      { now: opts.now ?? new Date() }
    );
  } catch {
    return { expired: 0, routed: 0, markedUncertain: 0, finalized: 0, notified: 0, purged: 0, errors: 1 };
  }
}
