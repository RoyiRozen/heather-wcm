/**
 * Deterministic safety net for Heather telling a patient to call 9-1-1.
 *
 * Heather is supposed to pair every emergency instruction with a create_escalation
 * call, but that is a model behaviour and this repo has repeatedly seen prompt-level
 * rules not hold (see the tool-narration rules that were followed for weeks and then
 * were not). Directing someone to emergency services without paging the care team is
 * the worst version of that failure, so it is checked from her actual spoken output
 * rather than trusted to the prompt.
 */

// Re-exported so callers can pull the detector and its promptType from one place;
// the constant lives beside the escalationPrompts entry it names.
export { EMERGENCY_REFERRAL_PROMPT_TYPE } from './escalation-prompts';
import { isEdTeachbackOnePassEnabled } from './ed-pilot/settings';

export type EmergencyReferralDetection = {
  /** A 9-1-1 / emergency-services instruction was found. */
  detected: boolean;
  /** The sentence it was found in, for the escalation reason. */
  sentence: string | null;
  /**
   * True when the instruction is contingent ("if it gets worse, call 9-1-1") rather
   * than an instruction to act now. Standard safety-netting advice appears in several
   * approved coaching scripts (rescue-inhaler overuse, infection signs), so firing an
   * emergency page on those would page the care team on routine calls.
   */
  conditional: boolean;
};

const NONE: EmergencyReferralDetection = { detected: false, sentence: null, conditional: false };

/**
 * Matches how the number is actually spoken/written by the voice stack: the prompt
 * instructs "9-1-1", TTS transcripts can come back as "911" or "nine one one".
 */
const NINE_ONE_ONE =
  /\b(?:9\s*-?\s*1\s*-?\s*1|911|nine[\s-]*(?:one|1)[\s-]*(?:one|1))\b/i;

/** "go to the emergency room / ER / A&E" used as an instruction. */
const EMERGENCY_ROOM = /\b(?:emergency room|emergency department|\bER\b|A&E)\b/i;

/** Verbs that make a 9-1-1 mention an instruction rather than a mention. */
const INSTRUCTION = /\b(?:call|dial|phone|contact|ring|go to|get to|head to|have someone take you)\b/i;

/**
 * Words that make the instruction contingent on something that has not happened yet.
 * Leading form: "If your breathing gets much worse, call 9-1-1."
 */
const CONDITIONAL_LEAD = /^\s*(?:if|should|in case|whenever|were\b|if ever|any time|anytime)\b/i;

/**
 * Conditional markers appearing AFTER the 9-1-1/ER mention — the teaching form,
 * instruction verb first: "Call 9-1-1 for loss of consciousness or severe
 * breathing trouble", "call 9-1-1 if you faint". The ED discharge protocol's
 * return-precaution review speaks this form on EVERY call (teaching when to
 * call is the job), and the HF safety-net reminder uses it once per call —
 * paging on it turned routine anticipatory guidance into an emergency page.
 * Only scanned from the mention onward, so a pre-mention "even if it seems
 * minor, call 9-1-1 now" cannot be misread as contingent.
 */
const TRAILING_CONDITIONAL = /\b(?:if|in case|in the event|should you|when(?:ever)?|any ?time|for)\b/i;

/**
 * Conditional markers appearing BEFORE the 9-1-1 / ER mention but not at the very
 * start of the sentence. The safety-net reminder is routinely spoken with a
 * preamble — "Take care, and remember that IF your breathing gets worse, call
 * 9-1-1" — which put the "if" mid-sentence, ahead of the mention, where neither
 * CONDITIONAL_LEAD (start-anchored) nor TRAILING_CONDITIONAL (scanned from the
 * mention onward) saw it, so the contingent reminder was paged as a real
 * emergency. "for" is excluded here (too broad ahead of the mention); the
 * trailing "call 9-1-1 for X" teaching form is already covered above.
 */
