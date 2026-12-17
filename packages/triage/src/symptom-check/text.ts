/**
 * Reading the patient's words for the symptom check. Pure.
 *
 * - Clauses: the same split as the chest check and the regex safety net
 *   (newline, sentence and clause punctuation, commas, "but"), with offsets.
 * - Negation is per clause and only when a negation word GOVERNS the symptom:
 *   "no chest pain", "never had chest pain", "I don't have any chest pain" are
 *   denials; "not too bad chest pain" is a mention. Denials elsewhere in the
 *   message never silence a symptom.
 * - Hypotheticals ("if I get chest pain") are not mentions unless the clause
 *   presupposes a live symptom ("if THIS chest pain keeps up").
 * - History ("years ago", "history of") counts only without a present marker
 *   anywhere in the turn ("now", "again", "back", "still", "today", "since").
 * - Teach-back recitation: (a) Heather's previous turn asked them to name
 *   warning signs and the turn asserts nothing present; or (b) the grammatical
 *   guard of the regex safety net (escalation-detector.ts
 *   isTeachBackRecitationClause, Aug 18): an irrealis marker before the
 *   symptom in a turn anchored on 911 / the ER, with no live symptom asserted.
 *   (b) is restated here until phase 2 makes the detector call it; a parity
 *   test pins the two together.
 * - When unsure, it is a mention: a check is cheap, a missed page is not.
 */
import type { AnswerValue, CompiledFamily, SymptomCheckTextRules } from './types';

export interface Clause {
  text: string;
  start: number;
  end: number;
}

const CLAUSE_SPLIT = /[\n.!?;,]+|\bbut\b/gi;

/** Clauses with their offsets in the original text (trimmed, empty ones dropped). */
export function clausesWithOffsets(value: string): Clause[] {
  const out: Clause[] = [];
  let last = 0;
  const push = (from: number, to: number) => {
    const raw = value.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed) out.push({ text: trimmed, start: from + lead, end: from + lead + trimmed.length });
  };
  for (const match of value.matchAll(CLAUSE_SPLIT)) {
    push(last, match.index ?? 0);
    last = (match.index ?? 0) + match[0].length;
  }
  push(last, value.length);
  return out;
}

function globalOf(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
}

export function anyMatch(patterns: readonly RegExp[], value: string): boolean {
  return patterns.some((p) => new RegExp(p.source, p.flags.replace('g', '')).test(value));
}

// ─── Negation ────────────────────────────────────────────────────────────────

