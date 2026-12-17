/**
 * ED enrollment: does the condition the RA picked match what the papers say?
 * (ED pilot program, WS-D, PLAN 6.4.5, F5, scenario S5.)
 *
 * With FEATURE_ED_CALL_PLAN off the RA still picks the condition, and on Oct 16 a
 * headache paper and an abdominal pain (fibroids) paper were both enrolled as
 * "infection", so Heather told them "they found an infection". This is a
 * deterministic check (no model call) on the papers' text already in the form:
 * the diagnosis field, the narrative for a chief complaint, and the medicines
 * field for an antibiotic started. It only warns; the RA decides.
 *
 * Read order, first hit wins (the server's call-plan detector reads the papers
 * the same way, and a parity test in apps/api/src/lib/call-plan/__tests__ keeps
 * the two in step):
 *  1. the diagnosis field (and "Diagnosis:" lines in the narrative);
 *  2. the chief complaint ("You came to the emergency department with ...");
 *  3. signals: an antibiotic in the medicines; a negative CT of the abdomen and
 *     pelvis or a negative right upper quadrant ultrasound; negative troponins
 *     with a normal chest X-ray.
 * Pure: no React, no network, no storage.
 */

export type EdConditionPick = 'abdominal_pain_normal_workup' | 'chest_pain_normal_workup' | 'infection_antibiotics';
export type PapersConditionFamily = 'abdominal' | 'chest' | 'infection' | 'other';

export interface PapersConditionText {
  /** The Diagnosis / Condition field (filled from the papers by the scan or the upload, or typed). */
  diagnosis?: string;
  /** Narrative text from the papers (discharge instructions, brief narrative). */
  narrative?: string;
  /** The discharge medications field (antibiotic signal only). */
  medicines?: string;
}

export interface PapersConditionRead {
  family: PapersConditionFamily;
  /** What the papers call it, in their own words where they name it. */
  label: string;
  source: 'diagnosis' | 'chief_complaint' | 'signal';
  /** The page words it was read from (the diagnosis or complaint part, or the signal's line). */
  quote: string;
}

const FAMILY_OF_PICK: Record<EdConditionPick, PapersConditionFamily> = {
  abdominal_pain_normal_workup: 'abdominal',
  chest_pain_normal_workup: 'chest',
  infection_antibiotics: 'infection',
};

const CHEST_WORDS = ['chest pain', 'chest pressure', 'chest discomfort', 'dolor de pecho', 'dolor toracico'];
const ABDOMINAL_WORDS = ['abdominal pain', 'belly pain', 'stomach pain', 'dolor abdominal'];
const INFECTION_WORDS = [
  'uti', 'urinary tract', 'cystitis', 'bladder infection', 'pyelo', 'pyelonephritis', 'kidney infection', 'cellulitis',
  'skin infection', 'pneumonia', 'cap', 'neumonia', 'celulitis',
];
const BARE_INFECTION_WORDS = ['infection', 'infeccion'];
const ANTIBIOTIC_WORDS = [
  'antibiotic', 'antibiotics', 'amoxicillin', 'augmentin', 'penicillin', 'dicloxacillin', 'cephalexin', 'keflex',
  'cefadroxil', 'cefuroxime', 'cefdinir', 'cefpodoxime', 'ceftriaxone', 'azithromycin', 'zithromax', 'doxycycline',
  'ciprofloxacin', 'cipro', 'levofloxacin', 'nitrofurantoin', 'macrobid', 'fosfomycin', 'trimethoprim',
  'sulfamethoxazole', 'bactrim', 'clindamycin', 'metronidazole', 'flagyl', 'linezolid', 'amoxicilina', 'cefalexina',
];

