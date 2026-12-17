/**
 * Exception vocabulary (0105 ADD-A1, FEATURE_ED_TRANSITIONS).
 *
 * An exception is the ONE thing that reaches a navigator: a
 * `heather_actions` row of kind `handoff` whose `reason` is one of the
 * values below. There is no second list anywhere else — the navigator
 * queue, the episode assembler and the pitch slide all read this one.
 *
 * Order matters: EXCEPTION_REASONS is sorted in the order the navigator
 * queue sorts handoffs (most urgent first), and `exceptionSortIndex` is the
 * single source of that ordering.
 */

export const EXCEPTION_REASONS = [
  'emergency_red_flag',
  'urgent_red_flag',
  'comprehension_gap_after_reteach',
  'coverage_conflict',
  // Close the loop (C2.4): the chart and what Heather found disagree.
  'ehr_data_conflict',
  'no_destination_configured',
  'unreachable_after_ladder',
  'booking_failed',
  'missed_twice',
  'patient_asked_for_human',
  'medication_access_barrier',
  // Close the loop (C2.4): prior auth denied, or no payer decision in the CMS-0057-F window.
  'prior_auth_denied',
  'payer_overdue',
  'ed_recheck_required',
  // Close the loop (C2.4): a care loop past due and still open.
  'loop_overdue',
  // Close the loop (C6.2): the patient said they do not need this help.
  'patient_declined_help',
] as const;

export type ExceptionReason = (typeof EXCEPTION_REASONS)[number];

const EXCEPTION_REASON_SET = new Set<string>(EXCEPTION_REASONS);

export function isExceptionReason(value: unknown): value is ExceptionReason {
  return typeof value === 'string' && EXCEPTION_REASON_SET.has(value);
}

/** Position of a reason in navigator-queue sort order (0 = most urgent). Unknown reasons sort last. */
export function exceptionSortIndex(reason: string): number {
  const index = EXCEPTION_REASONS.indexOf(reason as ExceptionReason);
  return index === -1 ? EXCEPTION_REASONS.length : index;
}

/**
 * Per-reason proposed-action template vars. Every field is optional because
 * a caller may not have all of them; the renderer falls back to a generic
 * placeholder word rather than leaving a literal `<...>` token in the text.
 */
export interface ExceptionTemplateVars {
  item?: string;
  quote?: string;
  payer?: string;
  payerClass?: string;
  specialty?: string;
  requirement?: string;
  outcome?: string;
}

function fallback(value: string | undefined, label: string): string {
  return value && value.trim().length > 0 ? value.trim() : label;
}

export const EXCEPTION_PROPOSED_ACTION_TEMPLATES: Record<
  ExceptionReason,
  (vars: ExceptionTemplateVars) => string
> = {
  emergency_red_flag: () => 'Patient was told to call 911. Confirm they did; document.',
  urgent_red_flag: () =>
    'Needs re-evaluation today. Call within SLA; offer the follow-up office slot.',
  comprehension_gap_after_reteach: (vars) =>
    `Re-teach ${fallback(vars.item, 'the item')} by phone; patient's words: ${fallback(vars.quote, 'not captured')}.`,
  coverage_conflict: (vars) =>
    `Registration says ${fallback(vars.payer, 'one payer')}, patient says ${fallback(vars.payerClass, 'another')}. Confirm and re-run routing.`,
  no_destination_configured: (vars) =>
    `Add a destination for ${fallback(vars.payerClass, 'the payer class')} / ${fallback(vars.specialty, 'the specialty')} in Admin, then re-route.`,
  unreachable_after_ladder: () => 'Try a different number or the care partner; consider a letter.',
  booking_failed: (vars) =>
    `Book ${fallback(vars.requirement, 'the follow-up')} by hand; clinic said: ${fallback(vars.outcome, 'not reached')}.`,
  missed_twice: () => 'Call the patient; ask what got in the way; rebook with transport if needed.',
  patient_asked_for_human: () => 'Call the patient back today.',
  medication_access_barrier: () => 'Refill / prior auth / charity pharmacy; see Refill routing.',
  ed_recheck_required: () => 'Book the 24h re-check slot in the ED; tell the patient the time.',
  ehr_data_conflict: (vars) =>
    `The chart and what Heather found disagree on ${fallback(vars.item, 'this item')}. Check the chart; correct it or tell Heather.`,
  prior_auth_denied: (vars) =>
    `Payer denied ${fallback(vars.item, 'the prior authorization')}: ${fallback(vars.outcome, 'no reason given')}. Review the packet with the ordering clinician; appeal or change the order.`,
  payer_overdue: (vars) =>
    `No payer decision on ${fallback(vars.item, 'the prior authorization')} within the required window. Call the payer's utilization line; escalate or reschedule.`,
  loop_overdue: (vars) =>
    `${fallback(vars.item, 'This item')} is past due and still open (${fallback(vars.outcome, 'no answer yet')}). Take it over, or waive it with a note.`,
  patient_declined_help: (vars) =>
    `The patient said they will handle ${fallback(vars.item, 'this item')} themselves. Confirm with them, then waive it with a note or take it over.`,
};

/** Per-severity window after which an unresolved promise renders "at risk" and raises one bell notification. */
export const PROMISE_AT_RISK_AFTER_MINUTES: Record<ExceptionReason, number> = {
  emergency_red_flag: 0,
  urgent_red_flag: 120,
  comprehension_gap_after_reteach: 1440,
  coverage_conflict: 1440,
  no_destination_configured: 1440,
  unreachable_after_ladder: 1440,
  booking_failed: 1440,
  missed_twice: 1440,
  patient_asked_for_human: 1440,
  medication_access_barrier: 1440,
  ed_recheck_required: 1440,
  ehr_data_conflict: 1440,
  prior_auth_denied: 1440,
  payer_overdue: 1440,
  loop_overdue: 1440,
  patient_declined_help: 1440,
};
