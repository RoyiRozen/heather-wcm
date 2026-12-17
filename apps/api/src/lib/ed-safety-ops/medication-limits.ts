/**
 * Safe daily limits (ED pilot program 2026-10-16, PLAN 6.6.7, D19, F8), behind
 * ED_SAFETY_OPS. On Oct 16 Heather said "I can't guess the safe maximum from
 * here. What does the bottle label say?"; the team: the 4,000 mg acetaminophen
 * limit is normal knowledge, say it.
 *
 * Data: clinical/ed_medication_limits.v1.json, derived from Brock's medication
 * reference (`commonAdultDosage`); a test pins every number to its source
 * string. `reviewedBy` is a draft (Royi's decision); the loader requires it to
 * be non-empty and falls back to today's amounts line when the file is missing
 * or invalid (fail closed to today's behavior, never to no amounts rule).
 *
 * The amounts line it renders (L16, L17; O8, O16):
 *  - each OTC maximum said ONCE, in milligrams, never as pill counts; a dose on
 *    the papers wins;
 *  - overdose = above the LOWEST of the papers' dose, the label (when known)
 *    and the limit. Acetaminophen: Poison Control (L17). Other medicines:
 *    today's "stop and call their doctor or pharmacist now" (O16). Both call
 *    create_escalation. Never less sensitive than today's check (the label).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveEdKnowledgeRepoRoot } from '../ed-knowledge';
import { createLogger } from '../../../../../packages/common/src/logger';

const logger = createLogger('ed-medication-limits');

export interface EdMedicationLimit {
  id: string;
  names: string[];
  otcMaxMgPer24h?: number;
  reducedMaxMgPer24h?: number;
  reducedWhen?: string;
  prescribedMaxMgPer24h?: number;
  maxDays?: number;
  doseMg?: number;
  timesPerDay?: number;
  overdosePath: 'poison_control' | 'stop_and_call';
  sourceRowId: string;
  sourceText: string;
  say: { en: string; es: string };
  sayReduced?: { en: string; es: string };
}

export interface EdMedicationLimits {
  schema: 'ed_medication_limits';
  version: string;
  reviewedBy: string;
  edClinicianReview: string;
  limits: EdMedicationLimit[];
}

export const ED_MEDICATION_LIMITS_PATH = resolve(
  resolveEdKnowledgeRepoRoot(__dirname),
  'clinical/ed_medication_limits.v1.json'
);

export function validateEdMedicationLimits(raw: unknown): EdMedicationLimits {
  const file = raw as EdMedicationLimits;
  if (!file || file.schema !== 'ed_medication_limits') throw new Error('ed_medication_limits: wrong or missing schema');
  if (!file.reviewedBy?.trim()) throw new Error('ed_medication_limits: reviewedBy is empty');
  if (!Array.isArray(file.limits) || file.limits.length === 0) throw new Error('ed_medication_limits: no limits');
  for (const l of file.limits) {
    if (!l.id || !Array.isArray(l.names) || !l.names.length) throw new Error(`ed_medication_limits: ${l.id} has no names`);
    if (!l.sourceRowId || !l.sourceText) throw new Error(`ed_medication_limits: ${l.id} has no source`);
    if (!l.say?.en?.trim() || !l.say?.es?.trim()) throw new Error(`ed_medication_limits: ${l.id} has no line`);
    if (l.overdosePath !== 'poison_control' && l.overdosePath !== 'stop_and_call') {
      throw new Error(`ed_medication_limits: ${l.id} has no overdose path`);
    }
    if (l.otcMaxMgPer24h === undefined && l.maxDays === undefined) throw new Error(`ed_medication_limits: ${l.id} has no limit`);
    if (/[\u2013\u2014]/.test(`${l.say.en}${l.say.es}${l.sayReduced?.en ?? ''}${l.sayReduced?.es ?? ''}`)) {
      throw new Error(`ed_medication_limits: ${l.id} line has a long dash`);
    }
  }
  return file;
}

let cached: EdMedicationLimits | null | undefined;

export function loadEdMedicationLimits(path = ED_MEDICATION_LIMITS_PATH): EdMedicationLimits | null {
  if (path === ED_MEDICATION_LIMITS_PATH && cached !== undefined) return cached;
  let out: EdMedicationLimits | null = null;
  try {
    out = validateEdMedicationLimits(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    // R2 P2-15: never silent. The default file is cached, so this logs once
    // per process; the callers keep today's lines (fail toward today).
    logger.error('ED medication limits file could not be loaded; today\'s medicine lines are used', error, {
      callflowEvent: 'ed_medication_limits.load_failed',
      defaultPath: path === ED_MEDICATION_LIMITS_PATH,
    });
    out = null;
  }
  if (path === ED_MEDICATION_LIMITS_PATH) cached = out;
  return out;
}

/** Test seam. */
export function resetEdMedicationLimitsCache(): void {
  cached = undefined;
}

