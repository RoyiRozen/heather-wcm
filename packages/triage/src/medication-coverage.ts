/**
 * Medication walk coverage (CTP #3 Block 3.2, 2026-08-28).
 *
 * Dr. Jawad's Aug 21 call: Heather offered "new ones first or all of them",
 * walked the new ones, then asked "are you taking your other usual heart
 * medicines?" — and never named clopidogrel until the patient raised it
 * herself. Her verdict on that question: "the health literacy is very low...
 * we have to study the language of the patient." For this population "your
 * usual medicines" is not a question; it is a prompt to say yes.
 *
 * So coverage is tracked per medication, by name, and the call cannot end with
 * a medication still unasked — unless the patient declined the walk, which is
 * always their right.
 *
 * Two design points worth keeping:
 *
 * - `skipped_by_patient` is a first-class state, not a failure. A patient who
 *   says "I don't want to go through all of them" has answered; recording that
 *   honestly is better than a gate that traps them on the phone.
 * - A long list is split across calls rather than force-marched in one. Dr.
 *   Jawad's own pacing note ("name ONE medicine per turn, then stop and wait")
 *   makes a 12-medication walk a 12-minute call, which nobody finishes.
 *
 * Pure — no DB, no model.
 */

export const MEDICATION_COVERAGE_STATUSES = [
  'not_asked',
  'asked',
  'answered',
  'skipped_by_patient',
] as const;
export type MedicationCoverageStatus = (typeof MEDICATION_COVERAGE_STATUSES)[number];

export type MedicationWalkGroup = 'new' | 'changed' | 'continuing';

export interface MedicationCoverageEntry {
  medicationId: string;
  medicationName: string;
  /** What the patient calls it, when a guardrail row supplies one. */
  plainName?: string | null;
  brands?: string[];
  group: MedicationWalkGroup;
  status: MedicationCoverageStatus;
}

/** New before changed before continuing — the order a discharge conversation follows. */
const GROUP_ORDER: Record<MedicationWalkGroup, number> = {
  new: 0,
  changed: 1,
  continuing: 2,
};

/**
 * How many medications one call may walk before the rest carry forward.
 *
 * Eight is a judgement call, not a clinical constant: at one medication per
 * turn with a real pause between each, eight is already several minutes of a
 * check-in that also has symptoms, weight, and fluids to cover.
 */
export const MAX_MEDICATIONS_PER_CALL = 8;

export function buildCoverageChecklist(
  medications: Array<{
    id: string;
    medicationName: string;
    plainName?: string | null;
    brands?: string[];
    group?: MedicationWalkGroup;
  }>,
  options: { carriedForwardIds?: string[] } = {}
): MedicationCoverageEntry[] {
  const carried = new Set(options.carriedForwardIds ?? []);
  return [...medications]
    .map((medication) => ({
      medicationId: medication.id,
      medicationName: medication.medicationName,
      plainName: medication.plainName ?? null,
      brands: medication.brands ?? [],
      group: medication.group ?? 'continuing',
      status: 'not_asked' as MedicationCoverageStatus,
    }))
    .sort((a, b) => {
      // Anything carried forward from last call is asked FIRST — it is the
      // thing we already failed to cover once.
      const aCarried = carried.has(a.medicationId) ? 0 : 1;
      const bCarried = carried.has(b.medicationId) ? 0 : 1;
      if (aCarried !== bCarried) return aCarried - bCarried;
      return GROUP_ORDER[a.group] - GROUP_ORDER[b.group];
    });
}

/** The medications this call should attempt, and the ones deferred to the next. */
export function splitWalkForCall(
  checklist: MedicationCoverageEntry[],
  maxPerCall: number = MAX_MEDICATIONS_PER_CALL
): { thisCall: MedicationCoverageEntry[]; carryForward: MedicationCoverageEntry[] } {
  return {
    thisCall: checklist.slice(0, maxPerCall),
    carryForward: checklist.slice(maxPerCall),
  };
}

export function markCoverage(
  checklist: MedicationCoverageEntry[],
  medicationId: string,
  status: MedicationCoverageStatus
): MedicationCoverageEntry[] {
  return checklist.map((entry) =>
    entry.medicationId === medicationId ? { ...entry, status } : entry
  );
}

/** The patient declined the walk: everything still open becomes their choice. */
export function markRemainingSkippedByPatient(
  checklist: MedicationCoverageEntry[]
): MedicationCoverageEntry[] {
  return checklist.map((entry) =>
    entry.status === 'not_asked' || entry.status === 'asked'
      ? { ...entry, status: 'skipped_by_patient' as MedicationCoverageStatus }
      : entry
  );
}

export function remainingMedications(
  checklist: MedicationCoverageEntry[]
): MedicationCoverageEntry[] {
  return checklist.filter((entry) => entry.status === 'not_asked');
}

