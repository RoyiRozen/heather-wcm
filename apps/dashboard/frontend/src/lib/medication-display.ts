/**
 * Grouping and formatting for the Medications panel.
 *
 * The panel used to be a flat list of `name  dose  frequency`, which told a care
 * manager nothing about WHY a patient takes each drug — the thing they actually
 * scan for. Medications are now grouped by purpose in plain language ("Heart
 * Medications", "Water Pills"), and each row reads
 * name — dose — schedule — last taken.
 *
 * Nothing here fabricates clinical values. A missing class falls back to
 * name-based inference and then to "Other"; a missing schedule or last-taken
 * timestamp renders as "Not recorded" (house rule, see CLAUDE.md).
 */

export type MedicationPurpose =
  | 'heart'
  | 'fluid'
  | 'blood_thinner'
  | 'cholesterol'
  | 'diabetes'
  | 'breathing'
  | 'infection'
  | 'comfort'
  | 'other';

export interface PurposeMeta {
  label: string;
  /** One-line explanation shown under the group heading. */
  hint: string;
}

/**
 * Display order is clinical priority for this program: the two groups that drive
 * heart-failure decompensation come first.
 */
export const PURPOSE_ORDER: MedicationPurpose[] = [
  'heart',
  'fluid',
  'blood_thinner',
  'cholesterol',
  'diabetes',
  'breathing',
  'infection',
  'comfort',
  'other',
];

export const PURPOSE_META: Record<MedicationPurpose, PurposeMeta> = {
  heart: { label: 'Heart Medications', hint: 'Heart function and blood pressure' },
  fluid: { label: 'Water Pills', hint: 'Fluid and sodium balance' },
  blood_thinner: { label: 'Blood Thinners', hint: 'Clot prevention' },
  cholesterol: { label: 'Cholesterol', hint: 'Cholesterol control' },
  diabetes: { label: 'Diabetes', hint: 'Blood sugar control' },
  breathing: { label: 'Breathing', hint: 'Lungs and airways' },
  infection: { label: 'Infection', hint: 'Antibiotics and antivirals' },
  comfort: { label: 'Pain & Comfort', hint: 'Pain, nausea, and symptom relief' },
  other: { label: 'Other', hint: 'Purpose not classified' },
};

/**
 * Stored `medication_class` values, as they actually appear in the database.
 * 151 of 230 active rows carry one; the rest fall through to name matching.
 */
const CLASS_TO_PURPOSE: Array<{ match: RegExp; purpose: MedicationPurpose }> = [
  // Diuretics before the heart bucket: an MRA is both, and "water pill" is how
  // the patient experiences it and how the zone education names it.
  { match: /diuretic|\bMRA\b|aldosterone/i, purpose: 'fluid' },
  { match: /beta.?blocker|\bARB\b|\bARNI?\b|ACE inhibitor|calcium channel|antihypertensive|antiarrhythmic|SGLT2|digoxin|vasodilator|nitrate/i, purpose: 'heart' },
  { match: /anticoagulant|antiplatelet|thrombo/i, purpose: 'blood_thinner' },
  { match: /statin|lipid/i, purpose: 'cholesterol' },
  { match: /diabet|insulin|biguanide/i, purpose: 'diabetes' },
  { match: /bronchodilator|COPD|corticosteroid|inhal/i, purpose: 'breathing' },
  { match: /antibiotic|antiviral|antifungal/i, purpose: 'infection' },
  { match: /analgesic|NSAID|antiemetic|muscle relaxant|antidepressant|sedative/i, purpose: 'comfort' },
];

