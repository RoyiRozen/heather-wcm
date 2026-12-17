/**
 * Small, deterministic text matching for the ED knowledge bank. No embeddings
 * and no model: a patient question is matched against Brock's phrases by
 * content words, with simple negation ("no fever", "haven't vomited").
 *
 * Recall matters more than precision here — a lexical hit on a red-flag term
 * only ever makes Heather check red flags / assessment questions first, it
 * never pages anyone by itself.
 */

const STOPWORDS = new Set(
  (
    'a an the and or but if then than that this these those is are was were be been being am do does did doing ' +
    'have has had having i me my mine you your yours we our us he she it its they them their what which who whom ' +
    'when where why how can could should would will shall may might must to of in on at by for with about as from ' +
    'into up down out over under again just so very too also any some all no not nor only own same such there here ' +
    'more most other each few both s t don now okay ok yes hi hello well really still get got going go feel feeling ' +
    'like thing things lot bit kind sort been since after before while during new normal ever even ' +
    'especially one per another including include includes something anything everything'
  ).split(/\s+/)
);

/**
 * Lay ↔ clinical canonicalization, applied to BOTH the patient's words and
 * Brock's phrases before tokenizing (and before negation, so "can't keep
 * anything down" and "not improving" survive as single concepts). Each rule is
 * a plain synonym, not a clinical judgment; keep the list short and reviewable.
 */
/**
 * "Can't keep X down" in its everyday forms (Nov 9, 2026: Jessica's text "has
 * kept fluids and medicine down" came back RED, "I can't keep fluids down" came
 * back UNCLEAR). Also used on Brock's phrases before they are split at "or", so
 * "Inability to keep medications or fluids down" stays one idea.
 */
const KEEP_DOWN_FAILS_SOURCE =
  "\\b(?:can't|cannot|can not|unable to|not able to|inability to|couldn't|could not|wasn't able to|weren't able to|(?:haven't|hasn't|have not|has not) been able to|haven't|hasn't|have not|has not|didn't|did not|don't|doesn't|not|(?:have|has|having|had) (?:a hard time|trouble|difficulty)|hard to|struggl(?:e|es|ed|ing) to|prevents? (?:you|me|him|her|them) from)\\s+(?:keep|keeping|kept|hold|holding|held)\\s+[a-z ,]{0,30}?\\bdown\\b" +
  "|\\b(?:nothing|it|they|that|food|fluids?|liquids?|water|medicines?|pills?|anything)\\s+(?:won't|wont|doesn't|don't|didn't|isn't|aren't|will not|does not|did not|can't)\\s+stay(?:s|ed|ing)?\\s+down\\b" +
  '|\\bnothing\\s+(?:stays|stayed|will stay|is staying)\\s+down\\b';
const KEEP_DOWN_FAILS = new RegExp(KEEP_DOWN_FAILS_SOURCE, 'g');
/** Brock's phrases keep their case; the same pattern, case-insensitive. */
const KEEP_DOWN_FAILS_ANY_CASE = new RegExp(KEEP_DOWN_FAILS_SOURCE, 'gi');

