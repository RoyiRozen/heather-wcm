/**
 * ED at-home calls (2026-11-22, Royi: "ED only, now"): the 9-1-1 line is said,
 * checked once, and then let go.
 *
 * The shared emergency script (IMMEDIATE_911_CRITERIA_REFERENCE, Block 17) tells
 * Heather to stay on the line and repeat "are you able to hang up and call
 * nine-one-one now?" every turn until the patient confirms. On Nov 10 Dr. Jawad
 * played a patient whose chest pain had been the same for six days and whose
 * doctor had cleared it; Heather repeated the line five times, including after
 * "I called 911 and they told me I'm fine."
 *
 * This module is the exit, as pure rules. The static script is untouched (HF and
 * every pinned prompt are byte-identical); on an ED at-home call the router
 * tracks the patient's replies and, once the instruction is settled, the live
 * session gets one runtime block that replaces the repeat step.
 *
 *   settled = the patient says they already called 9-1-1 or are already being
 *             seen, OR they have declined twice.
 *
 * A new emergency sign later on the call reopens the instruction (the block
 * says so; the escalation paths are unchanged). Wording is pending Brock.
 * ED_EMERGENCY_LIMITS=false turns the whole thing off.
 */

export type EmergencyReply = 'already_called' | 'declined';

export interface EmergencyLimitState {
  declines: number;
  settled: EmergencyReply | null;
}

export const INITIAL_EMERGENCY_LIMIT_STATE: EmergencyLimitState = { declines: 0, settled: null };

/** Declines before Heather stops repeating: she says it, checks once more, then lets go. */
export const EMERGENCY_DECLINES_TO_SETTLE = 2;

export function isEdEmergencyLimitsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['0', 'false', 'off', 'no'].includes((env.ED_EMERGENCY_LIMITS ?? '').trim().toLowerCase());
}

const NINE_ONE_ONE = String.raw`(?:9\s*-?\s*1\s*-?\s*1|nine[\s-]*one[\s-]*one|an? ambulance|the ambulance|ems|the paramedics|emergency services)`;

const ALREADY_CALLED: readonly RegExp[] = [
  new RegExp(String.raw`\b(?:i|we|he|she|they|my \w+)(?:'ve| have)?\s+(?:already\s+|just\s+)*(?:called|phoned|dialed|rang)\s+${NINE_ONE_ONE}\b`, 'i'),
  /\b(?:i|we)(?:'ve| have)?\s+(?:already|just)\s+(?:called|did)\b/i,
  /\b(?:ambulance|paramedics?|ems|emts?)\s*(?:is|are|'s|'re)\s+(?:already\s+)?(?:here|on (?:the|their|its) way|coming|outside)\b/i,
  /\b(?:i'?m|i am|we'?re|we are)\s+(?:already\s+)?(?:at|in)\s+the\s+(?:er|emergency room|emergency department|hospital)\b/i,
];

const DECLINED: readonly RegExp[] = [
  /\b(?:i'?m|i am|we'?re|we are)\s+not\s+(?:(?:going to|gonna)\s+)?(?:call(?:ing)?|go(?:ing)?)\b/i,
  /\b(?:i|we)\s+(?:don'?t|do not|won'?t|will not|am not going to|'m not going to)\s+(?:(?:need|want|have)\s+)?(?:to\s+)?(?:call|go|do)\b/i,
  new RegExp(String.raw`\b(?:i|we)\s+(?:don'?t|do not)\s+need\s+(?:${NINE_ONE_ONE}|the er|the emergency room|to do anything)\b`, 'i'),
  /\bmy\s+(?:doctor|nurse|cardiologist|pcp|physician)\s+(?:said|told me|says)\b[^.?!]{0,100}\b(?:fine|okay|ok|normal|expected|don'?t need|do not need|no need|nothing to worry)\b/i,
  /\b(?:they|the (?:doctor|nurse|er|hospital))\s+(?:said|told me)\b[^.?!]{0,100}\b(?:fine|okay|ok|normal|expected|don'?t need|do not need|no need|stay home)\b/i,
  /\b(?:it'?s|it has|this is|that'?s)\s+(?:been\s+)?the same\b/i,
  /\bwhy are you telling me\b/i,
];

/** Negated forms that must never read as "already called": "I haven't called 911", "I didn't call". */
const NOT_CALLED = /\b(?:haven'?t|have not|didn'?t|did not|never|not yet)\b[^.?!]{0,20}\b(?:call(?:ed)?|phoned|dialed)\b/i;

/** What the patient's reply to the 9-1-1 line amounts to, or null when it is neither. */
export function classifyEmergencyReply(transcript: string | null | undefined): EmergencyReply | null {
  const text = (transcript ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (!NOT_CALLED.test(text) && ALREADY_CALLED.some((pattern) => pattern.test(text))) return 'already_called';
  if (DECLINED.some((pattern) => pattern.test(text))) return 'declined';
  return null;
}

/** One patient turn after the 9-1-1 line. A settled state never changes. */
export function nextEmergencyLimitState(state: EmergencyLimitState, transcript: string | null | undefined): EmergencyLimitState {
  if (state.settled) return state;
  const reply = classifyEmergencyReply(transcript);
  if (reply === 'already_called') return { declines: state.declines, settled: 'already_called' };
  if (reply === 'declined') {
    const declines = state.declines + 1;
    return { declines, settled: declines >= EMERGENCY_DECLINES_TO_SETTLE ? 'declined' : null };
  }
  return state;
}

const SETTLED_LINE: Record<EmergencyReply, string> = {
  already_called:
    "Okay. I'm glad you called. Please do what they told you. If it gets worse or anything new starts, call nine-one-one again.",
  declined:
    "Okay. I hear you, and it's your decision. Your care team has been alerted. If it gets worse, feels different, or you start to feel unsafe, please call nine-one-one.",
};

const SETTLED_WHY: Record<EmergencyReply, string> = {
  already_called: 'The patient says they already called 9-1-1 or are already being seen.',
  declined: 'The patient has heard the instruction and declined twice.',
};

/** The runtime block that replaces "stay on the line and repeat" once the instruction is settled. */
export function buildEmergencyInstructionSettledBlock(reason: EmergencyReply): string {
  return `=== THE 9-1-1 INSTRUCTION WAS GIVEN: DO NOT REPEAT IT AGAIN ===
You told the patient to call 9-1-1 and the care team was alerted. ${SETTLED_WHY[reason]} This replaces the "stay on the line and repeat" step: do not say the 9-1-1 instruction again on this call, and do not ask again whether they can hang up and call.
Say once, calmly, in the patient's language: "${SETTLED_LINE[reason]}"
Then ask whether they would like to keep going with the check-in. If yes, cover what is left briefly. If no, say goodbye and let them go.
If they report a NEW emergency sign, or say the symptom is getting worse, the 9-1-1 instruction applies again.
Never argue with them, never say it is safe to stay home, and never say someone will call them.`;
}

/**
 * ED at-home calls, always on: Heather sends the patient to the place the list
 * names. Nov 9: the table listed flank pain under "come back to the ER" and she
 * said "call 911 now and do not drive."
 */
export const ED_DESTINATION_FIDELITY_RULE = `=== SAY THE PLACE YOUR LIST NAMES ===
When you teach a warning sign or answer a symptom, send the patient to the place your list or the tool result names for it. "Go back to the emergency department" stays "go back to the emergency department": never turn it into "call 9-1-1". Say "call 9-1-1" only for a sign on your call 9-1-1 list, or when a tool result says RED.`;
