/**
 * Where to go (WS-B, ED_WHERE_TO_GO, on by default): the contract written by the
 * program lead in Wave 0. Plan: docs/ed-pilot-2026-10-16/PLAN.md section 6.2 and
 * Appendix A.
 *
 * One source for "where should I go?" for ED patients: what Heather teaches as
 * warning signs, the destination line for a symptom reported at home (calls and
 * texts), the symptom check's YELLOW line (WS-E), and the phone numbers she may say.
 *
 * Rules every implementation keeps:
 * - Brock's three columns: the ER (911 when severe), the ED follow-up office, the
 *   patient's regular doctor. Never "same-day recheck", "re-checked the same day"
 *   or "be seen today".
 * - The resolver may make advice MORE urgent than today's tier, never less.
 * - A symptom on the patient's own paper warning list takes the row's ER action.
 * - The office outside its hours, or with no hours set, uses the entry's `whenClosed`.
 * - In the ED (`setting: 'in_ed'`) a symptom happening NOW never uses these lines:
 *   "tell your nurse or doctor now" wins (safety invariant 8). In the ED the table is
 *   used for teaching only.
 * Pure types only. No DB, clock or network here.
 */

export const WHERE_TO_GO_SCHEMA = 'ed_where_to_go' as const;
export const WHERE_TO_GO_VERSION = 1 as const;

export type WhereToGoLanguage = 'en' | 'es';

export interface LocalizedText {
  en: string;
  es: string;
}

/** Knowledge-bank condition ids plus the three keyed-module keys (fallback rows). */
export const WHERE_TO_GO_CONDITION_IDS = [
  'abdominal_pain',
  'low_risk_chest_pain',
  'uti',
  'pyelonephritis',
  'cellulitis',
  'pneumonia',
  'abdominal_pain_normal_workup',
  'chest_pain_normal_workup',
  'infection_antibiotics',
] as const;
export type WhereToGoConditionId = (typeof WHERE_TO_GO_CONDITION_IDS)[number];

/** Where the patient is sent. `expected` = an expected part of recovery, not a reason to call. */
export type WhereToGoDestination =
  | 'call_911'
  | 'go_to_er'
  | 'call_ed_follow_up_office'
  | 'call_regular_doctor'
  | 'expected';

/** Where the answer came from. `default` = the table did not know the symptom; today's tier applies. */
export type WhereToGoSource = 'paper' | 'table' | 'default';

/** A closed or unset ED follow-up office falls back to one of these. */
export type WhereToGoWhenClosed = 'go_to_er' | 'call_regular_doctor';

/** Which column of the row matched. */
export type WhereToGoColumn =
  | 'er_key'
  | 'er_other'
  /** WS-B fix round: a sign from the config's `universal911` list (no row needed). */
  | 'universal_911'
  /** WS-B fix round (D-P1): a sign of the papers-first call plan's own row (no table row). */
  | 'call_plan'
  | 'paper_warning'
  | 'ed_follow_up_office'
  | 'regular_doctor'
  | 'expected';

/**
 * Provenance string for every row entry: "dele:<condition>", "brock:kb:<entryId>",
 * "brock:call:2026-10-16" (Brock's own words on the Oct 16 call), or "module:<itemKey>".
 */
export type WhereToGoSourceRef = string;

/** One sign in the ER column. */
export interface WhereToGoSign {
  /** Stable id, unique inside the row (for example "uti_fever"). */
  id: string;
  text: LocalizedText;
  /**
   * Match words (lowercase stems, whole words after folding). A reported symptom
   * matches when it contains every word of at least one key. Example for the UTI
   * flank sign: ["back", "side", "flank", "kidney", "ribs"] as single-word keys.
   */
  keys: string[];
  /** This sign alone means call 911 (bluish lips, confusion in pneumonia, face swelling). */
  call911?: boolean;
  /**
   * WS-B fix round (R3 P1-1; final F-07): a chest sign (chest pain or
   * pressure on a non-chest row). It is taught as call 911, do not drive (D3),
   * by text and on a call. Resolved: by text, and on a call where no chest
   * check runs, it means call 911; on a call where the chest check runs, a live
   * report goes through the CHEST CHECK, which decides, and keeps the row's
   * action here (the name is kept for the table and WS-D).
   */
  call911ByText?: boolean;
  /**
   * WS-B fix round: ids of `universal911` signs this row sign already teaches,
   * so the block does not list them twice (for example pneumonia's "Bluish
   * lips" covers `u911_blue`).
   */
  covers?: string[];
  /**
   * WS-B fix round (R1-15): a sign of a keyed fallback row (the infection,
   * abdominal or chest module row) that steps aside when one of the patient's
   * own condition rows answers the same words (pneumonia "not getting better"
   * goes to its own office entry, not the fallback's emergency department).
   * The result then carries `toConfirm`, so the less urgent pick is never
   * silent.
   */
  deferToSpecific?: boolean;
  source: WhereToGoSourceRef;
  /** Placement still to confirm with Brock (Appendix A, O5). */
  toConfirm?: boolean;
}