/**
 * How the tool result tells the model what is left — BY NAME.
 *
 * Naming them is the entire fix. "Are you taking your other usual heart
 * medicines?" is what let clopidogrel disappear.
 */
export function buildRemainingMedicationsHint(
  checklist: MedicationCoverageEntry[],
  language: 'en' | 'es' = 'en'
): string {
  const remaining = remainingMedications(checklist);
  if (remaining.length === 0) {
    return language === 'es'
      ? 'Todos los medicamentos de la lista quedaron cubiertos.'
      : 'Every medication on the list has been covered.';
  }
  const names = remaining.map((entry) => {
    const plain = entry.plainName ? `${entry.plainName}, ` : '';
    const brand = entry.brands && entry.brands.length ? ` (also called ${entry.brands[0]})` : '';
    return `${plain}${entry.medicationName}${brand}`;
  });
  return language === 'es'
    ? `Faltan por preguntar, uno por uno: ${names.join('; ')}.`
    : `Still to ask, one at a time: ${names.join('; ')}.`;
}

/**
 * May the call end?
 *
 * `false` only when medications remain unasked AND the patient has not asked to
 * go and has not declined the walk. The exemptions mirror the existing
 * protocol-completion gate: never hold a patient on the line to finish a list.
 */
export function medicationWalkAllowsEnd(input: {
  checklist: MedicationCoverageEntry[];
  patientDeclinedWalk: boolean;
  patientRequestedEnd: boolean;
  emergency: boolean;
}): { allowed: boolean; message: string } {
  if (input.emergency || input.patientRequestedEnd || input.patientDeclinedWalk) {
    return { allowed: true, message: '' };
  }
  const remaining = remainingMedications(input.checklist);
  if (remaining.length === 0) return { allowed: true, message: '' };
  return {
    allowed: false,
    message: `Do not end the call yet — these medications have not been asked about: ${remaining
      .map((entry) => entry.medicationName)
      .join(', ')}. Ask about them one at a time, by name. If the patient does not want to go through them, say so and mark them skipped.`,
  };
}

/** The three-way summary the care team reads after the call. */
export function summarizeCoverage(checklist: MedicationCoverageEntry[]): {
  covered: string[];
  skipped: string[];
  notReached: string[];
  text: string;
} {
  const covered = checklist
    .filter((entry) => entry.status === 'answered')
    .map((entry) => entry.medicationName);
  const skipped = checklist
    .filter((entry) => entry.status === 'skipped_by_patient')
    .map((entry) => entry.medicationName);
  const notReached = checklist
    .filter((entry) => entry.status === 'not_asked' || entry.status === 'asked')
    .map((entry) => entry.medicationName);

  const parts: string[] = [];
  if (covered.length) parts.push(`Covered: ${covered.join(', ')}.`);
  if (skipped.length) parts.push(`Patient declined to review: ${skipped.join(', ')}.`);
  if (notReached.length) parts.push(`Not reached this call: ${notReached.join(', ')}.`);
  return { covered, skipped, notReached, text: parts.join(' ') };
}

/** Prompt block (flag ON only). */
export function buildMedicationWalkBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== REPASO COMPLETO DE MEDICAMENTOS ===',
      '- Nombre CADA medicamento de la lista, uno por turno: primero los nuevos, luego los que cambiaron, luego los de siempre.',
      '- Diga el nombre común y el comercial ("su anticoagulante, clopidogrel, también llamado Plavix"). NUNCA pregunte "¿está tomando sus otras medicinas del corazón?" — con baja alfabetización en salud eso solo produce un sí.',
      '- Si el paciente no quiere repasarlos todos, respételo: márquelos como omitidos por decisión suya y siga.',
    ].join('\n');
  }
  return [
    '=== FULL MEDICATION WALK ===',
    '- Name EVERY medication on the list, one per turn: new ones first, then changed, then the ones they have been taking all along.',
    '- Say the plain name and the brand ("your blood thinner, clopidogrel, also called Plavix"). NEVER ask "are you taking your other usual heart medicines?" — with low health literacy that question only produces a yes, and it is how a blood thinner gets missed entirely.',
    '- If the patient does not want to go through all of them, respect that: say so plainly, mark the rest as skipped, and move on. Never hold them on the line to finish a list.',
  ].join('\n');
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * FEATURE_MED_GUARDRAILS. OFF (default) = the medication walk prompt is exactly
 * what shipped before this block. Parsed inline for the same reason as
 * FEATURE_PROBE_SPECIFICS: packages/models and packages/triage do not import
 * the API's feature-flags module. Registered there and in .env.example so it
 * still shows on /health.
 */
export function isMedGuardrailsEnabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.FEATURE_MED_GUARDRAILS || '').trim().toLowerCase());
}
