/**
 * ED pilot program (WS-C, PLAN 6.3.3, D7, invariant 10): declining an
 * as-needed medicine never raises an alert. Pure apart from reading the
 * switches.
 *
 * On Oct 16 an ED patient said "I don't want it" (Tylenol) and "it tastes bad"
 * (Maalox); each `log_medication_adherence(taken: false)` raised an urgent
 * medication-non-adherence alert. For an ED patient, a medicine marked as
 * needed / PRN on ITS OWN line (its medication row, or its own part of a
 * discharge line), or an over-the-counter symptom medicine, is only for when
 * they need it: not taking it is not a missed dose. A required medicine (an
 * antibiotic, a course "for N days", a schedule with no as-needed marker) keeps
 * today's adherence flow, and so does an access barrier (cannot get or afford
 * it), which stays the refill path.
 *
 * R1-04 (Oct 2026 safety review): the first version read "as needed" anywhere
 * in a matched line, so "Levaquin 750 mg qd, Tylenol prn" made the Levaquin
 * as-needed, and "as directed on the label" counted as as-needed. Now each
 * medicine is classified on its own segment only, an antibiotic or a course
 * marker always wins, and "as directed" means nothing either way.
 *
 * Behind ED_TEACHBACK_ONE_PASS (off = today's behavior byte for byte), ED
 * patients only. HF never reaches it.
 */
import { isEdTeachbackOnePassEnabled } from './ed-pilot/settings';

/** An explicit as-needed marker. "As directed on the label" is NOT one (it says how, not whether). */
const AS_NEEDED_TEXT =
  /\b(?:as needed|as-needed|prn|p\.r\.n\.?|if needed|when needed|as required for (?:pain|nausea|heartburn|fever)|segun (?:sea )?necesidad|según (?:sea )?necesidad|si lo necesita|cuando lo necesite)\b/i;

/**
 * Over-the-counter medicines taken for symptoms, when nothing on their own line
 * says otherwise. Deliberately short: never aspirin (often a daily heart
 * medicine), never an antibiotic or anything prescribed on a schedule.
 */
const OTC_SYMPTOM_MEDICINES =
  /\b(?:acetaminophen|paracetamol|tylenol|ibuprofen|advil|motrin|naproxen|aleve|calcium carbonate|tums|antacids?|maalox|mylanta|aluminum and magnesium|simethicone|gas-x|famotidine|pepcid|loperamide|imodium|docusate|colace|senna|phenazopyridine|azo|pyridium|diphenhydramine|benadryl|loratadine|claritin|cetirizine|zyrtec)\b/i;

/**
 * Antibiotics (generic and brand): always required, whatever else their line
 * says. R1 INV-6: checked against clinical/ed_medication_reference.v1.json
 * (every systemic antibiotic's generic and brand name there matches), plus
 * common brands it does not list (Omnicef, Vantin, Suprax, Ceftin, Duricef,
 * Biaxin, Avelox, Minocin, Tindamax).
 */
const ANTIBIOTIC_NAMES =
  /\b(?:antibiotics?|cef\w*|cephalexin|keflex|cefpodoxime|vantin|cefdinir|omnicef|cefuroxime|ceftin|cefadroxil|duricef|cefixime|suprax|cefazolin|ancef|ceftriaxone|rocephin|amoxicillin|amoxil|augmentin|amox-clav|ampicillin|unasyn|piperacillin|zosyn|azithromycin|zithromax|z-?pa(?:c)?k|clarithromycin|biaxin|erythromycin|doxycycline|vibramycin|minocycline|minocin|tetracycline|ciprofloxacin|cipro|levofloxacin|levaquin|moxifloxacin|avelox|ofloxacin|nitrofurantoin|macrobid|macrodantin|sulfamethoxazole|trimethoprim|bactrim|septra|smx-tmp|tmp-smx|clindamycin|cleocin|metronidazole|flagyl|tinidazole|tindamax|penicillin|dicloxacillin|linezolid|zyvox|vancomycin|gentamicin|ertapenem|invanz|fosfomycin|monurol)\b/i;

