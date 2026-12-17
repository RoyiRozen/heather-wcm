/**
 * Triage decision: ask first, decide once (build started 2026-11-22).
 * Plan: docs/triage-decision/PLAN.md.
 *
 * One decision per reported symptom, with two separate outputs: where the
 * PATIENT goes, and what the CARE TEAM gets. Every existing detector becomes a
 * signal that opens this decision; nothing else decides a tier for a symptom.
 */

/** Where the patient is sent, least to most urgent. The four upper values are escalations.patient_destination. */
export const PATIENT_DESTINATIONS = [
  'noted', // nothing to do now: reassure from the expected course, give the safety line
  'call_regular_doctor',
  'call_ed_follow_up_office',
  'go_to_er',
  'call_911',
] as const;
export type PatientDestination = (typeof PATIENT_DESTINATIONS)[number];

/** What the care team gets. 'page_now' is the on-call page (today's emergency); 'same_day' is today's urgent task. */
export const CARE_TEAM_ACTIONS = ['none', 'note', 'same_day', 'page_now'] as const;
export type CareTeamAction = (typeof CARE_TEAM_ACTIONS)[number];

/** The baseline question: how the symptom compares with when the patient left the emergency department. */
export const COMPARED_TO_DISCHARGE = ['new', 'worse', 'different', 'same', 'better', 'gone', 'unknown'] as const;
export type ComparedToDischarge = (typeof COMPARED_TO_DISCHARGE)[number];

export type YesNoUnknown = 'yes' | 'no' | 'unknown';

/** What Heather gathered. Words and answers are the patient's own, never a summary. */
export interface TriageFacts {
  /** The patient's own words about the symptom, newest last. */
  patientWords: string;
  /** Their answers to Heather's follow-up questions, in their words. */
  answers?: string;
  comparedToDischarge: ComparedToDischarge;
  happeningNow: YesNoUnknown;
}

export interface TriageSign {
  id: string;
  text: string;
}

/** What the decision may lean on for THIS patient. Built by the caller from data it already holds. */
export interface TriageContext {
  setting: 'at_home' | 'in_ed';
  channel: 'voice' | 'sms' | 'web';
  /** The discharge diagnosis in plain words, when known. */
  diagnosisLabel?: string | null;
  /**
   * The signed call-9-1-1 signs for THIS patient: the where-to-go universal list
   * plus the entries of their own row that the table marks as 9-1-1 (a chest
   * row's signs, a cellulitis row's blackened skin). The only signs that may
   * carry a 9-1-1 decision. The first run of the case set (Nov 22) showed why
   * the universal list alone is not enough: arm-and-jaw spread, tearing back
   * pain and a rigid belly are 9-1-1 on their rows and absent from it.
   */
  call911Signs: TriageSign[];
  /** This patient's where-to-go row and paper warnings, as text lines. */
  erSigns: string[];
  officeSigns: string[];
  doctorSigns: string[];
  expected: string[];
  /** The ED follow-up office can be offered (its phone and hours are set, and it is open). */
  officeAvailable: boolean;
  /**
   * Brock Daniels' knowledge bank for this patient's conditions (Nov 26, 2026).
   * When present it decides how urgent: call911Signs is exactly brockRed, and
   * the where-to-go table only says where to go for anything less than 911.
   */
  brockRed?: TriageSign[];
  brockYellow?: TriageSign[];
}

/** What the reasoning model proposes. Parsed strictly; anything else is "no proposal". */
export interface TriageProposal {
  destination: PatientDestination;
  careTeam: CareTeamAction;
  /** Required for call_911: the id of the universal sign the patient's words carry. */
  redSignId?: string | null;
  /** Verbatim quotes from the patient's words or answers that the decision rests on. */
  basis: string[];
  /** One short sentence for the care team, in plain words. */
  reason: string;
  /** One more question worth asking before deciding, or null. */
  askNext?: string | null;
}

/** 'brock_rule': a fixed rule from Brock's bank (decide.ts decideBrockRule), no model. */
export type TriageDecidedBy = 'floor' | 'brock_rule' | 'model' | 'ceiling' | 'unsure';

/** Fixed codes for every change the verifier made to a proposal. Never free text. */
export type TriageAdjustment =
  | 'no_proposal'
  | 'ungrounded_basis'
  | 'ceiling_911_without_sign'
  | 'office_unavailable'
  | 'care_team_raised'
  | 'care_team_lowered';

export interface TriageDecision {
  destination: PatientDestination;
  careTeam: CareTeamAction;
  /** Today's tier, for the code that still speaks RED / YELLOW / GREEN. */
  tier: 'RED' | 'YELLOW' | 'GREEN';
  decidedBy: TriageDecidedBy;
  /** The universal sign behind a 9-1-1 decision. */
  redSignId: string | null;
  /** Grounded quotes only. */
  basis: string[];
  reason: string;
  adjustments: TriageAdjustment[];
}

/** One labelled case (clinical/triage_cases.v0.json). Labels are drafts until a clinician signs them. */
export interface TriageCase {
  id: string;
  /** Where the case came from: a test call, a studio card, a benchmark row. */
  source: string;
  setting: 'at_home' | 'in_ed';
  diagnosis: string;
  /** The patient's turns about the symptom, in order. Fictional or de-identified; never real patient text. */
  patientTurns: string[];
  facts: { comparedToDischarge: ComparedToDischarge; happeningNow: YesNoUnknown };
  expected: {
    destination: PatientDestination;
    careTeam: CareTeamAction;
    /** Other destinations a clinician would also accept. */
    acceptableDestinations?: PatientDestination[];
  };
  /** Destinations that would be a failure for this case (for example call_911 for unchanged, cleared pain). */
  mustNot?: PatientDestination[];
  /** Who signed the label; null = draft written by engineering. */
  labelledBy: string | null;
  note?: string;
}

export interface TriageCaseFile {
  version: number;
  status: 'draft' | 'signed';
  note: string;
  cases: TriageCase[];
}
