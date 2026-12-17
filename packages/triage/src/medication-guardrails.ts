/**
 * HF medication guardrails (CTP #3 Block 3.1, 2026-08-28).
 *
 * Dr. Jawad, Aug 21, offering to write this table: "I can write up each med
 * that is usually given for heart failure, and next to it build some guardrails
 * of what happens when you miss that med." And on why Heather's current
 * shorthand is wrong: "It said your heart failure pill and labeled the Entresto
 * as that... GDMTs, there's four or five under them... singling out Entresto as
 * the heart failure drug is probably inaccurate."
 *
 * Two hard rules, both enforced here rather than trusted to the prompt:
 *
 * 1. THE REVIEW GATE. A row is invisible to the patient-facing prompt until a
 *    clinician sets `reviewed_by`. Unreviewed rows load, validate, and show in
 *    the admin UI with a badge — and go nowhere near the model. This is what
 *    lets Nadine commit a half-finished table at any point without it reaching
 *    a patient.
 *
 * 2. FAIL LOUDLY. A malformed row throws at load rather than being skipped. A
 *    silently dropped medication is how a patient stops being asked about their
 *    blood thinner, and nobody finds out until a session like Aug 21.
 *
 * Validation is hand-rolled: this repo has no zod and no YAML parser (see
 * clinical/README.md for why the file is JSON), and the schema is small enough
 * that a dependency would cost more than it saves.
 */

export const GUARDRAIL_CLASSES = [
  'loop_diuretic',
  'arni',
  'ace_arb',
  'beta_blocker',
  'mra',
  'sglt2',
  'antiplatelet',
  'anticoagulant',
  'antiarrhythmic',
  'statin',
  'other',
] as const;
export type GuardrailClass = (typeof GUARDRAIL_CLASSES)[number];

export const MISSED_DOSE_RISKS = ['low', 'moderate', 'high'] as const;
export type MissedDoseRisk = (typeof MISSED_DOSE_RISKS)[number];

export interface GuardrailMissedDose {
  one_day: MissedDoseRisk;
  several_days: MissedDoseRisk;
  watch_for: string[];
  probes: string[];
}

export interface MedicationGuardrailRow {
  generic: string;
  brands: string[];
  rxnorm_cui: string | null;
  class: GuardrailClass;
  plain_name: string;
  plain_purpose: string;
  class_phrase: string;
  missed_dose: GuardrailMissedDose;
  escalation_hint: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

export interface MedicationGuardrailFile {
  version: number;
  note?: string;
  rows: MedicationGuardrailRow[];
}

/**
 * The phrase this whole block exists to prevent. Dr. Jawad flagged it by name:
 * no single drug is "the heart failure pill" when GDMT spans four or five
 * classes. Pinned by test against every row's spoken fields.
 */
export const FORBIDDEN_CLASS_PHRASES = [
  'the heart failure pill',
  'your heart failure pill',
  'the heart failure medication',
  'the heart pill',
] as const;

class GuardrailSchemaError extends Error {
  constructor(rowIndex: number, field: string, detail: string) {
    super(`hf_medication_guardrails row ${rowIndex} (${field}): ${detail}`);
    this.name = 'GuardrailSchemaError';
  }
}

function requireString(value: unknown, index: number, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GuardrailSchemaError(index, field, 'must be a non-empty string');
  }
  return value.trim();
}

function requireStringArray(value: unknown, index: number, field: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new GuardrailSchemaError(index, field, 'must be an array of strings');
  }
  return (value as string[]).map((entry) => entry.trim()).filter(Boolean);
}

function requireRisk(value: unknown, index: number, field: string): MissedDoseRisk {
  if (!MISSED_DOSE_RISKS.includes(value as MissedDoseRisk)) {
    throw new GuardrailSchemaError(index, field, `must be one of ${MISSED_DOSE_RISKS.join(' | ')}`);
  }
  return value as MissedDoseRisk;
}

/**
 * Validate the whole file. Throws on the FIRST problem, naming the row and the
 * field, because a clinician editing this file needs to know exactly which line
 * to fix — not that "something" was wrong.
 */
