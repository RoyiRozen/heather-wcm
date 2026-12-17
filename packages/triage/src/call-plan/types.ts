/**
 * Papers-first call plan (WS-D, FEATURE_ED_CALL_PLAN, off; ED_CALL_PLAN_ORG_SLUGS
 * default demo,clinical-studio): the contract written by the program lead in Wave 0.
 * Plan: docs/ed-pilot-2026-10-16/PLAN.md section 6.4.
 *
 * Stored at `caseContext.callPlan` (no table, no migration). Built by one
 * reasoning-model pass (apps/api/src/lib/call-plan/build.ts) and ALWAYS run through
 * the pure validator (packages/triage/src/call-plan/validate.ts) before it is stored.
 * Heather reads it only as an `EdDiagnosisModule` passed to the existing
 * `buildDiagnosisModuleBlock` (6.4.6), so every rule that block carries still holds.
 *
 * Provenance is the safety core (safety invariant 3): every medicine, dose,
 * frequency, duration, appointment, date and phone number is either on the pages
 * (`paper` with a quote) or from a named reference with a source id (`kb`,
 * `medication_reference`, `where_to_go`). `reasoning` is allowed only for plain
 * wording (explanations, key-point wording derived from a sourced entry, the
 * catch-all line); never for a new medicine, dose, appointment, number or sign.
 * Pure types only.
 */

import type { TeachBackTopic } from '../../../storage/src/schema';
import type { WhereToGoConditionId, LocalizedText } from '../where-to-go/types';

export const CALL_PLAN_VERSION = 1 as const;

/** Where a plan value came from. */
export type CallPlanProvenanceKind =
  | 'paper'                // printed on the pages; `quote` is the exact page text
  | 'kb'                   // Brock's knowledge bank, `ref` = entry id
  | 'medication_reference' // clinical/ed_medication_reference.v1.json, `ref` = row id
  | 'medication_limits'    // clinical/ed_medication_limits.v1.json (WS-F), `ref` = row id
  | 'where_to_go'          // clinical/ed_where_to_go.v1.json (WS-B), `ref` = "<conditionId>:<entryId>"
  | 'reasoning';           // plain wording only (see header)

export interface CallPlanProvenance {
  kind: CallPlanProvenanceKind;
  /** Source id for kb, medication_reference, medication_limits and where_to_go. */
  ref?: string;
  /** Exact page text for `paper` (normalized match against the pages by the validator). */
  quote?: string;
  /** 1-based page number(s) for `paper`, when known. */
  pages?: number[];
}

/** `ra_confirmed` (WS-D phase 2): the RA changed the condition at enrollment; RA edits win. */
export type CallPlanConditionSource = 'visit_diagnosis' | 'chief_complaint' | 'medications' | 'inferred' | 'ra_confirmed';

export interface CallPlanCondition {
  /** Plain label as the papers name it ("abdominal pain", "urinary tract infection"). Never a diagnosis the papers do not name. */
  label: string;
  /** Knowledge-bank ids from `resolveKbConditions` (may be empty). */
  kbConditionIds: string[];
  /** The where-to-go row that applies (a KB id or a keyed fallback); null = generic paper-only plan. */
  whereToGoConditionId: WhereToGoConditionId | null;
  source: CallPlanConditionSource;
  /** The page words the condition was read from. Required unless source is `inferred`. */
  quote?: string;
}

export interface CallPlanVisit {
  /** What happened, plainly (tests, treatment). */
  happened: Array<{ text: string; provenance: CallPlanProvenance }>;
  ruledOut: Array<{ text: string; provenance: CallPlanProvenance }>;
  /** What was NOT ruled out or is still uncertain (D4). */
  notRuledOut: Array<{ text: string; provenance: CallPlanProvenance }>;
  pendingResults: Array<{ text: string; provenance: CallPlanProvenance }>;
}

export type CallPlanMedicineKind = 'required' | 'as_needed';