const POISON_CONTROL_LINE_EN = `"Please call Poison Control now at 1-800-222-1222. They'll tell you exactly what to do."`;
const POISON_CONTROL_LINE_ES = `"Por favor, llame ahora a Control de Envenenamientos (Poison Control) al 1-800-222-1222. Le dirán exactamente qué hacer."`;

/**
 * The ED_SAFETY_OPS amounts line (replaces ED_MEDICINE_AMOUNTS_* at render
 * time). Null when the limits file is unavailable: the caller keeps today's line.
 */
/** "For acetaminophen (Tylenol)" from a limit row's names (first = generic, rest = brands). */
function limitLabel(limit: { names: string[] }, lang: 'en' | 'es'): string {
  const cap = (n: string) => (n.length <= 3 ? n.toUpperCase() : n.charAt(0).toUpperCase() + n.slice(1));
  const [generic, ...brands] = limit.names;
  const brandText = brands.length ? ` (${brands.map(cap).join(', ')})` : '';
  return `${lang === 'es' ? 'Para' : 'For'} ${generic}${brandText}`;
}

export function buildEdMedicineAmountsWithLimits(
  lang: 'en' | 'es',
  limits: EdMedicationLimits | null = loadEdMedicationLimits(),
  options: { inEd?: boolean } = {}
): string | null {
  if (!limits) return null;
  const acet = limits.limits.find((l) => l.id === 'acetaminophen');
  // Nov 9, 2026 (Nadine's in-ED call: "ibuprofen, also called Motrin"): each line
  // is said after the one name already used for the medicine, so the names sit
  // outside the quote as a label ("For acetaminophen (Tylenol): ...").
  const sayLines = limits.limits.map((l) => `${limitLabel(l, lang)}: "${l.say[lang]}"`).join(' ');
  const reduced = acet?.sayReduced
    ? lang === 'es'
      ? ` Solo si dice que tiene una enfermedad del hígado o que toma alcohol con regularidad, agrega: "${acet.sayReduced.es}"`
      : ` Only if they say they have liver disease or drink alcohol regularly, add: "${acet.sayReduced.en}"`
    : '';
  const acetMax = (acet?.otcMaxMgPer24h ?? 4000).toLocaleString('en-US');
  const acetReduced = acet?.reducedMaxMgPer24h ? acet.reducedMaxMgPer24h.toLocaleString('en-US') : null;
  if (lang === 'es') {
    return (
      '- CANTIDADES DE MEDICAMENTO: Cuando diga que tomó un medicamento, sobre todo uno de venta libre para el dolor o el estómago (acetaminofén o Tylenol, ibuprofeno o Advil, antiácidos o Tums), pregunta cuánto y cada cuánto en las últimas 24 horas. Compáralo con sus instrucciones de alta. ' +
      `LÍMITES DIARIOS SEGUROS: cuando hables de uno de estos medicamentos, di su máximo UNA vez, en miligramos, nunca como número de pastillas, justo después de nombrarlo con el único nombre que usas para él (nunca dos nombres); si sus documentos indican una dosis, esa dosis manda. ${sayLines}${reduced} ` +
      'Para otros medicamentos, si los documentos solo dicen que siga la etiqueta, pregunta qué dice la etiqueta, o búscalo con lookup_medicine cuando esté disponible. Nunca inventes una dosis. ' +
      (options.inEd
        ? // R3 P2-12: in the ED the one place is the nurse or doctor.
          `SOBREDOSIS: todavía está en urgencias: si tomó más acetaminofén (Tylenol) que lo más bajo entre la dosis de sus documentos, su etiqueta (si la conoce) y ${acetMax} miligramos en 24 horas${acetReduced ? ` (${acetReduced} si tiene una enfermedad del hígado o toma alcohol con regularidad)` : ''}, o más de otro medicamento que lo más alto entre la dosis de sus documentos y su límite de arriba (su etiqueta, si no hay ninguno de los dos), dile que se lo diga ahora a su enfermera o a su médico, y llama a create_escalation.`
        : `SOBREDOSIS: si tomó más acetaminofén (Tylenol) que lo más bajo entre la dosis de sus documentos, su etiqueta (si la conoce) y ${acetMax} miligramos en 24 horas${acetReduced ? ` (${acetReduced} si tiene una enfermedad del hígado o toma alcohol con regularidad)` : ''}, di: ${POISON_CONTROL_LINE_ES} y llama a create_escalation. ` +
          // R3 P2-12 (O16): one place for another medicine: the doctor who prescribed it.
          'Para otros medicamentos por encima de lo más alto entre la dosis de sus documentos y su límite de arriba (su etiqueta, si no hay ninguno de los dos), dile que deje de tomarlo y llame ahora al consultorio de su médico, y llama a create_escalation.')
    );
  }
  return (
    '- MEDICINE AMOUNTS: When they say they took a medicine, especially an over-the-counter pain or stomach medicine (acetaminophen or Tylenol, ibuprofen or Advil, antacids or Tums), ask how much and how often in the last 24 hours. Compare with their discharge instructions. ' +
    `SAFE DAILY LIMITS: when you go over one of these medicines, say its maximum ONCE, in milligrams, never as a number of pills, right after you name it with the one name you use for it (never two names); a dose written on their papers wins. ${sayLines}${reduced} ` +
    'For other medicines, if the paperwork only says to follow the label, ask what the label says, or look it up with lookup_medicine when available. Never invent a dose. ' +
    (options.inEd
      ? // R3 P2-12: in the ED the one place is the nurse or doctor.
        `OVERDOSE: they are still in the emergency department: if they took more acetaminophen (Tylenol) than the lowest of their papers' dose, their label (if they know it) and ${acetMax} milligrams in 24 hours${acetReduced ? ` (${acetReduced} if they have liver disease or drink alcohol regularly)` : ''}, or more of another medicine than the highest of their papers' dose and its limit above (its label, if neither is known), tell them to tell their nurse or doctor now, and call create_escalation.`
      : `OVERDOSE: if they took more acetaminophen (Tylenol) than the lowest of their papers' dose, their label (if they know it) and ${acetMax} milligrams in 24 hours${acetReduced ? ` (${acetReduced} if they have liver disease or drink alcohol regularly)` : ''}, say ${POISON_CONTROL_LINE_EN} and call create_escalation. ` +
        // R3 P2-12 (O16): one place for another medicine: the doctor who prescribed it.
        // Polish round 5 N-17: the higher of their papers' dose and the limit (papers win).
        "For other medicines above the highest of their papers' dose and its limit above (its label, if neither is known), tell them to stop taking it and call their doctor's office now, and call create_escalation.")
  );
}

/**
 * TB_HOMECARE_* says "only what the documents say"; the limits are the one
 * exception (one added sentence). These two are match keys for WS-C's existing
 * stage text, which carries a long dash (written as an escape here).
 */
export const TB_HOMECARE_ONLY_DOCS_EN = 'how to take it \u2014 only what the documents say.';
export const TB_HOMECARE_ONLY_DOCS_ES = 'cómo tomarlo \u2014 solo lo que digan los documentos.';
export const TB_HOMECARE_LIMITS_EXCEPTION_EN = ' The one exception: say the SAFE DAILY LIMITS in MEDICINE AMOUNTS even when the documents do not give them.';
export const TB_HOMECARE_LIMITS_EXCEPTION_ES = ' La única excepción: di los LÍMITES DIARIOS SEGUROS de CANTIDADES DE MEDICAMENTO aunque los documentos no los den.';
