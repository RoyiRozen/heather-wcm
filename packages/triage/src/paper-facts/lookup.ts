/**
 * Paper facts: lookup_medicine answers from the patient's own papers first
 * (PLAN section 3.9 item 1). Pure: no repository, no network, no clock. Never
 * imports apps/api/src/lib/medicine-reference.ts (that file imports the
 * database); the word lists it shares with `normalizeIngredient` live in
 * packages/models/src/clinical-knowledge.ts.
 *
 * - `medicineNameKey` is the one folding for every medicine name in this build.
 * - `canonicalMedicineKey` adds the brand map on the whole key (the medicine
 *   database's canonical key, section 3.9 item 3).
 * - `findPaperMedicine` finds the one paper medicine a spoken name means, or
 *   null (never a guess).
 * - `withPapersFirst` puts `fromYourPapers` first on a lookup_medicine result.
 *   The voice router and the SMS webhook both call it; neither builds the object.
 *
 * Owner: Agent C (Wave 1).
 */
import {
  BRAND_TO_GENERIC,
  MEDICINE_DOSE_FORM_WORDS,
  MEDICINE_FREQUENCY_WORDS,
} from '../../../models/src/clinical-knowledge';
import { isPaperFactsEnabled } from './settings';
import type { DischargePaperFacts, PaperMedication, PaperMedicationAction } from './types';

/** What a lookup_medicine result gains, placed first, when the spoken name matches a paper medicine. */
export interface FromYourPapers {
  name: string;
  otherNames: string[];
  action: PaperMedicationAction;
  instructions?: string;
  purpose?: string;
  signedBy?: string;
  lastGiven?: { dose?: string; at?: string };
  whatChanged?: string;
  note?: string;
  pickUpAt?: { name: string; phone?: string };
  guidance: string;
}

/** The structural shape of a lookup_medicine result this module merges into. */
export interface LookupMedicineResultLike {
  found: boolean;
  medicine: string;
  guidance: string;
  [key: string]: unknown;
}

/** Unit words dropped from a medicine name key (section 3.9 item 1). */
export const MEDICINE_UNIT_WORDS: readonly string[] = ['mg', 'mcg', 'g', 'ml', 'meq', 'unit', 'units', 'iu'];

/**
 * The prefix the existing lookup guidance gets when `fromYourPapers` is present,
 * so the general rule against telling a patient to start, stop or change a
 * medicine still holds for anything the papers do not say.
 */
export const PAPERS_GUIDANCE_PREFIX = 'Apart from what their papers say: ';

/** The guidance inside `fromYourPapers` (exact text, section 3.9 item 1). */
export const FROM_YOUR_PAPERS_GUIDANCE =
  'These lines are from the patient\'s own discharge papers. Answer from them first and say "your papers say". You may read the START, CHANGE, KEEP TAKING or STOP line as written. Do not add advice beyond it.';

/**
 * Program delta D7 (ED pilot PLAN 5.1, line L5): Heather never walks through a
 * KEEP TAKING (CONTINUE) medicine, the patient's usual medicine. Its other
 * names, signer and last dose are still read when asked (the Oct 16 answers 1
 * and 2); "should I keep taking it?" gets the L5 line. Used instead of
 * FROM_YOUR_PAPERS_GUIDANCE for `continue` medicines on the ED lane only, and
 * never for a line with a note or "what changed" (see `guidanceFor`).
 */
export const KEEP_TAKING_FROM_YOUR_PAPERS_GUIDANCE =
  'These lines are from the patient\'s own discharge papers. Answer from them first and say "your papers say". This medicine is under KEEP TAKING, one of their usual medicines: give its other names, who signed it or when it was last given only when they ask, and do not walk through it. If they ask whether to keep taking it, say "Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them." Do not add advice beyond it.';

/** Added after KEEP_TAKING_FROM_YOUR_PAPERS_GUIDANCE on an in-ED call (D7, in_ed). */
export const KEEP_TAKING_IN_ED_SUFFIX = ' In the emergency department, also say "Or ask your nurse before you leave."';

/**
 * Which conversation the lookup answers in. `lane: 'ed'` is the ED discharge
 * lane (voice: the router's escalation lane is ed_discharge; text: the ED text
 * lane); anything else, or no options, is every other lane (heart failure),
 * where the HF medicine questions run and no KEEP TAKING rule applies.
 */
