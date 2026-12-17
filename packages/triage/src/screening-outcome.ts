/**
 * Screened-call outcomes (CTP #3 Block 6.1, 2026-09-05).
 *
 * Jeanette's Aug 21 call: her iPhone screened it, asked the caller to state
 * their name and reason, she ACCEPTED — and the dashboard recorded "patient not
 * reached". She says about half her patients now screen calls, so the pilot's
 * reach numbers are measuring the wrong thing on roughly half the population.
 *
 * Two separate wrongs in that one line, and this module fixes the second:
 *
 * 1. Heather played the voicemail script to a live person. That is already
 *    guarded upstream — `carrier-call-screening.ts` (Block 13) detects the
 *    prompt and announces her, and the AMD handler (Block 8) refuses to
 *    override a call with recorded turns. What was missing was a NAMED state
 *    for "we hit a screener", so those two guards could be reasoned about.
 * 2. The OUTCOME was a falsehood. A call the patient answered is not
 *    "unreachable", and a reach rate computed from that is not a reach rate.
 *
 * The invariant worth stating plainly, because everything else follows from
 * it: A CALL WITH ANY HUMAN TURN CAN NEVER BE STORED AS NOT REACHED.
 *
 * Pure — the caller classifies and persists.
 */

/**
 * How a screened call ended. These sit alongside the existing call_outcome
 * values rather than replacing them: 'unreachable' still means nobody picked
 * up, which is a different fact from "a screener answered and nobody accepted".
 */
export const SCREENING_OUTCOMES = ['screened_no_answer', 'screened_then_reached'] as const;
export type ScreeningOutcome = (typeof SCREENING_OUTCOMES)[number];

export const SCREENING_OUTCOME_LABELS: Record<ScreeningOutcome, string> = {
  screened_no_answer: 'screened, no answer',
  screened_then_reached: 'reached (after screening)',
};

/** Seconds Heather waits, after announcing herself, for a person to speak. */
export const SCREENING_WAIT_SECONDS = 12;

/** How long into a call a screening prompt may still be recognised as one. */
export const SCREENING_WINDOW_SECONDS = 25;

export type AmdVerdict =
  | 'machine_start'
  | 'machine_end_beep'
  | 'machine_end_silence'
  | 'human'
  | 'unknown';

export interface CallEndState {
  /** Did we detect a screening prompt (ASR or AMD machine_start) early on? */
  screeningDetected: boolean;
  /** Did any real patient turn happen at any point? */
  humanTurnCount: number;
  /** Twilio's last AMD verdict, if any. */
  amd: AmdVerdict;
  /** Did the conversation reach the normal agenda? */
  conversationCompleted: boolean;
}

export interface OutcomeDecision {
  /** null = use the caller's existing (non-screening) outcome mapping. */
  screeningOutcome: ScreeningOutcome | null;
  /** May the voicemail script be played? */
  mayPlayVoicemail: boolean;
  reason: string;
}

/**
 * Classify how a call that met a screener ended.
 *
 * The ordering matters: the human-turn check comes FIRST and short-circuits,
 * because no AMD verdict, however confident, may overturn evidence that a
 * person spoke. That is the Jeanette bug in one branch.
 */
export function classifyScreenedCall(state: CallEndState): OutcomeDecision {
  if (state.humanTurnCount > 0) {
    return {
      screeningOutcome: state.screeningDetected ? 'screened_then_reached' : null,
      mayPlayVoicemail: false,
      reason: 'a person spoke on this call',
    };
  }

  if (!state.screeningDetected) {
    // Nothing to do with screening — the caller's normal mapping applies.
    return { screeningOutcome: null, mayPlayVoicemail: true, reason: 'no screening detected' };
  }

  // A screener answered and no person ever came on. Voicemail is only
  // appropriate when Twilio actually says we reached a machine's end — a
  // screener still waiting is not a beep.
  const atMachineEnd = state.amd === 'machine_end_beep' || state.amd === 'machine_end_silence';
  return {
    screeningOutcome: 'screened_no_answer',
    mayPlayVoicemail: atMachineEnd,
    reason: atMachineEnd
      ? 'screener routed to voicemail'
      : 'screener answered, no person came on the line',
  };
}

/**
 * The invariant, as an assertion the persistence layer can call.
 *
 * Throwing is deliberate: a reach rate built on "not reached" rows for calls
 * the patient answered is worse than a crash in a background job, because
 * nobody ever finds out.
 */
export function assertOutcomeHonest(input: {
  outcome: string;
  humanTurnCount: number;
}): void {
  const notReached = new Set(['unreachable', 'no_answer', 'not_reached', 'screened_no_answer']);
  if (input.humanTurnCount > 0 && notReached.has(input.outcome)) {
    throw new Error(
      `Refusing to record "${input.outcome}" for a call with ${input.humanTurnCount} human turn(s). A call the patient answered is never "not reached".`
    );
  }
}

/** Should a contact card be sent after this call? (Block 6.2 hook.) */
export function shouldSendContactCardAfter(
  decision: OutcomeDecision,
  options: { contactCardEnabled: boolean; sentWithinLast24h: boolean }
): boolean {
  if (!options.contactCardEnabled) return false;
  if (options.sentWithinLast24h) return false;
  return decision.screeningOutcome === 'screened_no_answer';
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isCallScreeningHandlerEnabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.FEATURE_CALL_SCREENING_HANDLER || '').trim().toLowerCase()
  );
}