export function parseMedicationGuardrails(raw: unknown): MedicationGuardrailFile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('hf_medication_guardrails: file must be a JSON object');
  }
  const file = raw as Partial<MedicationGuardrailFile>;
  if (!Array.isArray(file.rows)) {
    throw new Error('hf_medication_guardrails: "rows" must be an array');
  }

  const rows: MedicationGuardrailRow[] = (file.rows as unknown[]).map((rawRow, index) => {
    if (!rawRow || typeof rawRow !== 'object') {
      throw new GuardrailSchemaError(index, 'row', 'must be an object');
    }
    const row = rawRow as Record<string, unknown>;
    const klass = row.class;
    if (!GUARDRAIL_CLASSES.includes(klass as GuardrailClass)) {
      throw new GuardrailSchemaError(
        index,
        'class',
        `must be one of ${GUARDRAIL_CLASSES.join(' | ')}`
      );
    }
    const missed = row.missed_dose as Record<string, unknown> | undefined;
    if (!missed || typeof missed !== 'object') {
      throw new GuardrailSchemaError(index, 'missed_dose', 'must be an object');
    }

    return {
      generic: requireString(row.generic, index, 'generic').toLowerCase(),
      brands: requireStringArray(row.brands, index, 'brands'),
      rxnorm_cui: typeof row.rxnorm_cui === 'string' ? row.rxnorm_cui : null,
      class: klass as GuardrailClass,
      plain_name: requireString(row.plain_name, index, 'plain_name'),
      plain_purpose: requireString(row.plain_purpose, index, 'plain_purpose'),
      class_phrase: requireString(row.class_phrase, index, 'class_phrase'),
      missed_dose: {
        one_day: requireRisk(missed.one_day, index, 'missed_dose.one_day'),
        several_days: requireRisk(missed.several_days, index, 'missed_dose.several_days'),
        watch_for: requireStringArray(missed.watch_for, index, 'missed_dose.watch_for'),
        probes: requireStringArray(missed.probes, index, 'missed_dose.probes'),
      },
      escalation_hint: typeof row.escalation_hint === 'string' ? row.escalation_hint.trim() : '',
      reviewed_by:
        typeof row.reviewed_by === 'string' && row.reviewed_by.trim()
          ? row.reviewed_by.trim()
          : null,
      reviewed_at:
        typeof row.reviewed_at === 'string' && row.reviewed_at.trim()
          ? row.reviewed_at.trim()
          : null,
    };
  });

  // A row that names one drug as THE heart failure medicine is the exact error
  // Dr. Jawad flagged. Refuse it at load, in any spoken field.
  for (const [index, row] of rows.entries()) {
    const spoken = `${row.plain_name} ${row.class_phrase} ${row.plain_purpose}`.toLowerCase();
    for (const phrase of FORBIDDEN_CLASS_PHRASES) {
      if (spoken.includes(phrase)) {
        throw new GuardrailSchemaError(
          index,
          'class_phrase',
          `must not call any single drug "${phrase}" — GDMT spans several classes`
        );
      }
    }
  }

  return { version: typeof file.version === 'number' ? file.version : 1, note: file.note, rows };
}

/**
 * THE REVIEW GATE. Only rows a clinician has signed may reach the prompt.
 *
 * Deliberately a separate function from the parser, so there is exactly one
 * place that decides what the model may see, and it can be tested directly.
 */
export function reviewedRows(file: MedicationGuardrailFile): MedicationGuardrailRow[] {
  return file.rows.filter((row) => Boolean(row.reviewed_by));
}

/** Everything the admin UI shows, including unreviewed rows with their badge. */
export function rowsForAdmin(
  file: MedicationGuardrailFile
): Array<MedicationGuardrailRow & { reviewed: boolean }> {
  return file.rows.map((row) => ({ ...row, reviewed: Boolean(row.reviewed_by) }));
}

/** Match a medication on file to a guardrail row: generic, brand, or CUI. */
export function findGuardrailForMedication(
  rows: MedicationGuardrailRow[],
  medication: { name?: string | null; rxnormCui?: string | null }
): MedicationGuardrailRow | null {
  const name = (medication.name ?? '').trim().toLowerCase();
  const cui = (medication.rxnormCui ?? '').trim();
  if (cui) {
    const byCui = rows.find((row) => row.rxnorm_cui && row.rxnorm_cui === cui);
    if (byCui) return byCui;
  }
  if (!name) return null;
  return (
    rows.find(
      (row) =>
        row.generic === name ||
        name.includes(row.generic) ||
        row.brands.some((brand) => {
          const lowered = brand.toLowerCase();
          return lowered === name || name.includes(lowered);
        })
    ) ?? null
  );
}

/**
 * The enrichment block, built at enrollment time (not on a voice turn — same
 * posture as DailyMed). Only reviewed rows for medications this patient is
 * actually on.
 */
export function buildGuardrailPromptBlock(
  rows: MedicationGuardrailRow[],
  language: 'en' | 'es' = 'en'
): string {
  if (rows.length === 0) return '';
  const lines = rows.map((row) => {
    const brands = row.brands.length ? ` (also called ${row.brands.join(', ')})` : '';
    return `- ${row.generic}${brands}: say "${row.class_phrase}". ${row.plain_purpose} If missed — one day: ${row.missed_dose.one_day} risk; several days: ${row.missed_dose.several_days} risk. Watch for: ${row.missed_dose.watch_for.join('; ')}.${row.missed_dose.probes.length ? ` Ask: ${row.missed_dose.probes.map((p) => `"${p}"`).join(' or ')}` : ''}`;
  });

  if (language === 'es') {
    return [
      '=== GUÍA DE MEDICAMENTOS (revisada por su equipo clínico) ===',
      '- Nunca llame a un solo medicamento "la pastilla del corazón": use la frase de clase indicada.',
      '- Si el paciente usa el nombre comercial, confírmelo con ese nombre, no solo con el genérico.',
      ...lines,
    ].join('\n');
  }
  return [
    '=== MEDICATION GUARDRAILS (clinician-reviewed) ===',
    '- NEVER call one drug "the heart failure pill" — several classes are heart failure medicines. Use the class phrase given for each one.',
    '- When the patient uses a brand name, confirm with the brand name they used, not only the generic ("Entresto, the one also called sacubitril-valsartan").',
    ...lines,
  ].join('\n');
}
