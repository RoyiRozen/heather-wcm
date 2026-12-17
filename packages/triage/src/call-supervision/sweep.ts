/**
 * Live call supervision: the durable recovery pass. Rides the existing
 * every-minute scheduler (packages/scheduler/src/protocol-executor.ts
 * initializeProtocolExecutor, which the ENABLE_BACKGROUND_SCHEDULER block of
 * server.ts starts, and the /api/cron/protocol-executor route where HTTP cron
 * exists). No new scheduler.
 *
 * Deadlines live in Postgres, so a restart loses nothing: this pass expires
 * any pending question whose deadline passed (the live bridge's own timer
 * usually wins first; both are the same compare-and-set), routes unanswered
 * questions to their owner, reconciles calls whose end was never confirmed
 * (they are marked "not confirmed", never "ended"), opens missing handoffs
 * and notifies owners. Purging transcripts runs only when a retention period
 * is configured. Every sub-pass is isolated; the pass never throws and
 * reports counts only. It stamps a heartbeat that gates offering questions.
 */
import { finalizeCallAndOpenHandoff, routeQuestionToOwner, type SupervisionRoutingPort } from './handoff';
import {
  CLAIM_STALE_MS,
  DIALING_STALE_MS,
  ENDING_CONFIRM_STALE_MS,
  MEDIA_HEARTBEAT_STALE_MS,
  UNCERTAIN_FINALIZE_MS,
} from './settings';
import { expireQuestion, markCallUncertain, purgeTranscript, recordAudit } from './state';
import type { CallSupervisionCallRow, CallSupervisionStore } from './store';

export interface SweepPorts {
  store: CallSupervisionStore;
  routing: SupervisionRoutingPort;
  heartbeat: { stamp(now: Date): Promise<void> };
  retentionDays: number | null;
}

export interface SweepSummary {
  expired: number;
  routed: number;
  markedUncertain: number;
  finalized: number;
  notified: number;
  purged: number;
  errors: number;
}

const DAY_MS = 24 * 60 * 60_000;

function staleReason(call: CallSupervisionCallRow, now: number): string | null {
  const age = (d: Date | null) => (d ? now - d.getTime() : Number.POSITIVE_INFINITY);
  switch (call.lifecycle) {
    case 'in_progress':
      if (call.mediaState !== 'connected') return 'media_lost';
      return age(call.mediaLastSeenAt ?? call.answeredAt ?? call.updatedAt) > MEDIA_HEARTBEAT_STALE_MS ? 'media_heartbeat_lost' : null;
    case 'ending':
      return age(call.endRequestedAt ?? call.updatedAt) > ENDING_CONFIRM_STALE_MS ? 'end_not_confirmed' : null;
    case 'requested':
    case 'dialing':
    case 'ringing':
      return age(call.startedAt ?? call.createdAt) > DIALING_STALE_MS ? 'no_telephony_status' : null;
    default:
      return null;
  }
}

export async function sweepCallSupervision(ports: SweepPorts, opts: { now: Date; limit?: number }): Promise<SweepSummary> {
  const { now } = opts;
  const limit = opts.limit ?? 50;
  const summary: SweepSummary = { expired: 0, routed: 0, markedUncertain: 0, finalized: 0, notified: 0, purged: 0, errors: 0 };
  const store = ports.store;

  // 1. Expire due questions (deadline in Postgres; survives a restart).
  try {
    for (const question of await store.listDueSupervisionQuestions(now, limit)) {
      const result = await expireQuestion(store, { question, now });
      if (result.ok && !result.idempotent) {
        summary.expired += 1;
        await recordAudit(store, {
          kind: 'question_expired',
          actorKind: 'system',
          callId: question.callId,
          organizationId: question.organizationId,
          patientId: question.patientId,
          refId: question.id,
          detail: { by: 'sweep' },
          at: now,
        });
      }
    }
  } catch {
    summary.errors += 1;
  }

  // 2. Route unanswered questions to their owner (claims re-tried when stale).
  try {
    for (const question of await store.listUnroutedSupervisionQuestions(new Date(now.getTime() - CLAIM_STALE_MS), limit)) {
      const call = await store.findSupervisedCallById(question.callId);
      if (!call) continue;
      const itemId = await routeQuestionToOwner({ store, routing: ports.routing }, question, call, now);
      if (itemId && !question.routedPendingItemId) summary.routed += 1;
    }
  } catch {
    summary.errors += 1;
  }

  // 3. Reconcile calls nobody has confirmed (never claim they ended).
  try {
    for (const call of await store.listOpenSupervisedCalls(limit)) {
      const reason = staleReason(call, now.getTime());
      if (reason) {
        const marked = await markCallUncertain(store, call, { reason, now });
        if (marked.ok && !marked.idempotent) summary.markedUncertain += 1;
        continue;
      }
      if (call.lifecycle === 'uncertain' && !call.observedOutcome && now.getTime() - call.updatedAt.getTime() > UNCERTAIN_FINALIZE_MS) {
        const result = await finalizeCallAndOpenHandoff({ store, routing: ports.routing }, call, now, { uncertainExpired: true });
        if (result.finalized) summary.finalized += 1;
      }
    }
  } catch {
    summary.errors += 1;
  }

  // 4. Calls that ended (or were finalized) with no handoff yet.
  try {
    for (const call of await store.listSupervisedCallsNeedingHandoff(limit)) {
      const result = await finalizeCallAndOpenHandoff({ store, routing: ports.routing }, call, now, {
        uncertainExpired: call.lifecycle === 'uncertain',
      });
      if (result.finalized) summary.finalized += 1;
    }
  } catch {
    summary.errors += 1;
  }

  // 5. Handoffs whose owner was never notified (claim free).
  try {
    for (const handoff of await store.listUnnotifiedSupervisionHandoffs(new Date(now.getTime() - CLAIM_STALE_MS), limit)) {
      const call = await store.findSupervisedCallById(handoff.callId);
      if (!call) continue;
      const result = await finalizeCallAndOpenHandoff({ store, routing: ports.routing }, call, now, { uncertainExpired: call.lifecycle === 'uncertain' });
      if (result.handoff?.notifiedAt) summary.notified += 1;
    }
  } catch {
    summary.errors += 1;
  }

  // 6. Retention: only when a period is configured (no default).
  if (ports.retentionDays !== null) {
    try {
      for (const call of await store.listPurgeableSupervisedCalls(new Date(now.getTime() - ports.retentionDays * DAY_MS), limit)) {
        const result = await purgeTranscript(store, call, now);
        if (result.ok && !result.idempotent) {
          summary.purged += 1;
          await recordAudit(store, {
            kind: 'transcript_purged',
            actorKind: 'system',
            callId: call.id,
            organizationId: call.organizationId,
            patientId: call.patientId,
            detail: { reason: 'retention', turnsDeleted: result.value.turnsDeleted },
            at: now,
          });
        }
      }
    } catch {
      summary.errors += 1;
    }
  }

  try {
    await ports.heartbeat.stamp(now);
  } catch {
    summary.errors += 1;
  }
  return summary;
}
