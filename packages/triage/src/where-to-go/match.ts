/**
 * Where to go (WS-B): how a reported symptom is matched against a table entry.
 *
 * Pure and deterministic. A key is one or more words; a symptom matches a key
 * when every word of the key (after the same folding and light stemming) is in
 * the symptom. Keys are written as natural words ("worse", "trouble
 * breathing"); the same `stemWord` runs on both sides, so they line up.
 *
 * Negation is per clause: in "no fever, but the pain moved", "fever" is not
 * affirmed and "pain moved" is. A key that itself contains a negator ("cant
 * keep", "not improving") is matched inside one clause against every word of
 * that clause, so "I can't keep anything down" still matches it.
 *
 * Over-matching only ever makes advice more urgent (the ER column is checked
 * first); under-matching falls back to today's tier. The resolver never makes
 * advice less urgent than today (resolve.ts).
 */

/** Words that negate the rest of their clause (English and Spanish), already folded. */
export const NEGATORS: ReadonlySet<string> = new Set([
  'no',
  'not',
  'never',
  'without',
  'none',
  'nor',
  'neither',
  'dont',
  'doesnt',
  'didnt',
  'isnt',
  'arent',
  'wasnt',
  'werent',
  'havent',
  'hasnt',
  'hadnt',
  'cant',
  'cannot',
  'wont',
  'couldnt',
  'shouldnt',
  'wouldnt',
  'sin',
  'nunca',
  'ni',
  'tampoco',
]);

/** Clause boundaries: punctuation and the joining words a new statement starts with. */
const CLAUSE_SPLIT = /[.;,!?:\n]+|\b(?:but|and|though|although|however|except|pero|aunque|sino)\b/g;

/** Phrase folds applied before tokenizing (lowercase, accents and apostrophes already removed). */
const PHRASE_FOLDS: Array<[RegExp, string]> = [
  // "back" as in returning is not the body part: "go back", "came back", "back to the ER".
  [
    /\b(?:go|goes|going|went|gone|head|heading|headed|get|gets|getting|got|be|turn|turning|turned|come|comes|coming|came|call|calls|calling|called|text|texting|write|bring|brought|check|checking|checked|send|sent)\s+(?:right\s+)?back\b/g,
    ' return ',
  ],
  // Only "back to", "back into", "back home" and "back in the hospital/ER" mean
  // returning (R1-07: "pain in my back at night" is the body part).
  [/\bback\s+(?=to\b|into\b|home\b|in\s+the\s+(?:er|ed|hospital|emergency)\b)/g, ' return '],
  // "Confused about my pills" is a question, not new confusion (a 911 sign).
  [/\bconfus(?:ed|ing)\s+(?=about\b|by\b|with\b|on\b|if\b|whether\b|what\b|when\b|how\b|which\b|why\b|where\b|as\b)/g, ' unsure '],
  [/\bconfusing\b/g, ' unclear '],
  [/\bconfundid[oa]\s+(?=con\b|sobre\b|de\b)/g, ' unsure '],
  // R1 final WTG-04: "can't stop X" means X keeps happening ("I can't stop
  // throwing up blood"), so it must not negate X; "not sure if" and "no idea
  // why" are doubt, not denial ("not sure if it's spreading").
  [/\b(?:cant|cannot|can not|couldnt|could not)\s+stop\b/g, ' keep '],
  [/\b(?:not sure (?:if|whether|why|what)|no idea (?:why|if|whether|what)|dont know (?:if|why|whether))\b/g, ' unsure '],
  // "I can't talk right now" is a busy moment, not a speech sign (a 911 sign).
  [/\b(?:cant|cannot|can not)\s+talk\s+(?=right now\b|now\b|at the moment\b|long\b|much\b|at work\b)/g, ' busy '],
  // "A faint red line" is pale, not fainting (a 911 sign).
  [/\bfaint(?:ly)?\s+(?=(?:red|pink|rash|line|lines|streak|streaks|mark|marks|redness|spot|spots|color|colour|smell|odor|trace|tinge|outline|bruise)\b)/g, ' slight '],
  // "side effects" is not a side (flank) pain.
  [/\bside\s+effects?\b/g, ' sideeffect '],
  [/\bthrew\s+up\b/g, ' throw up '],
  [/\bx\s+rays?\b/g, ' xray '],
  // One word for the belly.
  [/\b(?:abdominal|abdomen|stomach|tummy|tummies)\b/g, ' belly '],
];