/** One entry in the ED follow-up office column (Brock's tier 2). */
export interface WhereToGoOfficeEntry {
  id: string;
  text: LocalizedText;
  keys: string[];
  /** Where to go when the office is closed or has no hours set. Never less urgent than today. */
  whenClosed: WhereToGoWhenClosed;
  /**
   * WS-B fix round (R1-03): match words that take this entry out (an affirmed
   * "swelling", "throat" or "breathing" next to "rash" is never an office
   * question). Same matching as `keys`.
   */
  excludes?: string[];
  /**
   * R1 final WTG-02: a logistics entry (a prescription they cannot fill, a
   * result): it steps aside when the same words also name a symptom, so the
   * symptom wins ("the pharmacy didn't have it and I've been throwing up").
   */
  logistics?: boolean;
  source: WhereToGoSourceRef;
  toConfirm?: boolean;
}

/** One entry in the regular doctor column (Brock's tier 3) or the expected list. */
export interface WhereToGoPlainEntry {
  id: string;
  text: LocalizedText;
  keys: string[];
  source: WhereToGoSourceRef;
  toConfirm?: boolean;
  /** WS-B fix round: match words that take this entry out (same matching as `keys`). */
  excludes?: string[];
  /** R1 final WTG-02: a logistics entry; it steps aside when the words also name a symptom. */
  logistics?: boolean;
  /**
   * WS-B fix round (R1-15): the entry applies only when one of these keys is in
   * the patient's words or in one of their medicines (orange urine is expected
   * only on phenazopyridine).
   */
  requiresMedicine?: string[];
  /**
   * WS-B extension (additive): the exact line Heather says when a reported
   * question lands on this entry ("Please get re-checked by your regular doctor
   * or an urgent care..."). Absent = the column's generic line.
   */
  say?: LocalizedText;
}

/** WS-B fix round (D-P1): one sign of a row built outside the table. */
export interface WhereToGoPlanSign {
  id: string;
  text: LocalizedText;
  /** This sign alone means call 911. */
  call911?: boolean;
}

/**
 * WS-B fix round (D-P1, R1-08): a where-to-go row from outside the table, used
 * only when the patient has no table row: the papers-first call plan's own
 * warning signs (FEATURE_ED_CALL_PLAN; a generic plan such as headache papers).
 * Its signs are matched by their words, like the paper warning list. No office,
 * doctor or expected column.
 */
export interface WhereToGoPlanRow {
  origin: 'call_plan';
  label: LocalizedText;
  keySigns: WhereToGoPlanSign[];
  otherSigns: WhereToGoPlanSign[];
  action: LocalizedText;
  actionIs911: boolean;
}

export interface WhereToGoRow {
  conditionId: WhereToGoConditionId;
  /** Plain label for prompts ("abdominal pain"). */
  label: LocalizedText;
  er: {
    /** 2 to 4 signs: the teach-back target (D1, D3). Key signs first in prompts. */
    keySigns: WhereToGoSign[];
    /** The rest of the template's "Return to the ED" list: named once, never quizzed. */
    otherSigns: WhereToGoSign[];
    /** The row's single action (D3). Chest pain: "Call 911. Do not drive yourself." */
    action: LocalizedText;
    /** True for chest pain: every ER-column match is `call_911`. */
    actionIs911: boolean;
  };
  edFollowUpOffice: WhereToGoOfficeEntry[];
  regularDoctor: WhereToGoPlainEntry[];
  expected: WhereToGoPlainEntry[];
  sources: WhereToGoSourceRef[];
}

