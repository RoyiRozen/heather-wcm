/**
 * Enrollment scan: what attach writes (PLAN section 3.11). Owner: Agent C. Pure.
 * stripEditedSections leaves the sections the nurse edited out of BOTH the parse
 * and the suggestions, and empties the raw page text when any section was
 * edited; stripSuspiciousLines drops every line isSuspiciousLine flags.
 *
 * Why both: the parse becomes caseContext.dischargeSummary, which Heather reads
 * BEFORE the form's own caseContext keys (buildEdDischargeContextForPatient), and
 * the suggestions fill empty caseContext keys. Leaving an edited section out of
 * both means the nurse's version, written at create, is the one Heather reads.
 *
 * Inputs are never mutated; the results are deep copies.
 */
import { isSuspiciousLine } from '../discharge-photos/facts';
import { phoneKey } from '../paper-facts/verify';
import { printedPhones } from './verify';
import type { DischargeAutofillSuggestions, DischargeSummaryParsed, ScanEditedSections } from './types';

type ParsedKey = keyof DischargeSummaryParsed;
type CaseContextKey = keyof DischargeAutofillSuggestions['caseContext'];

/** Per edited section: the parse keys and the suggestion caseContext keys it removes. */
const EDITED_SECTION_KEYS: Record<
  keyof ScanEditedSections,
  { parsed: readonly ParsedKey[]; caseContext: readonly CaseContextKey[] }
> = {
  followUps: {
    parsed: ['followUp', 'followUpsStructured'],
    caseContext: ['followUp', 'followUpsStructured'],
  },
  medications: {
    parsed: [
      'medications',
      'medicationsToStart',
      'medicationsToContinue',
      'medicationsToChange',
      'medicationsToStop',
      'medicationIndications',
    ],
    caseContext: [
      'medications',
      'medicationsToStart',
      'medicationsToContinue',
      'medicationsToChange',
      'medicationsToStop',
      'medicationIndications',
    ],
  },
  warningSigns: { parsed: ['warningSymptoms'], caseContext: ['warningSymptoms'] },
  allergies: { parsed: ['allergies'], caseContext: ['allergies'] },
  diagnosis: { parsed: ['diagnoses'], caseContext: ['diagnosis'] },
};

const SECTIONS = Object.keys(EDITED_SECTION_KEYS) as Array<keyof ScanEditedSections>;

function deepCopy<T>(value: T): T {
  return structuredClone(value);
}

export function stripEditedSections(
  parsed: DischargeSummaryParsed,
  suggestions: DischargeAutofillSuggestions,
  edited?: ScanEditedSections
): { parsed: DischargeSummaryParsed; suggestions: DischargeAutofillSuggestions } {
  const outParsed = deepCopy(parsed);
  const outSuggestions = deepCopy(suggestions);
  if (!edited) return { parsed: outParsed, suggestions: outSuggestions };

  const parsedRecord = outParsed as unknown as Record<string, unknown>;
  const caseContext = (outSuggestions.caseContext ?? {}) as Record<string, unknown>;

  // The raw page text becomes caseContext.rawDocument and
  // dischargeSummary.rawText, which Heather's tools fall back to. It still says
  // what the paper said about a section the nurse changed, so when any section
  // was edited no raw paper text reaches the chart.
  if (SECTIONS.some((section) => edited[section] === true)) outParsed.rawText = '';

  for (const section of SECTIONS) {
    if (edited[section] !== true) continue;
    const keys = EDITED_SECTION_KEYS[section];
    for (const key of keys.parsed) delete parsedRecord[key];
    for (const key of keys.caseContext) delete caseContext[key];
  }

  if (edited.diagnosis === true) {
    if (outSuggestions.patient) delete outSuggestions.patient.diagnosis;
    if (outSuggestions.hfProfile) delete outSuggestions.hfProfile.comorbidities;
    const stays = outSuggestions.caseContext?.recentHospitalizations;
    if (Array.isArray(stays)) {
      outSuggestions.caseContext.recentHospitalizations = stays.map((stay) => {
        const rest = { ...stay };
        delete rest.reason;
        return rest;
      });
    }
  }

  // The narrative is written from the scan's diagnoses and follow-ups, so it
  // would carry the scan's version of a section the nurse changed. backgroundInfo
  // is the same narrative under another key.
  if (edited.diagnosis === true || edited.followUps === true) {
    delete caseContext.briefNarrative;
    delete caseContext.backgroundInfo;
    if (outSuggestions.hfProfile) delete outSuggestions.hfProfile.briefNarrative;
  }

  // The instruction text (buildInstructionText in discharge-parser.ts) is the
  // "Instruction: <text>" lines, then one "Follow-up: <text>" line per flat
  // follow-up. Heather reads it as the documented workup, so the scan's
  // follow-up lines go; the instruction lines stay.
  if (edited.followUps === true) {
    const ccText = withoutFollowUpLines(caseContext.dischargeInstructions);
    if (ccText === undefined) delete caseContext.dischargeInstructions;
    else caseContext.dischargeInstructions = ccText;
    if (outSuggestions.hfProfile) {
      const hfText = withoutFollowUpLines(outSuggestions.hfProfile.dischargeInstructions);
      if (hfText === undefined) delete outSuggestions.hfProfile.dischargeInstructions;
      else outSuggestions.hfProfile.dischargeInstructions = hfText;
    }
  }

  return { parsed: outParsed, suggestions: outSuggestions };
}

