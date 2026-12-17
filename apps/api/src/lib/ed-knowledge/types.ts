/**
 * ED discharge knowledge bank — the structured form of Brock Daniels' four RAG
 * files (knowledge/ed-discharge/source/brock_rag/). One record per condition,
 * every entry carrying a stable `id` that a grounded answer cites back.
 *
 * The bank is GENERATED (scripts/ed-knowledge/import-ed-knowledge.ts) into
 * clinical/ed_knowledge_bank.v1.json and never hand-edited. The only
 * hand-authored input is the tier table (clinical/ed_red_flag_tiers.v1.json),
 * because Brock's guide names the Green/Yellow/Red tiers but does not tag each
 * red-flag concept with one.
 */

export const ED_KB_CONDITION_IDS = [
  'low_risk_chest_pain',
  'abdominal_pain',
  'pneumonia',
  'uri',
  'uti',
  'pyelonephritis',
  'cellulitis',
  'laceration_repair',
  'asthma_copd',
  'gi_illness',
  'dehydration',
] as const;
export type EdKbConditionId = (typeof ED_KB_CONDITION_IDS)[number];

export function isEdKbConditionId(value: unknown): value is EdKbConditionId {
  return typeof value === 'string' && (ED_KB_CONDITION_IDS as readonly string[]).includes(value);
}

export type EdTier = 'RED' | 'YELLOW' | 'GREEN';

/** A citation marker like [12], resolved against the file's reference list. */
export interface SourceRef {
  file: string;
  section: string;
  citations: number[];
}

export interface KbText {
  id: string;
  text: string;
  source: SourceRef;
}

export interface KbRedFlag {
  id: string;
  /** The guide's bullet label, e.g. "Treatment failure". */
  concept: string;
  /** The bullet body, split on ';' — what a patient might describe. */
  patientPhrases: string[];
  tier: 'RED' | 'YELLOW';
  /** Phrases that are RED even though the concept is YELLOW. */
  redPhrases?: string[];
  /** Cross-cutting flags only: conditions where the flag does not apply (their own RED concepts decide). */
  exemptFor?: EdKbConditionId[];
  /** Why this tier (from the tier table), shown to reviewers. */
  tierRationale: string;
  source: SourceRef;
}

export interface KbTimelineStep {
  when: string;
  expect: string;
}

export interface KbMedClass {
  id: string;
  className: string;
  representativeAgents: string;
  role: string;
  source: SourceRef;
}

export interface KbCondition {
  id: EdKbConditionId;
  name: string;
  version: string;
  sourceFiles: string[];
  plainExplanation: KbText;
  expectedCourse: { summary: KbText[]; timeline: KbTimelineStep[] };
  onTrackSigns: KbText[];
  /** "Contact your doctor within a day" — present only where the source says so. */
  concerningSigns: KbText[];
  /** "Contact your doctor or return to the ED if…" lists from the discharge doc. */
  returnPrecautions: KbText[];
  homeCareActions: KbText[];
  redFlags: KbRedFlag[];
  /** 911-level; always tier RED. */
  emergencyTriggers: KbText[];
  /** Never close a conversation on these alone (chest pain has them). */
  reassuringButNotExclusionary: KbText[];
  /** Condition-specific high-risk contexts (lower the escalation threshold). */
  riskContexts: KbText[];
  calibrationNotes: KbText[];
  assessmentQuestions: KbText[];
  commonMedClasses: KbMedClass[];
  reviewedBy: string;
  edClinicianReview: 'pending' | 'approved';
}

export interface KbRiskModifier {
  id: string;
  label: string;
  text: string;
  source: SourceRef;
}

export interface KbGlobal {
  tierDefinitions: Array<{ tier: EdTier; action: string; trigger: string; source: SourceRef }>;
  /** Cross-cutting red flags; always tier RED regardless of condition. */
  crossCuttingRedFlags: KbRedFlag[];
  /** Raise the tier by one when the symptom matches the modifier's wording. */
  contextualRiskModifiers: KbRiskModifier[];
  universalMedicationAdvice: KbText[];
  universalFollowUpGuidance: KbText[];
  call911AnyCondition: KbText[];
  /** "Agent Implementation Notes" from the medication-classes file. */
  medicationAgentRules: KbText[];
}

export interface KbReference {
  file: string;
  number: number;
  text: string;
}

export interface EdKnowledgeBank {
  schema: 'ed_knowledge_bank';
  version: string;
  generatedFrom: Array<{ file: string; sha256: string }>;
  reviewedBy: string;
  edClinicianReview: 'pending' | 'approved';
  conditions: KbCondition[];
  global: KbGlobal;
  references: KbReference[];
}

// ─── Medication reference (Medication Reference Guide.xlsx) ────────────────

export type RouteSetting = 'HOME' | 'ED_ONLY';

export interface KbInteractionPair {
  /** Normalized generic of the other drug or a class name ("anticoagulants"). */
  with: string;
  note: string;
}

export interface KbMedication {
  id: string;
  /** Normalized generics this row covers (a row may name several: "Acetaminophen / Ibuprofen"). */
  generics: string[];
  /** Brand names and common aliases (lowercase), e.g. "keflex", "bactrim", "tmp-smx". */
  brands: string[];
  displayName: string;
  drugClass: string;
  conditions: EdKbConditionId[];
  indication: string;
  mechanism: string;
  commonAdultDosage: string;
  commonSideEffects: string;
  severeSideEffects: string;
  keyDrugInteractionsRaw: string;
  interactions: KbInteractionPair[];
  foodOtcInteractions: string;
  howToTake: string;
  routeSetting: RouteSetting;
  routeSettingReason: string;
  source: SourceRef;
}

export interface EdMedicationReference {
  schema: 'ed_medication_reference';
  version: string;
  generatedFrom: Array<{ file: string; sha256: string }>;
  reviewedBy: string;
  edClinicianReview: 'pending' | 'approved';
  medications: KbMedication[];
}
