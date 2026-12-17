/**
 * Symptom check ("Heather asks before she alarms"): every shared type. Pure:
 * nothing runs on import.
 *
 * The pathway: hear a risky symptom (chest, breathing, heartbeat) → floor
 * (an immediate-911 sign is RED with no questions) → ask one fixed question
 * per turn → a deterministic decision (RED, YELLOW, GREEN) from the data
 * tables in clinical/symptom_checks.v1.json (which extends
 * clinical/ed_chest_check.v1.json). Unfinished checks escalate.
 */

export const SYMPTOM_FAMILIES = ['chest', 'breathing', 'heart_rhythm'] as const;
export type SymptomFamily = (typeof SYMPTOM_FAMILIES)[number];

/** `ed`: the ED discharge lane (phone and SMS persona). `non_ed`: HF / CTP and every other lane. */
export type SymptomLane = 'ed' | 'non_ed';
export type SymptomSetting = 'at_home' | 'in_ed';
export type SymptomChannel = 'voice' | 'sms' | 'web';
export type IdentityState = 'verified' | 'pending' | 'refused';
export type Tier = 'red' | 'yellow' | 'green';
export type Lang = 'en' | 'es';

export const TIERS: readonly Tier[] = ['green', 'yellow', 'red'];

/** systemSettings key the sweep stamps on every run; a stale stamp turns the pathway off. */
export const SWEEP_HEARTBEAT_KEY = 'symptom_check_sweep_heartbeat';
export const TIER_RANK: Record<Tier, number> = { green: 0, yellow: 1, red: 2 };

export interface Bilingual {
  en: string;
  es: string;
}

/** An answer: an enum value from the variable's domain, or minutes (a number) / 'unsure'. */
export type AnswerValue = string | number;
export type Answers = Readonly<Record<string, AnswerValue>>;

// ─── The condition language (data) ───────────────────────────────────────────

export type Cond =
  | { all: Cond[] }
  | { any: Cond[] }
  | { not: Cond }
  | { answer: string; in: string[] }
  | { minutes: string; gt?: string | number; lte?: string | number }
  | { feature: string }
  | { context: ContextKey; in: string[] };

export type ContextKey = 'lane' | 'setting' | 'channel' | 'identity';

// ─── Compiled configuration ──────────────────────────────────────────────────

export interface CompiledVar {
  id: string;
  kind: 'enum' | 'minutes';
  /** Enum domain (minutes: empty). */
  values: string[];
  /** Least to most severe, for mixed answers ("same, maybe a little better" = same). */
  severity: string[];
  /** Values that count only when the check asked a question filling this variable. */
  countsOnlyIfAsked: string[];
}

export interface CompiledQuestion {
  id: string;
  fills: string[];
  text: Bilingual;
  /** May be asked before identity is verified (the danger screen). */
  screen: boolean;
  /** Undefined: voice and web. ['sms']: a text-only merged question. */
  channels?: SymptomChannel[];
  /** A fixed first text (carries its own empathy and the 911 line, D3). */
  firstText: boolean;
  /** A bare "yes" to this multi-item screen gets one "Which one?" re-ask. */
  bareYesNeedsWhich: boolean;
}

export interface CompiledRow {
  id: string;
  rule: string;
  group: string;
  when: Cond;
  outcome: Tier;
  allowedOutcomes: Tier[];
  proposedOutcome?: Tier;
  /** Why-line key per outcome; '@floor' = the matched floor sign's own line. */
  why: Partial<Record<Tier, string>>;
  greenOnlyWhen?: Cond;
  /** Evaluated before identity is verified (floor and danger-screen rows only). */
  screen: boolean;
  decision?: string;
  sources: string[];
}

export interface CompiledGroup {
  id: string;
  appliesWhen: Cond;
  rows: CompiledRow[];
}

export interface CompiledOrder {
  when?: Cond;
  questions: string[];
}

export interface CompiledFloorRow {
  id: string;
  patterns: RegExp[];
  why: Bilingual;
  /** Counts on its own; otherwise only with a mention of the family or an open check of it. */
  standalone: boolean;
}

export interface CompiledFeature {
  source: 'caller' | 'words';
  /** words: any pattern affirmed in the turn. */
  patterns: RegExp[];
  /** words: every list has an affirmed match somewhere in the turn. */
  allOf: RegExp[][];
}