/** Does a phrase say someone can't keep something down? */
export function saysCantKeepDown(text: string): boolean {
  return new RegExp(KEEP_DOWN_FAILS_SOURCE, 'i').test(text.replace(/[’']/g, "'"));
}

/**
 * The good news ("kept fluids and medicine down", "able to keep it down", "it
 * stays down"). Becomes a word that matches nothing, so "fluids" in it never
 * reads as a warning sign. Only object words may sit between "keep" and "down",
 * so "I keep throwing up and can't lie down" is never read as good news.
 */
const KEEP_DOWN_OK =
  /\b(?:keep|keeps|keeping|kept|hold|holds|holding|held)\s+(?:(?:my|the|all|any|some|of|it|them|their|his|her|your|and|or|both|most|food|fluids?|liquids?|water|drinks?|medicines?|medications?|meds|pills?|antibiotics?|tablets?|everything|anything|soup|broth|crackers|toast)[\s,]+){0,6}down\b|\b(?:stay|stays|stayed|staying)\s+down\b/g;

const CANON: Array<[RegExp, string]> = [
  [KEEP_DOWN_FAILS, ' cantkeepdown '],
  [KEEP_DOWN_OK, ' keptdown '],
  [/\b(not|no longer|isn't|aren't|hasn't|haven't|not been|no)\s+(improving|improved|improvement|getting better|better)\b/g, ' noimprove '],
  [/\b(can't|cannot|unable to|inability to|not able to)\s+(finish|complete|speak in|talk in)\s+(a\s+)?(full\s+)?sentences?\b/g, ' cantfinishsentence '],
  [/\b(inability to (complete|finish|speak in) (a |full )?sentences?)\b/g, ' cantfinishsentence '],
  [/\b(can't|cannot|unable to|struggling to|hard to)\s+(breathe|catch (my|your|their) breath)\b|\bgasping\b|\bsevere difficulty breathing\b/g, ' breathingsevere '],
  [/\b(passed|pass|passing|blacked|black) out\b|\bfainted\b|\bfainting\b|\bfaint\b/g, ' faint '],
  [/\bthrew up\b|\bthrow(ing|s)? up\b|\bpuk(e|ed|ing)\b|\bvomit(ed|ing|s)?\b|\bhematemesis\b/g, ' vomit '],
  [/\b(came|come|comes|coming) back\b|\breturn(ed|s|ing)?\b|\brecurr(ed|ing|ent|s)?\b/g, ' return '],
  [/\bheart (is |was |keeps )?(racing|pounding|beating (really )?fast)\b|\b(racing|pounding|fast|rapid) (heart ?beat|heart rate|heart|pulse)\b|\bpalpitations?\b|\btachycardia\b/g, ' rapidheart '],
  [/\b(shortness|short) of breath\b|\bbreathless(ness)?\b|\bwinded\b|\bdyspnea\b/g, ' breathless '],
  [/\bconfus(ed|ion)\b|\bdisorient(ed|ation)\b|\baltered mental status\b/g, ' confused '],
  [/\b(belly|stomach|tummy)\b/g, ' abdominal '],
  [/\bbluish\b|\bcyanosis\b/g, ' blue '],
  [/\bblackened\b|\bturned black\b|\bgone black\b/g, ' black '],
  [/\b(way |much |a lot |far )?worse than (it|the skin|the area|the redness) looks\b|\bout of proportion\b/g, ' outofproportion '],
  [/\bpee(ing|s)?\b|\burinat(e|ing|ion)\b|\burine\b/g, ' urine '],
  [/\bphlegm\b|\bsputum\b/g, ' mucus '],
  [/\bfeverish\b|\bhigh temp(erature)?\b|\bfevers\b/g, ' fever '],
  [/\bcoughing up blood\b|\bcough(ed)? up blood\b|\bhemoptysis\b/g, ' coughblood '],
  [/\bblood in (my |the )?stool\b|\bbloody stools?\b|\bhematochezia\b|\bmelena\b|\b(black|tarry)( and tarry)? stools?\b|\bstools? (are|is|look|looks) (black|tarry)\b/g, ' stoolblood '],
];

export function canonicalize(text: string): string {
  let t = ` ${text.toLowerCase().replace(/[’']/g, "'")} `;
  for (const [re, rep] of CANON) t = t.replace(re, rep);
  return t;
}

/** Very light stemming so "coughing"/"coughs"/"cough" meet. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(ch|sh|x|ss)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 4 && /([bcdfgklmnprstvz])\1$/.test(w)) w = w.slice(0, -1); // "bleed"/"swell"
  if (w.length > 3 && w.endsWith('e') && !w.endsWith('ee')) w = w.slice(0, -1); // "come"/"coming" → "com"
  return w;
}

export function contentTokens(text: string): string[] {
  return (canonicalize(text).match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? [])
    .map((t) => t.replace(/'[a-z]+$/, ''))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

const NEGATORS = /\b(no|not|never|without|denies|deny|haven't|hasn't|hadn't|don't|doesn't|didn't|isn't|aren't|wasn't|none|nothing|zero)\b/;

/**
 * Sentences of `text` with the words after a negator (within 4 tokens) removed,
 * so "no fever and no chills" contributes neither word.
 */
export function affirmedTokensBySentence(text: string): string[][] {
  return canonicalize(text)
    .split(/[.!?;\n]+|\bbut\b/)
    .map((sentence) => {
      const words = sentence.match(/[a-z0-9']+/g) ?? [];
      const kept: string[] = [];
      let negatedFor = 0;
      for (const w of words) {
        if (NEGATORS.test(w)) {
          negatedFor = 4;
          continue;
        }
        if (negatedFor > 0) {
          negatedFor--;
          continue;
        }
        kept.push(w);
      }
      return contentTokens(kept.join(' '));
    })
    .filter((s) => s.length > 0);
}

/**
 * Break a source phrase into matchable fragments: "Chest pressure, tightness,
 * squeezing, or burning that returns after discharge" → ["chest pressure",
 * "tightness", "squeezing", "burning that returns after discharge"].
 * Parentheticals become their own fragment ("(melena)" → "melena").
 */
export function phraseFragments(phrase: string): string[] {
  const parens = [...phrase.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]).map(keepDownWhole);
  const base = keepDownWhole(phrase.replace(/\([^)]*\)/g, ' '));
  return [...base.split(/,\s*|\s+or\s+|\s*\/\s*/), ...parens]
    .map((f) => f.replace(/^(and|or)\s+/i, '').trim())
    .filter((f) => contentTokens(f).length > 0);
}

/** "Inability to keep food or liquids down" -> one fragment, never "food" and "liquids down". */
function keepDownWhole(phrase: string): string {
  return phrase.replace(/[’']/g, "'").replace(KEEP_DOWN_FAILS_ANY_CASE, ' cantkeepdown ');
}

/** Tokens that are too generic to carry a match on their own. */
const WEAK = new Set([
  'pain', 'symptom', 'sign', 'area', 'day', 'hour', 'worse', 'worsen', 'better', 'severe', 'sudden', 'recent', 'high',
  'low', 'rapid', 'persistent', 'increas', 'increase', 'skin', 'lip', 'leg', 'arm', 'eye', 'face', 'body', 'heart',
  'breath', 'breathing', 'wound', 'side', 'back', 'site', 'look', 'feel', 'take', 'dark', 'red', 'yellow',
]);

/** Improvement language — a sentence saying things are getting better. */
const IMPROVING = new Set(
  ['improve', 'improving', 'less', 'lessen', 'decrease', 'shrink', 'fade', 'ease', 'resolve', 'gone', 'settle', 'coming down', 'lighter'].map(stem)
);
const WORSENING = new Set(['worse', 'worsen', 'spread', 'bigger', 'return', 'noimprove', 'increase'].map(stem));

/** Does this affirmed sentence describe improvement and nothing worsening? */
export function isImprovingSentence(sentence: string[]): boolean {
  return sentence.some((t) => IMPROVING.has(t)) && !sentence.some((t) => WORSENING.has(t));
}

export interface FragmentMatch {
  fragment: string;
  /** 0–1: share of the fragment's content words found in one affirmed sentence. */
  coverage: number;
  /** Content words matched. */
  matched: string[];
}

/**
 * Does one affirmed sentence of `text` contain the fragment? A fragment of one
 * strong word matches on that word; longer fragments need at least two content
 * words (or all of them when the fragment has two) in the same sentence.
 */
export function matchFragment(sentences: string[][], fragment: string, presentingTokens?: ReadonlySet<string>): FragmentMatch | null {
  const tokens = [...new Set(contentTokens(fragment))];
  if (!tokens.length) return null;
  const strong = tokens.filter((t) => !WEAK.has(t));
  let best: FragmentMatch | null = null;
  for (const sentence of sentences) {
    const set = new Set(sentence);
    const hit = tokens.filter((t) => set.has(t));
    // The patient's own complaint words ("chest", "pain") never carry a match alone.
    const strongHit = hit.filter((t) => !WEAK.has(t) && !presentingTokens?.has(t));
    const needed = tokens.length === 1 ? 1 : Math.min(tokens.length, 2);
    if (hit.length < needed || strongHit.length === 0) continue;
    if (tokens.length === 1 && strong.length === 0) continue;
    const coverage = hit.length / tokens.length;
    if (!best || coverage > best.coverage) best = { fragment, coverage, matched: hit };
  }
  return best;
}

/**
 * Match a whole source phrase against affirmed sentences.
 *
 * Brock's phrases are often "HEAD that … with A, B, or C" ("sharp pain that
 * worsens with deep breathing, coughing, or lying flat"). The later list items
 * qualify the head, so when the head fragment is long (3+ content words) a later
 * fragment only counts in a sentence that also contains the head's first strong
 * word — "coughing" alone is not "pleuritic pain". Short heads ("Confusion,
 * disorientation, slurred speech") are flat symptom lists and every item stands
 * on its own.
 */
export function matchPhraseInSentences(
  sentences: string[][],
  phrase: string,
  /**
   * The patient's own presenting complaint (e.g. "chest pain" for a chest-pain
   * patient). A fragment made ONLY of these words cannot match on its own —
   * "Chest pain or pressure lasting more than 5 minutes" must not fire on "my
   * chest pain is better"; the qualifier (rest, >5 min, radiation) has to be there.
   */
  presentingTokens?: ReadonlySet<string>
): FragmentMatch | null {
  const fragments = phraseFragments(phrase).filter(
    (f) => !presentingTokens || !contentTokens(f).every((t) => presentingTokens.has(t))
  );
  if (!fragments.length) return null;
  const headTokens = contentTokens(fragments[0]);
  const anchor = headTokens.length >= 3 ? (headTokens.find((t) => !WEAK.has(t)) ?? headTokens[0]) : undefined;
  let best: FragmentMatch | null = null;
  fragments.forEach((f, i) => {
    const pool = i > 0 && anchor ? sentences.filter((s) => s.includes(anchor)) : sentences;
    const m = matchFragment(pool, f, presentingTokens);
    if (m && (!best || m.coverage > best.coverage || (m.coverage === best.coverage && m.matched.length > best.matched.length))) {
      best = m;
    }
  });
  return best;
}

export function matchPhrase(text: string, phrase: string): FragmentMatch | null {
  return matchPhraseInSentences(affirmedTokensBySentence(text), phrase);
}

/** Share of the question's content words that appear in `candidate`. */
export function overlapScore(question: string, candidate: string): { score: number; matched: string[] } {
  const q = [...new Set(contentTokens(question))];
  if (!q.length) return { score: 0, matched: [] };
  const c = new Set(contentTokens(candidate));
  const matched = q.filter((t) => c.has(t));
  return { score: matched.length / q.length, matched };
}