export interface WithPapersFirstOptions {
  lane?: 'ed' | 'other';
  setting?: 'in_ed' | 'at_home';
}

/**
 * The guidance inside `fromYourPapers`. The KEEP TAKING (D7) guidance only on
 * the ED lane, and only for a KEEP TAKING line with no note and no "what
 * changed" (P1 clopidogrel: "You were taking this medication differently than
 * prescribed." contradicts "the way you were before"; that line is read as
 * written). Every other case: FROM_YOUR_PAPERS_GUIDANCE.
 */
function guidanceFor(medicine: PaperMedication, opts: WithPapersFirstOptions): string {
  const keepTaking =
    opts.lane === 'ed' && medicine.action === 'continue' && !medicine.note && !medicine.whatChanged;
  if (!keepTaking) return FROM_YOUR_PAPERS_GUIDANCE;
  return opts.setting === 'in_ed'
    ? KEEP_TAKING_FROM_YOUR_PAPERS_GUIDANCE + KEEP_TAKING_IN_ED_SUFFIX
    : KEEP_TAKING_FROM_YOUR_PAPERS_GUIDANCE;
}

const DROPPED_WORDS = new Set<string>([...MEDICINE_UNIT_WORDS, ...MEDICINE_DOSE_FORM_WORDS, ...MEDICINE_FREQUENCY_WORDS]);

/**
 * One folding for every medicine name in this build (section 3.9 item 1):
 * lowercase; accents removed; every character that is not a letter or a digit
 * (so "-", "/", "+", ",", brackets and any other punctuation) and the word "and"
 * turned into spaces; every token that holds a digit dropped; the unit, dose-form
 * and frequency words dropped; spaces collapsed.
 * "sacubitril-valsartan", "Sacubitril/Valsartan" and "sacubitril and valsartan"
 * all give "sacubitril valsartan"; "Entresto 24/26 mg" gives "entresto";
 * "potassium chloride 20 MEQ Tablet ER" gives "potassium chloride".
 */
export function medicineNameKey(name: string): string {
  if (typeof name !== 'string') return '';
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((token) => token !== '' && token !== 'and' && !/\d/.test(token) && !DROPPED_WORDS.has(token))
    .join(' ');
}

/**
 * The medicine database's canonical key (section 3.9 item 3): `medicineNameKey`,
 * then the brand map on the whole key. "Entresto 24/26 mg" gives
 * "sacubitril valsartan"; "Lasix" gives "furosemide".
 */
export function canonicalMedicineKey(name: string): string {
  const key = medicineNameKey(name);
  if (!key) return '';
  return BRAND_TO_GENERIC[key] ?? key;
}

/** A key and its brand-mapped generic (when the whole key is a known brand). */
function keyForms(name: string): string[] {
  const key = medicineNameKey(name);
  if (!key) return [];
  const mapped = BRAND_TO_GENERIC[key];
  return mapped && mapped !== key ? [key, mapped] : [key];
}

