/**
 * Live call supervision: what we can say happened on a call (the observed
 * outcome), the evidence for it (transcript position references, never
 * copied text) and what is still unresolved. Pure.
 *
 * The observed outcome is about the CALL. It never resolves the care task:
 * the handoff's resolution stays 'unresolved' until a person closes it.
 */
import type { CallSupervisionCallRow, CallSupervisionQuestionRow } from './store';
import { isTerminalLifecycle } from './types';
import type { EvidenceRef, ObservedOutcome, UnresolvedItem } from './types';

/** Media closes that mean the link dropped rather than ending on purpose. */
const DROPPED_MEDIA_REASONS = new Set(['twilio_closed', 'twilio_error', 'openai_closed', 'openai_error', 'no_api_key']);

/** Transcript lines up to and including the one Heather's report came after. */
export const REPORT_EVIDENCE_WINDOW = 6;

export function deriveObservedOutcome(call: Pick<CallSupervisionCallRow, 'lifecycle' | 'endReason' | 'mediaEndReason' | 'reportedOutcome'>): ObservedOutcome {
  switch (call.lifecycle) {
    case 'completed':
      if (call.endReason === 'care_team') return 'ended_by_care_team';
      if (call.mediaEndReason && DROPPED_MEDIA_REASONS.has(call.mediaEndReason) && !call.reportedOutcome) return 'dropped';
      return 'completed';
    case 'canceled':
      return call.endReason === 'care_team' ? 'ended_by_care_team' : 'canceled';
    case 'no_answer':
      return 'no_answer';
    case 'busy':
      return 'busy';
    case 'failed':
      return 'failed';
    default:
      return 'uncertain';
  }
}

export function buildEvidence(
  call: Pick<CallSupervisionCallRow, 'reportedOutcome' | 'reportedOutcomePosition'>,
  questions: readonly Pick<CallSupervisionQuestionRow, 'id' | 'state' | 'relayPosition'>[]
): EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  if (call.reportedOutcome && call.reportedOutcomePosition !== null && call.reportedOutcomePosition > 0) {
    refs.push({
      kind: 'reported_outcome',
      fromPosition: Math.max(1, call.reportedOutcomePosition - (REPORT_EVIDENCE_WINDOW - 1)),
      toPosition: call.reportedOutcomePosition,
    });
  }
  for (const question of questions) {
    if (question.state === 'answered' && question.relayPosition !== null) {
      refs.push({ kind: 'answer_relayed', questionId: question.id, fromPosition: question.relayPosition, toPosition: question.relayPosition });
    }
  }
  return refs;
}

/**
 * What a person still has to look at. Ordered: questions first (they carry
 * their routed item), then the call itself.
 */
export function buildUnresolved(
  call: Pick<CallSupervisionCallRow, 'reportedOutcome' | 'answeredAt' | 'lifecycle'>,
  observed: ObservedOutcome,
  questions: readonly Pick<CallSupervisionQuestionRow, 'id' | 'state' | 'questionType' | 'deliveredAt' | 'relayPosition' | 'routedPendingItemId'>[]
): UnresolvedItem[] {
  const items: UnresolvedItem[] = [];
  for (const q of questions) {
    if (q.state === 'expired' || q.state === 'cancelled' || q.state === 'pending') {
      items.push({ code: 'question_unanswered', questionId: q.id, questionType: q.questionType, pendingItemId: q.routedPendingItemId ?? null });
    } else if (q.state === 'answered' && (!q.deliveredAt || q.relayPosition === null)) {
      items.push({ code: 'answer_not_relayed', questionId: q.id, questionType: q.questionType, pendingItemId: null });
    }
  }
  const connected = Boolean(call.answeredAt) || observed === 'completed' || observed === 'dropped';
  if (observed === 'ended_by_care_team') items.push({ code: 'ended_by_care_team' });
  if (observed === 'dropped' || observed === 'uncertain') items.push({ code: 'call_outcome_uncertain' });
  if (observed === 'no_answer' || observed === 'busy' || observed === 'failed' || observed === 'canceled' || (observed === 'ended_by_care_team' && !connected)) {
    items.push({ code: 'call_not_connected' });
  }
  if (connected && !call.reportedOutcome) items.push({ code: 'outcome_not_reported' });
  return items;
}

/** True when the call is far enough along for its observed outcome to be written. */
export function readyToFinalize(call: Pick<CallSupervisionCallRow, 'lifecycle'>, opts: { uncertainExpired: boolean }): boolean {
  return isTerminalLifecycle(call.lifecycle) || (call.lifecycle === 'uncertain' && opts.uncertainExpired);
}

/** Staff-facing words for an unresolved code (shared with the dashboard). */
export { UNRESOLVED_LABELS } from '../../../common/src/call-supervision/labels';
