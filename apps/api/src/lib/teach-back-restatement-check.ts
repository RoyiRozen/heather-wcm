/**
 * ED teach-back guard (P0-5, ED session fix plan 2026-09-28). Pure: no I/O, no
 * clock, no model.
 *
 * `log_teach_back_result` used to trust the model on everything: the outcome,
 * `attempts`, `reTaught` and the `patientWords` quote. On a live call the model
 * logged `correct` with a "quote" that was really what Heather had taught, then
 * praised the patient ("You've got it") for words they never said.
 *
 * The gate is the quote, checked against what the patient actually said on
 * this call since the item was asked (at most the last six patient turns):
 *
 *  - The patient said nothing beyond filler or agreement ("yes", "okay", "I
 *    know", silence) → refuse once per item per call, persist nothing.
 *  - The model says `correct` but the quote is not supported by the patient's
 *    turns (content-token overlap under 0.5) → cap at `partial`.
 *  - The model says `correct` but lists `missingConcepts` itself → `partial`.
 *  - The model says `correct` but the patient's turns do not touch EVERY
 *    `mustCover` item of a return-precaution item → `partial`, naming the
 *    missing items so Heather teaches exactly those (Nadine's James: "i only
 *    said like two and she said 'thats good'"). Lenient per item (one of its
 *    key words, or a plain lay synonym, is enough); across items, all must be
 *    covered for a list of 3 or fewer, all but one for a list of 4 or more.
 *
 * `attempts` / `reTaught` are never trusted on their own; the quote check runs
 * whatever they say.
 */

import { canonicalize, stem } from './ed-knowledge/text-match';
import { listEdDiagnosisModules } from './ed-diagnosis-modules';

/** At most this many recent patient turns are read for one item. */
export const TEACH_BACK_MAX_PATIENT_TURNS = 6;

/** Share of the quote's content words the patient must actually have said. */
export const TEACH_BACK_MIN_QUOTE_OVERLAP = 0.5;

/** Returned once per item per call when the patient has not said anything back. */
export const NO_PATIENT_RESTATEMENT_MESSAGE =
  'You have not heard the patient say it back in their own words. Ask again before you score or praise.';

/** Returned when a `correct` quote is not in the patient's own words. Plan wording. */
export const QUOTE_NOT_HEARD_MESSAGE =
  'Recorded as partial. Their own words did not cover every item. Do not say they got it. Say which parts they said, teach the rest, and ask again.';

/**
 * Returned when the patient still has not said it back after the one refusal.
 * No "ask again" here: the refusal already asked once, and a second loop on
 * the same silence would trap the patient.
 */
export const STILL_NO_RESTATEMENT_MESSAGE =
  'Recorded as partial. You still have not heard the patient say it back in their own words. Do not say they got it. Go over the key points once more in plain words, then move on.';

/** An honest `partial` / `incorrect` logged by the model, first attempt. */
export const HONEST_PARTIAL_MESSAGE =
  'Recorded. Tell them which parts they got, teach the missing ones in plain words, and ask them to say it back once more.';

/** An honest `partial` / `incorrect` once the item has already been asked twice. */
export const HONEST_PARTIAL_FINAL_MESSAGE =
  'Recorded. Go over the missing points once more in plain words, then move on.';

/**
 * Filler and agreement (English and Spanish, accents folded). A turn made only
 * of these, plus function words, is not a restatement. The plan's list: yes,
 * yeah, okay, ok, mm-hm, uh-huh, I know, sure, right, sí, ajá, ya sé, claro,
 * bueno. The rest are the same kind of word.
 */
const FILLER_WORDS = (
  // English agreement / filler
  'yes yeah yea yep yup ya okay ok okey kay sure right alright allright ' +
  'mm mmm mhm mmhm hm hmm um umm uh uhh huh uhhuh ah oh eh er ' +
  'know understand understood got gotcha sound sounds good fine great perfect cool ' +
  'thanks thank correct exactly absolutely definitely totally ' +
  'hi hello hey sorry pardon repeat again hear heard question ' +
  'say said tell told think mean thing things stuff something anything everything lot ' +
  'no not nope nah ' +
  // Spanish agreement / filler (accents folded: si, aja, se)
  'si aja claro bueno vale entiendo entendido acuerdo bien gracias exacto eso pues'
).split(/\s+/);

