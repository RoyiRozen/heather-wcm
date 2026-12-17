/**
 * Papers-first call plan (WS-D): the word lists and small text helpers the
 * condition detector and the validator share. Pure: no I/O, no clock, no env.
 *
 * Folding and whole-word matching reuse the enrollment scan's `foldText` and
 * `hasPhrase` (packages/triage/src/enrollment-scan/text-match.ts), so a word
 * list here never matches inside another word ("uti" never matches "routine").
 * The page checks themselves (is this quote, dose or number on the pages?) live
 * in the discharge-photos and enrollment-scan helpers; validate.ts calls those.
 */
import { foldText, hasPhrase } from '../enrollment-scan/text-match';
import type { WhereToGoConditionId } from '../where-to-go/types';
import type { CallPlanCondition } from './types';

export { foldText, hasPhrase };

/** The three study families (D17) plus everything else. */
export type CallPlanConditionFamily = 'abdominal' | 'chest' | 'infection' | 'other';

/** The keyed-module key that matches a family (the fallback where-to-go rows). */
export type CallPlanKeyedFamilyKey = 'abdominal_pain_normal_workup' | 'chest_pain_normal_workup' | 'infection_antibiotics';

const FAMILY_OF_ROW: Record<WhereToGoConditionId, CallPlanConditionFamily> = {
  abdominal_pain: 'abdominal',
  abdominal_pain_normal_workup: 'abdominal',
  low_risk_chest_pain: 'chest',
  chest_pain_normal_workup: 'chest',
  uti: 'infection',
  pyelonephritis: 'infection',
  cellulitis: 'infection',
  pneumonia: 'infection',
  infection_antibiotics: 'infection',
};

/**
 * R1 WSD-P1-3: the condition's label is printed on the papers: the papers named
 * it (a diagnosis or chief complaint line), or the RA's pick is the same family
 * the papers name (the label is then the papers' words, with their quote). An RA
 * pick of another family is never "what the papers say".
 */
export function conditionNamedOnPapers(condition: Pick<CallPlanCondition, 'source' | 'quote'>): boolean {
  if (condition.source === 'visit_diagnosis' || condition.source === 'chief_complaint') return true;
  return condition.source === 'ra_confirmed' && typeof condition.quote === 'string' && condition.quote.trim().length > 0;
}

/** The family of a where-to-go row (null = a generic, paper-only plan). */
export function conditionFamilyOf(rowId: WhereToGoConditionId | null | undefined): CallPlanConditionFamily {
  return rowId ? FAMILY_OF_ROW[rowId] : 'other';
}

/** The keyed module for a family, or null for `other`. */
export function keyedKeyForFamily(family: CallPlanConditionFamily): CallPlanKeyedFamilyKey | null {
  if (family === 'abdominal') return 'abdominal_pain_normal_workup';
  if (family === 'chest') return 'chest_pain_normal_workup';
  if (family === 'infection') return 'infection_antibiotics';
  return null;
}

/**
 * Oral and IV antibiotics an ED commonly starts (generics and brands, folded).
 * Used for the "an antibiotic was started" signal and the rule that antibiotic
 * words never reach a plan whose papers start no antibiotic.
 */
export const ANTIBIOTIC_NAMES: readonly string[] = [
  'antibiotic', 'antibiotics',
  'amoxicillin', 'amoxicillin clavulanate', 'augmentin', 'penicillin', 'dicloxacillin', 'ampicillin',
  'cephalexin', 'keflex', 'cefadroxil', 'cefuroxime', 'cefdinir', 'cefpodoxime', 'ceftriaxone', 'rocephin', 'cefazolin',
  'azithromycin', 'zithromax', 'z pack', 'z pak', 'clarithromycin',
  'doxycycline', 'minocycline',
  'ciprofloxacin', 'cipro', 'levofloxacin', 'levaquin', 'moxifloxacin',
  'nitrofurantoin', 'macrobid', 'macrodantin', 'fosfomycin', 'monurol',
  'trimethoprim', 'sulfamethoxazole', 'bactrim', 'septra', 'tmp smx',
  'clindamycin', 'metronidazole', 'flagyl', 'linezolid', 'zyvox', 'vancomycin',
  // Spanish
  'antibiotico', 'antibioticos', 'amoxicilina', 'cefalexina', 'nitrofurantoina',
];

