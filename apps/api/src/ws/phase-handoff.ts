/**
 * Silent-turn fallback helpers for realtime-auto tool continuations.
 *
 * The phased-prompt handoff path has been removed; realtime-auto owns agenda
 * flow with one stable prompt. These helpers remain because function-call
 * output can still produce a silent tool-only turn that needs one speech retry.
 */

/**
 * True when a post-tool continuation (`function_result:*`) completed without
 * spoken audio. The caller hears nothing until we request another speech-only
 * turn.
 */
export function isSilentFunctionResultFollowUp(input: {
  reason?: string;
  status: string;
  producedAudio?: boolean;
}): boolean {
  return (
    !!input.reason?.startsWith('function_result:') &&
    input.status === 'completed' &&
    !input.producedAudio
  );
}

/** One-shot guard for silent function-result follow-up retries. */
export function canRetrySilentFunctionResultFollowUp(input: {
  retryUsed?: boolean;
  isActive: boolean;
  stopRequested?: boolean;
}): boolean {
  return !input.retryUsed && input.isActive && !input.stopRequested;
}

/**
 * Compatibility for the legacy browser realtime client while production voice
 * moves to realtime-auto. The Twilio realtime-auto server no longer imports or
 * executes phase handoffs.
 */
export function shouldProactivelySpeakPhaseHandoff(input: {
  previousPhase: string;
  nextPhase: string;
}): boolean {
  return !(input.previousPhase === 'greeting' && input.nextPhase === 'assessment');
}

/**
 * Whether silent-turn dead-air safety nets should run for a completed turn.
 *
 * They must not run while the caller sits at an active identity gate. The gate
 * deliberately allows silent tool-only turns while Heather verifies name and
 * DOB, and a fallback line there would leak care context before verification.
 */
export function shouldRunSilentTurnFallback(input: {
  promptPhase: string;
  identityVerified?: boolean;
  hasIdentityGatePrompt: boolean;
}): boolean {
  const atActiveIdentityGate =
    input.promptPhase === 'greeting' &&
    input.identityVerified === false &&
    input.hasIdentityGatePrompt;
  return !atActiveIdentityGate;
}