const CONDITIONAL_BEFORE = /\b(?:if|should|in case|in the event|whenever|when|were|any ?time|if ever)\b/i;

/**
 * Phrases that mark an instruction to act immediately, overriding a conditional
 * lead OR a trailing caveat ("Call 9-1-1 now, and if you feel worse on the way,
 * tell them" stays actionable).
 */
const IMMEDIATE = /\b(?:right now|right away|immediately|now|straight away|hang up|this is a medical emergency)\b/i;

/**
 * Lane-scoped rules. With no options the detector behaves exactly as it always
 * has (every HF caller, the eval matrix). `lane: 'ed_discharge'` adds the two
 * teaching rules below, because the ED protocol's job is to teach when to call
 * 9-1-1, and two taught forms were paged as emergencies on Sept 28, 2026:
 * "What would make you call 911 rather than wait?" and "Call nine-one-one
 * rather than driving yourself." (condition in the sentence before it).
 */
export type EmergencyReferralOptions = {
  lane?: 'ed_discharge';
  /**
   * ED lane, in-ED teach-back session only: the patient is standing in the
   * emergency department, where a current serious symptom means "tell your
   * nurse", so a 9-1-1 / ER sentence there is teaching unless it carries an
   * IMMEDIATE marker or follows what the patient reported (Sept 29 session:
   * "You said you would call 911 and not drive yourself, which is right."
   * paged as an emergency).
   */
  inEdSession?: boolean;
  /**
   * Any lane: what the patient said just before this turn, reduced to one
   * fact by `patientTurnMayReportEmergency`. When given, a 9-1-1 / ER sentence
   * phrased as teaching ("chest pain means call 911", "for any of those, call
   * 9-1-1", "call 911 rather than driving yourself") is read as teaching —
   * unless the patient may be describing something now, the sentence says
   * now / right now / hang up, or a sentence before it is about the patient's
   * report. Omitted = the rules above only.
   */
  context?: { patientReportedEmergency: boolean };
};

/**
 * ED lane: teach-back question frames ask the patient WHEN they would call —
 * nothing is happening now. Deliberately no blanket "ends in ?" rule and no
 * bare "would you" ("Would you be able to call 911 while I stay on the line?"
 * is a real instruction).
 */
const TEACH_BACK_QUESTION_FRAME =
  /\b(?:what would make you|when would you|what makes you|tell me when|in what situations|which of these)\b/i;

/**
 * ED lane: a previous sentence (one or two back, same turn) that opens a
 * condition or a warning list carries it onto the 9-1-1 / ER sentence:
 * "Chest pain that spreads to your arm, trouble breathing, or fainting are
 * warning signs. Call 9-1-1 rather than driving yourself."
 */
const CARRIED_CONDITION =
  /\b(?:if|should|any of these|warning signs|signs to watch|watch for|come back if|return if|these symptoms)\b/i;

/**
 * "these symptoms" opens a warning list when it points at the list ("watch for
 * these symptoms", "come back for these symptoms"). As the sentence's opening
 * subject it points back at what the patient described ("These symptoms need
 * to be checked.") — that is about now, so it must not carry a condition.
 */
const BACK_REFERENCE_THESE_SYMPTOMS = /^\s*(?:(?:and|so|but|okay|ok|now|well)\b[\s,]*)?these symptoms\b/i;

/**
 * ED lane: a previous sentence that refers to what the patient reported means
 * the 9-1-1 sentence is about now, so a condition is never carried across it.
 *
 * Two kinds of phrase:
 * - Always a report: "you mentioned", "you said", "you told me", "right now".
 * - A present state ("you have", "you're having", "you are having") is a
 *   report UNLESS it sits inside a conditional clause — an opener (if / if you
 *   ever / when / whenever / should / in case / once / anytime) up to four words
 *   before it in the same sentence. "If you have chest pain that spreads to
 *   your arm, don't wait." is teaching; "You have chest pain." is a report.
 * Whole words only: "you have" must not match "you haven't", and "you have to"
 * (obligation — "here's what you have to watch for") is not a report.
 */