/** Lowercase, accents off, every run of non-letters/digits one space (same folding as the scan). */
function fold(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function hasPhrase(folded: string, phrase: string): boolean {
  const p = fold(phrase);
  return p.length > 0 && ` ${folded} `.includes(` ${p} `);
}

function hasAny(text: string, phrases: readonly string[]): boolean {
  const folded = fold(text);
  return phrases.some((p) => hasPhrase(folded, p));
}

function withoutParentheses(text: string): string {
  return text.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

function splitParts(text: string): string[] {
  return text
    .split(/[;,\n]|\s+-\s+/)
    .map((p) => p.trim().replace(/[.:]+$/, '').trim())
    .filter((p) => p.length > 0 && p.length <= 120);
}

/** A cue that what follows (or, for the after-forms, what came before) is NOT the diagnosis. */
const NEGATION_CUE = /\b(ruled out|excluded|unlikely|negative for|negative|rule out|r\/o|no evidence of|without|not|no|denies)\b/i;
const NEGATION_AFTER = new Set(['ruled out', 'excluded', 'unlikely', 'negative']);

/**
 * The words of a diagnosis part that name the diagnosis (the server's rule,
 * apps/api/src/lib/call-plan/detect-condition.ts): parentheses go, a negated
 * tail goes, and a part that is all negation ("UTI ruled out") names nothing.
 */
export function positiveDiagnosisText(part: string): string {
  const text = withoutParentheses(part);
  const cue = NEGATION_CUE.exec(text);
  if (!cue) return text;
  if (NEGATION_AFTER.has(cue[1].toLowerCase())) return '';
  return text.slice(0, cue.index).replace(/[\s,;:-]+$/, '').trim();
}

/** The family a diagnosis part names by its own words (no signals), never a negated or bracketed one. */
function familyOfWords(text: string): PapersConditionFamily | null {
  const t = positiveDiagnosisText(text);
  if (!t) return null;
  if (hasAny(t, INFECTION_WORDS)) return 'infection';
  if (hasAny(t, CHEST_WORDS)) return 'chest';
  if (hasAny(t, ABDOMINAL_WORDS)) return 'abdominal';
  return null;
}

const DIAGNOSIS_LINE = /^\s*[-*•]?\s*(?:your\s+|today'?s\s+(?:visit\s+)?|visit\s+|discharge\s+|final\s+|primary\s+|principal\s+|ed\s+)?(?:diagnosis|diagnoses|impression|diagn[oó]stico)\s*:\s*(.+)$/i;
const DIAGNOSED_WITH = /\bdiagnosed with\s+([^.;\n]+)/i;
const CHIEF_COMPLAINT_LINE = /^\s*[-*•]?\s*(?:chief complaint|reason for (?:your )?visit|motivo de (?:la )?visita)\s*:\s*(.+)$/i;
const CAME_WITH = /\b(?:came to the emergency (?:department|room) with|(?:were\s+)?seen in the emergency (?:department|room) for(?: symptoms of)?|(?:ed|er|emergency department) visit for)\s+([^.;\n]+)/i;
const NEGATIVE_RESULT = /\b(normal|negative|did not show|didn t show|no acute|no evidence|unremarkable|reassuring|was clear|were clear)\b/;
const CT_ABDOMEN = /\b(ct|cat scan|computed tomography)\b.*\b(abdomen|abdominal|pelvis|belly)\b|\b(abdomen|abdominal|pelvis|belly)\b.*\b(ct|cat scan)\b/;
const RUQ_ULTRASOUND = /\b(right upper quadrant|ruq)\b.*\bultrasound\b|\bultrasound\b.*\b(right upper quadrant|ruq|gallbladder)\b/;

/** "Urinary Tract Infection (UTI)" -> "urinary tract infection (UTI)": Title Case words lowered, acronyms kept. */
function asLabel(text: string): string {
  const words = text.trim().split(/\s+/).map((w) => (/^[A-Z][a-z'’-]*[.,:;)]*$/.test(w) ? w.toLowerCase() : w));
  const label = words.join(' ');
  return label.length <= 60 ? label : `${label.slice(0, 57).replace(/\s+\S*$/, '')}...`;
}

function fromParts(parts: string[], antibiotic: boolean, source: PapersConditionRead['source']): PapersConditionRead | null {
  if (parts.length === 0) return null;
  // A part that names one of the three families wins over one that does not.
  for (const part of parts) {
    const family = familyOfWords(part);
    if (family) return { family, label: asLabel(part), source, quote: part };
  }
  // Only "infection", with an antibiotic started: the infection family, in the papers' words.
  if (antibiotic) {
    const bare = parts.find((p) => hasAny(positiveDiagnosisText(p), BARE_INFECTION_WORDS));
    if (bare) return { family: 'infection', label: asLabel(bare), source, quote: bare };
  }
  const named = parts.find((p) => positiveDiagnosisText(p).length > 0);
  return named ? { family: 'other', label: asLabel(named), source, quote: named } : null;
}

function capture(lines: string[], ...patterns: RegExp[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    for (const re of patterns) {
      const m = re.exec(line);
      if (m) {
        out.push(...splitParts(m[1]));
        break;
      }
    }
  }
  return out;
}

/** What condition the papers name, or null when the form holds nothing to read. */
export function readConditionFromPapers(text: PapersConditionText): PapersConditionRead | null {
  const narrativeLines = (text.narrative ?? '').split(/\r?\n/);
  const antibiotic = hasAny(text.medicines ?? '', ANTIBIOTIC_WORDS);

  const diagnosisParts = [...splitParts(text.diagnosis ?? ''), ...capture(narrativeLines, DIAGNOSIS_LINE, DIAGNOSED_WITH)];
  const byDiagnosis = fromParts(diagnosisParts, antibiotic, 'diagnosis');
  if (byDiagnosis) return byDiagnosis;

  const byComplaint = fromParts(capture(narrativeLines, CHIEF_COMPLAINT_LINE, CAME_WITH), antibiotic, 'chief_complaint');
  if (byComplaint) return byComplaint;

  if (antibiotic) {
    const line = (text.medicines ?? '').split(/\r?\n/).find((l) => hasAny(l, ANTIBIOTIC_WORDS)) ?? '';
    return { family: 'infection', label: 'an infection treated with antibiotics', source: 'signal', quote: line.trim() };
  }
  const folded = narrativeLines.map(fold);
  const ctAt = folded.findIndex((l) => (CT_ABDOMEN.test(l) || RUQ_ULTRASOUND.test(l)) && NEGATIVE_RESULT.test(l));
  if (ctAt >= 0) return { family: 'abdominal', label: 'abdominal pain', source: 'signal', quote: narrativeLines[ctAt].trim() };
  const tropAt = folded.findIndex((l) => /\btroponins?\b/.test(l) && NEGATIVE_RESULT.test(l));
  const xray = folded.some((l) => /\b(chest x ray|chest xray|cxr|chest radiograph)\b/.test(l) && NEGATIVE_RESULT.test(l));
  if (tropAt >= 0 && xray) return { family: 'chest', label: 'chest pain', source: 'signal', quote: narrativeLines[tropAt].trim() };
  return null;
}

/**
 * "The papers look like <label>. Check the condition before you enroll." when the
 * papers name a different condition than the pick, else null (no pick, nothing to
 * read, or they agree).
 */
export function edConditionMismatchWarning(pick: string, text: PapersConditionText): string | null {
  const pickFamily = FAMILY_OF_PICK[pick as EdConditionPick];
  if (!pickFamily) return null;
  const read = readConditionFromPapers(text);
  if (!read || read.family === pickFamily) return null;
  return `The papers look like ${read.label}. Check the condition before you enroll.`;
}

// ---------------------------------------------------------------------------
// With the call plan switch on (FEATURE_ED_CALL_PLAN, PLAN 6.4.5): the picker
// becomes "Heather read: ..." with a Change link, and an explicit change is the
// RA's override (RA edits win).
// ---------------------------------------------------------------------------

const PICK_OF_FAMILY: Partial<Record<PapersConditionFamily, EdConditionPick>> = {
  abdominal: 'abdominal_pain_normal_workup',
  chest: 'chest_pain_normal_workup',
  infection: 'infection_antibiotics',
};

/** "Heather read: headache (from "Headache, tension type")." */
export function heatherReadLine(read: PapersConditionRead): string {
  const quote = read.quote.trim();
  return quote ? `Heather read: ${read.label} (from "${quote}")` : `Heather read: ${read.label}`;
}

/** The study group to pre-select from what the papers say; null when they name none of the three. */
export function autoPickFor(read: PapersConditionRead | null): EdConditionPick | null {
  return read ? (PICK_OF_FAMILY[read.family] ?? null) : null;
}

/**
 * The RA's override for `caseContext.callPlanCondition`: only when the RA changed
 * the pick away from a study group the papers name. A pick for papers that name
 * none of the three (a headache) is not an override: the plan stays with the papers.
 */
export function callPlanConditionOverride(input: {
  read: PapersConditionRead | null;
  pick: string;
  changedByRa: boolean;
}): { whereToGoConditionId: EdConditionPick; by: 'ra' } | null {
  const pickFamily = FAMILY_OF_PICK[input.pick as EdConditionPick];
  if (!input.changedByRa || !pickFamily || !input.read || input.read.family === 'other') return null;
  if (input.read.family === pickFamily) return null;
  return { whereToGoConditionId: input.pick as EdConditionPick, by: 'ra' };
}

/**
 * R1 WSD-P1-3: the warning shown when the RA changes the pick away from the
 * group the papers name. Heather follows the pick, so the RA sees that before
 * enrolling, and the plan never says the papers name it.
 */
export function callPlanOverrideWarning(input: {
  read: PapersConditionRead | null;
  pick: string;
  changedByRa: boolean;
  pickLabel: string;
}): string | null {
  if (!callPlanConditionOverride(input) || !input.read) return null;
  return `The papers read ${input.read.label}. Heather will follow your pick, ${input.pickLabel}, and will not say the papers name it. Check this before you enroll.`;
}
