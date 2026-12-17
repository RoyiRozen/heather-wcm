/**
 * Deterministic medicine-amount checks for ED words (ED pilot program
 * 2026-10-16, R1-01, R1-09). Pure.
 *
 * After hours no model reads the text (D8), so these words must be caught
 * without one:
 *  - `detectAcetaminophenOverdose`: acetaminophen (Tylenol) taken above the safe
 *    daily limit. The caller sends L17 (Poison Control) and raises an alert,
 *    the same action MEDICINE AMOUNTS gives in hours.
 *  - `mentionsMedicineAmount`: any other "how much / how often" statement about
 *    a medicine. The caller hands the text to the normal model path, which has
 *    the MEDICINE AMOUNTS rule; a fixed reply would lose that escalation.
 * Sensitivity first: a borderline acetaminophen amount counts as an overdose.
 */
export type AcetaminophenOverdoseBasis = 'too_much' | 'pill_count' | 'interval' | 'daily_total';

export interface AcetaminophenOverdoseFinding {
  basis: AcetaminophenOverdoseBasis;
}

/** Word boundaries that also hold around accented letters (tomé, acetaminofén). */
const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';
const ACETAMINOPHEN_RE = new RegExp(`${B}(acetaminophen|acetaminofen|acetaminofén|paracetamol|tylenols?)${E}`, 'iu');
/** Taking words (past or ongoing). A question about a dose ("can I take 8?") is not an amount taken. */
const TAKEN_RE = new RegExp(
  `${B}(took|taken|taking|swallowed|had|have had|i've had|been having|tomé|tome|he tomado|estoy tomando|tomando|me tomé)${E}`,
  'iu'
);
const TOO_MUCH_RE = new RegExp(
  `${B}(too (many|much)|overdos(e|ed|ing)|sobredosis|demasiad[oa]s?|a (whole|full|entire) (bottle|box|pack)|double(d)? (the |my |a )?dose|more than (i was supposed to|i should|the bottle says|the label says|it says))${E}`,
  'iu'
);
const NEGATED_TOO_MUCH_RE = /\b(not|never|didn't|did not|haven't|have not|don't|do not|no)\b[^.?!]{0,25}\b(too (many|much)|overdos)/i;

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
  nueve: 9, diez: 10, doce: 12, an: 1, a: 1,
};
const COUNT_TOKEN = '(\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce)';
const PILL_COUNT_RE = new RegExp(
  `\\b${COUNT_TOKEN}\\s+(?:extra[- ]strength\\s+|regular\\s+)?(?:pills?|tablets?|caplets?|capsules?|tabs?|gel ?caps?|pastillas?|tabletas?|tylenols?|acetaminophen|acetaminof[eé]n)\\b`,
  'gi'
);
const INTERVAL_RE = new RegExp(`\\b(?:every|cada)\\s+(${COUNT_TOKEN}|an?)?\\s*(?:hours?|hrs?|horas?|hora)\\b`, 'i');
const MG_RE = /(\d{2,5})\s*(?:mg|milligrams?|miligramos?)\b/gi;

/** Pills at or above this count (8 x 500 mg = 4,000 mg) read as an overdose. */
const PILL_COUNT_OVERDOSE = 8;
/** The label never allows acetaminophen more often than every 4 hours. */
const MIN_INTERVAL_HOURS = 4;

function toNumber(token: string | undefined): number | null {
  if (!token) return null;
  const t = token.toLowerCase();
  if (/^\d+$/.test(t)) return Number(t);
  return NUMBER_WORDS[t] ?? null;
}

function normalize(text: string): string {
  // "1,000 mg" -> "1000 mg"
  return text.replace(/(\d),(\d{3})\b/g, '$1$2');
}

/** The over-the-counter acetaminophen maximum (clinical/ed_medication_limits.v1.json; the apps wrapper passes the loaded value). */
export const ACETAMINOPHEN_OTC_MAX_MG_PER_24H = 4000;