export interface CompiledBudgetOutcome {
  rule: string;
  outcome: Tier;
  outcomeWhenScreenNotCleared?: Tier;
  why: string;
}

export interface CompiledFamily {
  id: SymptomFamily;
  name: Bilingual;
  lanes: SymptomLane[];
  mention: RegExp[];
  mentionExclusions: RegExp[];
  /** Inside an open or recent check of this family, these words count as a mention of it. */
  contextMention: RegExp[];
  floor: CompiledFloorRow[];
  screenVars: string[];
  defaultOutcome: Tier;
  defaultWhy: string;
  features: Record<string, CompiledFeature>;
  /** answers read from the patient's own words: var → value → patterns. */
  prefill: Record<string, Record<string, RegExp[]>>;
  vars: Record<string, CompiledVar>;
  /** var → value → patterns, for the simple answer parser. */
  answerLexicon: Record<string, Record<string, RegExp[]>>;
  questions: Record<string, CompiledQuestion>;
  smsMerges: Array<{ replace: string[]; with: string }>;
  orders: CompiledOrder[];
  groups: CompiledGroup[];
  identityRefusedContext?: { lane?: SymptomLane; setting?: SymptomSetting; features?: Record<string, boolean> };
  budget: Record<SymptomChannel, number>;
  onBudget: Record<SymptomChannel, CompiledBudgetOutcome>;
  onUnresolved: {
    level: 'emergency' | 'urgent';
    levelAfterScreen: 'emergency' | 'urgent';
    firstAnswerMinutes: number;
    smsAnswerMinutes: number;
  };
  promptTypes: Partial<Record<SymptomLane, { red: string; yellow: string }>>;
  safetyLine: { voice: Bilingual; sms: Bilingual };
  unresolvedText: { lead: Bilingual; tail: Partial<Record<SymptomLane, string>> };
  /** var → question ids that fill it (any channel). */
  askedVia: Record<string, string[]>;
}

export interface SymptomCheckSettings {
  floorGraceSeconds: number;
  absorbHours: number;
  episodeMinutes: number;
  sweepStaleMinutes: number;
  voiceStaleSeconds: number;
  lastSeenRefreshSeconds: number;
  openCheckRoutingMinutes: number;
  nightStartHour: number;
  nightEndHour: number;
  openingWordsMaxChars: number;
  greenWhenPapersListChestPain: boolean;
}

export interface SymptomCheckTextRules {
  historyMarkers: RegExp[];
  presentMarkers: RegExp[];
  presentAssertions: RegExp[];
  warningSignQuestion: RegExp[];
  someoneElse: RegExp[];
  /** A clause naming another body part is never a contextual mention. */
  otherBodyParts: RegExp[];
  answerLexicon: { yes: RegExp[]; no: RegExp[]; unsure: RegExp[] };
}

export interface SymptomCheckConfig {
  version: string;
  /** The chest source file's version (clinical/ed_chest_check.v1.json). */
  chestVersion: string;
  /** config_version stored on every check row: both versions. */
  configVersion: string;
  languages: Lang[];
  approvedBy: string;
  settings: SymptomCheckSettings;
  thresholds: Record<string, number>;
  text: SymptomCheckTextRules;
  lines: Record<string, Bilingual>;
  whys: Record<string, Bilingual>;
  families: Record<SymptomFamily, CompiledFamily>;
  riskContext: { ageOver: number; historyPatterns: RegExp[]; recentPatterns: RegExp[] };
  decisions: Array<{ id: string; rows: string[]; text: string }>;
  sources: Array<{ id: string; ref: string }>;
  /** The legacy chest check content (the adapter's flag-off behaviour). */
  legacyChest: import('./chest-legacy').ChestCheckConfig;
}

// ─── Decisions ───────────────────────────────────────────────────────────────

export interface DecideContext {
  lane: SymptomLane;
  setting: SymptomSetting;
  channel: SymptomChannel;
  identity: IdentityState;
}

export type Decision =
  | { kind: 'ask'; question: string; fills: string[]; text: Bilingual }
  | { kind: 'await_identity' }
  | {
      kind: 'decided';
      tier: Tier;
      /** The rule that decided ("C7"), or every rule that could have matched ("C8|C9"). */
      rule: string;
      /** Every rule that could have been the first match. */
      rules: string[];
      rowIds: string[];
      why: Bilingual;
      via: 'row' | 'default' | 'budget' | 'undecidable';
    };
