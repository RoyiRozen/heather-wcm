/**
 * The runtime append catalogue for the live engine (Wave 2.4).
 *
 * On GPT-Live the session prompt is IMMUTABLE. Everything the Realtime engine
 * does today by rewriting `session.instructions` mid-call has to happen through
 * one of two append channels instead:
 *
 *   - `instructions` — changes how the voice model BEHAVES.
 *   - `thinking`     — gives the voice model FACTS, without telling it what to do.
 *
 * Two properties make this module worth having rather than inlining strings:
 *
 *  1. **Appends are cumulative and cannot be retracted.** Every one is therefore
 *     phrased as a durable state ("the alert is recorded"), never as a temporary
 *     mode that would later need undoing. A "now do X until I say otherwise"
 *     append is a permanent behavior change on a live patient call.
 *  2. **Each is capped at ~500 tokens** by the API. Budgets are asserted in the
 *     tests so an append cannot silently grow past the limit and be dropped —
 *     an append that never lands is an invisible behavior change.
 *
 * Text comes from the existing constants wherever one exists, so a wording change
 * lands in both engines. Nothing here is invented prose for a clinical call.
 */

import { buildScreeningAnnouncement } from '../lib/carrier-call-screening';
import { VOICE_DEV_MODE_DIRECTIVE } from '../lib/voice-dev-mode';

export type LiveAppendChannel = 'instructions' | 'thinking';

export interface LiveAppend {
  channel: LiveAppendChannel;
  content: string;
}

/** Same chars/4 heuristic the prompt builders use. */
export function estimateAppendTokens(content: string): number {
  return Math.ceil(content.length / 4);
}

/**
 * Inbound call: the patient dialed us, so Heather speaks first.
 * (Outbound is caller-first and is handled by the base prompt, not an append.)
 */
export function greetNowInbound(): LiveAppend {
  return {
    channel: 'instructions',
    content:
      'The patient placed this call and is waiting. Greet them now with the inbound opening, then stop and listen.',
  };
}

/**
 * Outbound caller-first, nobody has spoken by VOICE_CALLER_FIRST_FALLBACK_MS.
 * Mirrors the Realtime engine's no-input fallback: rather than dead-air the
 * call, say the opening we would have said once they spoke.
 */
export function noInputSayOpening(opening: string): LiveAppend {
  return {
    channel: 'instructions',
    content: `No one has spoken yet. Say this opening now, exactly once, then stop and wait for their answer: "${opening}"`,
  };
}

/**
 * Belt-and-braces for the carrier-screening detector. The prompt already
 * carries the rule; this fires when the server's detector sees a screener, so
 * the announcement happens even if the model missed the cue.
 */
export function screeningAnnounce(
  options: { patientFirstName?: string | null; programName?: string | null } = {}
): LiveAppend {
  const line = buildScreeningAnnouncement('en', options);
  return {
    channel: 'instructions',
    content: `An automated call screener answered. Say exactly and only this, calmly: "${line}" Add nothing else, then wait silently for a person to come on the line.`,
  };
}

/**
 * Context handed to the voice model right after `session.started`.
 * PHI-FREE by construction — this runs BEFORE identity verification.
 */
export function startContext(input: {
  clockLine?: string | null;
  direction: 'inbound' | 'outbound';
  isReturningCheckIn?: boolean;
  destinationLabel?: string | null;
  caregiverLine?: string | null;
}): LiveAppend {
  const parts: string[] = [];
  if (input.clockLine?.trim()) parts.push(input.clockLine.trim());
  parts.push(
    input.direction === 'inbound'
      ? 'This is an inbound call the patient placed.'
      : 'This is an outbound call you are placing.'
  );
  parts.push(
    input.isReturningCheckIn
      ? 'You have spoken with this patient before; this is a returning check-in.'
      : 'This is your first check-in with this patient.'
  );
  if (input.destinationLabel?.trim()) {
    parts.push(`If you need to alert anyone, the destination is: ${input.destinationLabel.trim()}.`);
  }
  if (input.caregiverLine?.trim()) parts.push(input.caregiverLine.trim());
  return { channel: 'thinking', content: parts.join(' ') };
}

/**
 * After `verify_patient_identity` succeeds: a few PHI-LIGHT facts so the voice
 * model sounds like it knows the person.
 *
 * Deliberately excluded, because the backend has them and the voice prompt must
 * stay PHI-free: diagnoses, medication names, date of birth, MRN, exact weights.
 * First name and a coarse day count are the accepted exception.
 */
