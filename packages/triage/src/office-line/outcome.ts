/**
 * Office-call endings the server decides, and how they map onto the outcome
 * shape everything downstream already reads. Pure.
 *
 * `reached` keeps its six values (human | voicemail | ivr_only | no_answer |
 * wrong_number | busy) so the coordinator ladder, care loops, the consumer
 * agent and metrics keep working unchanged; the finer ending rides in a new
 * `line` field.
 */
import type { LineResult, LineState } from './tracker';

export type ReachedValue = 'human' | 'voicemail' | 'ivr_only' | 'no_answer' | 'wrong_number' | 'busy';

export interface OfficeLineDetail {
  result: LineResult;
  /** The state the call was in when it ended. */
  endedIn: LineState;
  /** Keys pressed, in order, with the menu words each was for. */
  keys: Array<{ keys: string; label: string }>;
  /** Hours the office stated on a closed message, verbatim (capped). */
  statedHours?: string;
}

export function reachedForLineResult(result: LineResult): ReachedValue {
  switch (result) {
    case 'person':
      return 'human';
    case 'left_voicemail':
    case 'voicemail_no_message':
      return 'voicemail';
    case 'menu_failed':
    case 'hold_timeout':
    case 'office_closed':
      return 'ivr_only';
    case 'wrong_number':
    case 'not_in_service':
    case 'fax':
      return 'wrong_number';
    case 'busy':
      return 'busy';
    case 'no_answer':
    case 'call_failed':
    case 'limit_reached':
      return 'no_answer';
  }
}

/** Fixed words for each ending: care-team task text, consumer texts, the dashboard. */
export const LINE_RESULT_SUMMARY: Record<LineResult, string> = {
  person: 'Reached a person at the office.',
  left_voicemail: 'Reached voicemail and left a short message asking them to call back.',
  voicemail_no_message: 'Reached voicemail and hung up without leaving a message.',
  menu_failed: "The office's phone menu didn't reach a person.",
  hold_timeout: 'Waited on hold the longest allowed and no one picked up.',
  office_closed: 'The office was closed.',
  no_answer: 'No one picked up.',
  busy: 'The line was busy.',
  wrong_number: 'The number reached someone other than the office.',
  not_in_service: 'The number is not in service.',
  fax: 'The number is a fax line.',
  call_failed: 'The call dropped on our side.',
  limit_reached: 'The call reached its time or cost limit and was ended.',
};

export const LINE_RESULT_NEXT_STEP: Record<LineResult, string> = {
  person: '',
  left_voicemail: 'Try again next business day unless they call back.',
  voicemail_no_message: 'Try again at another time of day.',
  menu_failed: 'Try once more starting with the operator, then hand to the care team.',
  hold_timeout: 'Try again early on the next business day.',
  office_closed: 'Try again when the office is open.',
  no_answer: 'Retry later.',
  busy: 'Retry later.',
  wrong_number: 'Check the number before calling again.',
  not_in_service: 'Check the number before calling again.',
  fax: 'Find the office phone number (this one is a fax).',
  call_failed: 'Retry shortly.',
  limit_reached: 'A person should take this one.',
};

/** Short dashboard label. */
export const LINE_RESULT_LABEL: Record<LineResult, string> = {
  person: 'Reached a person',
  left_voicemail: 'Left a voicemail',
  voicemail_no_message: 'Voicemail, no message',
  menu_failed: 'Phone menu, no person',
  hold_timeout: 'Hold too long',
  office_closed: 'Office closed',
  no_answer: 'No answer',
  busy: 'Busy',
  wrong_number: 'Wrong number',
  not_in_service: 'Number not in service',
  fax: 'Fax line',
  call_failed: 'Call dropped',
  limit_reached: 'Call limit reached',
};

/** The outcome the server records for an ending no person reported. */
export function lineOutcome(detail: OfficeLineDetail): {
  reached: ReachedValue;
  summary: string;
  nextStep: string;
  source: 'line_tracker';
  line: OfficeLineDetail;
  clinicHours?: string;
} {
  return {
    reached: reachedForLineResult(detail.result),
    summary: LINE_RESULT_SUMMARY[detail.result],
    nextStep: LINE_RESULT_NEXT_STEP[detail.result],
    source: 'line_tracker',
    line: detail,
    ...(detail.statedHours ? { clinicHours: detail.statedHours } : {}),
  };
}

/** One plain line for the dashboard: "Pressed 2 for appointments, held 7 min, then voicemail". */
export function describeOfficeCall(input: {
  result: LineResult;
  keys: Array<{ keys: string; label: string }>;
  holdSeconds: number;
}): string {
  const parts: string[] = [];
  for (const k of input.keys.slice(0, 3)) parts.push(`pressed ${k.keys}${k.label ? ` for ${k.label}` : ''}`);
  if (input.holdSeconds >= 60) parts.push(`held ${Math.round(input.holdSeconds / 60)} min`);
  else if (input.holdSeconds > 0) parts.push(`held ${input.holdSeconds} s`);
  parts.push(LINE_RESULT_LABEL[input.result].toLowerCase());
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
