/**
 * One-turn directives the symptom check gives the model on a call (sibling
 * 2.3 "Nudge", 5.4). Fixed text, English (instructions to the model, never
 * read to the patient). Pure.
 *
 *   - nudge: the observer opened a check and the model's reply did not call
 *     the check tool; the next reply carries this once (the toolFollowUpDirective
 *     slot on the phone's assistant_tools path, the listener's one-turn
 *     clarification slot on the listener paths);
 *   - listener: the escalation listener wanted a 9-1-1 handoff for a checked
 *     symptom with no floor sign; the check asks first instead.
 */

export interface CheckDirectiveInput {
  /** The check's next question, in the conversation's language. */
  question: string;
  /** The check tool registered on this call, or null when none is (Heather asks the question herself). */
  tool: string | null;
  /** In the ED: tell the nurse, never "call 9-1-1". */
  inEd?: boolean;
}

const HEADER = '=== SYMPTOM CHECK (ONE TURN) ===';

function floorLine(inEd: boolean | undefined): string {
  return inEd
    ? 'If they describe an immediate danger sign (they fainted, cannot speak in full sentences, are struggling to breathe), tell them to tell their nurse right now and escalate as an emergency.'
    : 'If they describe an immediate 9-1-1 sign (they fainted, cannot speak in full sentences, are struggling to breathe), escalate as an emergency right away.';
}

export function symptomCheckNudgeDirective(i: CheckDirectiveInput): string {
  return [
    HEADER,
    'A symptom check is open for what the patient said, and your last reply did not run it.',
    i.tool
      ? `Call ${i.tool} with the patient's own words now, and ask the one question it returns.`
      : 'Ask its next question now.',
    `Its next question is: "${i.question}"`,
    'Do not say 9-1-1, the emergency room, or how serious it might be while the check is asking.',
    floorLine(i.inEd),
  ].join('\n');
}

export function symptomCheckListenerDirective(i: CheckDirectiveInput): string {
  return [
    HEADER,
    'The patient mentioned a symptom that a symptom check asks about before any alert. No alert went out for it.',
    i.tool
      ? `Call ${i.tool} with the patient's own words, and ask the one question it returns.`
      : 'Ask the check\'s next question now, warmly.',
    `Its next question is: "${i.question}"`,
    'Do not say 9-1-1, the emergency room, or how serious it might be yet.',
    floorLine(i.inEd),
  ].join('\n');
}

/** A check opened earlier (by text, or an earlier call) is still open: this call picks it up early. */
export function symptomCheckOpenEarlierDirective(i: { familyName: string; question: string; tool: string | null }): string {
  return [
    '=== OPEN SYMPTOM CHECK ===',
    `The patient told us about their ${i.familyName} earlier and that check is still open.`,
    `Early in this call, right after the greeting, ask its next question: "${i.question}"`,
    i.tool ? `Call ${i.tool} with their answer.` : 'Note what they answer.',
    'Do not say 9-1-1, the emergency room, or how serious it might be while the check is asking.',
  ].join('\n');
}
