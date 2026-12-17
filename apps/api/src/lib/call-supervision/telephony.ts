/**
 * Live call supervision: telephony status in, hang-up out.
 *
 * Status: Twilio's status callback (already signed by the coordinator `t`
 * token and posted to the VOICE_WS_URL host) is the authority for the call's
 * terminal state. With the flag on, the coordinator status route also calls
 * handleSupervisedTelephonyStatus; it moves a supervised call only when the
 * callback's CallSid matches the call AND the token's work item is given and
 * matches (a missing one is refused), so a callback can never move another
 * call. Unsupervised calls are a no-op.
 *
 * Hang-up: reuses VoiceClient.endCall (REST calls(sid).update completed;
 * Twilio 20009 "already ended" counts as success). No second dialer.
 */
import { finalizeCallAndOpenHandoff, type SupervisionRoutingPort } from '../../../../../packages/triage/src/call-supervision/handoff';
import { isCallSupervisionEnabled } from '../../../../../packages/triage/src/call-supervision/settings';
import { applyTelephonyStatus, recordAudit } from '../../../../../packages/triage/src/call-supervision/state';
import type { CallSupervisionStore } from '../../../../../packages/triage/src/call-supervision/store';
import { isTerminalLifecycle, lifecycleForTwilioStatus } from '../../../../../packages/triage/src/call-supervision/types';
import type { CallSupervisionHub } from './hub';

export interface TelephonyPort {
  hangUp(callSid: string): Promise<{ ok: true } | { ok: false; code: string }>;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number' || (typeof code === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(code))) return `twilio_${code}`;
  return 'hangup_failed';
}

/** The production hang-up: the existing voice client. */
export function createTwilioTelephonyPort(): TelephonyPort {
  return {
    async hangUp(callSid) {
      try {
        const { createVoiceClient } = await import('../../../../../packages/transport/src/voice-client');
        await createVoiceClient().endCall(callSid);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: errorCode(error) };
      }
    },
  };
}

export interface TelephonyStatusDeps {
  store: CallSupervisionStore;
  hub: CallSupervisionHub;
  routing: SupervisionRoutingPort;
  now(): Date;
  /** Defaults to the env flag; tests and the synthetic runner pass true. */
  enabled?: boolean;
}

export type TelephonyStatusResult = 'disabled' | 'not_supervised' | 'refused' | 'invalid' | 'applied' | 'unchanged';

/** A Twilio status callback for a (possibly) supervised call. Never throws. */
export async function handleSupervisedTelephonyStatus(
  input: { callSid: unknown; status: unknown; workItemId?: string | null },
  deps: TelephonyStatusDeps
): Promise<TelephonyStatusResult> {
  try {
    if (!(deps.enabled ?? isCallSupervisionEnabled())) return 'disabled';
    if (typeof input.callSid !== 'string' || input.callSid.length === 0 || typeof input.status !== 'string') return 'invalid';
    if (!lifecycleForTwilioStatus(input.status)) return 'invalid';
    const call = await deps.store.findSupervisedCallByCallSid(input.callSid);
    if (!call) return 'not_supervised';
    // Fail closed: a callback that does not name the call's work item (from the
    // verified token) cannot move it.
    if (typeof input.workItemId !== 'string' || input.workItemId.length === 0 || call.workItemId !== input.workItemId) return 'refused';
    const now = deps.now();
    // Was our media link still open when telephony reported the end? (Applying a
    // terminal status marks the media disconnected, so this is read first.)
    const linkWasOpen = call.mediaState === 'connected';
    const result = await applyTelephonyStatus(deps.store, call, { status: input.status, now });
    if (!result.ok) return result.code === 'ALREADY_ENDED' ? 'unchanged' : 'refused';
    if (result.idempotent) return 'unchanged';
    // Finalize now unless our media link was still open and its close not yet
    // recorded: then the bridge's close records why the link ended and finalizes
    // (so a dropped link is recorded as a drop, whichever event arrives first);
    // the every-minute sweep is the backstop. Decided from the row the status was
    // actually applied to, so a close that won the race finalizes here.
    const closeRecorded = result.value.mediaEndReason !== null;
    if (isTerminalLifecycle(result.value.lifecycle) && (!linkWasOpen || closeRecorded)) {
      await finalizeCallAndOpenHandoff({ store: deps.store, routing: deps.routing }, result.value, now);
    }
    await recordAudit(deps.store, {
      kind: 'telephony_status',
      actorKind: 'telephony',
      callId: call.id,
      organizationId: call.organizationId,
      patientId: call.patientId,
      detail: { lifecycle: result.value.lifecycle },
      at: now,
    }).catch(() => false);
    deps.hub.emitChanged(call.id);
    return 'applied';
  } catch {
    return 'refused';
  }
}
