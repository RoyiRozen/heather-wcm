/**
 * The discharge document, shaped for the patient profile's "Discharge
 * document" card (GET /api/patients/:patientId/discharge-document).
 *
 * Pure: reads the patient's `caseContext` (a JSON string) and the PAPER_FACTS switch, nothing else. No
 * value is inferred or defaulted to a clinical value — a missing field is null
 * or an empty list, and the card renders "Not recorded". The one fixed string
 * is DOSE_NOT_RECORDED for a medicine whose line carries no strength.
 *
 * Where each piece comes from, first match wins. The order mirrors
 * `buildEdDischargeContextForPatient` (ed-discharge-context.ts), so the card
 * shows the same facts an ED call speaks from:
 *   raw text        dischargeSummary.rawText, then caseContext.rawDocument (the
 *                   verbatim upload); with no upload on file, the discharge
 *                   instructions as entered (enrollment form / Clinical Studio)
 *   diagnoses       dischargeSummary.diagnoses, then caseContext.diagnosis /
 *                   dischargeDiagnosis / primaryDiagnosis
 *   workup          briefNarrative, then dischargeInstructions (nested, then flat)
 *   medications     the nested document's lists when it has any, else the flat
 *                   ones; split into name / dose / directions by the same parser
 *                   that builds the medication rows
 *   follow-ups      followUpsStructured (nested, then flat), then the enrollment
 *                   form's followUpAppointment, then the plain followUp strings
 *   warning signs   dischargeSummary.warningSymptoms, then caseContext.warningSymptoms
 *   uploadedAt      dischargeSummary.extractedAt (set at upload), then
 *                   caseContext.uploadedAt (POST /api/patient-case)
 *   paperFacts      dischargeSummary.paperFacts (paper facts PLAN 3.12.5), read
 *                   only through `readPaperFacts`: present only when PAPER_FACTS
 *                   is on and the stored value passes the strict schema, with
 *                   every `pages` field removed. Otherwise the key is absent and
 *                   the view is byte-identical to what it was before.
 */
import {
  medicationKey,
  parseDischargeMedication,
  type DischargeDirective,
} from './discharge-medication-reconciliation';
import { readPaperFacts } from './paper-facts/read';
import type {
  DischargePaperFacts,
  PaperFollowUp,
  PaperHelpContact,
  PaperMedication,
  PaperOtherContact,
  PaperPharmacy,
} from '../../../../packages/triage/src/paper-facts/types';

export const DOSE_NOT_RECORDED = 'Dose not recorded';

export interface DischargeDocumentMedication {
  name: string;
  /** The strength as written, or DOSE_NOT_RECORDED. Never inferred. */
  dose: string;
  /** Route / schedule / duration as written, or null. */
  directions: string | null;
  /** What the document said to do with it; null when the line is unmarked. */
  change: DischargeDirective | null;
}

export interface DischargeDocumentFollowUp {
  specialty: string | null;
  provider: string | null;
  date: string | null;
  time: string | null;
  location: string | null;
  phone: string | null;
  /** The whole follow-up as one line, when the record has no structure. */
  text: string | null;
}

export interface DischargeDocumentView {
  /** An uploaded document, or discharge instructions entered by hand, is on file. */
  hasDocument: boolean;
  rawText: string | null;
  /** 'document' = the verbatim upload; 'entered_instructions' = typed/pasted at enrollment. */
  rawTextSource: 'document' | 'entered_instructions' | null;
  parsed: {
    diagnoses: string[];
    workupSummary: string | null;
    medications: DischargeDocumentMedication[];
    /** Medicine-list lines the parser could not split into a drug (kept verbatim, never dropped). */
    otherMedicationLines: string[];
    followUps: DischargeDocumentFollowUp[];
    warningSymptoms: string[];
  };
  uploadedAt: string | null;
  /**
   * What a checked read of the papers kept (paper facts PLAN 3.12.5), read-only,
   * so the care team sees what Heather knows. Only with PAPER_FACTS on and facts
   * on the chart; otherwise the key is not there at all.
   */
  paperFacts?: DischargeDocumentPaperFacts;
}