const NEGATOR =
  /\b(?:no|not|never|without|denies|deny|denied|don'?t|do not|doesn'?t|does not|didn'?t|did not|haven'?t|have not|hasn'?t|has not|isn'?t|is not|wasn'?t|was not|aren'?t|are not|nor|neither|none|zero|ain'?t|free of)\b/gi;

/** Words that may sit between a negation word and the symptom it governs. */
const NEGATION_GLUE = new Set([
  'any', 'more', 'the', 'a', 'an', 'real', 'really', 'much', 'single', 'sign', 'signs', 'of', 'had', 'have',
  'having', 'has', 'feel', 'feeling', 'felt', 'get', 'getting', 'got', 'gotten', 'experienced',
  'experiencing', 'notice', 'noticed', 'noticing', 'been', 'with', 'my', 'that', 'such', 'kind', 'type',
  'further', 'other', 'new', 'additional', 'i', 'it', 'is', 'was', 'be', 'im', "i'm", 'also', 'even', 'ever',
  'anymore', 'currently',
]);

/** Does a negation word govern whatever follows `before` (the clause text up to the symptom)? */
export function negationGoverns(before: string): boolean {
  const matches = [...before.matchAll(NEGATOR)];
  if (!matches.length) return false;
  const last = matches[matches.length - 1];
  const tail = before.slice((last.index ?? 0) + last[0].length);
  const words = tail.toLowerCase().match(/[a-z']+/g) ?? [];
  if (words.length > 5) return false;
  return words.every((w) => NEGATION_GLUE.has(w));
}

// ─── Grammar shared with the regex safety net (escalation-detector.ts) ───────

const HYPOTHETICAL_LEAD = /\b(?:if|should i|in case|in the event|whenever|when ever|any ?time|were i)\b/i;
const CONDITIONAL_MODAL = /\b(?:i|you|we|he|she|they)\s*(?:'d|’d|\s+would|\s+should|\s+might|\s+may)\b/i;
const PRESUPPOSED_SYMPTOM =
  /\b(?:this|that|the|my|these|those)\s+(?:\w+\s+){0,2}(?:chest\s+(?:pain|pressure|tightness|discomfort)|pain|pressure|tightness|breathing|shortness of breath|palpitations|swelling)\b/i;
const CONTINUATION =
  /\b(?:keeps?|keep|still|again|continues?|persist(?:s|ing)?|won'?t (?:go away|stop)|not going away|getting worse|gets? worse|worsening)\b/i;
const PRESENT_ASSERTION =
  /\b(?:i'?m having|i am having|i'?m feeling|i am feeling|i have|i'?ve got|i feel|it hurts|hurts? right now|right now|currently|at the moment|as we speak)\b/i;

/** The turn is anchored on calling 9-1-1 / the ER (a taught-criteria recitation). */
export function mentionsEmergencyServices(value: string): boolean {
  return (
    /\b(?:9\s*-?\s*1\s*-?\s*1|911|nine[\s-]*(?:one|1)[\s-]*(?:one|1))\b/i.test(value) ||
    /\b(?:emergency room|emergency department|\bER\b|A&E)\b/i.test(value)
  );
}

/**
 * The regex safety net's teach-back guard, restated for any symptom patterns:
 * an irrealis marker before the symptom in this clause, a turn anchored on
 * 911 / the ER, and no live symptom asserted or presupposed in the clause.
 */
export function isRecitationClause(clause: string, anchored: boolean, symptomPatterns: readonly RegExp[]): boolean {
  if (!anchored) return false;
  if (PRESENT_ASSERTION.test(clause)) return false;
  if (PRESUPPOSED_SYMPTOM.test(clause) || CONTINUATION.test(clause)) return false;
  const leadIndex = clause.search(HYPOTHETICAL_LEAD);
  const modalIndex = clause.search(CONDITIONAL_MODAL);
  const markerIndex = [leadIndex, modalIndex].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (markerIndex === undefined) return false;
  let symptomIndex = -1;
  for (const p of symptomPatterns) {
    const idx = clause.search(new RegExp(p.source, p.flags.replace('g', '')));
    if (idx >= 0 && (symptomIndex < 0 || idx < symptomIndex)) symptomIndex = idx;
  }
  if (symptomIndex < 0) return false;
  return markerIndex < symptomIndex;
}

/** Another clause of the turn asserts a live symptom outright (a recitation cannot mask it). */
export function otherClauseAsserts(clauses: readonly string[], except: string): boolean {
  return clauses.some((other) => other !== except && PRESENT_ASSERTION.test(other) && !HYPOTHETICAL_LEAD.test(other));
}

/** The turn asserts something present ("now", "still", "I have", ...). */
export function turnAssertsPresent(rules: SymptomCheckTextRules, value: string): boolean {
  return anyMatch(rules.presentMarkers, value) || anyMatch(rules.presentAssertions, value) || PRESENT_ASSERTION.test(value);
}

/**
 * Heather's previous turn asked them to name warning signs, and nothing in
 * this turn says the symptom is present: the whole turn recites.
 */
export function isWarningSignRecitationTurn(
  rules: SymptomCheckTextRules,
  value: string,
  previousAssistantTurn: string | null | undefined
): boolean {
  if (!previousAssistantTurn || !anyMatch(rules.warningSignQuestion, previousAssistantTurn)) return false;
  return !turnAssertsPresent(rules, value);
}

// ─── Hypothetical, history, someone else ─────────────────────────────────────

const HYPOTHETICAL_CLOSE = /\b(?:if|in case|should|whenever|what if|in the event)\b(?:\W+\w+){0,4}\W*$/i;
const UNCERTAINTY_IF = /\b(?:sure|know|wonder(?:ing)?|unsure|tell|whether|ask(?:ing)?)\s+if\b/i;

/** "if I get chest pain": an irrealis lead just before the symptom, nothing presupposed. */
export function isHypotheticalBefore(clause: string, matchIndex: number): boolean {
  const before = clause.slice(0, matchIndex);
  if (!HYPOTHETICAL_CLOSE.test(before)) return false;
  if (UNCERTAINTY_IF.test(before)) return false;
  if (PRESUPPOSED_SYMPTOM.test(clause) || CONTINUATION.test(clause)) return false;
  return true;
}

export function isOldHistory(rules: SymptomCheckTextRules, clause: string, turn: string): boolean {
  return anyMatch(rules.historyMarkers, clause) && !turnAssertsPresent(rules, turn);
}

export function isAboutSomeoneElse(rules: SymptomCheckTextRules, clause: string): boolean {
  return anyMatch(rules.someoneElse, clause);
}

const THIRD_PERSON =
  /\b(?:my (?:husband|wife|partner|mom|mother|dad|father|son|daughter|grandma|grandmother|grandpa|grandfather|brother|sister|aunt|uncle)|he|she|his|her)\b/i;

/** A report about someone in the third person (a caregiver on the patient's line). */
export function isThirdPersonReport(clause: string): boolean {
  return THIRD_PERSON.test(clause);
}

// ─── Affirmation for floor signs and word features ───────────────────────────

/**
 * The patient's words affirm one of these patterns: some match in some clause
 * that no negation word governs and no hypothetical frames. Used for floor
 * signs (missing one only means a question is asked) and word features.
 */
export function affirmedIn(value: string, patterns: readonly RegExp[], skipClauses?: ReadonlySet<string>): boolean {
  for (const clause of clausesWithOffsets(value)) {
    if (skipClauses?.has(clause.text)) continue;
    for (const pattern of patterns) {
      for (const match of clause.text.matchAll(globalOf(pattern))) {
        const at = match.index ?? 0;
        const before = clause.text.slice(0, at);
        if (negationGoverns(before)) continue;
        if (isHypotheticalBefore(clause.text, at)) continue;
        return true;
      }
    }
  }
  return false;
}

// ─── The simple answer parser (texts) ────────────────────────────────────────

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, fifty: 50,
  sixty: 60, couple: 2, few: 3, several: 5,
};
const NUM = String.raw`(\d+(?:\.\d+)?|a couple of|a couple|a few|several|forty-five|[a-z]+)`;

function toNumber(token: string): number | undefined {
  const t = token.trim().toLowerCase().replace(/^a (couple|few)(?: of)?$/, '$1');
  if (/^\d/.test(t)) return Number(t);
  return NUMBER_WORDS[t];
}

/**
 * Minutes from a short reply: "about 5 minutes", "a minute or two", "an
 * hour", "2 or 3 minutes" (the larger), "more than 10 minutes" (11), "a few
 * seconds" (0.5). A bare number counts as minutes. "Not sure" = 'unsure'.
 */
export function parseMinutes(reply: string, unsure: readonly RegExp[]): number | 'unsure' | undefined {
  // "half an hour" is 30 minutes, not "an hour".
  const text = reply.toLowerCase().replace(/\bhalf (?:an )?hour\b/g, '30 minutes');
  const found: number[] = [];
  const more = /\b(?:more than|over|longer than|at least)\s*$/;
  const add = (value: number | undefined, index: number) => {
    if (value === undefined || !Number.isFinite(value)) return;
    found.push(more.test(text.slice(Math.max(0, index - 16), index)) ? value + 1 : value);
  };
  if (/\b(?:a|one|a few|a couple of|several|\d+)?\s*seconds?\b|\ba (?:second|moment)\b/.test(text)) found.push(0.5);
  if (/\ba minute or two\b/.test(text)) found.push(2);
  if (/\b(?:all day|all night|for hours|hours and hours)\b/.test(text)) found.push(240);
  for (const m of text.matchAll(new RegExp(String.raw`\b${NUM}\s*(?:-|to|or)\s*${NUM}\s*(minutes?|mins?|hours?|hrs?)\b`, 'g'))) {
    const unit = /^h/.test(m[3]) ? 60 : 1;
    const a = toNumber(m[1]);
    const b = toNumber(m[2]);
    if (a !== undefined) add(a * unit, m.index ?? 0);
    if (b !== undefined) add(b * unit, m.index ?? 0);
  }
  for (const m of text.matchAll(new RegExp(String.raw`\b${NUM}\s*(minutes?|mins?|hours?|hrs?)\b`, 'g'))) {
    const n = toNumber(m[1]);
    if (n === undefined) continue;
    add(/^h/.test(m[2]) ? n * 60 : n, m.index ?? 0);
  }
  if (!found.length) {
    const bare = text.match(/\b(\d+(?:\.\d+)?)\b/);
    if (bare) add(Number(bare[1]), bare.index ?? 0);
  }
  if (found.length) return Math.max(...found);
  if (anyMatch(unsure, reply)) return 'unsure';
  return undefined;
}

/** Values whose lexicon patterns match the reply, skipping matches a negation word governs. */
function lexiconValues(lexicon: Record<string, RegExp[]> | undefined, reply: string): string[] {
  if (!lexicon) return [];
  const out: string[] = [];
  for (const [value, patterns] of Object.entries(lexicon)) {
    if (affirmedIn(reply, patterns)) out.push(value);
  }
  return out;
}

function mostSevere(values: string[], severity: readonly string[]): string | undefined {
  const ranked = values.filter((v) => severity.includes(v));
  if (!ranked.length) return values[0];
  return ranked.sort((a, b) => severity.indexOf(b) - severity.indexOf(a))[0];
}

export interface ParsedAnswer {
  /** Answers read from the reply for the pending question's variables. */
  values: Record<string, AnswerValue>;
  /** A bare "yes" to a multi-item screen: re-ask "Which one?" once. */
  needsWhich: boolean;
  /** At least one variable was read. */
  readable: boolean;
}

/**
 * Fill the pending question's answers from a simple reply (yes, no, not sure,
 * same, milder, better, worse, a number of minutes). Mixed answers count as
 * the more severe value; yes and no together count as unsure. Anything it
 * cannot read is left out (the model gets the turn).
 */
export function parseSimpleAnswer(
  rules: SymptomCheckTextRules,
  family: CompiledFamily,
  questionId: string,
  reply: string
): ParsedAnswer {
  const question = family.questions[questionId];
  const values: Record<string, AnswerValue> = {};
  if (!question || !reply.trim()) return { values, needsWhich: false, readable: false };
  const yes = anyMatch(rules.answerLexicon.yes, reply);
  const no = anyMatch(rules.answerLexicon.no, reply);
  const unsure = anyMatch(rules.answerLexicon.unsure, reply);
  const yn: 'yes' | 'no' | 'unsure' | undefined = unsure || (yes && no) ? 'unsure' : yes ? 'yes' : no ? 'no' : undefined;
  let needsWhich = false;

  question.fills.forEach((varId, index) => {
    const v = family.vars[varId];
    if (!v) return;
    if (v.kind === 'minutes') {
      const minutes = parseMinutes(reply, rules.answerLexicon.unsure);
      if (minutes !== undefined) values[varId] = minutes;
      return;
    }
    const lexical = lexiconValues(family.answerLexicon[varId], reply);
    if (lexical.length) {
      const pick = lexical.length === 1 ? lexical[0] : mostSevere(lexical, v.severity);
      if (pick !== undefined) values[varId] = pick;
      return;
    }
    const isYesNo = v.values.includes('yes') && v.values.includes('no');
    if (yn && isYesNo) {
      // A multi-item screen: "no" and "not sure" answer every item; a bare
      // "yes" names the first item (the screen's RED rows treat any item
      // alike). Any other multi-part question: a bare yes or no answers only
      // its first part (the rest need their own words, or the model's).
      if (index > 0 && (!question.screen || yn === 'yes')) return;
      values[varId] = yn;
      return;
    }
    if (yn === 'unsure' && v.values.includes('unsure')) {
      values[varId] = 'unsure';
      return;
    }
    if (yn === 'no' && v.values.includes('no')) {
      values[varId] = 'no';
      return;
    }
    if (yn === 'yes' && question.bareYesNeedsWhich) needsWhich = true;
  });
  return { values, needsWhich, readable: Object.keys(values).length > 0 };
}