/** Fallback for rows with no class on file. Matched on lowercase name prefix. */
const NAME_TO_PURPOSE: Array<{ prefixes: string[]; purpose: MedicationPurpose }> = [
  {
    prefixes: ['furosemide', 'lasix', 'torsemide', 'bumetanide', 'bumex', 'hydrochlorothiazide', 'hctz', 'chlorthalidone', 'metolazone', 'spironolactone', 'aldactone', 'eplerenone'],
    purpose: 'fluid',
  },
  {
    prefixes: ['metoprolol', 'carvedilol', 'coreg', 'bisoprolol', 'atenolol', 'lisinopril', 'enalapril', 'ramipril', 'captopril', 'losartan', 'valsartan', 'candesartan', 'sacubitril', 'entresto', 'amlodipine', 'diltiazem', 'verapamil', 'hydralazine', 'isosorbide', 'digoxin', 'amiodarone', 'sotalol', 'ivabradine', 'dapagliflozin', 'farxiga', 'empagliflozin', 'jardiance'],
    purpose: 'heart',
  },
  {
    prefixes: ['apixaban', 'eliquis', 'rivaroxaban', 'xarelto', 'warfarin', 'coumadin', 'clopidogrel', 'plavix', 'aspirin', 'ticagrelor', 'heparin', 'enoxaparin'],
    purpose: 'blood_thinner',
  },
  { prefixes: ['atorvastatin', 'simvastatin', 'rosuvastatin', 'pravastatin', 'ezetimibe'], purpose: 'cholesterol' },
  { prefixes: ['metformin', 'glipizide', 'glyburide', 'sitagliptin', 'januvia', 'insulin'], purpose: 'diabetes' },
  { prefixes: ['albuterol', 'tiotropium', 'ipratropium', 'fluticasone', 'budesonide', 'montelukast', 'prednisone'], purpose: 'breathing' },
  { prefixes: ['amoxicillin', 'augmentin', 'azithromycin', 'cephalexin', 'keflex', 'cefadroxil', 'cefdinir', 'cefuroxime', 'cefpodoxime', 'ceftriaxone', 'clindamycin', 'dicloxacillin', 'doxycycline', 'metronidazole', 'flagyl', 'nitrofurantoin', 'macrobid', 'sulfamethoxazole', 'bactrim', 'levofloxacin', 'ciprofloxacin', 'erythromycin'], purpose: 'infection' },
  { prefixes: ['acetaminophen', 'tylenol', 'ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve', 'oxycodone', 'ondansetron', 'zofran', 'phenazopyridine', 'cyclobenzaprine', 'sertraline', 'escitalopram'], purpose: 'comfort' },
];

export function medicationPurpose(med: {
  medicationName: string;
  medicationClass?: string | null;
}): MedicationPurpose {
  const className = med.medicationClass?.trim();
  if (className) {
    for (const { match, purpose } of CLASS_TO_PURPOSE) {
      if (match.test(className)) return purpose;
    }
  }
  const name = medicationNameParts(med.medicationName).name.toLowerCase();
  for (const { prefixes, purpose } of NAME_TO_PURPOSE) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) return purpose;
  }
  return 'other';
}

export interface PurposeGroup<T> {
  purpose: MedicationPurpose;
  label: string;
  hint: string;
  medications: T[];
}

/** Group into purpose buckets, dropping empty ones, in PURPOSE_ORDER. */
export function groupMedicationsByPurpose<
  T extends { medicationName: string; medicationClass?: string | null },
>(medications: T[]): Array<PurposeGroup<T>> {
  const buckets = new Map<MedicationPurpose, T[]>();
  for (const med of medications) {
    const purpose = medicationPurpose(med);
    const list = buckets.get(purpose) ?? [];
    list.push(med);
    buckets.set(purpose, list);
  }
  return PURPOSE_ORDER.filter((purpose) => buckets.get(purpose)?.length).map((purpose) => ({
    purpose,
    label: PURPOSE_META[purpose].label,
    hint: PURPOSE_META[purpose].hint,
    medications: buckets.get(purpose)!,
  }));
}