/** `clinical/ed_where_to_go.v1.json`. Loader validates and throws in tests, returns null in production. */
export interface WhereToGoConfig {
  schema: typeof WHERE_TO_GO_SCHEMA;
  version: typeof WHERE_TO_GO_VERSION;
  status: 'draft';
  /** "draft built from Dele's ED templates and Brock's files on Royi's decision, Oct 16 2026". */
  reviewedBy: string;
  edClinicianReview: 'pending' | string;
  /** D3 line, said after the key signs and the action. */
  catchAll: LocalizedText;
  /** Default ER action for rows that do not override it. */
  defaultErAction: LocalizedText;
  /** Appended to a `call_regular_doctor` line produced by a closed office (`whenClosed`). */
  ifWorseGoToEr: LocalizedText;
  /**
   * WS-B fix round (R1-03, R3 P0-1): the signs that mean call 911 for EVERY ED
   * patient, whatever their rows (the IMMEDIATE 9-1-1 CRITERIA, the modules'
   * CALL 911 NOW lists and the knowledge bank's cross-cutting 911 signs). The
   * resolver checks them first, with no row needed; each row also carries a
   * copy (or a sign that `covers` it) so every consumer of the rows sees them.
   */
  universal911: WhereToGoSign[];
  rows: WhereToGoRow[];
}

/** One open interval in the office's weekly schedule, local to `timeZone`. */
export interface OfficeHoursWindow {
  /** 0 = Sunday ... 6 = Saturday. */
  day: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  /** "HH:MM", 24-hour. */
  open: string;
  close: string;
}

/**
 * systemSettings `ed_follow_up_office_hours` (6.2.3; global, next to
 * `ed_follow_up_office_phone`, which is global too). Empty `weekly`, a missing
 * value or an unreadable value all mean "treat as closed" (O2).
 */
export interface OfficeHours {
  timeZone: string;
  weekly: OfficeHoursWindow[];
}

export interface ResolveWhereToGoInput {
  /** Knowledge-bank ids and/or keyed-module keys for this patient (unknown ids are ignored). */
  conditionIds: readonly string[];
  /** The patient's own paper warning lines (paper facts or parsed `warningSymptoms`). */
  paperWarnings: readonly string[];
  /**
   * WS (paper facts): the ED follow-up office and regular-doctor contacts from
   * the papers, named on the routed-difficulty reply when present (never a
   * number the papers did not print).
   */
  officeContact?: WhereToGoContact | null;
  doctorContact?: WhereToGoContact | null;
  /** What the patient reported, in their words. */
  symptom: string;
  now: Date;
  /** null = no hours set = treat as closed. */
  officeHours: OfficeHours | null;
  setting: 'in_ed' | 'at_home';
  language: WhereToGoLanguage;
  /**
   * WS-B extension (additive): 'voice' says 911 as "nine-one-one" (the phone
   * rule everywhere else in the ED prompts); 'sms' (default) writes "911".
   */
  channel?: 'voice' | 'sms';
  /**
   * WS-B fix round (R1-15): the patient's medicine lines (names as on their
   * papers), for entries with `requiresMedicine`. Absent = none known.
   */
  medicines?: readonly string[];
  /** WS-B fix round (D-P1): the call plan's own row, read only when no table row applies. */
  planRow?: WhereToGoPlanRow;
  /** R3 final F-07: the chest check (or the symptom check) runs on this call: a live chest report goes through it. */
  chestCheck?: boolean;
  /** R3 final F-08: the follow-up timeframe or date as their papers give it; absent = no timeframe is said. */
  followUpWhen?: string;
  /**
   * WS-B fix round (R1-07): the words are a reported symptom (not a question or
   * a barrier). An at-home YELLOW the table does not know then goes to the ED
   * follow-up office while it is open, else back to the emergency department
   * (more urgent than "call your doctor's office today", never less). Absent =
   * today's default (the doctor's office).
   */
  symptomDefault?: boolean;
  /**
   * Today's tier for this symptom from the existing classifiers, when the caller has
   * one. Used to enforce "never less urgent": a resolver result less urgent than this
   * tier is replaced by the tier's own destination and `source: 'default'`.
   */
  todayTier?: 'red' | 'yellow' | 'green' | 'unclear';
}

/**
 * WS-B extension (additive): what one conversation carries for the resolver,
 * resolved once per contact (the ED context builder) and handed to the
 * escalation paths, so nothing is looked up on the way to a page.
 */
/**
 * A contact to name on a routed difficulty reply: who to call and the number,
 * read straight off the patient's papers (or the configured office number). The
 * number is never invented — a contact is set only when a real number exists.
 */
export interface WhereToGoContact {
  /** The office/provider name as printed; omitted when only a bare number is known. */
  label?: string;
  /** The number as printed. */
  phone: string;
}