/** True when the text names an antibiotic (or the word itself). */
export function namesAntibiotic(text: string): boolean {
  const folded = foldText(text ?? '');
  return ANTIBIOTIC_NAMES.some((name) => hasPhrase(folded, name));
}

/**
 * Diagnosis words by family. A plan may say one of these only when it is printed
 * on the pages, or (knowledge-bank text only) when it belongs to the plan's own
 * family. Warning-sign descriptions ("signs of sepsis") are not diagnoses and are
 * deliberately left out.
 */
export const DIAGNOSIS_TERMS: Record<CallPlanConditionFamily, readonly string[]> = {
  infection: [
    'infection', 'infections', 'bacterial infection', 'urinary tract infection', 'uti', 'bladder infection', 'cystitis',
    'kidney infection', 'pyelonephritis', 'cellulitis', 'skin infection', 'pneumonia', 'lung infection', 'abscess',
    'infeccion', 'neumonia', 'celulitis',
  ],
  abdominal: [
    'appendicitis', 'gallstones', 'cholecystitis', 'bowel obstruction', 'diverticulitis', 'pancreatitis', 'kidney stone',
    'kidney stones', 'gastritis', 'ulcer', 'apendicitis',
  ],
  chest: [
    'heart attack', 'angina', 'acute coronary syndrome', 'pulmonary embolism', 'blood clot', 'aortic dissection',
    'costochondritis', 'acid reflux', 'gerd', 'panic attack', 'infarto',
  ],
  other: [
    'headache', 'migraine', 'fibroids', 'uterine fibroids', 'stroke', 'concussion', 'influenza', 'flu', 'covid', 'asthma',
    'copd', 'bronchitis', 'sinusitis', 'sinus infection', 'strep throat', 'ear infection', 'otitis', 'conjunctivitis',
    'pink eye', 'shingles', 'gout', 'vertigo', 'gastroenteritis', 'stomach flu', 'food poisoning', 'colitis',
    'hepatitis', 'dehydration', 'laceration', 'fracture', 'sprain', 'cancer', 'tumor', 'diabetes', 'heart failure',
    'atrial fibrillation', 'arrhythmia', 'pericarditis', 'pleurisy', 'deep vein thrombosis', 'dvt', 'anemia',
    'allergic reaction', 'virus', 'viral infection', 'ovarian cyst', 'ectopic pregnancy', 'pregnancy', 'miscarriage',
    'migrana', 'dolor de cabeza', 'bronquitis', 'sinusitis',
  ],
};

/** Every diagnosis term with its family, longest first (so "kidney infection" wins over "infection"). */
export const DIAGNOSIS_TERM_FAMILY: ReadonlyArray<{ term: string; family: CallPlanConditionFamily }> = (
  Object.entries(DIAGNOSIS_TERMS) as Array<[CallPlanConditionFamily, readonly string[]]>
)
  .flatMap(([family, terms]) => terms.map((term) => ({ term, family })))
  .sort((a, b) => b.term.length - a.term.length);

/** Words on a medicine's own line that make it a home (CONTINUE) or STOP medicine. */
export const HOME_MEDICINE_LINE_CUES: readonly string[] = [
  'home medication', 'home medications', 'home medicine', 'home medicines', 'continue taking', 'keep taking',
  'your usual', 'usual medications', 'resume taking', 'stop taking', 'discontinue', 'siga tomando', 'deje de tomar',
];

/** Words in the heading above a medicine that make it a home (CONTINUE) or STOP medicine. */
export const HOME_MEDICINE_HEADING_CUES: readonly string[] = [
  ...HOME_MEDICINE_LINE_CUES,
  'continue', 'current medication', 'current medications', 'medications you were taking', 'medicines you were taking',
  'stop', 'hold', 'resume', 'continuar', 'medicamentos de casa', 'suspender',
];