const ROUTE_PREFIX = /^(?:by mouth|orally|po|inhaled|topically|subcutaneous(?:ly)?)\s+/i;
const DOSE_FORM_PREFIX = /^\d+\s*(?:puffs?|tablets?|capsules?|drops?)\s+/i;
/** "for 30 days", "for 2 weeks" — a duration, not part of the daily rhythm. */
const TRAILING_DURATION = /\s+for\s+\d+\s*(?:day|week|month)s?\b.*$/i;
const TRAILING_PARENTHETICAL = /\s*\([^)]*\)\s*$/;

/**
 * Reduce a stored frequency to the rough rhythm a person would say out loud:
 * "by mouth once daily for 30 days" -> "Once daily".
 *
 * Qualifiers that change when or whether a dose is taken are kept ("at bedtime",
 * "as needed", "with meals"); route and course length are dropped.
 */
export function formatSchedule(frequency?: string | null): string | null {
  if (!frequency?.trim()) return null;
  let text = frequency.replace(/\s+/g, ' ').trim();
  text = text.replace(TRAILING_PARENTHETICAL, '');
  text = text.replace(ROUTE_PREFIX, '').replace(DOSE_FORM_PREFIX, '');
  text = text.replace(ROUTE_PREFIX, ''); // "2 puffs by mouth ..." leaves a route behind
  text = text.replace(TRAILING_DURATION, '');
  text = text.replace(/\s+/g, ' ').trim().replace(/[,;]+$/, '');
  if (!text) return null;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Rough time-of-day window for a dosing frequency: "Morning - Evening".
 *
 * Frontend mirror of `medicationTimesFromFrequency`
 * (packages/scheduler/src/scheduling-preferences.ts), which maps the same
 * free-text frequencies onto clock times for call scheduling — the labels here
 * are those times in words, so the dashboard and the scheduler agree about when
 * a patient takes their doses.
 *
 * Returns null rather than guessing when the frequency does not imply a window.
 * A bare "Once daily" states no time of day, and rendering "(Morning)" against
 * it would put a dosing time on the chart that no one prescribed — the same rule
 * that makes unknown values render "Not recorded" instead of a plausible guess.
 * "As needed" has no schedule at all.
 */
export function scheduleTimeOfDay(frequency?: string | null): string | null {
  const f = (frequency || '').toLowerCase();
  if (!f.trim()) return null;

  // Explicit time of day wins over any count.
  if (/\bbed\s?time\b|\bqhs\b|\bnightly\b|\bat night\b/.test(f)) return 'Bedtime';

  const saysMorning = /\bmorning\b|\bam\b|\bqam\b/.test(f);
  const saysEvening = /\bevening\b|\bpm\b|\bqpm\b/.test(f);
  if (saysMorning && !saysEvening) return 'Morning';
  if (saysEvening && !saysMorning) return 'Evening';

  if (/\bfour times\b|\bqid\b|\b4x\b/.test(f)) return 'Morning - Midday - Afternoon - Evening';
  if (/\bthree times\b|\bthrice\b|\btid\b|\b3x\b/.test(f)) return 'Morning - Midday - Evening';
  if (/\btwice\b|\bbid\b|\b2x\b|\btwo times\b/.test(f)) return 'Morning - Evening';

  // Once-daily and as-needed state no window; say nothing rather than invent one.
  return null;
}

/**
 * "Aug 1, 2026 at 9:14 AM", or null when nothing is on file. Only 14 of 230
 * active rows currently carry a timestamp, so the null path is the common one and
 * the caller must render it as "Not recorded" rather than guessing.
 */
export function formatLastTaken(lastTakenAt?: string | null): string | null {
  if (!lastTakenAt) return null;
  const date = new Date(lastTakenAt);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })} at ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}

export interface MedicationNameParts {
  /** The drug as the row names it: "Acetaminophen", "Keflex". */
  name: string;
  /** A name given in parentheses after it: "Tylenol". */
  otherName: string | null;
  /** Directions that were typed into the name field, sentence-cased. */
  directions: string | null;
}