/** A course to finish: always required. */
const COURSE_TEXT =
  /\b(?:for \d+ (?:more )?days?|x ?\d+ ?(?:days?|d)\b|\d+[- ]day course|until (?:finished|gone|all (?:are )?taken|done)|finish (?:all|the (?:whole|full|entire)?\s*(?:course|bottle|prescription))|complete the (?:full |whole |entire )?course|do not stop|don't stop|durante \d+ d[ií]as|por \d+ d[ií]as|hasta terminar)\b/i;

/** A schedule: required unless the same own line also says as needed. */
const SCHEDULE_TEXT =
  /\b(?:q\s?(?:4|6|8|12|24)\s?h(?:rs?|ours?)?|every \d+ (?:to \d+ )?hours?|bid|b\.i\.d\.?|tid|t\.i\.d\.?|qid|q\.i\.d\.?|qd|q\.d\.?|qam|qpm|qhs|daily|once a day|twice a day|three times a day|four times a day|(?:one|two|three|four) times (?:a|per) day|each (?:morning|night)|every (?:morning|night|evening)|cada \d+ horas|una vez al d[ií]a|dos veces al d[ií]a|tres veces al d[ií]a)\b/i;

/** ED patient record: a keyed ED diagnosis, or the ED protocol route with the protocol on. */
export function isEdAdherencePatient(patient: { edDiagnosis?: string | null; conditionRoute?: string | null } | null | undefined): boolean {
  if (!patient) return false;
  const keyed =
    patient.edDiagnosis === 'abdominal_pain_normal_workup' ||
    patient.edDiagnosis === 'chest_pain_normal_workup' ||
    patient.edDiagnosis === 'infection_antibiotics';
  const protocolOn = ['true', '1', 'yes', 'on'].includes((process.env.ED_DISCHARGE_PROTOCOL_ENABLED ?? '').trim().toLowerCase());
  return keyed || (protocolOn && patient.conditionRoute === 'general');
}

export type AsNeededBasis = 'marked_as_needed' | 'otc_symptom_medicine';

/**
 * Is this medicine for-when-needed? `texts` are the medicine's OWN text (its
 * row's frequency and dose, and its own segment of each discharge line; see
 * `caseContextLinesFor`). Order: an antibiotic in the name or a course marker
 * anywhere in its own text means required; then an explicit as-needed marker
 * means as needed (even with an interval, "every 6 hours as needed"); then a
 * schedule means required; then an over-the-counter symptom medicine by name is
 * as needed; anything else is not.
 */
export function asNeededMedicineBasis(input: { name: string; texts?: ReadonlyArray<string | null | undefined> }): AsNeededBasis | null {
  const texts = [input.name, ...(input.texts ?? [])].filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
  const all = texts.join(' \n ');
  if (ANTIBIOTIC_NAMES.test(input.name) || ANTIBIOTIC_NAMES.test(all) || COURSE_TEXT.test(all)) return null;
  if (AS_NEEDED_TEXT.test(all)) return 'marked_as_needed';
  if (SCHEDULE_TEXT.test(all)) return null;
  return OTC_SYMPTOM_MEDICINES.test(input.name) ? 'otc_symptom_medicine' : null;
}

/**
 * Should a "not taken" on this ED patient's medicine skip the non-adherence
 * alert? Switch first; ED patients only; an access barrier keeps the refill path
 * (the caller decides that), so this answers only the non-adherence question.
 */
export function declinedAsNeededSkipsAlert(input: {
  patient: { edDiagnosis?: string | null; conditionRoute?: string | null } | null | undefined;
  medicationName: string;
  texts?: ReadonlyArray<string | null | undefined>;
}): AsNeededBasis | null {
  if (!isEdTeachbackOnePassEnabled() || !isEdAdherencePatient(input.patient)) return null;
  return asNeededMedicineBasis({ name: input.medicationName, texts: input.texts });
}

/** The tool result for a declined as-needed medicine (L4 is what Heather says). */
export const AS_NEEDED_DECLINED_RESULT =
  'This is an as-needed medicine, so not taking it is fine and it is not a missed dose; no alert was raised. If they said they do not want it or have not needed it, say: "That\'s okay. It\'s only there if you need it." If they only told you they have it or picked it up, do not say that: say you are glad they have it and that it is there for when they need it. Then go on.';

function nameWords(medicationName: string): string[] {
  return medicationName
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
}

/** Instruction words that can be followed by a number without starting another medicine ("take 2 tablets"). */
const INSTRUCTION_WORDS = '(?:take|taking|give|use|apply|chew|dissolve|mix|place|inhale|insert|drink|swallow|then|and|or|up|max|maximum|repeat|tome|tomar|use|aplique)\\b';

/** What starts another medicine: a known medicine name, or a (non-instruction) word followed by a dose. */
const ANOTHER_MEDICINE_START = `(?:${OTC_SYMPTOM_MEDICINES.source}|${ANTIBIOTIC_NAMES.source}|(?!${INSTRUCTION_WORDS})[A-Za-z][\\w-]*(?:\\s*\\([^)]*\\))?\\s+\\d)`;

/** A segment that starts another medicine. */
const STARTS_ANOTHER_MEDICINE = new RegExp(`^\\s*${ANOTHER_MEDICINE_START}`, 'i');

/** " and " / " plus " right before another medicine is a separator (R1 INV-6); "aluminum and magnesium" is not. */
const JOINS_ANOTHER_MEDICINE = new RegExp(`\\s+(?:and|plus|y|más)\\s+(?=${ANOTHER_MEDICINE_START})`, 'gi');

/**
 * The medicine's own part of one discharge line: from the segment that names it
 * up to (not including) the next segment that starts another medicine.
 * Segments are split at ";", new lines, commas, and " and " / " plus " (R1
 * INV-6: "Omnicef 300 mg twice daily and Tylenol 650 mg as needed" is two
 * medicines). A piece that does not start another medicine ("and at bedtime")
 * stays with the one before it. Null when the line does not name it.
 */
export function ownSegmentOf(line: string, medicationName: string): string | null {
  const words = nameWords(medicationName);
  if (words.length === 0) return null;
  const segments = line.replace(JOINS_ANOTHER_MEDICINE, '; ').split(/[;\n]|,/);
  const names = (segment: string) => {
    const lower = segment.toLowerCase();
    return words.some((w) => lower.includes(w));
  };
  const start = segments.findIndex(names);
  if (start < 0) return null;
  const own = [segments[start]];
  for (let i = start + 1; i < segments.length; i++) {
    const segment = segments[i];
    if (names(segment) || STARTS_ANOTHER_MEDICINE.test(segment)) break;
    own.push(segment);
  }
  return own.join(',').trim();
}

/**
 * The medicine's own part of each discharge line on the patient's caseContext
 * that names it (for the as-needed check). Another medicine sharing the line
 * never lends it its "as needed".
 */
export function caseContextLinesFor(caseContext: unknown, medicationName: string): string[] {
  let ctx: Record<string, unknown> | null = null;
  if (typeof caseContext === 'string') {
    try {
      ctx = JSON.parse(caseContext) as Record<string, unknown>;
    } catch {
      ctx = null;
    }
  } else if (caseContext && typeof caseContext === 'object') {
    ctx = caseContext as Record<string, unknown>;
  }
  if (!ctx) return [];
  if (nameWords(medicationName).length === 0) return [];
  const lists = ['medicationsToStart', 'medications', 'dischargeMedications', 'medicationsToContinue']
    .map((k) => ctx![k])
    .flatMap((v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []))
    .filter((v): v is string => typeof v === 'string');
  return lists.map((line) => ownSegmentOf(line, medicationName)).filter((s): s is string => Boolean(s));
}