export interface WhereToGoConversation {
  conditionIds: readonly string[];
  paperWarnings: readonly string[];
  /**
   * WS (paper facts): the ED follow-up office and the patient's regular-doctor
   * contacts from their papers, attached to the routed-difficulty reply when
   * present. Absent = today's generic line.
   */
  officeContact?: WhereToGoContact | null;
  doctorContact?: WhereToGoContact | null;
  /** WS-B fix round (R1-15): the patient's medicine lines, for `requiresMedicine`. */
  medicines?: readonly string[];
  /** WS-B fix round (D-P1): the call plan's own row, read only when no table row applies. */
  planRow?: WhereToGoPlanRow;
  /** R3 final F-07: the chest check (or the symptom check) runs on this call. */
  chestCheck?: boolean;
  /** R3 final F-08: the follow-up timeframe or date as their papers give it. */
  followUpWhen?: string;
  officeHours: OfficeHours | null;
  setting: 'in_ed' | 'at_home';
  language?: WhereToGoLanguage;
  channel?: 'voice' | 'sms';
}

/** Which phone number goes with a destination, as a key into the numbers block. */
export type WhereToGoNumberKey = 'nine_one_one' | 'ed_follow_up_office' | 'regular_doctor' | null;

export interface WhereToGoResult {
  destination: WhereToGoDestination;
  /** Patient-facing line in the requested language. Plain words, no em dashes. */
  line: string;
  numberKey: WhereToGoNumberKey;
  source: WhereToGoSource;
  /**
   * What matched, for logs and the care-team reason (ids only, never the
   * patient's words). A `universal_911` match carries the first of the
   * patient's rows as `conditionId` (none when they have no row).
   * WS-B fix round: `toConfirm` = the placement is still to confirm with Brock,
   * or a fallback row's more urgent sign stepped aside for the patient's own
   * row (`deferredFrom` names it).
   */
  matched?: {
    conditionId?: WhereToGoConditionId;
    column: WhereToGoColumn;
    entryId: string;
    toConfirm?: boolean;
    deferredFrom?: string;
  };
}

/** Urgency order used by the "never less urgent" rule (higher = more urgent). */
export const DESTINATION_URGENCY: Record<WhereToGoDestination, number> = {
  call_911: 4,
  go_to_er: 3,
  call_ed_follow_up_office: 2,
  call_regular_doctor: 1,
  expected: 0,
};

// ----------------------------------------------------------------------------
// The numbers block (6.2.2): every phone number Heather may say on this contact.
// ----------------------------------------------------------------------------

export type NumbersBlockKey =
  | 'nine_one_one'
  | 'poison_control'
  | 'ed_follow_up_office'
  | 'after_hours_reply'
  | 'paper_help'
  | 'followup_appointment'
  | 'paper_followup';

export interface NumbersBlockEntry {
  key: NumbersBlockKey;
  /** Label as Heather says it ("Poison Control", "the unit, for questions"). */
  label: string;
  /** Exactly as written on the source (papers keep their own grouping). */
  phone: string;
  source: 'fixed' | 'setting' | 'paper' | 'appointment';
}

export interface NumbersBlockInput {
  language: WhereToGoLanguage;
  channel: 'voice' | 'sms';
  /** Help numbers from paper facts (WS-A), in page order. */
  paperHelp?: ReadonlyArray<{ label: string; phone: string }>;
  /** Follow-up offices printed on the papers (WS-A), in page order. */
  paperFollowUps?: ReadonlyArray<{ label: string; phone: string }>;
  /** systemSettingsRepository.getEdFollowUpOfficePhone(); null when unset. */
  edFollowUpOfficePhone?: string | null;
  /** systemSettings `ed_after_hours_reply_number` (global); null when unset (6.2.3). */
  afterHoursReplyNumber?: string | null;
  /** The structured follow-up appointment's own phone, when the chart has one. */
  followUpAppointmentPhone?: string | null;
}

/** Poison Control and 911 are always present and never replaced (safety invariant 2). */
export const FIXED_NUMBERS = {
  poisonControl: '1-800-222-1222',
  nineOneOne: '911',
} as const;

/** Post-contact audit (6.2.6): a phone number Heather said that is not in the block. */
export interface UnlistedNumberFinding {
  /** Turn reference (transcript id + turn index, or SMS message id). Never the number itself in logs. */
  turnRef: string;
  /** Normalized digits, kept only on the care-team item, never logged. */
  digits: string;
}
