/**
 * Papers-first call plan (WS-D): what the builder and the validator read. Pure types.
 *
 * The paper facts (WS-A, `DischargePaperFacts` in packages/triage/src/paper-facts/types.ts)
 * are an OPTIONAL input through the narrow `CallPlanPaperFactsInput` below, a
 * structural subset of `DischargePaperFacts`: the runner passes WS-A's
 * `readPaperFacts(caseContext)` straight in (apps/api/src/lib/call-plan/sources.ts).
 */
import type { WhereToGoConditionId, WhereToGoConfig, WhereToGoWhenClosed, LocalizedText } from '../where-to-go/types';
import type { CallPlanCondition } from './types';

// ----------------------------------------------------------------------------
// Papers
// ----------------------------------------------------------------------------

/** Narrow view of WS-A's `DischargePaperFacts` (only the fields the plan reads). */
export interface CallPlanPaperFactsInput {
  medications: ReadonlyArray<{
    name: string;
    strength?: string;
    commonNames: readonly string[];
    action: 'start' | 'change' | 'continue' | 'stop' | 'unknown';
    instructions?: string;
    duration?: string;
    purpose?: string;
    pages: readonly number[];
  }>;
  followUps: ReadonlyArray<{
    kind: 'visit' | 'referral';
    title?: string;
    provider?: string;
    department?: string;
    place?: string;
    phone?: string;
    date?: string;
    time?: string;
    window?: string;
    pages: readonly number[];
  }>;
  helpContacts: ReadonlyArray<{ label: string; phone: string; pages: readonly number[] }>;
}

/** The page-checked parse fields the plan reads (a structural subset of `DischargeSummaryParsed`). */
export interface CallPlanParsedInput {
  diagnoses?: string[];
  medications?: string[];
  medicationsToStart?: string[];
  medicationsToContinue?: string[];
  medicationsToChange?: string[];
  medicationsToStop?: string[];
  warningSymptoms?: string[];
  instructions?: string[];
  followUp?: string[];
  followUpsStructured?: Array<{
    provider?: string;
    specialty?: string;
    date?: string;
    time?: string;
    location?: string;
    phone?: string;
  }>;
}

export interface CallPlanPapers {
  /** The page texts in page order. Provenance `pages` are 1-based into this list. */
  pageTexts: readonly string[];
  /**
   * Text the RA typed or confirmed at enrollment (edited form sections). RA edits
   * win, the same rule as the enrollment scan, so this text counts as page text
   * for every check. Appended after the real pages.
   */
  confirmedText?: readonly string[];
  /**
   * R1 WSD-P1-5: the warning lines the RA typed or confirmed (the form's warning
   * symptoms), one per entry. They are floored like the papers' own warning
   * lines: each stays in the ER column. They are also in `confirmedText`.
   */
  confirmedWarnings?: readonly string[];
  parsed?: CallPlanParsedInput | null;
  paperFacts?: CallPlanPaperFactsInput | null;
  /** Language of the pages, for date words. Default English. */
  language?: 'en' | 'es';
}

// ----------------------------------------------------------------------------
// References (Brock's knowledge bank, the medication reference, the table)
// ----------------------------------------------------------------------------

/** Which part of a knowledge-bank condition (or the global section) an entry comes from. */
export type CallPlanKbSection =
  | 'explanation'
  | 'expected'
  | 'on_track'
  | 'concerning'
  | 'return_precaution'
  | 'home_care'
  | 'red_flag'
  | 'emergency'
  | 'reassuring'
  | 'risk'
  | 'calibration'
  | 'assessment'
  | 'call_911'
  | 'cross_cutting'
  | 'follow_up'
  | 'medication_advice'
  | 'medication_rule';

/** Knowledge-bank sections that are ER-level warning signs (never placed in a less urgent column). */
export const KB_ER_SECTIONS: ReadonlySet<CallPlanKbSection> = new Set<CallPlanKbSection>([
  'return_precaution',
  'red_flag',
  'emergency',
  'call_911',
  'cross_cutting',
]);

export interface CallPlanKbEntry {
  id: string;
  text: string;
  /** The condition id, or null for the global section. */
  conditionId: string | null;
  section: CallPlanKbSection;
  tier?: 'RED' | 'YELLOW';
}

export interface CallPlanMedicineRef {
  id: string;
  generics: string[];
  brands: string[];
  displayName: string;
  conditions: string[];
  indication: string;
  howToTake: string;
  commonAdultDosage: string;
}

export type CallPlanTableColumn = 'er_key' | 'er_other' | 'ed_follow_up_office' | 'regular_doctor' | 'expected';

export interface CallPlanTableEntry {
  /** "<conditionId>:<entryId>", the provenance ref. */
  ref: string;
  conditionId: WhereToGoConditionId;
  column: CallPlanTableColumn;
  text: LocalizedText;
  /** The sign alone means 911, or the row's action is 911 (chest pain). */
  call911: boolean;
  whenClosed?: WhereToGoWhenClosed;
}

export interface CallPlanReferenceIndex {
  kb: ReadonlyMap<string, CallPlanKbEntry>;
  medicines: readonly CallPlanMedicineRef[];
  medicineById: ReadonlyMap<string, CallPlanMedicineRef>;
  table: WhereToGoConfig | null;
  tableEntries: ReadonlyMap<string, CallPlanTableEntry>;
  /** Row ids in clinical/ed_medication_limits.v1.json (WS-F). */
  limitsIds: ReadonlySet<string>;
  /** Folded medicine name -> limits row id (the safe daily limit that applies, D19). */
  limitsByName: ReadonlyMap<string, string>;
  versions: { kb?: string; medicines?: string; table?: string };
}

// ----------------------------------------------------------------------------
// The validator's input
// ----------------------------------------------------------------------------

export interface CallPlanValidationInput {
  /** The model's output, parsed JSON. Never trusted: every field is read defensively. */
  candidate: unknown;
  papers: CallPlanPapers;
  references: CallPlanReferenceIndex;
  /**
   * The deterministic condition read from the papers (apps/api/src/lib/call-plan/detect-condition.ts).
   * null = nothing detectable: the plan is the generic paper-only plan plus `needsRaReview`.
   */
  detected: CallPlanCondition | null;
  /** The patient's own phone number(s): never a referral or appointment number. */
  patientPhones?: readonly string[];
  meta: { inputsHash: string; builtAt: string; model: string };
}