/**
 * Words `drugNameOf` can return from a medicine line that are not a medicine
 * ("Over-the-counter antacid", "Urinary pain reliever"). Kept out of the medicine
 * vocabulary so plain text that uses them is not mistaken for a medicine name.
 */
export const NOT_DRUG_WORDS: ReadonlySet<string> = new Set([
  'over', 'counter', 'other', 'urinary', 'reliever', 'relief', 'antacid', 'antacids', 'cough', 'cold', 'fever', 'comfort',
  'prescribed', 'prescription', 'antibiotic', 'antibiotics', 'medicine', 'such', 'your', 'these', 'those', 'label',
  'package', 'directed', 'symptoms', 'burning', 'stomach', 'heartburn', 'allergy', 'known', 'having',
]);

/** Words that say a medicine is taken only when needed (D7, F9). */
export const AS_NEEDED_CUES: readonly string[] = [
  'as needed', 'if needed', 'when needed', 'prn', 'as directed on the package', 'as directed on the label',
  'over the counter', 'for pain', 'for fever', 'may take', 'you may use', 'can be used', 'segun sea necesario',
];

/** Plain phrases a plan never says (WS-B rule: one place to go, never a same-day recheck). */
export const BANNED_PHRASES: readonly string[] = [
  'same day recheck', 'same-day recheck', 're checked the same day', 'rechecked the same day', 'be seen today',
  'you re discharged', 'you are discharged',
];

/** Month and weekday words: a date or an appointment day. */
export const DATE_WORDS: readonly string[] = [
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'tomorrow',
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre',
  'diciembre', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo', 'manana',
];

/** Words that name the primary care doctor (a follow-up line or an appointment's "with"). */
export const PCP_WORDS: readonly string[] = [
  'primary care',
  'pcp',
  'regular doctor',
  'family doctor',
  'medico de cabecera',
  'medico de atencion primaria',
];

/** True when the folded text holds any of the phrases. */
export function hasAnyPhrase(text: string, phrases: readonly string[]): boolean {
  const folded = foldText(text ?? '');
  return phrases.some((p) => hasPhrase(folded, p));
}

// ----------------------------------------------------------------------------
// Word share: is a plainly worded item derived from its source text?
// ----------------------------------------------------------------------------

const SHARE_STOP_WORDS = new Set<string>([
  'the', 'and', 'for', 'with', 'you', 'your', 'are', 'was', 'were', 'this', 'that', 'these', 'those', 'from', 'have',
  'has', 'had', 'will', 'can', 'may', 'any', 'all', 'our', 'they', 'them', 'their', 'then', 'than', 'when', 'what',
  'who', 'how', 'too', 'very', 'into', 'out', 'off', 'per', 'each', 'also', 'about', 'should', 'would', 'could',
  'please', 'more', 'less', 'there', 'here', 'which', 'some', 'such', 'only', 'just', 'get', 'gets', 'got', 'its',
  'like', 'even', 'until', 'if', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'it', 'is', 'be', 'a', 'an', 'do',
  'does', 'did', 'that', 'go', 'back',
  'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'al', 'y', 'o', 'en', 'con', 'por', 'para', 'que', 'se', 'su',
  'sus', 'es', 'son', 'lo', 'le', 'si', 'como', 'pero', 'usted',
]);

