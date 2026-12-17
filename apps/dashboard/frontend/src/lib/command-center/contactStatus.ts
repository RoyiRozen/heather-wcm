/**
 * Derive a patient's contact status and call-attempt history from call records.
 *
 * The dashboard needs to show, per patient, whether we've been able to reach
 * them and — once we've made two unanswered attempts (the proxy for "2 calls +
 * 2 voicemails", since voicemail is not a distinct Twilio call_status) — an
 * "unable to contact" state, plus the attempt history with dates and
 * "Reached" / "Called - no answer" labels.
 */

import type { CallHistoryEntry } from '../../api';

export type AttemptOutcome = 'reached' | 'no_answer' | 'in_progress';

export interface ContactAttempt {
  callSid: string | null;
  at: string; // ISO timestamp of the attempt
  outcome: AttemptOutcome;
  label: string; // human label: "Reached" | "Called - no answer" | "Calling…"
}

export type ContactStatus = 'reached' | 'attempting' | 'unable_to_contact' | 'no_attempts';

export interface ContactSummary {
  status: ContactStatus;
  /** Newest-first attempt history. */
  attempts: ContactAttempt[];
  /** Count of consecutive most-recent unanswered attempts. */
  unansweredStreak: number;
  lastReachedAt: string | null;
}

/** Number of unanswered attempts before a patient is marked unable-to-contact. */
export const UNABLE_TO_CONTACT_THRESHOLD = 2;

const REACHED_STATUSES = new Set(['completed', 'in-progress']);
const NO_ANSWER_STATUSES = new Set(['no-answer', 'busy', 'failed']);

function classify(entry: CallHistoryEntry): AttemptOutcome {
  if (entry.endReason === 'no_contact' || entry.endReason === 'voicemail') return 'no_answer';
  if (
    entry.endReason === 'transport_failure' ||
    entry.endReason === 'provider_failure' ||
    entry.endReason === 'agent_failure' ||
    entry.endReason === 'server_failure'
  ) {
    return 'no_answer';
  }
  if (
    entry.endReason === 'completed' ||
    entry.endReason === 'patient_hangup' ||
    entry.endReason === 'transferred'
  ) {
    return 'reached';
  }
  // A completed call with real talk time (or an in-progress one) counts as reached.
  if (entry.status === 'completed' && (entry.duration ?? 0) > 0) return 'reached';
  if (entry.status === 'in-progress') return 'in_progress';
  if (REACHED_STATUSES.has(entry.status)) return 'reached';
  if (NO_ANSWER_STATUSES.has(entry.status)) return 'no_answer';
  // queued / ringing → not yet a definitive outcome.
  return 'in_progress';
}

function label(outcome: AttemptOutcome): string {
  switch (outcome) {
    case 'reached':
      return 'Reached';
    case 'no_answer':
      return 'Called - no answer';
    case 'in_progress':
      return 'Calling…';
  }
}

/**
 * Build the contact summary from raw call history. Pure and side-effect free so
 * it can be unit-tested and reused anywhere a patient's contact state is shown.
 */
export function deriveContactSummary(calls: CallHistoryEntry[] | undefined): ContactSummary {
  const entries = [...(calls ?? [])].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  const attempts: ContactAttempt[] = entries.map((e) => {
    const outcome = classify(e);
    return { callSid: e.callSid, at: e.createdAt, outcome, label: label(outcome) };
  });

  if (attempts.length === 0) {
    return { status: 'no_attempts', attempts, unansweredStreak: 0, lastReachedAt: null };
  }

  const lastReached = attempts.find((a) => a.outcome === 'reached');
  const lastReachedAt = lastReached?.at ?? null;

  // Count the most-recent run of consecutive unanswered (no-answer) attempts.
  let unansweredStreak = 0;
  for (const a of attempts) {
    if (a.outcome === 'no_answer') unansweredStreak += 1;
    else break;
  }

  let status: ContactStatus;
  if (unansweredStreak >= UNABLE_TO_CONTACT_THRESHOLD) {
    status = 'unable_to_contact';
  } else if (attempts[0].outcome === 'reached') {
    status = 'reached';
  } else {
    status = 'attempting';
  }

  return { status, attempts, unansweredStreak, lastReachedAt };
}

export const CONTACT_STATUS_LABEL: Record<ContactStatus, string> = {
  reached: 'Reached',
  attempting: 'Attempting contact',
  unable_to_contact: 'Unable to contact',
  no_attempts: 'No calls yet',
};
