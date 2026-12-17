/**
 * Live call supervision: finalizing a call and routing what is unresolved to
 * the named owner. Shared by the live bridge session (fast path, right after
 * telephony confirms the end) and the every-minute sweep (durable backstop
 * after a restart). Every step is an idempotent claim or a one-per-call insert,
 * so both may run, in any order, any number of times.
 *
 * Routing never assumes someone is watching the dashboard: an unanswered
 * question becomes a care-team pending item (the task list the team already
 * works from) plus a bell notification, and the handoff records the next
 * owner. Item and notification wording is fixed; it never carries transcript
 * text, the question's answer words or a patient name. Nothing here logs.
 */
import { UNRESOLVED_LABELS, buildEvidence, buildUnresolved, deriveObservedOutcome } from './outcome';
import { questionDefinition } from './questions';
import { CLAIM_STALE_MS } from './settings';
import {
  cancelQuestion,
  claimHandoffFollowUp,
  claimHandoffNotify,
  claimQuestionRouting,
  completeHandoffFollowUp,
  completeHandoffNotify,
  completeQuestionRouting,
  finalizeObservedOutcome,
  openHandoff,
  recordAudit,
} from './state';
import type { CallSupervisionCallRow, CallSupervisionHandoffRow, CallSupervisionQuestionRow, CallSupervisionStore } from './store';
import { supervisedWorkflowByKey } from './workflow';
import { isTerminalLifecycle } from './types';
import type { ObservedOutcome, UnresolvedItem } from './types';

export const SUPERVISED_CALL_FOLLOW_UP_ITEM_TYPE = 'supervised_call_follow_up' as const;

export interface SupervisionRoutingPort {
  /** A care-team pending item (item type supervised_call_follow_up). */
  createFollowUpItem(input: { patientId: string; description: string }): Promise<{ id: string }>;
  /** A role-addressed bell notification for case managers, scoped to the organization. */
  notifyOwner(input: {
    kind: 'question_unanswered' | 'handoff_ready';
    organizationId: string;
    patientId: string;
    callId: string;
    questionId: string | null;
    handoffId: string | null;
    ownerUserId: string | null;
    synthetic: boolean;
    title: string;
    body: string;
    link: string;
  }): Promise<void>;
  /** The owner's display name (staff, never a patient), or null. */
  ownerDisplayName(userId: string | null): Promise<string | null>;
}

export interface FinalizePorts {
  store: CallSupervisionStore;
  routing: SupervisionRoutingPort;
}

export function patientProfileLink(patientId: string): string {
  return `/clinician-dashboard/patient/${encodeURIComponent(patientId)}`;
}

const CANCEL_REASON_WORDS: Record<string, string> = {
  call_ended: 'the call ended first',
  call_ending: 'the call was being ended',
  link_lost: 'the connection to the call was lost',
  outside_coverage: 'it was outside coverage hours',
  recovery_unavailable: 'question recovery was not running',
  limit_reached: 'the question limit was reached',
};

function questionReasonWords(question: CallSupervisionQuestionRow): string {
  if (question.state === 'expired') return 'no answer in time';
  return CANCEL_REASON_WORDS[question.cancelReason ?? ''] ?? 'it was cancelled';
}

function syntheticPrefix(synthetic: boolean): string {
  return synthetic ? '[SYNTHETIC] ' : '';
}

/**
 * Route one expired or cancelled question to its owner, once. Returns the
 * pending item id (new or already recorded) or null when another worker holds
 * a fresh claim.
 */