/** L17 (D10): the one place for an acetaminophen overdose. */
export const ED_POISON_CONTROL_LINE_EN = "Please call Poison Control now at 1-800-222-1222. They'll tell you exactly what to do.";
export const ED_POISON_CONTROL_LINE_ES =
  'Por favor, llame ahora a Control de Envenenamientos (Poison Control) al 1-800-222-1222. Le dirán exactamente qué hacer.';

/** Does the text name acetaminophen (Tylenol)? */
export function mentionsAcetaminophen(text: string): boolean {
  return ACETAMINOPHEN_RE.test(text ?? '');
}

/** Acetaminophen taken above the safe daily limit, or null. */
export function detectAcetaminophenOverdose(
  text: string,
  maxMgPer24h: number = ACETAMINOPHEN_OTC_MAX_MG_PER_24H
): AcetaminophenOverdoseFinding | null {
  const t = normalize(text ?? '');
  if (!ACETAMINOPHEN_RE.test(t)) return null;
  if (TOO_MUCH_RE.test(t) && !NEGATED_TOO_MUCH_RE.test(t)) return { basis: 'too_much' };
  if (!TAKEN_RE.test(t)) return null;

  for (const m of t.matchAll(PILL_COUNT_RE)) {
    const n = toNumber(m[1]);
    if (n !== null && n >= PILL_COUNT_OVERDOSE) return { basis: 'pill_count' };
  }
  const interval = t.match(INTERVAL_RE);
  const everyHours = interval ? (toNumber(interval[1]) ?? 1) : null;
  if (everyHours !== null && everyHours < MIN_INTERVAL_HOURS) return { basis: 'interval' };
  const doses = [...t.matchAll(MG_RE)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n));
  if (doses.some((mg) => mg > maxMgPer24h)) return { basis: 'daily_total' };
  if (everyHours !== null && doses.length) {
    const perDay = Math.max(...doses) * Math.floor(24 / everyHours);
    if (perDay > maxMgPer24h) return { basis: 'daily_total' };
  }
  return null;
}

const AMOUNT_RE = new RegExp(
  [
    `\\b${COUNT_TOKEN}\\s+(?:pills?|tablets?|caplets?|capsules?|tabs?|doses?|pastillas?|tabletas?)\\b`,
    '\\b\\d{2,5}\\s*(?:mg|milligrams?|miligramos?)\\b',
    '\\b(?:every|cada)\\s+\\S+\\s*(?:hours?|hrs?|horas?)\\b',
    '\\btoo (?:many|much)\\b',
    '\\boverdos',
    '\\bsobredosis\\b',
    '\\bdemasiad[oa]s?\\b',
    '\\bdouble(?:d)?\\b',
    '\\bextra (?:pill|dose|tablet)s?\\b',
    // R1 final N-01: "I took my antibiotic twice by mistake".
    '\\btwice\\b',
    '\\bdos veces\\b',
    // "I took 10 Advil", "I've been taking 3 a day": a count after a taking word.
    '\\b(?:took|taken|taking|had|swallowed)\\b[^.?!]{0,20}?\\b\\d{1,3}\\b',
    '(?:tomé|tome|tomando)\\s+\\d{1,3}\\b',
  ].join('|'),
  'i'
);

/** Any statement about how much or how often of a medicine (the normal path decides). */
export function mentionsMedicineAmount(text: string): boolean {
  return AMOUNT_RE.test(normalize(text ?? ''));
}

/**
 * R1-09: the one place for an acetaminophen overdose alert (L17), or null, for
 * the create_escalation acknowledgement: an alert that names acetaminophen
 * (Tylenol) and is a dosing-error alert, or whose words read as an overdose.
 */
export function edOverdoseDestinationLine(input: {
  promptType: string;
  patientMessage?: string | null;
  reason?: string | null;
}): string | null {
  const text = [input.patientMessage, input.reason].filter((t): t is string => typeof t === 'string').join('. ');
  if (!mentionsAcetaminophen(text)) return null;
  if (input.promptType === 'medication-dosing-error' || detectAcetaminophenOverdose(text)) return ED_POISON_CONTROL_LINE_EN;
  return null;
}
