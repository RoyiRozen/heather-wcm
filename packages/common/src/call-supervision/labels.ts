/**
 * Live call supervision: staff-facing words, shared by the API (handoff items)
 * and the clinician dashboard. Pure and browser-safe. No em dashes.
 */
import type { HandoffResolution, HandoffState, QuestionCancelReason, QuestionState, UnresolvedCode } from './types';

export const UNRESOLVED_LABELS: Readonly<Record<UnresolvedCode, string>> = {
  question_unanswered: 'A question to the care manager was left unanswered',
  answer_not_relayed: 'An answer was given, and the saved transcript does not show Heather saying it on the call',
  outcome_not_reported: 'Heather did not report what happened on the call',
  call_outcome_uncertain: 'The call dropped or its end was not confirmed',
  call_not_connected: 'The call did not connect',
  ended_by_care_team: 'The call was ended by the care team before it finished',
};

export const QUESTION_STATE_LABELS: Readonly<Record<QuestionState, string>> = {
  pending: 'Waiting for an answer',
  answered: 'Answered',
  expired: 'No answer in time',
  cancelled: 'Cancelled before an answer',
};

export const CANCEL_REASON_LABELS: Readonly<Record<QuestionCancelReason, string>> = {
  call_ended: 'the call ended first',
  call_ending: 'the call was being ended',
  link_lost: 'the connection to the call was lost',
  outside_coverage: 'it was outside coverage hours',
  recovery_unavailable: 'question recovery was not running',
  limit_reached: 'the question limit was reached',
};

export const HANDOFF_STATE_LABELS: Readonly<Record<HandoffState, string>> = {
  awaiting_acknowledgement: 'Waiting for the next owner to acknowledge',
  acknowledged: 'Acknowledged, still open',
  closed: 'Closed by a person',
};

export const RESOLUTION_LABELS: Readonly<Record<HandoffResolution, string>> = {
  unresolved: 'Open',
  resolved: 'Resolved',
  no_further_action: 'No further action needed',
  handled_elsewhere: 'Handled elsewhere',
};
