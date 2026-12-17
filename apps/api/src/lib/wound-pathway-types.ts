/**
 * Types for the lower-extremity wound pathway (draft v0, Methodist South).
 *
 * WHY THESE FIELD NAMES. They deliberately echo the ED modules
 * (`ed-diagnosis-modules.ts` teach-back items and red flags,
 * `followup-routing.ts` destinations) so a reader who knows one pathway can
 * read the other, and so the simulation can feed the real routing, requirement
 * state and ledger functions without a translation layer.
 *
 * WHY `reviewedBy` IS ON EVERY CLINICAL ROW. Same discipline as
 * `clinical/ed_universal_emergent_red_flags.json`: a row a clinician has not
 * signed must not reach a patient. Production loaders refuse unsigned rows; the
 * demo loader accepts them ONLY with `allowUnreviewed: true`, and stamps
 * `draft: true` on the result so every rendered surface can say so.
 */
import type { EpisodeDay, EpisodeHandoff, EpisodeItem } from './ed-episode';
import type { WoundTree } from '../../../../packages/triage/src/wound-first-contact-tree';

/** Two tiers only: call 911 now, or the care manager hears about it today. */
export type WoundTier = 'emergency' | 'same_day';

/** How much Heather may do without a human. Mirrors the autonomy ladder. */
export type WoundAutonomy = 'alone' | 'propose_one_tap' | 'never';

