import type { CallHistoryEntry, VoiceCallEndReason } from '../api';

const END_REASON_LABELS: Record<VoiceCallEndReason, string> = {
  completed: 'Completed conversation',
  patient_hangup: 'Patient ended call early',
  voicemail: 'Voicemail',
  no_contact: 'Not reached',
  transport_failure: 'Call connection failed',
  provider_failure: 'Phone or voice provider failed',
  agent_failure: 'Heather encountered an error',
  server_failure: 'Call server ended unexpectedly',
  transferred: 'Transferred to care team',
};

export function callOutcomeLabel(call: Pick<CallHistoryEntry, 'endReason' | 'status'>): string {
  if (call.endReason) return END_REASON_LABELS[call.endReason];
  switch (call.status) {
    case 'no-answer':
    case 'busy':
      return 'Not reached';
    case 'failed':
      return 'Call failed';
    case 'in-progress':
    case 'ringing':
      return 'Call in progress';
    case 'queued':
      return 'Call queued';
    default:
      return 'Outcome pending';
  }
}

/**
 * Did a person actually pick up?
 *
 * Distinct from the outcome label, which describes how the call ended: a call
 * can read "Completed conversation" or "Patient ended call early" and both mean
 * someone answered, while "Voicemail" means the machine did. Returns null while
 * the call is still in flight or its outcome has not landed yet — unknown is not
 * the same as not reached, and showing "Not reached" for a ringing call would be
 * wrong.
 */
export function callReachedPatient(
  call: Pick<CallHistoryEntry, 'endReason' | 'status'>
): boolean | null {
  switch (call.endReason) {
    case 'completed':
    case 'patient_hangup':
    case 'transferred':
      return true;
    case 'voicemail':
    case 'no_contact':
      return false;
    // A transport/provider/agent/server failure says nothing reliable about
    // whether the patient was on the line, so it stays unknown.
    case 'transport_failure':
    case 'provider_failure':
    case 'agent_failure':
    case 'server_failure':
      return null;
  }
  switch (call.status) {
    case 'no-answer':
    case 'busy':
      return false;
    default:
      return null;
  }
}

export function callOutcomeTone(
  call: Pick<CallHistoryEntry, 'endReason' | 'status'>
): 'stable' | 'watch' | 'high' | 'neutral' {
  if (call.endReason === 'completed' || call.endReason === 'transferred') return 'stable';
  if (
    call.endReason === 'transport_failure' ||
    call.endReason === 'provider_failure' ||
    call.endReason === 'agent_failure' ||
    call.endReason === 'server_failure' ||
    call.status === 'failed'
  ) {
    return 'high';
  }
  if (
    call.endReason === 'patient_hangup' ||
    call.endReason === 'voicemail' ||
    call.endReason === 'no_contact' ||
    call.status === 'no-answer' ||
    call.status === 'busy'
  ) {
    return 'watch';
  }
  return 'neutral';
}
