/**
 * Patient conversation summary (FEATURE_PATIENT_SUMMARY, migration 0124).
 *
 * After a reached call, Heather texts the patient one short plain-language
 * summary in four parts: what we talked about, what to do next, watch out for,
 * who to contact. The model writes only the first three, each item citing the
 * turns and facts it came from; code picks the contacts, fills the dates and
 * numbers, and checks every item before anyone sees it (verify.ts).
 *
 * Pure types and limits. No I/O.
 */

export const PATIENT_SUMMARY_CONFIG_VERSION = 'patient-summary-v1';
export const PATIENT_SUMMARY_PROMPT_VERSION = 'patient-summary-prompt-v1';

export type SummaryLanguage = 'en';
export type SummaryLane = 'ed' | 'hf';
export type SummaryChannel = 'voice' | 'sms';
export type SummaryMode = 'review' | 'auto';

// ─── Inputs (built by apps/api/src/lib/patient-summary/context.ts) ──────────

/** One numbered conversation turn. `n` starts at 1 and is what the model cites. */
export interface SummaryTurn {
  n: number;
  role: 'patient' | 'heather';
  text: string;
}

export type SummaryFactKind = 'followup' | 'medicine' | 'warning' | 'escalation' | 'check';

export type MedicineAction = 'start' | 'stop' | 'change' | 'continue' | 'unknown';

export interface SummaryFollowUpFact {
  /** "Dr. Lee", "Midtown Internal Medicine": what the to-do may name. */
  label: string;
  /** YYYY-MM-DD when the papers or chart give a full date. */
  date?: string;
  /** As printed: "2:30 PM". */
  time?: string;
  /** As printed when there is no date: "in 1 to 2 weeks". */
  window?: string;
  /** The office phone as printed; becomes a contact, never model text. */
  phone?: string;
}

export interface SummaryMedicineFact {
  name: string;
  commonNames: string[];
  action: MedicineAction;
  /** As printed: "500 MG Tablet". */
  strength?: string;
  /** As printed: "Take 1 tablet by mouth 2 times a day." */
  instructions?: string;
}

export interface SummaryRedFlagFact {
  /** escalation level, or the symptom check's decision. */
  severity: 'emergency' | 'urgent' | 'moderate' | 'red' | 'yellow';
  /** Escalation prompt type or symptom-check family. Never shown to the patient. */
  topic: string;
}

/**
 * One fact the model may cite by id: `fu:1`, `med:2`, `warn:3`,
 * `esc:<uuid>`, `chk:<uuid>`. `text` is what the model reads.
 */
export interface SummaryFact {
  id: string;
  kind: SummaryFactKind;
  text: string;
  followUp?: SummaryFollowUpFact;
  medicine?: SummaryMedicineFact;
  redFlag?: SummaryRedFlagFact;
}

export type SummaryContactKind = 'office' | 'ed_office' | 'care_team' | 'heather' | 'emergency';

/** A "Who to contact" line. Chosen by code (contacts.ts), never by the model. */
export interface SummaryContact {
  kind: SummaryContactKind;
  label: string;
  /** null = the line has no number ("Text this number to reach Heather."). */
  phone: string | null;
}

export interface SummaryInputs {
  patientFirstName: string | null;
  language: SummaryLanguage;
  lane: SummaryLane;
  channel: SummaryChannel;
  /** The patient's IANA time zone (renders dates). */
  timeZone: string;
  /** When the conversation started (renders "today"). */
  conversationAt: Date;
  turns: SummaryTurn[];
  facts: SummaryFact[];
  contacts: SummaryContact[];
  /** Every name a medicine of this patient goes by (meds table, papers, chart lines). */
  medicineNames: string[];
  /** Lines from the patient's own papers that passed the page check (guardrail exemption). */
  verifiedQuotes: string[];
}

// ─── Model output ───────────────────────────────────────────────────────────

export const TODO_KINDS = ['appointment', 'medicine', 'weight', 'watch', 'call_office', 'other'] as const;
export type TodoKind = (typeof TODO_KINDS)[number];