export async function routeQuestionToOwner(
  ports: FinalizePorts,
  question: CallSupervisionQuestionRow,
  call: Pick<CallSupervisionCallRow, 'id' | 'organizationId' | 'patientId' | 'synthetic' | 'workflowKey'>,
  now: Date
): Promise<string | null> {
  if (question.routedPendingItemId) return question.routedPendingItemId;
  if (question.state !== 'expired' && question.state !== 'cancelled') return null;
  const claim = await claimQuestionRouting(ports.store, { question, now, staleBefore: new Date(now.getTime() - CLAIM_STALE_MS) });
  if (!claim.ok) return claim.current?.routedPendingItemId ?? null;
  const workflow = supervisedWorkflowByKey(question.workflowKey);
  const label = (workflow && questionDefinition(workflow, question.questionType)?.label) || question.questionType;
  const owner = await ports.routing.ownerDisplayName(question.ownerUserId).catch(() => null);
  const description =
    `${syntheticPrefix(call.synthetic)}Supervised call: the question "${label}" was not answered (${questionReasonWords(question)}). ` +
    `Owner: ${owner ?? 'not assigned'}. Open the patient to follow up.`;
  let item: { id: string };
  try {
    item = await ports.routing.createFollowUpItem({ patientId: question.patientId, description });
  } catch {
    // The claim goes stale and the sweep retries.
    return null;
  }
  const done = await completeQuestionRouting(ports.store, { question: claim.value, pendingItemId: item.id, now });
  await ports.routing
    .notifyOwner({
      kind: 'question_unanswered',
      organizationId: call.organizationId,
      patientId: call.patientId,
      callId: call.id,
      questionId: question.id,
      handoffId: null,
      ownerUserId: question.ownerUserId,
      synthetic: call.synthetic,
      title: `${syntheticPrefix(call.synthetic)}Unanswered call question`,
      body: 'A question from a supervised call was not answered. Open the patient to follow up.',
      link: patientProfileLink(call.patientId),
    })
    .catch(() => undefined);
  await recordAudit(ports.store, {
    kind: 'question_routed',
    actorKind: 'system',
    callId: call.id,
    organizationId: call.organizationId,
    patientId: call.patientId,
    refId: question.id,
    detail: { pendingItem: true },
    at: now,
  });
  return done.ok ? item.id : done.current?.routedPendingItemId ?? item.id;
}

export interface FinalizeResult {
  finalized: boolean;
  observedOutcome: ObservedOutcome | null;
  handoff: CallSupervisionHandoffRow | null;
}

/**
 * Write the observed outcome, cancel and route open questions, open the
 * handoff with what is unresolved, create one follow-up item for the rest and
 * notify the owner. `uncertainExpired` finalizes a call whose end was never
 * confirmed (observed outcome 'uncertain'; its lifecycle is left as is).
 */