/** Function words (English and Spanish). Dropped from both sides of the overlap. */
const FUNCTION_WORDS = (
  // English
  'a an the and or but if then than so that this these those there here ' +
  'is are was were be been being am do does did doing done have has had having ' +
  'i im ive id ill me my mine myself you youre your yours we us our he she him her his ' +
  'it its they them their what which who whom whose when where why how ' +
  'can could should would will shall may might must to of in on at by for with about as from ' +
  'into onto up out over just very too also really like well rather ' +
  'go goes going went gonna wanna gotta get gets getting ' +
  's t d ll re ve m don won isn aren wasn weren didn doesn hasn haven hadn couldn wouldn shouldn cant ' +
  // Spanish
  'al algo como con cual cuando de del donde el ella ellas ellos en entonces era eres es esa ese ' +
  'esta estas este esto estoy estan fue ha hay la las le les lo los me mi mis muy mas ni nos ' +
  'para pero por porque que quien se sea sin sobre su sus tambien te tengo tiene tu tus un una ' +
  'unas unos usted ustedes y yo voy va vas vamos puedo puede debo debe'
).split(/\s+/);

const DROPPED_WORDS = new Set([...FILLER_WORDS, ...FUNCTION_WORDS]);

/** Number words → digits, so "two days" and "2 days" meet. */
const NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5',
  seis: '6', siete: '7', ocho: '8', nueve: '9', diez: '10',
};

function foldText(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      // "ER" / "E.R." / "ED" as written by the transcriber (upper case, so the
      // filler "er" is left alone) → the same token as "emergency room".
      .replace(/\bE\.?\s?[RD]\b\.?/g, ' emergencyroom ')
      .toLowerCase()
      // "9-1-1" / "9.1.1" → "911"; spoken forms too.
      .replace(/(\d)[.-](?=\d)/g, '$1')
      .replace(/\bnine[\s-]+one[\s-]+one\b/g, '911')
      .replace(/\bnueve[\s-]+uno[\s-]+uno\b/g, '911')
      .replace(/\bemergency (room|department)\b/g, ' emergencyroom ')
      .replace(/\bsala de (emergencias?|urgencias?)\b/g, ' emergencyroom ')
  );
}

/**
 * Plain lay synonyms used ONLY by the mustCover coverage check (never by the
 * quote check), applied to both the patient's words and the mustCover phrases
 * after folding and before the knowledge-bank synonyms. Each row is a plain
 * synonym, not a clinical judgment; keep the list short and reviewable.
 */