export interface TalkedAboutItem {
  text: string;
  turns: number[];
}

export interface TodoItem {
  text: string;
  kind: TodoKind;
  turns: number[];
  refs: string[];
}

export interface WatchForItem {
  text: string;
  turns: number[];
  refs: string[];
}

export interface ModelSummary {
  talkedAbout: TalkedAboutItem[];
  toDo: TodoItem[];
  watchFor: WatchForItem[];
}

export const SUMMARY_LIMITS = {
  talkedAboutMin: 1,
  talkedAboutMax: 4,
  toDoMax: 4,
  watchForMax: 3,
  itemMaxChars: 120,
  totalMaxChars: 800,
  sentenceMaxWords: 15,
  /** Flesch-Kincaid grade at or under this passes. */
  gradeTarget: 6,
  /** Above this after the one retry = reading_level. */
  gradeCeiling: 8,
} as const;

// ─── Check codes (verify.ts) ────────────────────────────────────────────────

export const CHECK_CODES = [
  'structure',
  'bad_citation',
  'ungrounded_item',
  'number_not_allowed',
  'negation_mismatch',
  'red_flag_missing',
  'red_flag_present',
  'med_instruction_unverified',
  'guardrail',
  'promise_made',
  'lock_screen',
  'sensitive_topic',
  'reading_level',
  'jargon',
  'style',
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];

export type CheckGroup = 'safety' | 'accuracy' | 'privacy' | 'style';

export const CHECK_GROUP: Record<CheckCode, CheckGroup> = {
  red_flag_present: 'safety',
  red_flag_missing: 'safety',
  med_instruction_unverified: 'safety',
  number_not_allowed: 'safety',
  negation_mismatch: 'safety',
  guardrail: 'safety',
  promise_made: 'safety',
  ungrounded_item: 'accuracy',
  bad_citation: 'accuracy',
  structure: 'accuracy',
  lock_screen: 'privacy',
  sensitive_topic: 'privacy',
  reading_level: 'style',
  jargon: 'style',
  style: 'style',
};

/** Codes worth one retry with feedback (the model can fix them). */
export const RETRY_CODES: readonly CheckCode[] = [
  'structure',
  'bad_citation',
  'ungrounded_item',
  'number_not_allowed',
  'negation_mismatch',
  'red_flag_missing',
  'med_instruction_unverified',
  'guardrail',
  'promise_made',
  'sensitive_topic',
  'reading_level',
  'jargon',
  'style',
];

/** Where in the summary a finding is. `item` is the index inside its section. */
export interface CheckFinding {
  code: CheckCode;
  section?: 'talkedAbout' | 'toDo' | 'watchFor' | 'text';
  item?: number;
  /** Fixed short detail (a fact id, a word count). Never patient words. */
  detail?: string;
}

export interface VerifyResult {
  findings: CheckFinding[];
  /** Distinct codes, in CHECK_CODES order. */
  codes: CheckCode[];
  readingGrade: number | null;
}

// ─── Statuses (store.ts / state.ts) ─────────────────────────────────────────

export const SKIP_REASONS = [
  'too_short',
  'no_patient_turns',
  'caregiver',
  'language',
  'lane',
  'consumer',
  'opted_out',
  'no_phone',
  'no_texts',
  'no_consent',
  'outreach_hold',
  'outreach_stopped',
  'contact_refused',
  'test_call',
  'send_only_to',
  'not_eligible',
  'flag_off',
  'patient_missing',
  'transcript_missing',
  'journey_restart',
  'superseded_by_newer',
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export const FAIL_CODES = ['model', 'parse', 'interrupted', 'twilio', 'internal'] as const;
export type FailCode = (typeof FAIL_CODES)[number];

export const DISMISS_REASONS = ['wrong_info', 'not_needed', 'sensitive', 'patient_in_hospital', 'other'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

export type DeliveryStatus = 'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed';

/** A to-do with what it points at, for the follow-through report. */
export interface TodoTrackerItem {
  kind: TodoKind;
  /** The cited fact ids (fu:/med:), or empty. */
  refs: string[];
}