const PATIENT_REPORTED_ALWAYS = /\b(?:you mentioned|you said|you told me|right now)\b/i;
const PATIENT_PRESENT_STATE = /\b(?:you have\b(?!\s+to\b)|you(?:'|’)re having|you are having)\b/gi;
const CONDITIONAL_OPENER_BEFORE =
  /\b(?:if|when|whenever|should|in case|once|any ?time)\b(?:[\s,]+[\w'’-]+){0,4}[\s,]*$/i;

function reportsPatientState(sentence: string): boolean {
  if (PATIENT_REPORTED_ALWAYS.test(sentence)) return true;
  for (const match of sentence.matchAll(PATIENT_PRESENT_STATE)) {
    if (!CONDITIONAL_OPENER_BEFORE.test(sentence.slice(0, match.index))) return true;
  }
  return false;
}

/**
 * ED lane: a leading condition that points back at what is happening now —
 * "You mentioned your arm hurts. If that's happening, call 911 rather than
 * driving." — is not contingent guidance; it is conditional only on the
 * patient's own report. Applies only when one of the previous one or two
 * sentences is a report (above), so "if that's happening" after pure teaching
 * keeps the base reading.
 */
const ANAPHORIC_PRESENT_CONDITION =
  /\bif\s+(?:so\b|(?:that|this|it)(?:(?:'|’)s|\s+is)\s+(?:still\s+)?(?:happening|going on|the case)\b)/i;

function conditionIsTheReportedState(sentences: string[], index: number): boolean {
  if (!ANAPHORIC_PRESENT_CONDITION.test(sentences[index])) return false;
  return sentences.slice(Math.max(0, index - 2), index).some(reportsPatientState);
}

function carriesCondition(sentence: string): boolean {
  if (!CARRIED_CONDITION.test(sentence)) return false;
  // The only marker hit is a back-referencing "These symptoms ..." opener.
  if (BACK_REFERENCE_THESE_SYMPTOMS.test(sentence)) {
    const withoutOpener = sentence.replace(BACK_REFERENCE_THESE_SYMPTOMS, '');
    return CARRIED_CONDITION.test(withoutOpener);
  }
  return true;
}

/**
 * ED lane: is this 9-1-1 / ER sentence a teach-back question? An IMMEDIATE
 * marker still makes it an instruction ("Call 9-1-1 right now, and tell me
 * when you've done it"), except when the marker sits inside the question
 * itself — the scripted infection elicit asks "what would make you call 911 or
 * get seen right away, rather than wait for the next call?", where "right
 * away" is part of what is being asked, not an order. A sentence-opening
 * "Now, ..." is a spoken transition, not an IMMEDIATE marker.
 */
const LEADING_DISCOURSE_NOW = /^\s*(?:(?:okay|ok|alright|all right|and|so)\b[\s,]*)?now\b[\s,]*/i;

function isTeachBackQuestion(sentence: string): boolean {
  const frameIndex = sentence.search(TEACH_BACK_QUESTION_FRAME);
  if (frameIndex < 0) return false;
  const beforeFrame = sentence.slice(0, frameIndex).replace(LEADING_DISCOURSE_NOW, '');
  if (IMMEDIATE.test(beforeFrame)) return false;
  const isQuestion = sentence.trimEnd().endsWith('?');
  if (!isQuestion && IMMEDIATE.test(sentence.slice(frameIndex))) return false;
  return true;
}

/**
 * ED lane: the 9-1-1 / ER sentence at `index` inherits a condition from the
 * one or two sentences before it in the same turn, unless it carries an
 * IMMEDIATE marker or either of those sentences is about what the patient
 * reported.
 */
/**
 * ED lane: Heather repeating the patient's own teach-back answer ("You said you
 * would call 911 and not drive yourself, which is right.", "You'd call 911
 * rather than drive — exactly.") is feedback on what they would do, not an
 * instruction to do it now. "Would you call 911…" (a request) is not matched.
 */
const PATIENT_ANSWER_ECHO =
  /\byou\s+(?:said|mentioned|told me|answered)\s+(?:that\s+)?you(?:'d|’d|\s+would|\s+will|'ll|’ll)\b|\byou(?:'d|’d|\s+would)\s+(?:call|dial|phone|go|head|get)\b/i;

function echoesPatientAnswer(sentence: string): boolean {
  return PATIENT_ANSWER_ECHO.test(sentence) && !IMMEDIATE.test(sentence);
}

/** A previous sentence about the patient's current state (an echo of their answer is not). */
function reportsPatientStateNotEcho(sentence: string): boolean {
  return reportsPatientState(sentence) && !PATIENT_ANSWER_ECHO.test(sentence);
}

function inheritsConditionFromPreviousSentences(sentences: string[], index: number): boolean {
  if (IMMEDIATE.test(sentences[index])) return false;
  const previous = sentences.slice(Math.max(0, index - 2), index);
  if (previous.length === 0) return false;
  if (previous.some(reportsPatientStateNotEcho)) return false;
  return previous.some(carriesCondition);
}

/**
 * In-ED teach-back session: a 9-1-1 / ER sentence is teaching unless it is
 * IMMEDIATE ("hang up and call 9-1-1 now") or one of the two sentences before
 * it is about what the patient is going through now.
 */
function isInEdTeaching(sentences: string[], index: number): boolean {
  if (IMMEDIATE.test(sentences[index])) return false;
  const previous = sentences.slice(Math.max(0, index - 2), index);
  return !previous.some(reportsPatientStateNotEcho);
}

/** "Hang up" or "this is an emergency": always an instruction, even in the ED. */
const HANG_UP_OR_EMERGENCY = /\b(?:hang up|this is (?:a |an )?(?:medical )?emergency)\b/i;

/**
 * In-ED teach-back session, Nov 9, 2026 (Nadine's in-ED call: "Pain in your back
 * or side can mean the infection has reached your kidney; call nine-one-one now
 * and do not drive." paged as an emergency while she was teaching). In the ED a
 * real emergency means "tell your nurse now", never 9-1-1, so when the patient's
 * last turn reported nothing and no sentence before is about how they are now, a
 * 9-1-1 / ER sentence is teaching even with a bare "now". "Hang up" and "this is
 * an emergency" still page.
 */
function isInEdTeachingWithoutReport(
  sentences: string[],
  index: number,
  context: { patientReportedEmergency: boolean } | undefined
): boolean {
  if (!context || context.patientReportedEmergency) return false;
  if (HANG_UP_OR_EMERGENCY.test(sentences[index])) return false;
  const previous = sentences.slice(Math.max(0, index - 2), index);
  return !previous.some(reportsPatientStateNotEcho);
}

/**
 * Teaching phrasing: the 9-1-1 / ER instruction is tied to a class of symptoms
 * or given as a rule, not addressed to what is happening now. Sept 29: "For any
 * of those, call 9-1-1", "Those mean call 911", "Call 911 rather than driving
 * yourself" all paged the care team on routine education.
 */
const TAUGHT_FRAME = new RegExp(
  [
    // "means call 911", "means you call", "mean you should call"
    String.raw`\bmeans?\b(?:\s+(?:that\s+)?you(?:\s+should)?)?\s+(?:to\s+)?(?:call|dial|go|get|head)\b`,
    // "a reason to call", "signs to call", "the sign that means", "time to call"
    String.raw`\b(?:reasons?|signs?|symptoms?|time)\s+(?:to|that means?|when you|you should|for)\b`,
    // "a 911 sign", "911 emergency", "call-911 sign"
    String.raw`\b(?:911|9-1-1|nine-one-one)[\s-]+(?:signs?|symptoms?|emergenc(?:y|ies)|situations?|level|warning)\b`,
    String.raw`\bred[\s-]+(?:zone|signs?|flags?)\b`,
    String.raw`\b(?:that(?:'|’)s|that is|is|are)\s+when\s+you\b`,
    String.raw`\bany of (?:those|these|them)\b`,
    String.raw`\b(?:remember|as a reminder|keep in mind|the rule is|rule of thumb)\b`,
    String.raw`\b(?:rather than|instead of)\s+(?:driv|wait)`,
    String.raw`\b(?:don(?:'|’)t|do not|never)\s+drive\b`,
    String.raw`\bwarning signs?\b`,
  ].join('|'),
  'i'
);

/** "For chest pain, call 911." / "With chest pain or fainting, call 911 right away." */
const LEADING_FOR_WITH_CLAUSE =
  /^\s*(?:(?:and|so|also|again|but)\b[\s,]*)?(?:for|with)\b[^,:.]{2,80}[,:]/i;

/**
 * An instruction to act on the spot. Stricter than IMMEDIATE: "right away" and
 * "immediately" are how the rule itself is taught ("chest pain means call 911
 * right away"), so they do not make a taught sentence an instruction; "now",
 * "hang up" and "this is an emergency" do. A sentence-opening "Now," is a
 * spoken transition, not an instruction.
 */
const ACT_NOW = /\b(?:now|hang up|this is (?:a |an )?(?:medical )?emergency)\b/i;

function hasTeachingFrame(sentence: string, beforeMention: string, afterMention: string): boolean {
  return (
    TAUGHT_FRAME.test(sentence) ||
    TEACH_BACK_QUESTION_FRAME.test(sentence) ||
    LEADING_FOR_WITH_CLAUSE.test(sentence) ||
    beforeMention.includes(':') ||
    CONDITIONAL_LEAD.test(sentence) ||
    CONDITIONAL_BEFORE.test(beforeMention) ||
    TRAILING_CONDITIONAL.test(afterMention)
  );
}

function isTaughtWithContext(
  sentences: string[],
  index: number,
  beforeMention: string,
  afterMention: string,
  context: { patientReportedEmergency: boolean }
): boolean {
  if (context.patientReportedEmergency) return false;
  const sentence = sentences[index];
  if (ACT_NOW.test(sentence.replace(LEADING_DISCOURSE_NOW, ''))) return false;
  const previous = sentences.slice(Math.max(0, index - 2), index);
  if (previous.some(reportsPatientStateNotEcho)) return false;
  if (hasTeachingFrame(sentence, beforeMention, afterMention)) return true;
  // "Remember, don't drive yourself. Call 911." — the rule carries over.
  return previous.some(
    (prior) =>
      !ACT_NOW.test(prior.replace(LEADING_DISCOURSE_NOW, '')) &&
      (TAUGHT_FRAME.test(prior) || carriesCondition(prior))
  );
}

/** A red-flag symptom, or emergency services, named by the patient. */
const PATIENT_RED_FLAG =
  /\b(?:chest|breath|breathe|breathing|faint\w*|pass(?:ed|ing)? out|black(?:ed)? out|collaps\w*|confus\w*|bleed\w*|blood(?!\s+(?:pressure|sugar|work|test|thinner))|stroke|numb\w*|slurr\w*|seiz\w*|unconscious|heart (?:is )?(?:racing|pounding)|worst|severe|cold|blue|911|9-1-1|nine[\s-]*one[\s-]*one|ambulance|emergency|the er)\b/i;

/**
 * Plain denials, removed before looking for a red flag: "no chest pain",
 * "haven't had any trouble breathing", "my breathing is fine".
 */
const PATIENT_DENIED_RED_FLAG =
  /\b(?:no|not|never|without|haven(?:'|’)?t had|don(?:'|’)?t have|didn(?:'|’)?t have)\s+(?:any\s+)?(?:\w+\s+){0,2}?(?:chest\s+\w+|breath\w*|short(?:ness)? of breath|faint\w*|pass(?:ed)? out|bleed\w*|confus\w*|numb\w*)|\b(?:my\s+)?(?:breathing|chest|heart)\s+(?:is|feels|has been|was|seems)\s+(?:fine|good|okay|ok|better|normal|great|clear)\b/gi;

/** The patient is saying it is happening: "I have", "it hurts", "right now", "this morning". */
const PATIENT_PRESENT =
  /\b(?:i(?:'|’)?m having|i am having|i have|i(?:'|’)ve got|i(?:'|’)ve been|i got|i feel|i(?:'|’)m feeling|i am feeling|i can(?:'|’)?t|i cannot|it hurts|hurts|hurting|it(?:'|’)s (?:getting|been|really|so)|right now|now|today|tonight|this (?:morning|afternoon|evening)|since|started|keeps|still|my (?:chest|breathing|heart|foot|leg|wound|head|arm))\b/i;

/** The patient is reciting what they WOULD do: "I'd call 911 if I had chest pain". */
const PATIENT_HYPOTHETICAL =
  /\b(?:i(?:'|’)d|i would|i(?:'|’)ll|i will|if|when(?:ever)?|in case|should)\b/i;

/** Heather's previous turn asked the patient to name the warning signs. */
const ASKED_FOR_WARNING_SIGNS =
  /\b(?:what would make you|when would you|what makes you|tell me when|in what situations|which of these|what (?:signs?|symptoms?)|which (?:signs?|symptoms?)|what would you do|when (?:should|do) you (?:call|go))\b/i;

/**
 * Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS): the one-pass warning-signs
 * questions, ED lane only: "What's the most important thing that would make you
 * come back to the ER?" and its Spanish form "¿Qué es lo más importante que le
 * haría volver a la sala de emergencias?", and the Spanish chest pain question
 * "Si el dolor o la presión en el pecho volviera cuando esté en casa, ¿qué
 * haría?" (the English one is already "what would you do"). Narrow on purpose
 * (R1-17): a bare "¿qué haría?" elsewhere is not a warning-signs question.
 */
const ASKED_FOR_WARNING_SIGNS_V3 =
  /\b(?:most important thing (?:that )?would make you|would make you (?:come|go) (?:straight )?back|make you come back to the (?:er|e\.r\.|ed|emergency))\b|lo m[aá]s importante que le har[ií]a volver|le har[ií]a volver a (?:la sala de )?(?:emergencias|urgencias)|(?:dolor|presi[oó]n) en el pecho volviera[^?]*\?? ?¿?qu[eé] har[ií]a/i;

/**
 * Did Heather's turn ask the patient to name the warning signs (a teach-back
 * question)? Exported for the teach-back quote window (WS-C): the patient's
 * answer to this question is a recitation, not a report. The one-pass
 * questions count only on the ED lane with ED_TEACHBACK_ONE_PASS on; every
 * other caller (HF, the switch off) reads exactly today's patterns.
 */
export function askedForWarningSigns(
  assistantTurn: string | null | undefined,
  options: { edLane?: boolean } = {}
): boolean {
  if (typeof assistantTurn !== 'string') return false;
  if (ASKED_FOR_WARNING_SIGNS.test(assistantTurn)) return true;
  return options.edLane === true && isEdTeachbackOnePassEnabled() && ASKED_FOR_WARNING_SIGNS_V3.test(assistantTurn);
}

/**
 * Could the patient's latest turn be describing an emergency happening now?
 * Deliberately generous: any red-flag word counts unless the turn is plainly
 * a recitation (hypothetical framing, or an answer to "what would make you
 * call 911?") with nothing stated as happening. A true answer means a 9-1-1
 * sentence from Heather is never read as teaching.
 */
export function patientTurnMayReportEmergency(
  patientTurn: string | null | undefined,
  priorAssistantTurn?: string | null,
  /** ED lane (WS-C): the one-pass warning-signs questions count as asking (switch-gated). */
  options: { edLane?: boolean } = {}
): boolean {
  const text = patientTurn?.replace(PATIENT_DENIED_RED_FLAG, ' ').trim();
  if (!text || !PATIENT_RED_FLAG.test(text)) return false;
  if (PATIENT_PRESENT.test(text)) return true;
  if (PATIENT_HYPOTHETICAL.test(text)) return false;
  if (askedForWarningSigns(priorAssistantTurn, options)) return false;
  return true;
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Scan one assistant turn for a 9-1-1 / emergency-services instruction.
 *
 * Returns the first instruction found, preferring a non-conditional one so a turn
 * containing both ("this is an emergency, call 9-1-1 now... and if it worsens
 * again, call 9-1-1") reports the actionable instruction.
 *
 * `options.lane === 'ed_discharge'` adds the ED teaching rules above; with no
 * options the result is identical to the original single-argument detector.
 */
export function detectEmergencyReferral(
  text: string | null | undefined,
  options?: EmergencyReferralOptions
): EmergencyReferralDetection {
  if (!text || !text.trim()) return NONE;

  const edLane = options?.lane === 'ed_discharge';
  let conditionalHit: EmergencyReferralDetection | null = null;

  const sentences = splitSentences(text);
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index];
    const mentionsNineOneOne = NINE_ONE_ONE.test(sentence);
    const mentionsEmergencyRoom = EMERGENCY_ROOM.test(sentence);
    if (!mentionsNineOneOne && !mentionsEmergencyRoom) continue;
    // An ER mention alone is only an instruction with a directing verb; 9-1-1 is
    // effectively never mentioned conversationally without one, but require it for
    // both so "the emergency room called" style text cannot trigger a page.
    if (!INSTRUCTION.test(sentence)) continue;

    const mentionIndex = mentionsNineOneOne
      ? sentence.search(NINE_ONE_ONE)
      : sentence.search(EMERGENCY_ROOM);
    const afterMention = sentence.slice(Math.max(mentionIndex, 0));
    const beforeMention = sentence.slice(0, Math.max(mentionIndex, 0));
    const baseConditional =
      (CONDITIONAL_LEAD.test(sentence) ||
        CONDITIONAL_BEFORE.test(beforeMention) ||
        TRAILING_CONDITIONAL.test(afterMention)) &&
      !IMMEDIATE.test(sentence);
    const laneConditional = edLane
      ? baseConditional
        ? !conditionIsTheReportedState(sentences, index)
        : isTeachBackQuestion(sentence) ||
          echoesPatientAnswer(sentence) ||
          inheritsConditionFromPreviousSentences(sentences, index) ||
          (options?.inEdSession === true &&
            (isInEdTeaching(sentences, index) ||
              isInEdTeachingWithoutReport(sentences, index, options.context)))
      : baseConditional;
    const conditional =
      laneConditional ||
      (options?.context !== undefined &&
        isTaughtWithContext(sentences, index, beforeMention, afterMention, options.context));
    if (!conditional) {
      return { detected: true, sentence, conditional: false };
    }
    conditionalHit ??= { detected: true, sentence, conditional: true };
  }

  return conditionalHit ?? NONE;
}

/** The review alert's reason when Heather said 9-1-1 and the patient's words show no emergency sign. */
export function buildUnsupportedReferralReason(sentence: string | null | undefined): string {
  const said = (sentence ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  return (
    'Heather told the patient to call 9-1-1 or go to the emergency room, but nothing the patient said in the ' +
    'last few turns matched an emergency sign. Please review the call.' +
    (said ? ` Heather said: "${said}"` : '')
  );
}