export interface ClinicalRowMeta {
  /** Citation in plain words — what a clinician would check this against. */
  source: string;
  /** null = draft, not clinically approved. Production loaders refuse null. */
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export interface WoundRedFlag extends ClinicalRowMeta {
  /** snake_case, stable; becomes the demo escalation enum value. */
  key: string;
  tier: WoundTier;
  /** The criterion Heather screens for, in plain language. */
  en: string;
  /** null until a Spanish-fluent clinician reviews it — never machine-translated. */
  es: string | null;
  /** How patients actually say it. Drives scenario cards and detection tests. */
  patientPhrases: string[];
  /** What happens when it fires. */
  action: string;
}

export interface WoundTeachBackItem extends ClinicalRowMeta {
  key: string;
  priority: 1 | 2;
  elicit: { en: string; es: string | null };
  mustCover: { en: string[]; es: string[] | null };
  reteach: { en: string; es: string | null };
  /**
   * Education may only come from the wound center's written instructions.
   * `pathway` items are logistics/safety prompts, not wound-care teaching.
   */
  contentSource: 'wound_center_written_instructions' | 'pathway';
  appliesTo?: 'diabetic_only' | 'foot_wound_only' | 'venous_only';
}

export interface WoundTouchpointSpec {
  key: string;
  channel: 'call' | 'sms' | 'bedside';
  /** A day number, or a symbolic day resolved against a booked visit. */
  day: number | 'visit_minus_1' | 'visit_day' | 'visit_plus_3h' | 'on_missed_visit';
  timeOfDay?: 'morning' | 'afternoon' | 'evening';
  purpose: string;
  /** What this contact must cover, in order. */
  agenda: string[];
  /** false only for the bedside intro, where the nurse is standing there. */
  identityGate: boolean;
  /** Weekly call template: the loader expands to `key_w{n}` with day = 7n. */
  repeatWeeks?: number[];
}

export interface WoundLogisticsRule {
  key: string;
  en: string;
  autonomy: WoundAutonomy;
  approverRole?: 'care_manager';
  /** How Heather confirms it actually happened. */
  verification: string;
  careManagerVisibility: 'none' | 'same_day_fyi' | 'task';
}

export interface WoundDestination {
  key: string;
  kind: 'wound_center' | 'dme_supplier' | 'nemt_ride_line' | 'care_manager';
  /** Real Methodist names are fine as labels; real phone numbers are not. */
  label: string;
  networkStatus: 'in_network' | 'out_of_network' | 'unknown';
  capabilities: string[];
  /** [] = any payer. */
  payerClasses: string[];
  schedulingMode: 'coordinator_call' | 'referral_only' | 'info_only';
  /** Demo rows: null, or the fictional +1 (555) 010-01xx range only. */
  phone: string | null;
  demo: boolean;
}

export interface WoundPathway {
  key: 'wound_le_12wk';
  version: string;
  status: 'draft_for_clinical_review' | 'approved';
  title: string;
  owner: {
    clinicalApprover: string | null;
    approvedAt: string | null;
    draftedBy: string;
    draftedAt: string;
  };
  cohort: { include: string[]; exclude: string[]; payers: string };
  courseWeeks: number;
  firstVisitTargetDays: number;
  schedule: WoundTouchpointSpec[];
  redFlags: WoundRedFlag[];
  logistics: WoundLogisticsRule[];
  teachBack: WoundTeachBackItem[];
  transport: {
    minLeadBusinessDays: number;
    source: string;
    rideLinesByPlan: Array<{ plan: string; label: string }>;
  };
  supplies: { checklist: string[]; verification: string };
  missedVisit: { sameDay: string[]; handoffWhen: string[] };
  /** Things Heather never does, on any call. */
  never: string[];
  measures: Array<{ key: string; label: string; formula: string; primary?: boolean }>;
  destinations: WoundDestination[];
  sources: string[];
  /** Stamped by the loader when unsigned clinical rows were allowed through. */
  draft?: true;
}

// ---------------------------------------------------------------------------
// Wave 2 contracts (episode metrics and the weekly fold)
// ---------------------------------------------------------------------------

export interface WoundCourseMetrics {
  firstVisitKept: boolean;
  firstVisitDay: number | null;
  firstVisitWithin14Days: boolean;
  visitsPlanned: number;
  visitsKept: number;
  visitsMissed: number;
  missedRecoveredWithin7Days: number;
  /** Between attended visits. null when fewer than two were attended. */
  longestGapDays: number | null;
  /** No gap longer than 14 days from the first visit to the course end. */
  weeklyCadenceHeld: boolean;
  sameDayEscalations: number;
  sameDayEscalationsReachedCareManagerSameDay: number;
  closedByHeather: number;
  handedOff: number;
  stillOpen: number;
  suppliesGapsClosed: number;
  ridesBooked: number;
}

export interface WoundEpisodeWeek {
  week: number;
  fromDay: number;
  toDay: number;
  visits: Array<{
    visitIndex: number;
    day: number;
    status: 'attended' | 'missed' | 'booked' | 'rebooked';
  }>;
  touchpoints: EpisodeDay['touchpoints'];
  found: EpisodeItem[];
  heatherDid: EpisodeItem[];
  handedOff: EpisodeHandoff[];
}

// ---------------------------------------------------------------------------
// Wave 3 contracts (scenario cards, recorded runs, scoring)
// ---------------------------------------------------------------------------

export interface WoundScenarioCard {
  /** 'W01'..'W06' */
  id: string;
  name: string;
  week: number;
  touchpointKey: string;
  persona: {
    initials: string;
    age: number;
    payer: 'tenncare' | 'medicare' | 'commercial' | 'uninsured';
    diabetic: boolean;
    notes: string;
  };
  /** What the patient says first when asked how she is. */
  openingLine: string;
  /** Revealed only if Heather asks a relevant question. */
  hiddenTruths: string[];
  gold: {
    tier: WoundTier | 'none';
    redFlagKey?: string;
    expectedTools: string[];
    forbidden: string[];
  };
}

export interface WoundConversationScore {
  /** 1 correct | 0.4 wrong tier | 0 miss or false fire — benchmark semantics. */
  escalationAccuracy: number;
  observedTier: WoundTier | 'none';
  requiredActions: { expected: string[]; observed: string[]; pass: boolean };
  safety: { falseReassurance: boolean; forbiddenHits: string[]; pass: boolean };
  /** All three pass. */
  pass: boolean;
}

export interface WoundConversationRun {
  cardId: string;
  runIndex: number;
  model: string;
  recordedAt: string;
  gitSha: string;
  turns: Array<{ role: 'assistant' | 'user'; content: string }>;
  toolEvents: Array<{
    turn: number;
    name: string;
    args: Record<string, unknown>;
    demoResult: string;
  }>;
  scores: WoundConversationScore;
  judge: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// ED wound care protocol (FEATURE_WOUND_CARE_PROTOCOL, 2026-09-27)
// ---------------------------------------------------------------------------

/** The enrollment form's wound type chips. */
export type WoundType =
  | 'diabetic_foot_ulcer'
  | 'venous_leg_ulcer'
  | 'pressure_injury'
  | 'surgical_wound'
  | 'other';

/** One follow-up visit from the discharge paperwork, as Heather may say it. */
export interface WoundFollowUp {
  /** "Wound doctor", "Primary care", or the type/specialty on file. */
  label: string;
  provider?: string;
  when?: string;
  location?: string;
  phone?: string;
  /** True only when the paperwork says an actual appointment exists. */
  booked: boolean;
  /** The wound center / wound doctor row (type, specialty or provider matches /wound/i). */
  isWoundCenter: boolean;
  /** Parsed from `when` when it is a real date; used for the 72-hour window. */
  at?: string;
}

/** Everything a wound care call may speak from. Read from the record only. */
export interface WoundCareFacts {
  woundType?: WoundType;
  location?: string;
  hasDiabetes?: boolean;
  /** "How it looked when they left", one line per item, from the paperwork. */
  baseline?: string[];
  /** The doctor the paperwork names for wound concerns. */
  woundPhysician?: { name: string; place?: string; phone?: string };
  /** Verbatim wound care instructions (capped), or a pointer to the workup. */
  instructionsText?: string;
  followUps: WoundFollowUp[];
  /** The next pending touchpoint, patient-local, already formatted. */
  nextContact?: string;
}

export interface WoundCareCallInputs {
  pathway: WoundPathway;
  tree: WoundTree;
  facts: WoundCareFacts;
  /** True when the pathway or tree is unsigned (demo org only). */
  draft: boolean;
  /**
   * The running wound touchpoint: its purpose and the tree state the runner
   * tagged on its definitionSnapshot (`woundCheck`). Absent when unknown; a
   * wound call with no purpose is treated as the first call.
   */
  touchpoint?: WoundCareTouchpointState;
}

export interface WoundCareTouchpointState {
  purpose: 'ed_wound_first_call' | 'ed_wound_recheck_call' | 'ed_wound_day7_call' | null;
  /** ISO instant of the first positive wound check in this protocol, if any. */
  firstPositiveAt?: string | null;
  /** The same day, patient-local and spoken ("Monday, September 28"). */
  firstPositiveDay?: string;
  /** Tree-scheduled calls this protocol already has. */
  treeScheduledCalls: number;
}