/** Section 3.2's `DischargePaperFacts` with every `pages` field removed, and nothing added. */
export interface DischargeDocumentPaperFacts
  extends Omit<DischargePaperFacts, 'medications' | 'pharmacies' | 'followUps' | 'helpContacts' | 'otherContacts'> {
  medications: Array<Omit<PaperMedication, 'pages'>>;
  pharmacies: Array<Omit<PaperPharmacy, 'pages'>>;
  followUps: Array<Omit<PaperFollowUp, 'pages'>>;
  helpContacts: Array<Omit<PaperHelpContact, 'pages'>>;
  otherContacts: Array<Omit<PaperOtherContact, 'pages'>>;
}

export interface DischargeDocumentViewOptions {
  /** The switch is read from here (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** For the reader's invalid_stored log line only (an id, never a value). */
  patientId?: string | null;
}

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseCaseContext(raw: unknown): Dict {
  if (isDict(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isDict(parsed) ? parsed : {};
  } catch {
    // Free text from an older record carries no structured discharge facts.
    return {};
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Non-empty trimmed strings from a list (or a single string); null when none. */
function stringList(value: unknown): string[] | null {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const out = items
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  return out.length > 0 ? [...new Set(out)] : null;
}

function isoOrNull(value: unknown): string | null {
  const text = firstString(value);
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

// ---------------------------------------------------------------------------
// Medications
// ---------------------------------------------------------------------------

/** Most specific wins when one drug sits in several buckets (as the row sync does). */
const CHANGE_RANK: Record<DischargeDirective, number> = { start: 1, continue: 2, change: 3, stop: 4 };

const MEDICATION_BUCKETS: Array<{ key: string; change: DischargeDirective | null }> = [
  { key: 'medications', change: null },
  { key: 'medicationsToStart', change: 'start' },
  { key: 'medicationsToContinue', change: 'continue' },
  { key: 'medicationsToChange', change: 'change' },
  { key: 'medicationsToStop', change: 'stop' },
];

function hasMedicationLists(source: Dict): boolean {
  return MEDICATION_BUCKETS.some(({ key }) => stringList(source[key]) !== null);
}

function buildMedications(source: Dict): {
  medications: DischargeDocumentMedication[];
  otherMedicationLines: string[];
} {
  const byDrug = new Map<string, DischargeDocumentMedication>();
  const other = new Map<string, string>();

  for (const bucket of MEDICATION_BUCKETS) {
    for (const line of stringList(source[bucket.key]) ?? []) {
      const parsed = parseDischargeMedication(line);
      if (!parsed) {
        other.set(line.toLowerCase(), line);
        continue;
      }
      // The line's own marker ("— STOP") outranks the bucket it sits in.
      const change = parsed.discontinued ? 'stop' : (parsed.direction ?? bucket.change);
      const key = medicationKey(parsed.medicationName) || parsed.medicationName.toLowerCase();
      const existing = byDrug.get(key);
      if (!existing) {
        byDrug.set(key, {
          name: parsed.medicationName,
          dose: parsed.dosage ?? DOSE_NOT_RECORDED,
          directions: parsed.frequency ?? null,
          change,
        });
        continue;
      }
      // Same drug listed again: fill what the first line lacked, never overwrite.
      if (existing.dose === DOSE_NOT_RECORDED && parsed.dosage) existing.dose = parsed.dosage;
      if (!existing.directions && parsed.frequency) existing.directions = parsed.frequency;
      if (change && (!existing.change || CHANGE_RANK[change] > CHANGE_RANK[existing.change])) {
        existing.change = change;
      }
    }
  }

  return { medications: [...byDrug.values()], otherMedicationLines: [...other.values()] };
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

function structuredFollowUp(entry: Dict): DischargeDocumentFollowUp | null {
  const followUp: DischargeDocumentFollowUp = {
    specialty: firstString(entry.specialty, entry.type),
    provider: firstString(entry.provider),
    date: firstString(entry.date),
    time: firstString(entry.time),
    location: firstString(entry.location),
    phone: firstString(entry.phone),
    text: null,
  };
  return Object.values(followUp).some(Boolean) ? followUp : null;
}

function textFollowUp(text: string): DischargeDocumentFollowUp {
  return { specialty: null, provider: null, date: null, time: null, location: null, phone: null, text };
}

function buildFollowUps(summary: Dict, ctx: Dict): DischargeDocumentFollowUp[] {
  for (const candidate of [summary.followUpsStructured, ctx.followUpsStructured]) {
    if (!Array.isArray(candidate)) continue;
    const rows = candidate
      .filter(isDict)
      .map(structuredFollowUp)
      .filter((row): row is DischargeDocumentFollowUp => row !== null);
    if (rows.length > 0) return rows;
  }

  // The enrollment form writes one object, one string, or a list of strings.
  const flat = ctx.followUpAppointment;
  if (isDict(flat)) {
    const row = structuredFollowUp(flat);
    if (row) return [row];
  }
  const lines = stringList(flat) ?? stringList(summary.followUp) ?? stringList(ctx.followUp);
  return (lines ?? []).map(textFollowUp);
}

// ---------------------------------------------------------------------------
// Paper facts
// ---------------------------------------------------------------------------

function withoutPages<T extends { pages: number[] }>(entry: T): Omit<T, 'pages'> {
  const { pages: _pages, ...rest } = entry;
  void _pages;
  return rest;
}

/** The checked facts minus every `pages` field; undefined when the reader gives none. */
function paperFactsForView(caseContext: unknown, options: DischargeDocumentViewOptions): DischargeDocumentPaperFacts | undefined {
  const facts = readPaperFacts(caseContext, options.env ?? process.env, { patientId: options.patientId ?? null });
  if (!facts) return undefined;
  return {
    version: facts.version,
    source: facts.source,
    readAt: facts.readAt,
    medications: facts.medications.map(withoutPages),
    pharmacies: facts.pharmacies.map(withoutPages),
    followUps: facts.followUps.map(withoutPages),
    helpContacts: facts.helpContacts.map(withoutPages),
    otherContacts: facts.otherContacts.map(withoutPages),
    leftOut: { ...facts.leftOut },
  };
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export function buildDischargeDocumentView(
  caseContext: unknown,
  options: DischargeDocumentViewOptions = {}
): DischargeDocumentView {
  const ctx = parseCaseContext(caseContext);
  const hasUpload = isDict(ctx.dischargeSummary);
  const summary: Dict = hasUpload ? (ctx.dischargeSummary as Dict) : {};

  const documentText = firstString(summary.rawText, ctx.rawDocument);
  // Hand-entered instructions stand in for the document only when nothing was
  // uploaded: after an upload the flat field is the parser's rebuilt summary.
  const enteredText = !documentText && !hasUpload ? firstString(ctx.dischargeInstructions) : null;
  const rawText = documentText ?? enteredText;
  const rawTextSource = documentText ? 'document' : enteredText ? 'entered_instructions' : null;

  // Same chain the ED call reads its "documented workup" from, minus any
  // candidate that is the whole document again (it sits under "Original text").
  const workupSummary =
    [summary.briefNarrative, ctx.briefNarrative, summary.dischargeInstructions, ctx.dischargeInstructions]
      .map((value) => firstString(value))
      .find((value): value is string => value !== null && value !== rawText) ?? null;

  const diagnoses =
    stringList(summary.diagnoses) ??
    stringList(firstString(ctx.diagnosis, ctx.dischargeDiagnosis, ctx.primaryDiagnosis)) ??
    [];

  const { medications, otherMedicationLines } = buildMedications(
    hasMedicationLists(summary) ? summary : ctx
  );

  const warningSymptoms = stringList(summary.warningSymptoms) ?? stringList(ctx.warningSymptoms) ?? [];

  const view: DischargeDocumentView = {
    hasDocument: rawText !== null || hasUpload,
    rawText,
    rawTextSource,
    parsed: {
      diagnoses,
      workupSummary,
      medications,
      otherMedicationLines,
      followUps: buildFollowUps(summary, ctx),
      warningSymptoms,
    },
    uploadedAt: isoOrNull(summary.extractedAt) ?? isoOrNull(ctx.uploadedAt),
  };
  // Set only when there are facts, so a chart without them serializes exactly as before.
  const paperFacts = paperFactsForView(ctx, options);
  if (paperFacts) view.paperFacts = paperFacts;
  return view;
}
