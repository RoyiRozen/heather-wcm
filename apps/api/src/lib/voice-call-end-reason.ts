export const VOICE_CALL_END_REASONS = [
  'completed',
  'patient_hangup',
  'voicemail',
  'no_contact',
  'transport_failure',
  'provider_failure',
  'agent_failure',
  'server_failure',
  'transferred',
] as const;

export type VoiceCallEndReason = (typeof VOICE_CALL_END_REASONS)[number];

const FAILED_END_REASONS = new Set<VoiceCallEndReason>([
  'transport_failure',
  'provider_failure',
  'agent_failure',
  'server_failure',
]);

export function inferVoiceCallEndReason(input: {
  explicitReason?: VoiceCallEndReason;
  assistantCompleted?: boolean;
  hasPatientTurn: boolean;
  transportFailed?: boolean;
  providerFailed?: boolean;
  agentFailed?: boolean;
  serverFailed?: boolean;
}): VoiceCallEndReason {
  if (input.explicitReason) return input.explicitReason;
  if (input.transportFailed) return 'transport_failure';
  if (input.providerFailed) return 'provider_failure';
  if (input.agentFailed) return 'agent_failure';
  if (input.serverFailed) return 'server_failure';
  if (input.assistantCompleted) return 'completed';
  return input.hasPatientTurn ? 'patient_hangup' : 'no_contact';
}

export function streamingStatusForEndReason(
  reason: VoiceCallEndReason
): 'completed' | 'failed' {
  return FAILED_END_REASONS.has(reason) ? 'failed' : 'completed';
}