export async function finalizeCallAndOpenHandoff(
  ports: FinalizePorts,
  callIn: CallSupervisionCallRow,
  now: Date,
  opts: { uncertainExpired?: boolean } = {}
): Promise<FinalizeResult> {
  const call = (await ports.store.findSupervisedCallById(callIn.id).catch(() => null)) ?? callIn;
  const terminal = isTerminalLifecycle(call.lifecycle);
  if (!terminal && !(call.lifecycle === 'uncertain' && opts.uncertainExpired) && !call.observedOutcome) {
    return { finalized: false, observedOutcome: null, handoff: null };
  }

  // 1. Nothing may still be waiting on a call that is over. A failed read
  //    stops here (nothing is written; the sweep retries): an empty list would
  //    otherwise be committed as "no questions" in the handoff.
  let questions: CallSupervisionQuestionRow[];
  try {
    questions = await ports.store.listSupervisionQuestionsForCall(call.id);
  } catch {
    return { finalized: false, observedOutcome: null, handoff: null };
  }
  for (const question of questions) {
    if (question.state === 'pending') {
      const cancelled = await cancelQuestion(ports.store, { question, reason: 'call_ended', now });
      if (cancelled.ok && !cancelled.idempotent) {
        await recordAudit(ports.store, {
          kind: 'question_cancelled',
          actorKind: 'system',
          callId: call.id,
          organizationId: call.organizationId,
          patientId: call.patientId,
          refId: question.id,
          detail: { reason: 'call_ended' },
          at: now,
        });
      }
    }
  }
  try {
    questions = await ports.store.listSupervisionQuestionsForCall(call.id);
  } catch {
    return { finalized: false, observedOutcome: null, handoff: null };
  }

  // 2. The observed outcome (about the call only).
  let current = call;
  if (!call.observedOutcome) {
    const observed: ObservedOutcome = terminal ? deriveObservedOutcome(call) : 'uncertain';
    const finalized = await finalizeObservedOutcome(ports.store, call, { observedOutcome: observed, evidence: buildEvidence(call, questions), now });
    if (finalized.ok) {
      current = finalized.value;
      if (!finalized.idempotent) {
        await recordAudit(ports.store, {
          kind: 'outcome_finalized',
          actorKind: 'system',
          callId: call.id,
          organizationId: call.organizationId,
          patientId: call.patientId,
          detail: { observedOutcome: observed },
          at: now,
        });
      }
    } else if (finalized.current) {
      current = finalized.current;
    }
  }
  const observed = (current.observedOutcome ?? (terminal ? deriveObservedOutcome(current) : 'uncertain')) as ObservedOutcome;

  // 3. Route every unanswered question to the owner (idempotent).
  for (const question of questions) {
    if ((question.state === 'expired' || question.state === 'cancelled') && !question.routedPendingItemId) {
      const itemId = await routeQuestionToOwner(ports, question, current, now);
      if (itemId) question.routedPendingItemId = itemId;
    }
  }

  // 4. The handoff (one per call).
  const unresolved = buildUnresolved(current, observed, questions);
  const opened = await openHandoff(ports.store, { call: current, nextOwnerUserId: current.ownerUserId, unresolved, now });
  if (!opened.ok) return { finalized: true, observedOutcome: observed, handoff: null };
  let handoff = opened.value;
  if (!opened.idempotent) {
    await recordAudit(ports.store, {
      kind: 'handoff_opened',
      actorKind: 'system',
      callId: current.id,
      organizationId: current.organizationId,
      patientId: current.patientId,
      refId: handoff.id,
      detail: { unresolved: unresolved.length },
      at: now,
    });
  }

  // 5. One follow-up item for unresolved work that is not a routed question:
  //    claimed first, so concurrent finalize runs create exactly one.
  const staleBefore = new Date(now.getTime() - CLAIM_STALE_MS);
  const callLevel = (handoff.unresolved as UnresolvedItem[]).filter((item) => item.code !== 'question_unanswered');
  if (callLevel.length > 0 && !handoff.followUpPendingItemId && handoff.state !== 'closed') {
    const claim = await claimHandoffFollowUp(ports.store, { handoff, now, staleBefore });
    if (claim.ok) {
      handoff = claim.value;
      const owner = await ports.routing.ownerDisplayName(current.ownerUserId).catch(() => null);
      const labels = [...new Set(callLevel.map((item) => UNRESOLVED_LABELS[item.code]))];
      const description =
        `${syntheticPrefix(current.synthetic)}Supervised call follow-up: ${labels.join('; ')}. ` +
        `Owner: ${owner ?? 'not assigned'}. Review the call on the patient profile and close it when done.`;
      try {
        const item = await ports.routing.createFollowUpItem({ patientId: current.patientId, description });
        const done = await completeHandoffFollowUp(ports.store, { handoff, pendingItemId: item.id, now });
        if (done.ok) handoff = done.value;
      } catch {
        // The claim goes stale and the sweep retries (the handoff still has no follow-up item).
      }
    }
  }

  // 6. Tell the owner: claimed, then marked notified only once the bell was saved.
  if (!handoff.notifiedAt) {
    const claim = await claimHandoffNotify(ports.store, { handoff, now, staleBefore });
    if (claim.ok) {
      handoff = claim.value;
      const notified = await ports.routing
        .notifyOwner({
          kind: 'handoff_ready',
          organizationId: current.organizationId,
          patientId: current.patientId,
          callId: current.id,
          questionId: null,
          handoffId: handoff.id,
          ownerUserId: handoff.nextOwnerUserId,
          synthetic: current.synthetic,
          title: `${syntheticPrefix(current.synthetic)}Supervised call needs your review`,
          body: 'A supervised call finished. Review what happened and acknowledge the handoff.',
          link: patientProfileLink(current.patientId),
        })
        .then(
          () => true,
          () => false
        );
      if (notified) {
        const done = await completeHandoffNotify(ports.store, { handoff, now });
        if (done.ok) handoff = done.value;
      }
    }
  }
  return { finalized: true, observedOutcome: observed, handoff };
}
