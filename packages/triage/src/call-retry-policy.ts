/**
 * Retry policy under screening and Do Not Disturb (CTP #3 Block 6.3, 2026-09-05).
 *
 * Dr. Jawad, Aug 21: "sometimes it randomly starts calling me, like, five times
 * in a row." Her phone was on Do Not Disturb, so every attempt failed instantly
 * and the 2/4/6-minute retry chain ran to completion — five calls in twelve
 * minutes to someone who had deliberately silenced their phone.
 *
 * The rule underneath all four cases here: a failure that will repeat is not
 * worth retrying quickly. DND at 14:02 is still DND at 14:04. A screener that
 * nobody answered at 14:02 has the same person not answering at 14:04. Retrying
 * fast against a persistent condition is how a care companion becomes a
 * nuisance — and a patient who silences the number is unreachable for good.
 *
 * Pure — the caller schedules.
 */

/** Including the first attempt. Three dials is already a lot for one touchpoint. */
export const MAX_ATTEMPTS_PER_TOUCHPOINT = 3;

/** After a screened no-answer, wait this long instead of the 2-minute retry. */
export const SCREENED_RETRY_DELAY_MINUTES = 30;

/**
 * A "no answer" faster than this means the call was declined or the phone is on
 * DND — the network rejected it rather than nobody picking up. Six seconds is
 * comfortably below a single ring cycle.
 */
export const FAST_DECLINE_SECONDS = 6;

export type CallFailureKind =
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'screened_no_answer'
  | 'declined_or_dnd';

export interface RetryDecision {
  retry: boolean;
  /** Minutes from now, when retrying. */
  delayMinutes: number | null;
  /** Send one "I tried to reach you" SMS instead of dialling again. */
  sendMissedCallSms: boolean;
  reason: string;
}

/**
 * Classify what actually happened, from Twilio's status and the duration.
 *
 * A sub-6-second "no-answer" is the DND signature: Twilio reports no-answer
 * because the carrier never rang the handset.
 */
export function classifyCallFailure(input: {
  twilioStatus: string;
  durationSeconds: number;
  screeningDetected: boolean;
}): CallFailureKind {
  const status = (input.twilioStatus || '').trim().toLowerCase();
  if (status === 'busy') return 'busy';
  if (input.screeningDetected) return 'screened_no_answer';
  if (status === 'no-answer' && input.durationSeconds < FAST_DECLINE_SECONDS) {
    return 'declined_or_dnd';
  }
  if (status === 'no-answer') return 'no_answer';
  return 'failed';
}

/**
 * Should we dial again, and when?
 *
 * The outreach hold is checked FIRST and wins over everything — it is the kill
 * switch, and a retry policy that can talk over it is not a kill switch.
 */
export function decideRetry(input: {
  kind: CallFailureKind;
  attemptsSoFar: number;
  outreachOnHold: boolean;
  nextTouchpointAt?: Date | string | null;
}): RetryDecision {
  if (input.outreachOnHold) {
    return {
      retry: false,
      delayMinutes: null,
      sendMissedCallSms: false,
      reason: 'outreach_hold',
    };
  }

  if (input.attemptsSoFar >= MAX_ATTEMPTS_PER_TOUCHPOINT) {
    return {
      retry: false,
      delayMinutes: null,
      sendMissedCallSms: false,
      reason: 'attempt_cap_reached',
    };
  }

  switch (input.kind) {
    case 'declined_or_dnd':
    case 'busy':
      // The phone actively refused. Trying again in two minutes refuses again;
      // one text and let the schedule take the next touchpoint.
      return {
        retry: false,
        delayMinutes: null,
        sendMissedCallSms: true,
        reason: input.kind === 'busy' ? 'line_busy' : 'declined_or_do_not_disturb',
      };

    case 'screened_no_answer':
      // A screener needs a person to come to the phone. Half an hour is the
      // difference between "she was making dinner" and "she is not going to".
      return {
        retry: true,
        delayMinutes: SCREENED_RETRY_DELAY_MINUTES,
        sendMissedCallSms: false,
        reason: 'screened_backoff',
      };

    case 'no_answer':
    case 'failed':
    default:
      return {
        retry: true,
        delayMinutes: 2 * Math.max(1, input.attemptsSoFar),
        sendMissedCallSms: false,
        reason: 'standard_retry',
      };
  }
}

/** The one text. No PHI — it says a call was tried and when the next one is. */
export function buildMissedCallSms(
  nextTouchpointAt: Date | string | null | undefined,
  language: 'en' | 'es' = 'en'
): string {
  const when = nextTouchpointAt ? formatWhen(nextTouchpointAt) : null;
  if (language === 'es') {
    return when
      ? `Heather intentó comunicarse con usted. Lo intentaré de nuevo el ${when}.`
      : 'Heather intentó comunicarse con usted. Lo intentaré de nuevo pronto.';
  }
  return when
    ? `Heather tried to reach you. I'll try again ${when}.`
    : "Heather tried to reach you. I'll try again soon.";
}

function formatWhen(value: Date | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', {
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
  });
}