const COVERAGE_PHRASES: Array<[RegExp, string]> = [
  // "back" as in returning is not the body part: "go back", "back to the ER".
  [/\b(go|goes|going|went|head|heading|get|getting|be|turn|turning|come|comes|coming|came)\s+(right\s+)?back\b/g, ' return '],
  [/\bback\s+(to|in|into)\s+(the\s+)?(emergencyroom|hospital|emergency|doctor|clinic|er|ed)\b/g, ' return '],
  // Fever.
  [/\btemps?\b|\btemperatures?\b|\bchills?\b|\bburning up\b/g, ' fever '],
  // Breathing.
  [/\bout of breath\b/g, ' breathless '],
  // Confusion.
  [/\b(can'?t|cannot|unable to|not able to) think (straight|clearly)\b|\bnot thinking (straight|clearly)\b|\bmixed up\b|\bnot making sense\b|\bout of it\b/g, ' confused '],
  // Severe / worse pain ("a lot worse" included).
  [/\b(really|very|so|real|super|extremely|too) bad\b|\bunbearable\b|\bexcruciating\b|\bterrible\b|\bawful\b|\bworst\b|\bintense\b|\bwors(e|en|ens|ened|ening)\b/g, ' severe '],
  // Pain settling in one place.
  [/\blower right\b|\bright lower\b|\bright side\b|\bone (side|place|spot|area|point)\b|\bsettl(e|es|ed|ing)\b|\bfocus(ed|es|ing)? in\b/g, ' localized '],
  // Chest pressure family.
  [/\btight(ness)?\b|\bsqueez(e|es|ing)\b|\bheav(y|iness)\b|\bcrushing\b/g, ' pressure '],
  // Pain spreading.
  [/\bradiat(e|es|ed|ing)\b|\bstreak(s|ed|ing)?\b/g, ' spread '],
  [/\bshoulders?\b/g, ' arm '],
  // Sweating.
  [/\bclammy\b|\bcold sweats?\b/g, ' sweat '],
  // Calling for an ambulance (the 911 item). "emergency room" was already
  // folded to one token, so it does not land here.
  [/\bambulance\b|\bparamedics?\b|\bems\b|\bemergency\b/g, ' 911 '],
  // Spreading redness.
  [/\bredder\b|\bred\b/g, ' redness '],
];

/** Knowledge-bank canonical tokens that mean a mustCover word (after stemming). */
const COVERAGE_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  cantkeepdown: 'vomit', // "can't keep anything down"
  breathingsever: 'breathles', // "can't breathe", "hard to breathe", "gasping"
};

/**
 * Content tokens of one utterance: accents folded, lower-cased, punctuation
 * stripped, the ED knowledge bank's plain synonyms applied ("throwing up" →
 * vomit, "belly" → abdominal), filler and function words dropped, lightly
 * stemmed. Unique, in first-seen order. `coverage` adds the coverage-only lay
 * synonyms above.
 */
export function teachBackContentTokens(text: string, options?: { coverage?: boolean }): string[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  let folded = foldText(text);
  if (options?.coverage) {
    for (const [pattern, replacement] of COVERAGE_PHRASES) folded = folded.replace(pattern, replacement);
  }
  const canonical = canonicalize(folded);
  const raw = canonical.match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw) {
    const word = piece.replace(/'[a-z]+$/, '');
    const numeric = NUMBER_WORDS[word] ?? word;
    if (!/^\d+$/.test(numeric) && numeric.length < 2) continue;
    if (DROPPED_WORDS.has(numeric)) continue;
    const stemmed = /^\d+$/.test(numeric) ? numeric : stem(numeric);
    const token = options?.coverage ? COVERAGE_TOKEN_ALIASES[stemmed] ?? stemmed : stemmed;
    if (!token || DROPPED_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** True when any turn carries a content word beyond filler and agreement. */
export function hasPatientRestatement(patientTurns: readonly string[]): boolean {
  return patientTurns.some((turn) => teachBackContentTokens(turn).length > 0);
}

/**
 * Share of the quote's content tokens that appear in the patient's turns.
 * A quote with no content tokens scores 0: it cannot support `correct`.
 */
export function quoteOverlap(quote: string | null | undefined, patientTurns: readonly string[]): number {
  const quoteTokens = teachBackContentTokens(quote ?? '');
  if (quoteTokens.length === 0) return 0;
  const heard = new Set(patientTurns.flatMap((turn) => teachBackContentTokens(turn)));
  const found = quoteTokens.filter((token) => heard.has(token)).length;
  return found / quoteTokens.length;
}

/**
 * Items whose `mustCover` entries are concrete lists (symptoms, "call 911")
 * that a word match can judge. The other keyed items describe what a good
 * answer contains in the abstract ("correct number of doses per day", "a date
 * within about two weeks"); a natural answer ("twice a day for seven days")
 * shares no words with that, so a word check would mark it partial every time.
 * Those items keep the quote check and the `missingConcepts` cap only.
 */
export const MUST_COVER_CHECKED_ITEM_KEYS: ReadonlySet<string> = new Set([
  'abd_return_precautions',
  'cp_return_precautions',
  'abx_return_precautions',
]);

/**
 * The item's `mustCover` list for the coverage check, looked up by itemKey
 * across the keyed diagnosis modules. Null (check skipped) when the item is
 * not one whose list a word match can judge, cannot be found (document-built
 * `doc_*` items, wound items), or the call is in Spanish: the stemmer is
 * English-oriented and 3 of 4 natural Spanish restatements came out as false
 * partials ("no paro de vomitar" vs "vómito persistente", "confundido" vs
 * "confusión"). Spanish calls keep the quote check and the missingConcepts cap.
 */
export function findTeachBackMustCover(itemKey: string, language?: string | null): string[] | null {
  if (!MUST_COVER_CHECKED_ITEM_KEYS.has(itemKey)) return null;
  if (typeof language === 'string' && language.trim().toLowerCase().startsWith('es')) return null;
  const lang = 'en' as const;
  for (const module of listEdDiagnosisModules()) {
    const item = module.teachBackItems.find((candidate) => candidate.key === itemKey);
    if (item) {
      const list = item.mustCover[lang]?.filter((entry) => typeof entry === 'string' && entry.trim());
      return list && list.length > 0 ? [...list] : null;
    }
  }
  return null;
}

/** Same stem, or one a prefix of the other when the shorter has 4+ letters ("wors" / "worsen"). */
function stemsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 4 && longer.startsWith(shorter);
}

/**
 * Words too generic to prove an item on their own when the item has a more
 * specific word: "call" (call your doctor) and "drive" (someone drives me) do
 * not prove "call 911 rather than drive"; "severe"/"high"/"trouble"/
 * "persistent" are modifiers ("severe pain" does not prove "confusion or
 * severe breathlessness"); "pain" names half the list.
 */
const WEAK_COVERAGE_STEMS: ReadonlySet<string> = new Set([
  'call',
  'driv',
  'sever',
  'high',
  'troubl',
  'persistent',
  'pain',
]);

/**
 * The words that prove one mustCover item: its distinctive words (not shared
 * with another item of the same list), minus bare numbers other than 911,
 * minus weak words when anything stronger is left.
 */
function coverageKeys(itemTokens: readonly string[][], index: number): string[] {
  const others = new Set(itemTokens.flatMap((tokens, j) => (j === index ? [] : tokens)));
  let distinctive = itemTokens[index].filter((token) => !others.has(token));
  if (distinctive.length === 0) distinctive = itemTokens[index];
  const words = distinctive.filter((token) => !/^\d+$/.test(token) || token === '911');
  const base = words.length > 0 ? words : distinctive;
  const strong = base.filter((token) => !WEAK_COVERAGE_STEMS.has(token));
  return strong.length > 0 ? strong : base;
}

/**
 * Which `mustCover` items the patient's own words touched. An item counts as
 * covered when ANY of its key words appears in the turns (lenient per item).
 */
export function mustCoverCoverage(
  mustCover: readonly string[],
  patientTurns: readonly string[]
): { covered: string[]; missing: string[] } {
  const heard = Array.from(
    new Set(patientTurns.flatMap((turn) => teachBackContentTokens(turn, { coverage: true })))
  );
  const itemTokens = mustCover.map((entry) => teachBackContentTokens(entry, { coverage: true }));
  const covered: string[] = [];
  const missing: string[] = [];
  mustCover.forEach((entry, index) => {
    const keys = coverageKeys(itemTokens, index);
    const hit = keys.some((key) => heard.some((token) => stemsMatch(key, token)));
    (hit ? covered : missing).push(entry);
  });
  return { covered, missing };
}

/**
 * How many mustCover items may go unsaid while `correct` still stands: one
 * when the list has four or more items, none for three or fewer. Two of four
 * (Nadine's James) is still partial.
 */
export function mustCoverAllowedMisses(listLength: number): number {
  return listLength >= 4 ? 1 : 0;
}

/**
 * A mustCover item that names 911 or calling for emergency help (911,
 * nine-one-one, ambulance, paramedics, EMS, "emergency") is REQUIRED: it can
 * never be the tolerated miss. Today that is chest pain's "call 911 rather
 * than drive"; the abdominal and infection lists have no such item.
 */
export function isRequiredMustCoverItem(entry: string): boolean {
  return teachBackContentTokens(entry, { coverage: true }).includes('911');
}

/**
 * True when the missing items sink a `correct`: more than the list tolerates,
 * or any required (911) item.
 */
export function mustCoverFallsShort(mustCover: readonly string[], missing: readonly string[]): boolean {
  return missing.length > mustCoverAllowedMisses(mustCover.length) || missing.some(isRequiredMustCoverItem);
}

export type TeachBackOutcome = 'correct' | 'partial' | 'incorrect';

export type TeachBackCapReason =
  | 'quote_not_heard'
  | 'no_restatement_after_refusal'
  | 'must_cover_missing'
  | 'missing_concepts_reported';

export type TeachBackRestatementVerdict =
  /**
   * Persist what the model logged. `noRestatement` = the patient still said
   * nothing after the one refusal (so the item should not be asked again).
   */
  | { verdict: 'accept'; noRestatement?: true }
  /** Persist nothing; return `no_patient_restatement`. */
  | { verdict: 'refuse_no_restatement' }
  /** Persist `partial` instead of `correct`. `missingItems` = what to teach. */
  | {
      verdict: 'cap_partial';
      reason: TeachBackCapReason;
      overlap: number | null;
      missingItems: string[];
    };

export interface TeachBackRestatementInput {
  outcome: TeachBackOutcome;
  patientWords: string | null | undefined;
  /** Patient turns since the item was asked, at most the last six. */
  patientTurns: readonly string[];
  /** `no_patient_restatement` was already returned for this item on this call. */
  restatementAlreadyRefused: boolean;
  /** The item's `mustCover` list in the call's language; null/absent = skip that check. */
  mustCover?: readonly string[] | null;
  /** The model's own `missingConcepts` for this log. */
  missingConcepts?: readonly string[] | null;
}

function cleanMissingConcepts(list: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 6);
}

/**
 * The rules, in order:
 * 1. No content words in the patient's turns → refuse once per item per call;
 *    after that, a `correct` is capped at `partial` (partial/incorrect stand).
 * 2. `correct` whose quote overlaps the patient's turns by less than 0.5 →
 *    `partial`.
 * 3. `correct` on a checked item whose `mustCover` items were not touched by
 *    the patient's turns (all of them for a list of 3 or fewer; all but one
 *    for 4 or more, and never a 911 item) → `partial`, naming the missing ones.
 * 4. `correct` with the model's own `missingConcepts` non-empty → `partial`.
 * 5. Otherwise accept.
 */
export function checkTeachBackRestatement(input: TeachBackRestatementInput): TeachBackRestatementVerdict {
  const turns = input.patientTurns.slice(-TEACH_BACK_MAX_PATIENT_TURNS);

  if (!hasPatientRestatement(turns)) {
    if (!input.restatementAlreadyRefused) return { verdict: 'refuse_no_restatement' };
    return input.outcome === 'correct'
      ? { verdict: 'cap_partial', reason: 'no_restatement_after_refusal', overlap: null, missingItems: [] }
      : { verdict: 'accept', noRestatement: true };
  }

  if (input.outcome !== 'correct') return { verdict: 'accept' };

  const coverageMissing =
    input.mustCover && input.mustCover.length > 0 ? mustCoverCoverage(input.mustCover, turns).missing : [];
  const coverageShort = !!input.mustCover && mustCoverFallsShort(input.mustCover, coverageMissing);

  const overlap = quoteOverlap(input.patientWords, turns);
  if (overlap < TEACH_BACK_MIN_QUOTE_OVERLAP) {
    return { verdict: 'cap_partial', reason: 'quote_not_heard', overlap, missingItems: coverageMissing };
  }

  if (coverageShort) {
    return { verdict: 'cap_partial', reason: 'must_cover_missing', overlap, missingItems: coverageMissing };
  }

  const reported = cleanMissingConcepts(input.missingConcepts);
  if (reported.length > 0) {
    return { verdict: 'cap_partial', reason: 'missing_concepts_reported', overlap, missingItems: reported };
  }

  return { verdict: 'accept' };
}

/**
 * What the tool result tells Heather after a cap. Names the missing items
 * when they are known, so she teaches exactly those and not the whole list.
 */
export function cappedPartialMessage(
  verdict: Extract<TeachBackRestatementVerdict, { verdict: 'cap_partial' }>
): string {
  if (verdict.reason === 'no_restatement_after_refusal') return STILL_NO_RESTATEMENT_MESSAGE;
  if (verdict.missingItems.length === 0) return QUOTE_NOT_HEARD_MESSAGE;
  return `Recorded as partial. Their own words did not cover: ${verdict.missingItems.join('; ')}. Do not say they got it. Say which parts they said, teach those in plain words, and ask again.`;
}

/**
 * What the tool result tells Heather after an honest `partial` / `incorrect`.
 * Once the item has been asked twice (or the patient still said nothing after
 * the one refusal), one more go-over and move on, so nobody is quizzed forever.
 */
export function honestPartialMessage(attempts: number, verdict?: TeachBackRestatementVerdict): string {
  const stillNothing = verdict?.verdict === 'accept' && verdict.noRestatement === true;
  return attempts >= 2 || stillNothing ? HONEST_PARTIAL_FINAL_MESSAGE : HONEST_PARTIAL_MESSAGE;
}

/**
 * What to store as `patientWords` when the server capped the outcome: the
 * patient's own turns, verbatim, not the model's quote. The post-call second
 * reader scores this column as "the patient's exact words", so it must hold
 * what they actually said. Null when they said nothing.
 */
export function patientWordsFromTurns(patientTurns: readonly string[], maxLength = 600): string | null {
  const joined = patientTurns
    .slice(-TEACH_BACK_MAX_PATIENT_TURNS)
    .map((turn) => (typeof turn === 'string' ? turn.trim() : ''))
    .filter(Boolean)
    .join(' / ');
  if (!joined) return null;
  return joined.length > maxLength ? joined.slice(joined.length - maxLength) : joined;
}

// ---------------------------------------------------------------------------
// Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS, on by default). PLAN 6.3.2.
//
// One pass: for ED items the server never asks Heather to ask again. There is
// no mustCover coverage gate and no refusal. What stays is the quote-heard
// check: the words stored as the patient's must be words the patient said
// (overlap 0.5 or more with their own turns since the topic's question). When
// they are not, the row is stored as `unscorable` (or kept `incorrect`) with
// the patient's real words, and the tool result is the same "Recorded ... move
// on" line. Wound care items keep today's checks byte for byte.
// ---------------------------------------------------------------------------

/** Wound care teach-back items (the wound stage text logs these keys); they keep today's checks. */
export const WOUND_TEACH_BACK_ITEM_KEYS: ReadonlySet<string> = new Set(['dressing_change', 'when_to_call']);

export function isWoundTeachBackItemKey(itemKey: string): boolean {
  return WOUND_TEACH_BACK_ITEM_KEYS.has(itemKey.trim());
}

export type TeachBackV3StoredOutcome = 'correct' | 'partial' | 'incorrect' | 'unscorable';

export interface TeachBackV3Verdict {
  /** What is stored. */
  outcome: TeachBackV3StoredOutcome;
  /** What is stored as the patient's words: theirs, never Heather's. */
  patientWords: string | null;
  /** Set when the server changed what the model logged (ids-only log line). */
  reason?: 'no_restatement' | 'quote_not_heard' | 'missing_concepts_reported';
}

/**
 * The v3 rules, in order:
 * 1. The patient's turns carry no content (silence, only "yes") → `unscorable`,
 *    with whatever they did say ("Yeah.").
 * 2. The model logged `unscorable` → stored as is, with the patient's words.
 * 3. The quote overlaps the patient's turns by less than 0.5 → `correct` or
 *    `partial` become `unscorable`; `incorrect` stays; either way the stored
 *    words are the patient's own turns.
 * 4. `correct` with the model's own `missingConcepts` → `partial`.
 * 5. Otherwise what the model logged.
 * Never a refusal, never an ask-again.
 */
export function checkTeachBackRestatementV3(input: {
  outcome: TeachBackV3StoredOutcome;
  patientWords: string | null | undefined;
  patientTurns: readonly string[];
  missingConcepts?: readonly string[] | null;
}): TeachBackV3Verdict {
  const turns = input.patientTurns.slice(-TEACH_BACK_MAX_PATIENT_TURNS);
  const theirWords = patientWordsFromTurns(turns);
  const quote = typeof input.patientWords === 'string' && input.patientWords.trim() ? input.patientWords.trim() : null;

  if (!hasPatientRestatement(turns)) {
    return input.outcome === 'unscorable'
      ? { outcome: 'unscorable', patientWords: theirWords ?? quote }
      : { outcome: 'unscorable', patientWords: theirWords, reason: 'no_restatement' };
  }
  if (input.outcome === 'unscorable') return { outcome: 'unscorable', patientWords: quote ?? theirWords };

  if (quoteOverlap(quote, turns) < TEACH_BACK_MIN_QUOTE_OVERLAP) {
    return {
      outcome: input.outcome === 'incorrect' ? 'incorrect' : 'unscorable',
      patientWords: theirWords,
      reason: 'quote_not_heard',
    };
  }
  if (input.outcome === 'correct' && cleanMissingConcepts(input.missingConcepts).length > 0) {
    return { outcome: 'partial', patientWords: quote, reason: 'missing_concepts_reported' };
  }
  return { outcome: input.outcome, patientWords: quote };
}