/** Every key a paper medicine answers to: its printed name and each of its other names. */
function paperMedicineKeys(medicine: PaperMedication): string[] {
  const keys: string[] = [];
  for (const name of [medicine.name, ...(medicine.commonNames ?? [])]) {
    for (const key of keyForms(name)) if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Every token of the shorter key is a whole token of the longer one. */
function tokensContained(a: string, b: string): boolean {
  const aTokens = a.split(' ');
  const bTokens = b.split(' ');
  const [shorter, longer] = aTokens.length <= bTokens.length ? [aTokens, bTokens] : [bTokens, aTokens];
  const longerSet = new Set(longer);
  return shorter.every((token) => longerSet.has(token));
}

/** The one medicine matched at this level, null when none, or 'ambiguous' for two different ones. */
function onlyMatch(
  candidates: Array<{ medicine: PaperMedication; keys: string[] }>,
  spoken: string[],
  matches: (spokenKey: string, paperKey: string) => boolean
): PaperMedication | null | 'ambiguous' {
  let found: PaperMedication | null = null;
  for (const candidate of candidates) {
    const hit = spoken.some((s) => candidate.keys.some((k) => matches(s, k)));
    if (!hit) continue;
    if (found && found !== candidate.medicine) return 'ambiguous';
    found = candidate.medicine;
  }
  return found;
}

/**
 * The one paper medicine the spoken name means, or null. Compares
 * `medicineNameKey(spokenName)` with the key of each medicine's name and of each
 * of its other names, each also with the brand map applied to the whole key.
 * First level: equal keys. Only when no medicine is equal, the second level:
 * every token of the shorter key is a whole token of the longer one. Two
 * different medicines at the level that matched give null (never guess).
 */
export function findPaperMedicine(facts: DischargePaperFacts, spokenName: string): PaperMedication | null {
  if (!facts || !Array.isArray(facts.medications)) return null;
  const spoken = keyForms(spokenName);
  if (spoken.length === 0) return null;
  const candidates = facts.medications
    .map((medicine) => ({ medicine, keys: paperMedicineKeys(medicine) }))
    .filter((candidate) => candidate.keys.length > 0);

  const equal = onlyMatch(candidates, spoken, (s, k) => s === k);
  if (equal === 'ambiguous') return null;
  if (equal) return equal;

  const contained = onlyMatch(candidates, spoken, tokensContained);
  return contained === 'ambiguous' ? null : contained;
}

/** Where the papers say to pick this medicine up, from the pharmacy block that lists it. */
function pickUpAt(facts: DischargePaperFacts, medicine: PaperMedication): FromYourPapers['pickUpAt'] {
  if (!medicine.pharmacyName) return undefined;
  const pharmacies = Array.isArray(facts.pharmacies) ? facts.pharmacies : [];
  const pharmacy =
    pharmacies.find((p) => p.name === medicine.pharmacyName && (p.medications ?? []).includes(medicine.name)) ??
    pharmacies.find((p) => p.name === medicine.pharmacyName);
  if (!pharmacy) return { name: medicine.pharmacyName };
  return pharmacy.phone ? { name: pharmacy.name, phone: pharmacy.phone } : { name: pharmacy.name };
}

/** The paper medicine as the tool result carries it: values as stored, absent parts left out. */
function fromYourPapersFor(
  facts: DischargePaperFacts,
  medicine: PaperMedication,
  opts: WithPapersFirstOptions
): FromYourPapers {
  const lastGiven =
    medicine.lastGiven && (medicine.lastGiven.dose || medicine.lastGiven.at)
      ? {
          ...(medicine.lastGiven.dose ? { dose: medicine.lastGiven.dose } : {}),
          ...(medicine.lastGiven.at ? { at: medicine.lastGiven.at } : {}),
        }
      : undefined;
  const pickUp = pickUpAt(facts, medicine);
  return {
    name: medicine.name,
    otherNames: [...(medicine.commonNames ?? [])],
    action: medicine.action,
    ...(medicine.instructions ? { instructions: medicine.instructions } : {}),
    ...(medicine.purpose ? { purpose: medicine.purpose } : {}),
    ...(medicine.signedBy ? { signedBy: medicine.signedBy } : {}),
    ...(lastGiven ? { lastGiven } : {}),
    ...(medicine.whatChanged ? { whatChanged: medicine.whatChanged } : {}),
    ...(medicine.note ? { note: medicine.note } : {}),
    ...(pickUp ? { pickUpAt: pickUp } : {}),
    guidance: guidanceFor(medicine, opts),
  };
}

/**
 * The lookup result with `fromYourPapers` first when a paper medicine matches,
 * and the existing guidance prefixed with PAPERS_GUIDANCE_PREFIX. Returned
 * unchanged (the same object) when PAPER_FACTS is off, facts are null, or
 * nothing matches. A not-found result keeps `found: false` (no general
 * reference on file) and still carries what the papers say. `opts` picks the
 * KEEP TAKING guidance on the ED lane only (see `guidanceFor`).
 */
export function withPapersFirst<T extends LookupMedicineResultLike>(
  result: T,
  facts: DischargePaperFacts | null,
  spokenName: string,
  opts: WithPapersFirstOptions = {}
): T | (T & { fromYourPapers: FromYourPapers }) {
  if (!isPaperFactsEnabled() || !facts || !result || typeof result !== 'object') return result;
  const medicine = findPaperMedicine(facts, spokenName);
  if (!medicine) return result;
  return {
    fromYourPapers: fromYourPapersFor(facts, medicine, opts ?? {}),
    ...result,
    guidance: PAPERS_GUIDANCE_PREFIX + result.guidance,
  };
}