/** Plural and simple verb endings folded off, so "signs" matches "sign". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Content words of a text: folded, stop words out, stems, 3+ letters. */
export function contentWords(text: string): string[] {
  const out: string[] = [];
  for (const token of foldText(text ?? '').split(' ')) {
    if (!token || SHARE_STOP_WORDS.has(token)) continue;
    if (/^\d+$/.test(token)) continue;
    // A number word is a number (numbersIn checks it), not a word to share.
    if (Object.prototype.hasOwnProperty.call(NUMBER_WORDS, token)) continue;
    if (token.length < 3) continue;
    const s = stem(token);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * Number words read as digits (R1 WSD-P0-2: "for three days" is a number like
 * "for 3 days"). "once" and "twice" are left to `timesPerDay`; the Spanish
 * "un"/"una"/"uno" are articles as often as numbers and are left out.
 */
const NUMBER_WORDS: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
  dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, doce: 12,
  catorce: 14, quince: 15, veinte: 20, treinta: 30,
};

/** Every number in the text (1,000 reads as 1000; 100.4 stays one number; "three" reads as 3). */
export function numbersIn(text: string): string[] {
  const raw = (text ?? '').match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? [];
  const digits = raw.map((n) => String(Number(n.replace(/,/g, ''))));
  const words = foldText(text ?? '')
    .split(' ')
    .filter((t) => Object.prototype.hasOwnProperty.call(NUMBER_WORDS, t))
    .map((t) => String(NUMBER_WORDS[t]));
  return [...digits, ...words];
}

const NEGATIONS = new Set(['not', 'no', 'never', 'without', 'none', 'nothing', 'cannot', 'unable', 'nunca', 'sin']);

/** True when the text carries a negation ("not", "no", "won't", "cannot", Spanish "no"). */
export function hasNegation(text: string): boolean {
  const tokens = foldText(text ?? '').split(' ');
  return tokens.some((t, i) => NEGATIONS.has(t) || (t === 't' && i > 0 && tokens[i - 1].endsWith('n')));
}

/** The share of `words` found in `source` words (0 when `words` is empty). */
export function wordShare(words: readonly string[], source: readonly string[]): number {
  if (words.length === 0) return 0;
  const set = new Set(source);
  return words.filter((w) => set.has(w)).length / words.length;
}

/**
 * True when `text` is a plain rewording of `source`: every number in it is in the
 * source, at least half its content words are in the source, and both agree on
 * negation ("did not show" never becomes "showed").
 */
export function derivedFrom(text: string, source: string, minShare = 0.5): boolean {
  if (typeof text !== 'string' || typeof source !== 'string') return false;
  const sourceNumbers = new Set(numbersIn(source));
  if (!numbersIn(text).every((n) => sourceNumbers.has(n))) return false;
  const words = contentWords(text);
  if (words.length === 0) return false;
  if (wordShare(words, contentWords(source)) < minShare) return false;
  return hasNegation(text) === hasNegation(source);
}

/** Phone digits for comparison (a leading US 1 dropped). */
export function phoneDigits(raw: string): string {
  const d = (raw ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

/** Phone-shaped runs in a text (7 or more digits with optional separators). */
export function phonesIn(text: string): string[] {
  const found = (text ?? '').match(/(?<!\d)(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?\d{3}[\s.-]?\d{4}(?!\d)/g) ?? [];
  return found.map(phoneDigits).filter((d) => d.length >= 7);
}

/** Times a day a dosing text states (once, twice, BID, every 8 hours...). Empty when it states none. */
export function timesPerDay(text: string): Set<number> {
  const folded = foldText(text ?? '');
  const out = new Set<number>();
  const add = (phrases: readonly string[], n: number) => {
    if (phrases.some((p) => hasPhrase(folded, p))) out.add(n);
  };
  add(['once a day', 'once daily', 'one time a day', '1 time a day', 'daily', 'every day', 'qd', 'every 24 hours'], 1);
  add(['twice a day', 'twice daily', 'two times a day', '2 times a day', 'bid', 'every 12 hours', 'q12h'], 2);
  add(['three times a day', '3 times a day', 'tid', 'every 8 hours', 'q8h'], 3);
  add(['four times a day', '4 times a day', 'qid', 'every 6 hours', 'q6h'], 4);
  return out;
}

/** The first `max` content words, for a mustCover key (same idea as the generic module's). */
export function firstContentWords(text: string, max = 4): string {
  return foldText(text ?? '')
    .split(' ')
    .filter((t) => t && !SHARE_STOP_WORDS.has(t))
    .slice(0, max)
    .join(' ');
}