const FOLLOW_UP_LINE_PREFIX = 'Follow-up: ';

/** The instruction text without its "Follow-up: " lines; undefined when nothing is left. */
function withoutFollowUpLines(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const kept = text.split('\n').filter((line) => !line.startsWith(FOLLOW_UP_LINE_PREFIX));
  const joined = kept.join('\n');
  return joined.trim().length > 0 ? joined : undefined;
}

// ============================================================================
// PAPER_FACTS (paper-facts PLAN section 3.5): the patient's own number and the
// nurse's medicine lines, read from the patient row attach already has.
// ============================================================================

function caseContextRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    if (!value.trim()) return null;
    try {
      return caseContextRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The patient's own phone numbers from the patient row (its `phone`). */
export function patientPhonesOf(patient: Record<string, unknown> | null | undefined): string[] {
  const phone = patient?.phone;
  return typeof phone === 'string' && phone.trim().length > 0 ? [phone.trim()] : [];
}

/**
 * The nurse's medicine lines: the patient's caseContext.medications (an array
 * of lines, or one string), one line each, split on newlines.
 */
export function nurseMedicationLinesOf(patient: Record<string, unknown> | null | undefined): string[] {
  const meds = caseContextRecord(patient?.caseContext)?.medications;
  const raw = Array.isArray(meds) ? meds : typeof meds === 'string' ? [meds] : [];
  return raw
    .filter((line): line is string => typeof line === 'string')
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * The parse and the suggestions with the patient's own number removed
 * everywhere the chart write would copy it:
 *   - every structured follow-up `phone` equal to it (the parse's
 *     followUpsStructured and the suggestions' caseContext.followUpsStructured);
 *   - every printed copy of it inside a string of the suggestions'
 *     caseContext and hfProfile (the flat "Follow-up: ..." lines are copied
 *     into dischargeInstructions, backgroundInfo and briefNarrative), never
 *     suggestions.patient, which holds the patient's own phone on purpose;
 *   - every printed copy inside the parse's followUp, followUpsStructured,
 *     instructions and any other instruction-like string field. rawText is
 *     never touched.
 * They are built at extract time, while the structured list still held the
 * phone, and the chart write copies them to the case context Heather reads.
 * Each removed number counts once in `dropped`. Inputs are never mutated; the
 * results are deep copies.
 */
export function dropPatientPhonesFromFollowUps(
  parsed: DischargeSummaryParsed,
  suggestions: DischargeAutofillSuggestions,
  patientPhones: readonly string[]
): { parsed: DischargeSummaryParsed; suggestions: DischargeAutofillSuggestions; dropped: number } {
  const outParsed = deepCopy(parsed);
  const outSuggestions = deepCopy(suggestions);
  const own = new Set(patientPhones.map(phoneKey).filter((k): k is string => k !== null));
  if (own.size === 0) return { parsed: outParsed, suggestions: outSuggestions, dropped: 0 };
  let dropped = 0;
  const scrubString = (line: string): string => {
    const hits = printedPhones(line).filter((p) => own.has(phoneKey(p.digits) ?? ''));
    if (hits.length === 0) return line;
    dropped += hits.length;
    let out = line;
    for (const hit of [...hits].sort((a, b) => b.index - a.index)) {
      // "(718-555-0199)": the number took the "(" with it, so it takes its ")" too.
      const taken = line.slice(hit.index, hit.end);
      const end = taken.startsWith('(') && !taken.includes(')') && line[hit.end] === ')' ? hit.end + 1 : hit.end;
      out = out.slice(0, hit.index) + out.slice(end);
    }
    return out
      .replace(/\(\s*\)/g, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([,.;:)])/g, '$1')
      .trim();
  };
  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') return scrubString(value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'phone' && typeof entry === 'string') {
          const k = phoneKey(entry);
          if (k !== null && own.has(k)) {
            dropped += 1;
            continue;
          }
        }
        out[key] = scrub(entry);
      }
      return out;
    }
    return value;
  };
  const parsedRecord = outParsed as unknown as Record<string, unknown>;
  for (const key of Object.keys(parsedRecord)) {
    if (key === 'rawText') continue;
    if (key === 'followUp' || key === 'followUpsStructured' || /instruction/i.test(key)) {
      parsedRecord[key] = scrub(parsedRecord[key]);
    }
  }
  if (outSuggestions.caseContext) {
    outSuggestions.caseContext = scrub(outSuggestions.caseContext) as DischargeAutofillSuggestions['caseContext'];
  }
  if (outSuggestions.hfProfile) {
    outSuggestions.hfProfile = scrub(outSuggestions.hfProfile) as DischargeAutofillSuggestions['hfProfile'];
  }
  return { parsed: outParsed, suggestions: outSuggestions, dropped };
}

/** The text with every line isSuspiciousLine flags removed. null or undefined gives ''. */
export function stripSuspiciousLines(text: string | null | undefined): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  return text
    .split('\n')
    .filter((line) => !isSuspiciousLine(line))
    .join('\n');
}