export function identityVerifiedFacts(input: {
  firstName?: string | null;
  daysSinceDischarge?: number | null;
  weightLoggedToday?: boolean;
  openLoops?: string[];
  nextCallLabel?: string | null;
}): LiveAppend {
  const parts: string[] = ['The care team system confirmed who you are speaking with.'];
  if (input.firstName?.trim()) parts.push(`Their first name is ${input.firstName.trim()}.`);
  if (typeof input.daysSinceDischarge === 'number' && input.daysSinceDischarge >= 0) {
    parts.push(`They came home ${input.daysSinceDischarge} days ago.`);
  }
  if (input.weightLoggedToday === true) {
    parts.push("Today's weight is already on file, so do not ask for it again.");
  }
  const loops = (input.openLoops ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 2);
  if (loops.length > 0) {
    parts.push(`Still open from last time: ${loops.join('; ')}.`);
  }
  if (input.nextCallLabel?.trim()) parts.push(`Next scheduled call: ${input.nextCallLabel.trim()}.`);
  return { channel: 'thinking', content: parts.join(' ') };
}

/**
 * Identity failed twice. Text is the Realtime engine's secure-close directive
 * (realtime.ts, the `identity_failed` handler) so both engines close a failed
 * verification with the same words.
 */
export function identityFailedSecureClose(): LiveAppend {
  return {
    channel: 'instructions',
    content:
      "You could not verify the caller's identity. Briefly tell them you're unable to confirm their identity for their security and they should call their clinic directly, then end the call. Do not share any personal or health information.",
  };
}

/**
 * An escalation row exists (created or duplicate_existing). The ack line comes
 * from `buildEscalationAcknowledgement`, so the destination wording is whatever
 * the care map says — never a hardcoded "care team".
 *
 * Phrased as a state, not an action, because it can never be retracted: "the
 * alert is recorded" stays true for the rest of the call.
 */
export function escalationRecordedAck(ackLine: string): LiveAppend {
  return {
    channel: 'instructions',
    content:
      `The care team alert is recorded. Say this once, exactly: "${ackLine}" ` +
      'Then continue with the next check-in question. Do not say again later that the team was alerted unless the patient asks.',
  };
}

/**
 * Heather has now SPOKEN the care-team alert acknowledgement (the live
 * counterpart of the Realtime engine's `escalationAcknowledged` dedupe, which
 * rewrote the prompt so she stopped re-announcing it on every later turn).
 * A true, durable state — safe to append because it never needs undoing.
 */
export function escalationAlreadyAnnounced(): LiveAppend {
  return {
    channel: 'instructions',
    content:
      'You have already told the patient their care team is being alerted about this concern. Do not say again that you are alerting or notifying the care team. If the patient asks, you may confirm once that the team has been alerted; otherwise keep going with the check-in.',
  };
}

/**
 * The deterministic transcript rule fired before any tool ran. `directive` is
 * whatever `EscalationListenerAgent.getPromptDirective()` produced, so the
 * emergency/urgent wording stays identical across engines.
 */
export function activeEscalationHandoff(directive: string): LiveAppend {
  return { channel: 'instructions', content: directive.trim() };
}

/** Developer mode, gated behind FEATURE_VOICE_DEV_MODE at the call site. */
export function devModeDirective(): LiveAppend {
  return { channel: 'instructions', content: VOICE_DEV_MODE_DIRECTIVE };
}

/**
 * Every append this engine can send. Used by the tests to assert the budget
 * for all of them at once, so a new append cannot skip the check.
 */
/**
 * Call length cap: the fixed goodbye. Permanent like every append, which is
 * right here: after it, the call only ends.
 */
export function callCapGoodbye(instruction: string): LiveAppend {
  return { channel: 'instructions', content: `${instruction} After that, say nothing more on this call.` };
}

export const LIVE_APPEND_BUILDERS = {
  callCapGoodbye,
  greetNowInbound,
  noInputSayOpening,
  screeningAnnounce,
  startContext,
  identityVerifiedFacts,
  identityFailedSecureClose,
  escalationRecordedAck,
  escalationAlreadyAnnounced,
  activeEscalationHandoff,
  devModeDirective,
} as const;