/** Lowercase, accents and apostrophes removed, phrase folds applied, everything else a space. */
export function foldText(text: string): string {
  let folded = (text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9.;,!?:\n]+/g, ' ');
  for (const [pattern, replacement] of PHRASE_FOLDS) folded = folded.replace(pattern, replacement);
  return folded;
}

/**
 * Light stemmer, the same on keys and text. Not linguistics: it only has to put
 * "moved/moving/moves/move" and "breathe/breathing" on one form.
 */
export function stemWord(word: string): string {
  let w = word;
  if (NEGATORS.has(w)) return w;
  if (w.length > 6 && w.endsWith('ando')) w = w.slice(0, -4);
  else if (w.length > 6 && w.endsWith('iendo')) w = w.slice(0, -5);
  if (w.length > 5 && w.endsWith('ly')) w = w.slice(0, -2);
  if (w.length > 5 && w.endsWith('ing')) {
    w = w.slice(0, -3);
    // R1 final WTG-05: "getting" and "get", "stopping" and "stop" on one form.
    if (/([bgmnprt])\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.length > 4 && w.endsWith('ied')) w = `${w.slice(0, -3)}y`;
  // "bleed", "need", "feed" are not past tenses: "bleed" and "bleeding" share "bleed".
  else if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) {
    w = w.slice(0, -2);
    if (/([bgmnprt])\1$/.test(w)) w = w.slice(0, -1);
  }
  else if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  if (w.length > 3 && /[aeo]$/.test(w)) w = w.slice(0, -1);
  return w;
}

function tokens(clause: string): string[] {
  return (clause.match(/[a-z0-9]+/g) ?? []).map(stemWord);
}

export interface FoldedClause {
  /** Every stemmed word of the clause. */
  all: ReadonlySet<string>;
  /** The words before the clause's first negator. */
  affirmed: ReadonlySet<string>;
}

export interface FoldedSymptom {
  clauses: FoldedClause[];
  /** Affirmed words across every clause. */
  affirmed: ReadonlySet<string>;
}

export function foldSymptom(text: string): FoldedSymptom {
  const clauses: FoldedClause[] = [];
  const affirmed = new Set<string>();
  for (const raw of foldText(text).split(CLAUSE_SPLIT)) {
    if (!raw || !raw.trim()) continue;
    const words = tokens(raw);
    if (!words.length) continue;
    const negatorAt = words.findIndex((w) => NEGATORS.has(w));
    const clauseAffirmed = new Set(negatorAt === -1 ? words : words.slice(0, negatorAt));
    for (const w of clauseAffirmed) affirmed.add(w);
    clauses.push({ all: new Set(words), affirmed: clauseAffirmed });
  }
  return { clauses, affirmed };
}

const keyCache = new Map<string, { words: string[]; negated: boolean }>();

function keyWords(key: string): { words: string[]; negated: boolean } {
  let cached = keyCache.get(key);
  if (!cached) {
    const words = tokens(foldText(key).replace(/[.;,!?:\n]+/g, ' '));
    cached = { words, negated: words.some((w) => NEGATORS.has(w)) };
    keyCache.set(key, cached);
  }
  return cached;
}

/** Does this one key match the folded symptom? An empty key never matches. */
export function keyMatches(key: string, symptom: FoldedSymptom): boolean {
  const { words, negated } = keyWords(key);
  if (!words.length) return false;
  if (negated) return symptom.clauses.some((c) => words.every((w) => c.all.has(w)));
  return words.every((w) => symptom.affirmed.has(w));
}

/** Does any key match? */
export function anyKeyMatches(keys: readonly string[], symptom: FoldedSymptom): boolean {
  return keys.some((key) => keyMatches(key, symptom));
}

/** Convenience for one-off checks (tests, the loader's overlap check). */
export function keysMatchText(keys: readonly string[], text: string): boolean {
  return anyKeyMatches(keys, foldSymptom(text));
}

// ---------------------------------------------------------------------------
// R1 final WTG-02: do the words name a symptom at all?
// ---------------------------------------------------------------------------