/** Started or recommended today only (D7). Home (CONTINUE) medicines never appear here. */
export interface CallPlanMedicine {
  name: string;
  otherNames: string[];
  purpose?: string;
  howToTake?: string;
  kind: CallPlanMedicineKind;
  /** Row id in clinical/ed_medication_limits.v1.json when a safe daily limit applies (D19). */
  limitsRef?: string;
  /** Exact page text the medicine was read from. */
  quote: string;
  provenance: CallPlanProvenance;
}

export interface CallPlanSign {
  text: string;
  provenance: CallPlanProvenance;
}

export interface CallPlanWarningSigns {
  er: {
    /** 2 to 4 key signs, the patient's own paper list first, the table filling gaps. */
    key: CallPlanSign[];
    other: CallPlanSign[];
    action: LocalizedText;
    actionIs911: boolean;
  };
  edFollowUpOffice: CallPlanSign[];
  regularDoctor: CallPlanSign[];
  catchAll: LocalizedText;
}

export type CallPlanReferralKind = 'patient_navigator' | 'clinic';

export interface CallPlanFollowUp {
  /** D6: always tell them to follow up with their PCP. `when` is from the papers or the table default. */
  pcp: { when?: string; booked: boolean; provenance: CallPlanProvenance };
  referrals: Array<{
    kind: CallPlanReferralKind;
    specialty?: string;
    /** Only a number printed on the papers; never the patient's own number. */
    phone?: string;
    provenance: CallPlanProvenance;
  }>;
  appointments: Array<{
    with?: string;
    date?: string;      // YYYY-MM-DD, only when printed with a year
    time?: string;
    place?: string;
    phone?: string;
    provenance: CallPlanProvenance;
  }>;
}

export interface CallPlanTeachBackTopic {
  topic: TeachBackTopic;
  /** 1 to 3 key points, each sourced. */
  keyPoints: Array<{ text: string; provenance: CallPlanProvenance }>;
}

/** Symptom families for WS-E (symptom check). v1: chest, breathing, heart_rhythm. */
export type CallPlanSymptomFamily = 'chest' | 'breathing' | 'heart_rhythm';

export type CallPlanGapFill = 'kb' | 'table' | 'reasoning' | 'none';

export interface CallPlanGap {
  /** What the papers did not cover ("warning signs", "follow-up window", "medicine purpose"). */
  what: string;
  filledFrom: CallPlanGapFill;
}

export interface CallPlan {
  version: typeof CALL_PLAN_VERSION;
  /** sha256 of the inputs (page text, paper facts, RA edits, reference versions). Rebuild when it changes. */
  inputsHash: string;
  builtAt: string;
  model: string;
  condition: CallPlanCondition;
  visit: CallPlanVisit;
  medicines: CallPlanMedicine[];
  /** D7 line for home (CONTINUE) medicines, from the fixed wording (L5), never generated. */
  homeMedicinesNote: LocalizedText;
  warningSigns: CallPlanWarningSigns;
  followUp: CallPlanFollowUp;
  teachBack: { topics: CallPlanTeachBackTopic[] };
  symptomFamilies: CallPlanSymptomFamily[];
  gaps: CallPlanGap[];
  /** True when no condition could be detected (generic paper-only plan) or the validator dropped a required field. */
  needsRaReview: boolean;
  /**
   * Counts of values the validator dropped, by kind. Counts only, never values.
   * `visit` (a visit fact without a page source) was added by WS-D in Wave 1.
   */
  dropped: Record<'medicine' | 'dose' | 'appointment' | 'phone' | 'sign' | 'keyPoint' | 'condition' | 'visit', number>;
}

/** The validator's result. `plan` is null only when nothing usable survived. */
export interface CallPlanValidation {
  plan: CallPlan | null;
  /** Field paths dropped, for the shadow-comparison report (no values). */
  droppedPaths: string[];
  /** Provenance violations found before dropping (must be 0 in the shadow report after the validator). */
  violations: number;
}
