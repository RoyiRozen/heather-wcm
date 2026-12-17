/**
 * Visit summaries (FEATURE_PATIENT_SUMMARY): every fixed word the care team
 * sees about an after-call summary text. Pure; no em dashes.
 */
import type {
  DismissReason,
  PatientSummaryView,
  SummaryCheckCode,
  SummarySection,
  SummaryStatus,
} from '../../api/patient-summaries';

export const PAGE_TITLE = 'Visit summaries';
export const PAGE_SUB =
  "The short text Heather sends a patient after a call. Each one is built from what was said and the patient's papers, checked by code, and sent only after someone here approves it.";
export const CARD_TITLE = 'Summary texts';
export const QUEUE_EMPTY = 'No summaries waiting. New ones show up a few minutes after a call ends.';
export const WORDING_NOT_REVIEWED = 'The fixed wording is a draft and is not clinically approved yet.';

export type Tone = 'high' | 'watch' | 'stable' | 'neutral';

export const STATUS_LABEL: Record<SummaryStatus, string> = {
  queued: 'Waiting to be written',
  drafting: 'Being written',
  needs_review: 'Needs review',
  ready: 'Ready to send',
  approved: 'Approved, sends in the text window',
  sending: 'Sending',
  sent: 'Sent',
  send_failed: 'Could not be sent',
  dismissed: 'Not sent (dismissed)',
  expired: 'Not sent (too old)',
  skipped: 'Not sent',
  failed: 'Could not be written',
  superseded: 'Replaced by a newer call',
};

export function statusTone(status: SummaryStatus): Tone {
  if (status === 'needs_review') return 'watch';
  if (status === 'sent' || status === 'approved' || status === 'ready') return 'stable';
  if (status === 'send_failed' || status === 'failed') return 'high';
  return 'neutral';
}

export const TONE_STYLE: Record<Tone, { color: string; background: string }> = {
  high: { color: 'var(--cc-red)', background: 'var(--cc-red-bg)' },
  watch: { color: 'var(--cc-amber)', background: 'var(--cc-amber-bg)' },
  stable: { color: 'var(--cc-green)', background: 'var(--cc-green-bg)' },
  neutral: { color: 'var(--cc-ink-soft)', background: 'var(--cc-paper)' },
};

/** What each check means, in words a reviewer can act on. */
export const CHECK_LABEL: Record<SummaryCheckCode, string> = {
  red_flag_present: 'A red flag came up on this call',
  red_flag_missing: 'A red flag from the call is missing from "Watch out for"',
  med_instruction_unverified: 'Medicine instruction not found in the papers',
  number_not_allowed: 'A number not found in the call or papers',
  negation_mismatch: 'May say the opposite of what the patient said',
  guardrail: 'Wording Heather is not allowed to text',
  promise_made: 'Promises a call or follow-up',
  ungrounded_item: 'Something not found in the call or papers',
  bad_citation: 'A line that cites nothing',
  structure: 'Too long, or too many lines',
  lock_screen: 'First line shows private details',
  sensitive_topic: 'Mentions a sensitive topic',
  reading_level: 'Harder to read than 6th grade',
  jargon: 'Uses a medical word',
  style: 'Characters a text message cannot show',
};

/** Safety checks first, style last. */
const CHECK_ORDER: SummaryCheckCode[] = [
  'red_flag_present',
  'red_flag_missing',
  'med_instruction_unverified',
  'number_not_allowed',
  'negation_mismatch',
  'guardrail',
  'promise_made',
  'ungrounded_item',
  'bad_citation',
  'lock_screen',
  'sensitive_topic',
  'structure',
  'reading_level',
  'jargon',
  'style',
];

export function orderedChecks(codes: readonly SummaryCheckCode[]): SummaryCheckCode[] {
  return CHECK_ORDER.filter((c) => codes.includes(c));
}

export function checkTone(code: SummaryCheckCode): Tone {
  if (['red_flag_present', 'red_flag_missing', 'med_instruction_unverified', 'number_not_allowed', 'negation_mismatch', 'guardrail', 'promise_made'].includes(code)) {
    return 'high';
  }
  if (['ungrounded_item', 'bad_citation', 'lock_screen', 'sensitive_topic'].includes(code)) return 'watch';
  return 'neutral';
}

export const SECTION_LABEL: Record<SummarySection, string> = {
  talkedAbout: 'What we talked about',
  toDo: 'What to do next',
  watchFor: 'Watch out for',
};

export const DISMISS_OPTIONS: Array<{ value: DismissReason; label: string }> = [
  { value: 'wrong_info', label: 'Something in it is wrong' },
  { value: 'not_needed', label: 'Not needed for this call' },
  { value: 'sensitive', label: 'Too sensitive for a text' },
  { value: 'patient_in_hospital', label: 'Patient is in the hospital' },
  { value: 'other', label: 'Other' },
];

const SKIP_LABEL: Record<string, string> = {
  too_short: 'the call was too short',
  no_patient_turns: 'the patient did not speak',
  caregiver: 'a caregiver took the call',
  language: 'summaries are English only for now',
  lane: 'in-ED and wound-care calls are not summarized',
  consumer: 'not for consumer accounts',
  opted_out: 'the patient opted out of texts',
  no_phone: 'no phone number on file',
  no_texts: 'the patient asked for no texts',
  outreach_hold: 'all outreach was on hold',
  outreach_stopped: 'outreach is stopped for this patient',
  contact_refused: 'the contact check said no',
  test_call: 'a staff test call',
  send_only_to: 'test mode: this number is not on the send list',
  not_eligible: 'this organization does not get summaries',
  patient_missing: 'the patient record is gone',
  transcript_missing: 'the call transcript is missing',
  journey_restart: 'the journey was restarted',
};

/** One line under the status for a closed summary ("Not sent: the call was too short"). */
export function closedReason(view: Pick<PatientSummaryView, 'status' | 'skipReason' | 'failCode' | 'reviewerReason'>): string | null {
  if (view.status === 'skipped' && view.skipReason) return SKIP_LABEL[view.skipReason] ?? null;
  if (view.status === 'dismissed' && view.reviewerReason) {
    return DISMISS_OPTIONS.find((o) => o.value === view.reviewerReason)?.label ?? null;
  }
  if (view.status === 'failed') return view.failCode === 'model' ? 'the writing model did not answer' : 'the model reply could not be used';
  if (view.status === 'send_failed') return view.failCode === 'interrupted' ? 'the send was interrupted' : 'the text service refused it';
  return null;
}

export const DELIVERY_LABEL: Record<NonNullable<PatientSummaryView['deliveryStatus']>, string> = {
  queued: 'Queued at the text service',
  sent: 'Sent to the carrier',
  delivered: 'Delivered',
  undelivered: 'Not delivered',
  failed: 'Delivery failed',
};

/** Why an edit was refused (the server's first check code). */
export function editErrorMessage(error: unknown): string {
  const code = (error as { code?: string })?.code;
  if (code === 'lock_screen') return 'The first line shows on a locked phone. Keep it to a greeting with the first name only.';
  if (code === 'structure') return 'The text is empty or too long for one message.';
  if (code === 'style') return 'Remove long dashes and special characters a text message cannot show.';
  if ((error as { status?: number })?.status === 409) return 'Someone already reviewed this summary.';
  return error instanceof Error && error.message ? error.message : 'Could not save the review.';
}

/** Segments the text takes (GSM-7: 160 alone, 153 each when split). */
export function smsSegments(text: string): number {
  const n = text.length;
  if (n === 0) return 0;
  return n <= 160 ? 1 : Math.ceil(n / 153);
}

export function formatWhen(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