/** Symptom words (stems). Logistics entries (a prescription, a result) step aside when one is affirmed. */
const SYMPTOM_STEMS: ReadonlySet<string> = new Set(
  [
    'pain', 'painful', 'hurt', 'hurting', 'ache', 'aching', 'sore', 'cramp', 'cramping', 'vomit', 'vomiting', 'nausea', 'nauseous',
    'fever', 'feverish', 'chill', 'chills', 'bleed', 'bleeding', 'blood', 'bloody', 'dizzy', 'dizziness', 'lightheaded', 'faint',
    'rash', 'hives', 'itch', 'itchy', 'swell', 'swelling', 'swollen', 'breath', 'breathe', 'breathing', 'cough', 'coughing',
    'diarrhea', 'headache', 'weak', 'weakness', 'numb', 'numbness', 'confused', 'confusion', 'burning', 'redness', 'pus',
    'drowsy', 'sleepy', 'shaking', 'sweating', 'tingling', 'blister', 'peeling', 'palpitation', 'racing', 'pounding', 'constipated',
    'dolor', 'duele', 'vomito', 'vomitando', 'nauseas', 'fiebre', 'sangre', 'sangrado', 'mareo', 'mareado', 'sarpullido', 'ronchas',
    'hinchazon', 'tos', 'diarrea', 'debilidad', 'ardor', 'escalofrios',
  ].map(stemWord)
);

/** True when an affirmed word of the symptom (or "throw up") is a symptom word. Used to let a symptom win over logistics. */
export function namesSymptomWords(symptom: FoldedSymptom): boolean {
  if (symptom.clauses.some((c) => c.affirmed.has(stemWord('throw')) && c.affirmed.has('up'))) return true;
  for (const w of symptom.affirmed) if (SYMPTOM_STEMS.has(w)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The patient's own paper warning lines (no keys: word overlap with the line).
// ---------------------------------------------------------------------------

const PAPER_STOPWORDS: ReadonlySet<string> = new Set(
  [
    'the', 'a', 'an', 'or', 'and', 'of', 'to', 'in', 'on', 'with', 'your', 'you', 'if', 'any', 'that', 'is', 'are',
    'be', 'have', 'has', 'had', 'it', 'its', 'this', 'for', 'at', 'from', 'my', 'me', 'i', 'as', 'by', 'get', 'gets',
    'getting', 'got', 'become', 'becomes', 'very', 'more', 'less', 'than', 'who', 'could', 'can', 'would', 'should',
    'other', 'following', 'symptom', 'symptoms', 'sign', 'signs', 'feel', 'feeling', 'like', 'what', 'if', 'do', 'does',
    'did', 'was', 'were', 'will', 'there', 'their', 'them', 'they', 'we', 'our', 'so', 'just', 'about', 'some', 'up',
    'down', 'out', 'over', 'into', 'return', 'ed', 'er', 'emergency', 'department', 'room', 'come', 'back', 'now',
    'call', '911', 'immediately', 'right', 'away', 'seek', 'care', 'go', 'going', 'anyone', 'may', 'might', 'also',
    'el', 'la', 'los', 'las', 'de', 'del', 'que', 'en', 'con', 'por', 'para', 'un', 'una', 'o', 'y', 'su', 'sus', 'se',
    'es', 'si', 'mi', 'me', 'le', 'lo',
  ].map(stemWord)
);

/** Words too general to carry a paper match alone. */
const PAPER_GENERIC: ReadonlySet<string> = new Set(['pain', 'hurt', 'ache', 'discomfort', 'problem', 'dolor'].map(stemWord));

function paperContentWords(line: string): Set<string> {
  const out = new Set<string>();
  for (const w of tokens(foldText(line).replace(/[.;,!?:\n]+/g, ' '))) {
    if (!PAPER_STOPWORDS.has(w) && !NEGATORS.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return out;
}

/**
 * Does the reported symptom name a line on the patient's own warning list?
 * Two shared content words, at least one of them specific ("constant belly
 * pain" vs "pain that becomes constant"). Affirmed words only.
 */
export function paperLineMatches(line: string, symptom: FoldedSymptom): boolean {
  const content = paperContentWords(line);
  let shared = 0;
  let specific = 0;
  for (const w of content) {
    if (!symptom.affirmed.has(w)) continue;
    shared += 1;
    if (!PAPER_GENERIC.has(w)) specific += 1;
  }
  return shared >= 2 && specific >= 1;
}