/**
 * Where directions begin inside a medication name: a count of doses, a
 * schedule word, or an instruction verb. No drug name contains any of these as
 * a whole word.
 */
const DIRECTIONS_START =
  /\b(?:\d+\s*(?:x|times?)\b|once|twice|three times|four times|every|daily|nightly|weekly|at bedtime|as needed|as directed|prn|bid|tid|qid|qhs|take|apply|by mouth|orally|for \d+\s*(?:days?|weeks?))\b/gi;
/** "Ibuprofen (Advil)" and the unclosed "Ibuprofen (Advil" a comma split left. */
const TRAILING_OTHER_NAME = /^(.*?)\s*\(([^()]*)\)?$/;

function parenDepthAt(text: string, index: number): number {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && depth > 0) depth -= 1;
  }
  return depth;
}

/**
 * Lay out a stored medication name for reading: the drug, the name in
 * parentheses, and any directions that were typed into the name field.
 *
 * Rows created from a discharge line with no strength keep the whole line as
 * the name ("Acetaminophen (Tylenol) as directed on the package as needed for
 * pain or fever"), and the old enrollment form split "Ibuprofen (Advil, Motrin)
 * …" on its comma into "Ibuprofen (Advil" and "Motrin) as directed …". Both
 * render here as a short bold name with the directions underneath, and the
 * brackets always close. Display only: the stored row is never changed, and
 * every word shown comes from it.
 */
export function medicationNameParts(raw: string): MedicationNameParts {
  let text = (raw || '').replace(/\s+/g, ' ').trim();
  // The back half of a split parenthetical: "Motrin) as directed …".
  const firstParen = text.search(/[()]/);
  if (firstParen > 0 && text[firstParen] === ')') {
    text = `${text.slice(0, firstParen)} ${text.slice(firstParen + 1)}`.replace(/\s+/g, ' ').trim();
  }

  let head = text;
  let directions: string | null = null;
  // A name that opens with directions ("Take 1 tablet daily") has no drug to
  // pull out; it is shown as stored.
  const matches = [...text.matchAll(DIRECTIONS_START)];
  for (const match of matches[0]?.index === 0 ? [] : matches) {
    const index = match.index ?? 0;
    if (parenDepthAt(text, index) > 0) continue;
    const before = text.slice(0, index).replace(/[\s,;:—–-]+$/, '');
    if (!/[a-z]{3}/i.test(before)) continue;
    head = before;
    const rest = text.slice(index).replace(/[\s,;:—–-]+$/, '').trim();
    directions = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : null;
    break;
  }

  let name = head;
  let otherName: string | null = null;
  const other = head.match(TRAILING_OTHER_NAME);
  if (other && /[a-z]{3}/i.test(other[1]) && other[2].trim()) {
    name = other[1].replace(/[\s,;:—–-]+$/, '');
    otherName = other[2].trim();
  }
  return { name: name || text, otherName, directions };
}

/**
 * Split a free-text list on line breaks and on commas outside brackets, so
 * "Sulfa (rash, hives)" stays one allergy.
 */
export function splitFreeTextList(value: string): string[] {
  const items: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of value) {
    if (ch === '\n') {
      items.push(current);
      current = '';
      depth = 0;
      continue;
    }
    if (ch === '(' || ch === '[') depth += 1;
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  items.push(current);
  return items.map((item) => item.trim()).filter(Boolean);
}

/**
 * Split the enrollment form's Discharge Medications box into one entry per
 * medication. The box asks for one per line and the discharge autofill writes
 * one per line, so once there are several lines a comma belongs to that line's
 * directions ("as directed on the package, as needed for pain") and is never a
 * separator. A single typed line ("lisinopril, furosemide") still splits on its
 * commas, outside brackets only.
 */
export function splitMedicationEntries(value: string): string[] {
  const lines = value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 1 ? lines : splitFreeTextList(value);
}
