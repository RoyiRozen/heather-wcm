/**
 * Enrollment scan: protocol and ED diagnosis hints (PLAN section 3.9). Owner:
 * Agent B. Pure: no I/O, no clock, no env reads.
 *
 * Hints never select anything; the browser shows them as buttons. Every word
 * list is matched line by line with hasPhrase on folded text, so `uti` never
 * matches "routine" and an "emergency room" in a return instruction never
 * counts as an ED visit.
 */
import { foldText, hasPhrase } from './text-match';
import type { DischargeSummaryParsed, EdDiagnosisKey, ProtocolTileId, ScanHints } from './types';

const ED_SIGNALS = [
  'emergency department', 'emergency room', 'ed visit', 'er visit', 'seen in the emergency', 'ed discharge',
  'departamento de emergencia', 'sala de emergencias', 'urgencias',
];
const HF_SIGNALS = [
  'heart failure', 'chf', 'hfref', 'hfpef', 'ejection fraction', 'lvef', 'nyha', 'cardiomyopathy',
  'insuficiencia cardiaca',
];
/** A line holding one of these is a return instruction: its ED words do not count. */
const RETURN_INSTRUCTION_WORDS = ['return', 'go to', 'call', '911', 'if', 'regrese', 'vaya', 'llame', 'si'];

const DIAGNOSIS_LINE_LABELS = [
  'diagnosis', 'diagnoses', 'principal diagnosis', 'reason for visit', 'you were seen for',
  'seen in the emergency department for', 'diagnostico', 'motivo de la visita',
];
const CHEST_PAIN = ['chest pain', 'dolor de pecho', 'dolor toracico'];
const ABDOMINAL_PAIN = ['abdominal pain', 'stomach pain', 'belly pain', 'dolor abdominal'];
const INFECTION = [
  'cellulitis', 'urinary tract infection', 'uti', 'pneumonia', 'infection', 'celulitis', 'infeccion', 'neumonia',
];
const ANTIBIOTICS = [
  'cephalexin', 'keflex', 'amoxicillin', 'augmentin', 'amoxicillin-clavulanate', 'doxycycline', 'azithromycin',
  'ciprofloxacin', 'levofloxacin', 'nitrofurantoin', 'macrobid', 'trimethoprim', 'sulfamethoxazole', 'bactrim',
  'clindamycin', 'cefdinir', 'cefuroxime', 'penicillin', 'metronidazole', 'nitrofurantoina', 'cefalexina',
  'amoxicilina',
];

function anyPhrase(folded: string, phrases: readonly string[]): boolean {
  return phrases.some((p) => hasPhrase(folded, p));
}

function allLines(pageTexts: readonly string[]): string[] {
  return (pageTexts ?? []).flatMap((t) => (typeof t === 'string' ? t : '').split(/\r?\n/)).map(foldText);
}

function protocolHint(lines: readonly string[]): ProtocolTileId | null {
  let ed = false;
  let hf = false;
  for (const folded of lines) {
    if (folded.length === 0) continue;
    if (anyPhrase(folded, HF_SIGNALS)) hf = true;
    if (anyPhrase(folded, ED_SIGNALS) && !anyPhrase(folded, RETURN_INSTRUCTION_WORDS)) ed = true;
  }
  if (ed && !hf) return 'edp';
  if (hf && !ed) return 'ctp';
  return null;
}

function keptMedicines(parsed: DischargeSummaryParsed): string[] {
  return [
    ...(parsed.medications ?? []),
    ...(parsed.medicationsToStart ?? []),
    ...(parsed.medicationsToContinue ?? []),
    ...(parsed.medicationsToChange ?? []),
    ...(parsed.medicationsToStop ?? []),
  ].filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
}

/** The diagnosis keys the texts name (a set, so the same key twice counts once). */
function diagnosisKeys(texts: readonly string[], hasAntibiotic: boolean): Set<EdDiagnosisKey> {
  const keys = new Set<EdDiagnosisKey>();
  for (const text of texts) {
    const folded = foldText(text);
    if (anyPhrase(folded, CHEST_PAIN)) keys.add('chest_pain_normal_workup');
    if (anyPhrase(folded, ABDOMINAL_PAIN)) keys.add('abdominal_pain_normal_workup');
    if (hasAntibiotic && anyPhrase(folded, INFECTION)) keys.add('infection_antibiotics');
  }
  return keys;
}

/** True when the texts name any diagnosis word at all (an infection counts even without an antibiotic). */
function namesAnyDiagnosis(texts: readonly string[]): boolean {
  return texts.some((t) => {
    const folded = foldText(t);
    return anyPhrase(folded, CHEST_PAIN) || anyPhrase(folded, ABDOMINAL_PAIN) || anyPhrase(folded, INFECTION);
  });
}

function edDiagnosisHint(parsed: DischargeSummaryParsed, lines: readonly string[]): EdDiagnosisKey | null {
  const hasAntibiotic = keptMedicines(parsed).some((m) => anyPhrase(foldText(m), ANTIBIOTICS));
  const diagnoses = (parsed.diagnoses ?? []).filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
  let source: readonly string[] = diagnoses;
  if (!namesAnyDiagnosis(diagnoses)) {
    source = lines.filter((folded) => anyPhrase(folded, DIAGNOSIS_LINE_LABELS));
  }
  const keys = diagnosisKeys(source, hasAntibiotic);
  return keys.size === 1 ? [...keys][0] : null;
}

export function deriveScanHints(input: { parsed: DischargeSummaryParsed; pageTexts: string[] }): ScanHints {
  const lines = allLines(input.pageTexts);
  const parsed = (input.parsed ?? {}) as DischargeSummaryParsed;
  return { protocol: protocolHint(lines), edDiagnosis: edDiagnosisHint(parsed, lines) };
}
