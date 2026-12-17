/**
 * Patient summary text helpers shared by verify, render and readability:
 * word tokens, a light stemmer, the glossary normalizer, digit runs, GSM-7
 * cleanup. Pure.
 */
import { JARGON } from './glossary';

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does doing for from had has have having he her hers him his how i if in ' +
    'into is it its just let me more most my no nor not of off on once only or other our ours out over own same she should so ' +
    'some such than that the their theirs them then there these they this those through to too under until up very was we were ' +
    'what when where which while who whom why will with would you your yours yourself yes okay ok um uh oh well also really ' +
    'today talked talk about said say says tell told heather call called calling things thing going get got make sure please ' +
    'like know think want need right now still little bit lot day days time'
  ).split(/\s+/)
);

/** Lowercase words (letters, digits, apostrophes inside), punctuation dropped. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? []).map((w) => w.replace(/'s$/, ''));
}

/** A light suffix stemmer: enough to match "breathing"/"breathe", "pills"/"pill". */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 3) return w;
  for (const suffix of ['ingly', 'edly', 'ing', 'ies', 'ied', 'ed', 'es', 'ly', 's', 'e']) {
    if (w.length - suffix.length >= 3 && w.endsWith(suffix)) {
      w = w.slice(0, -suffix.length);
      if (suffix === 'ies' || suffix === 'ied') w += 'y';
      break;
    }
  }
  return w;
}

const JARGON_ENTRIES = Object.entries(JARGON).sort((a, b) => b[0].length - a[0].length);

/** Replace jargon with its plain word (both sides of the grounding check). */
export function plainify(text: string): string {
  let out = ` ${text.toLowerCase()} `;
  for (const [jargon, plain] of JARGON_ENTRIES) {
    const re = new RegExp(`(?<![a-z])${escapeRegExp(jargon)}(?![a-z])`, 'g');
    out = out.replace(re, plain);
  }
  return out.trim();
}

/** The stemmed content words of a text (stopwords and 1-letter words out). */
export function contentStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of words(plainify(text))) {
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w)) continue;
    out.add(stem(w));
  }
  return out;
}

/** Runs of digits ("100.4" → "100.4", "2:30" → "2:30"), as written. */
export function digitRuns(text: string): string[] {
  return text.match(/\d+(?:[.:,]\d+)*/g) ?? [];
}

/** Digits only, for comparing phone numbers. */
export function phoneDigits(text: string): string {
  return text.replace(/\D/g, '');
}

/** Phone-shaped runs: 7+ digits with optional separators. */
export function phoneShapedRuns(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b|\b\d{3}[\s.-]\d{4}\b/g;
  for (const m of text.match(re) ?? []) {
    if (phoneDigits(m).length >= 7) out.push(m);
  }
  return out;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Does `text` contain `phrase` as whole words (case-insensitive)? */
export function containsPhrase(text: string, phrase: string): boolean {
  const p = phrase.trim();
  if (!p) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(p.toLowerCase())}(?![a-z0-9])`).test(text.toLowerCase());
}

const NEGATION_RE = /\b(not|no|never|don't|dont|doesn't|doesnt|didn't|didnt|isn't|isnt|aren't|arent|won't|wont|can't|cant|cannot|without|none|nothing|haven't|havent|hasn't|hasnt)\b/i;

/** "not as bad", "not so bad", "not too bad", "no worse": degree, not negation. */
const DEGREE_RE =
  /\b(?:not|isn't|isnt|wasn't|wasnt|aren't|arent|doesn't|doesnt)\s+(?:as|so|too|that|quite|very|nearly)\b|\bno\s+(?:worse|better|more than|less than)\b/gi;

export function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text.replace(DEGREE_RE, ' '));
}

/** Split into sentences on . ! ? and line breaks. */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ─── GSM-7 ──────────────────────────────────────────────────────────────────

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENDED = '^{}\\[~]|€';
const GSM7 = new Set([...GSM7_BASIC, ...GSM7_EXTENDED]);

/**
 * Replace the characters that would switch a text to UCS-2 (about 70
 * characters a segment instead of 153): curly quotes, dashes, bullets,
 * ellipses, odd spaces. Em and en dashes between words become a comma.
 */
export function toGsm7(text: string): string {
  return text
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/\s*[—―]\s*/g, ', ')
    .replace(/(\d)\s*–\s*(\d)/g, '$1-$2')
    .replace(/\s*–\s*/g, ', ')
    .replace(/[•‣◦⁃∙·]/g, '-')
    .replace(/…/g, '...')
    .replace(/[  -​  　]/g, ' ')
    .replace(/[ \t]+\n/g, '\n');
}

/** Characters that are still outside GSM-7 after cleanup (counted, never logged). */
export function nonGsm7Count(text: string): number {
  let n = 0;
  for (const ch of text) if (!GSM7.has(ch)) n += 1;
  return n;
}
