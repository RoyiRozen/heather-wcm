/**
 * API Client for Dashboard
 */

import { getConfiguredApiBaseUrl, getPrimaryApiBaseUrl, isLocalhostBrowser } from './lib/runtimeTargets';
import { callRecordingFilename } from './lib/call-recording-filename';

const IS_LOCALHOST = isLocalhostBrowser();
const API_BASE = getPrimaryApiBaseUrl();
/** The triage decision behind an alert (apps/api/src/lib/triage-decision/alert-basis.ts). Fixed codes only. */
export interface AlertDecisionBasis {
  decidedBy: string;
  destination: string | null;
  careTeam: string | null;
  comparedToDischarge: string;
  happeningNow: string;
  redSignId: string | null;
  adjustments: string[];
  reason: string | null;
  todayTier: string | null;
}

export interface Escalation {
  id: string;
  patientId: string;
  promptType: string;
  level: 'moderate' | 'urgent' | 'emergency';
  reason: string;
  recommendation?: string;
  messageContext?: string;
  status: 'unreviewed' | 'reviewed' | 'resolved';
  createdAt: string;
  reviewedAt?: string;
  reviewerNotes?: string;
  transcriptId?: string | null;
  // Twilio call SID of the originating voice call (detail endpoint only; null for SMS/web).
  callSid?: string | null;
  clinicallyWarranted?: boolean | null;
  acknowledgedAt?: string | null;
  // Clinician-page (on-call SMS) delivery state. 'failed' = nobody was paged.
  // 'skipped' (ED pilot program): nobody was paged on purpose; see notificationSkipReason.
  notificationStatus?: 'pending' | 'sent' | 'failed' | 'skipped';
  // ED pilot program (0120): 'outside_hours' (ED alert after the ED active hours)
  // or 'no_ed_roster' (no ED on-call list set). The alert still shows here.
  notificationSkipReason?: 'outside_hours' | 'no_ed_roster' | null;
  // Pilot P0-8: created outside clinical coverage hours (next-business-day queue).
  afterHours?: boolean;
  // Where Heather sent the patient (0120) and which mechanism raised the alert (0128).
  patientDestination?: 'call_911' | 'go_to_er' | 'call_ed_follow_up_office' | 'call_regular_doctor' | null;
  raisedBy?: string | null;
  /** Nov 25, 2026: the triage decision behind the alert (detail view only; absent when none answered). */
  decisionBasis?: AlertDecisionBasis | null;
  // Pilot P0-7: set when the SLA sweep re-paged an unacknowledged P1.
  repagedAt?: string | null;
  // Disposition routing (FEATURE_DISPOSITION_ROUTING): Heather's suggested
  // destination within the band, the care team's one-tap choice, what happened.
  recommendedDisposition?: CareSettingType | null;
  recommendedDispositionRationale?: string | null;
  recommendedCareSettingId?: string | null;
  actualDisposition?: CareSettingType | null;
  actualCareSettingId?: string | null;
  dispositionOutcome?: DispositionOutcome;
  dispositionConfirmedAt?: string | null;
  dispositionConfirmedVia?: 'callback' | 'care_team' | 'record' | null;
  verificationState?: EscalationVerificationState;
  // Detail endpoint only, flag on: the org's active care map for override choices.
  careMap?: Array<{ id: string; settingType: CareSettingType; label: string }>;
  patient?: {
    id: string;
    phone: string;
    language: string;
    consentedAt?: string;
    firstName?: string;
    lastName?: string;
  };
}

export type CareSettingType = 'pcp_same_day' | 'house_visit' | 'clinic' | 'snf_eval' | 'ed' | 'er_911';
export type DispositionOutcome =
  | 'seen_same_day'
  | 'treat_and_release'
  | 'admitted'
  | 'no_show'
  | 'resolved_no_visit'
  | 'pending';
export type EscalationVerificationState =
  | 'none'
  | 'action_window'
  | 'confirmation_due'
  | 'confirmed'
  | 'exception';

export const DISPOSITION_OUTCOME_LABELS: Record<Exclude<DispositionOutcome, 'pending'>, string> = {
  seen_same_day: 'Seen same day',
  treat_and_release: 'Treated & released',
  admitted: 'Admitted',
  no_show: 'Did not happen',
  resolved_no_visit: 'Resolved, no visit',
};

export const CARE_SETTING_TYPE_LABELS: Record<CareSettingType, string> = {
  pcp_same_day: 'Same-day PCP slot',
  house_visit: 'House visit / mobile team',
  clinic: 'Clinic visit',
  snf_eval: 'SNF evaluation',
  ed: 'Emergency department',
  er_911: '911 / emergency',
};

export interface PatientsPageResult {
  patients: Patient[];
  total: number;
  limit: number;
  offset: number;
}

// Caregiver / escalation contact for a patient (escalation_targets row).
// family_seat = caregiver/family member; they receive escalation SMS per the
// routing flags (FEATURE_FAMILY_ESCALATIONS / FEATURE_CAREGIVER_ROUTING).
export interface PatientEscalationTarget {
  id: string;
  patientId: string;
  kind: 'family_seat' | 'self_provided_clinician' | 'org_care_team';
  name: string | null;
  phone: string;
  relationship: string | null;
  minLevel: 'moderate' | 'urgent' | 'emergency';
  priorityOrder: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  /** Block 11: Heather calls this person instead of the patient. */
  isPrimaryContact?: boolean;
  relationshipToPatient?: CaregiverRelationship | null;
  primaryContactConsentAt?: string | null;
}

export interface CadenceMetrics {
  patients: number; openNeeds: number; orphanedNeeds: number; orphanedNeedRate: number | null;
  prnContacts: number; prnActionable: number; prnYield: number | null;
  anchorContacts: number; anchorActionable: number; anchorYield: number | null;
  prnEarnsItsKeep: boolean | null; adherenceTimeToDetectionHoursMedian: number | null;
  contactsPerPatient: number | null; declinedOrNoAnswerRate: number | null;
  noneDecisions: number; contactDecisions: number; reviewed: number; reviewVerdicts: Record<string, number>;
}
export interface CadenceDecisionRecord {
  id: string; patientId: string; decidedAt: string; decision: { kind: string; at?: string | null; channel?: string | null; agenda?: string[] };
  reasoning: string; evidenceTags?: string[] | null; envelopeChecks: Record<string, unknown>; source: string;
}

export type CaregiverRelationship = 'spouse' | 'child' | 'grandchild' | 'aide' | 'friend' | 'other';
export const CAREGIVER_RELATIONSHIP_LABELS: Record<CaregiverRelationship, string> = {
  spouse: 'Spouse / partner',
  child: 'Son / daughter',
  grandchild: 'Grandchild',
  aide: 'Home aide',
  friend: 'Friend / neighbor',
  other: 'Other',
};

export interface PatientProfile {
  socialContext?: string;
  backgroundInfo?: string;
  familyInfo?: string;
  caseManagerNotes?: string;
  emotionalState?: string;
  pastNeeds?: string;
  lastUpdated?: string;
  updatedBy?: string;
  avatarUrl?: string;
  age?: number;
  gender?: string;
  race?: string;
  insuranceProvider?: string;
  insuranceStatus?: string;
  /** Care-plan targets (0072/0075), edited via EditPatientModal. */
  fluidTargetMl?: number;
  sodiumTargetMg?: number;
  fluidRestrictionWaived?: boolean;
}

export type PatientLanguage = 'en' | 'es';
export type PatientDiseasePhase =
  | 'post-acute-followup'
  | 'active-disease'
  | 'preventive-wellness'
  | 'unknown';
export type PatientRiskScore = 'red' | 'yellow' | 'green';
export type HfType = 'hfrEF' | 'hfpef' | 'hfmrEF' | 'unknown';
export type NyhaClass = 'I' | 'II' | 'III' | 'IV' | 'unknown';
export type AdherenceLevel = 'non_compliant' | 'sometimes_compliant' | 'compliant' | 'unknown';
export type FinancialStrainLevel = 'none' | 'mild' | 'moderate' | 'severe' | 'unknown';
export type DepressionSeverity = 'none' | 'mild' | 'moderate' | 'severe' | 'unknown';

export interface HfProfileInput {
  age?: number;
  primaryLanguage?: string;
  /** Daily fluid restriction in ml (0072). Shown to patients in cups. */
  fluidTargetMl?: number;
  /** Daily sodium restriction in mg (0072). */
  sodiumTargetMg?: number;
  /**
   * True = physician reviewed fluids and deliberately prescribed no restriction
   * (0075). Distinct from `fluidTargetMl` being absent, which means "not recorded".
   */
  fluidRestrictionWaived?: boolean;
  hfType?: HfType;
  nyhaClass?: NyhaClass;
  lvefPercent?: string;
  comorbidities?: string;
  financialStrain?: FinancialStrainLevel;
  transportationAccess?: string;
  socialSupport?: string;
  healthLiteracy?: string;
  numberHospitalizations2yr?: number;
  numberEdVisits2yr?: number;
  stageOfChange?: string;
  preferredContact?: string;
  medicationAdherence?: AdherenceLevel;
  mainAdherenceBarrier?: string;
  weightMonitoringFrequency?: string;
  weightMonitoringBarrier?: string;
  fluidAdherence?: AdherenceLevel;
  dietAdherence?: AdherenceLevel;
  dietBarrier?: string;
  symptomBurden?: string;
  depressionSeverity?: DepressionSeverity;
  briefNarrative?: string;
  dischargeInstructions?: string;
}

export interface CreatePatientPayload {
  firstName?: string;
  lastName?: string;
  phone: string;
  email?: string | null;
  mrn?: string;
  language?: PatientLanguage;
  diseasePhase?: PatientDiseasePhase;
  dischargeDate?: string | null;
  baselineWeightLbs?: number | string;
  /** ISO date the baseline weight was actually measured (0071 / MED-17). */
  baselineWeightAsOf?: string;
  /**
   * Explicit acknowledgment that the baseline weight is not available yet.
   * Without a weight AND without this, enrollment is refused with 422 — the
   * point is that a missing baseline is a decision, not an oversight.
   */
  baselineWeightPending?: boolean;
  riskScore?: PatientRiskScore;
  diagnosis?: string;
  dob?: string;
  caseContext?: Record<string, unknown> | string;
  hfProfile?: HfProfileInput;
  /**
   * Which clinical protocol this patient's calls run: 'hf' (CTP) or 'general'
   * (ED pilot, once ED_DISCHARGE_PROTOCOL_ENABLED is on). Send it explicitly —
   * the column defaults to 'general', so an omitted value silently opts a CTP
   * patient into the ED protocol the day that flag is enabled.
   */
  conditionRoute?: 'hf' | 'general';
  /** ED pilot study diagnosis; one of ED_DIAGNOSIS_KEYS. Selects the clinical module. */
  edDiagnosis?: string;
  /**
   * Tell the server not to assign the org's default journey because the caller
   * is about to assign a specific preset. Prevents the two from racing and
   * leaving the patient on two active protocols.
   */
  skipDefaultJourney?: boolean;
  /**
   * Coverage class (ED transitions loop, FEATURE_ED_TRANSITIONS). One of
   * PILOT_PAYERS (apps/api/src/routes/dashboard.ts) — 'Medicare' | 'Medicaid'
   * | 'uninsured' | 'commercial'. Omit/blank ("unknown") sends no payer.
   */
  payer?: 'Medicare' | 'Medicaid' | 'uninsured' | 'commercial';
}

export interface DischargeSummarySuggestions {
  patient?: {
    firstName?: string;
    lastName?: string;
    mrn?: string;
    language?: PatientLanguage;
    dischargeDate?: string;
    diseasePhase?: PatientDiseasePhase;
    diagnosis?: string;
    baselineWeightLbs?: string;
    /** 4.2: when the discharge weight was true (the discharge date). */
    baselineWeightAsOf?: string;
    baselineWeightSource?: string;
  };
  caseContext?: {
    firstName?: string;
    lastName?: string;
    diagnosis?: string;
    diseasePhase?: PatientDiseasePhase;
    hospital?: string;
    attending?: string;
    medications?: string[];
    /** Medications the patient should START or CONTINUE (with dose if present). */
    medicationsToStart?: string[];
    /** Medications the patient should STOP, HOLD, or DISCONTINUE. */
    medicationsToStop?: string[];
    allergies?: string[];
    /** Warning signs / "return to the ED if…" red-flag instructions, one per entry. */
    warningSymptoms?: string[];
    followUp?: string[];
    followUpsStructured?: Array<{
      provider?: string;
      specialty?: string;
      date?: string;
      time?: string;
      location?: string;
      phone?: string;
    }>;
    backgroundInfo?: string;
    briefNarrative?: string;
    dischargeInstructions?: string;
    ejectionFraction?: string;
  };
  hfProfile?: Partial<HfProfileInput> & {
    hfType?: HfType;
    nyhaClass?: NyhaClass;
    lvefPercent?: string;
  };
}

export interface DischargeSummaryPreviewResponse {
  success: boolean;
  parsed: {
    patientName?: string;
    mrn?: string;
    hospital?: string;
    dischargeDate?: string;
    diagnoses?: string[];
    medications?: string[];
    instructions?: string[];
    followUp?: string[];
    allergies?: string[];
    attending?: string;
    rawText: string;
    extractedAt: string;
  };
  suggestions: DischargeSummarySuggestions;
  matches: DischargePatientMatch[];
  /**
   * Non-fatal extraction diagnostics from the server (e.g. "OCR unavailable",
   * OpenAI auth failures). Optional for compatibility with older servers.
   */
  extraction?: {
    textLength: number;
    warnings: string[];
  };
}

export interface DischargePatientMatch {
  patientId: string;
  firstName?: string | null;
  lastName?: string | null;
  phone: string;
  mrn?: string | null;
  score: number;
  reasons: string[];
  diseasePhase?: string | null;
  contextSummary?: string;
}

export interface Patient {
  id: string;
  phone: string;
  email?: string | null;
  language: string;
  isActive: boolean;
  createdAt: string;
  dischargeDate?: string | null;
  lastContactAt?: string;
  firstName?: string;
  lastName?: string;
  updatedAt?: string;
  /**
   * Coverage class (ED transitions loop, FEATURE_ED_TRANSITIONS). One of
   * PILOT_PAYERS — 'Medicare' | 'Medicaid' | 'uninsured' | 'commercial' — or
   * null/absent when not recorded.
   */
  payer?: 'Medicare' | 'Medicaid' | 'uninsured' | 'commercial' | null;
  diseasePhase?: 'post-acute-followup' | 'active-disease' | 'preventive-wellness' | 'unknown';
  diseasePhaseSince?: string;
  caseContext?: Record<string, unknown> | string;
  patientProfile?: PatientProfile; // Parsed profile data
  lastReconciliationDate?: string;
  reconciliationNotes?: string;
  priority?: 'A' | 'B' | 'C';
  status?: string;
  nextScheduledAt?: string | null;
}

// Pilot (TCM-shadow) scoreboard — see GET /api/dashboard/pilot-metrics
export interface PilotMetrics {
  funnel: {
    enrolled: number;
    attempted: number;
    reached: number;
    completedArc: number;
    overallContactRate: number;
  };
  byPayer: Array<{
    payer: string;
    enrolled: number;
    attempted: number;
    reached: number;
    contactRate: number;
  }>;
  payerGapPts: number;
  shadow: { episodes: number; dollars: number };
  escalations: {
    total: number;
    labeled: number;
    warranted: number;
    precision: number | null;
  };
  cost: {
    costPerPatient: number;
    telephonyAndAi: number;
    humanCostPerPatient: number;
    humanMinutesPerPatient: number;
  };
  targets: {
    contactRate: number;
    payerGapPts: number;
    escalationPrecision: number;
    costPerPatient: number;
    humanMinutesPerPatient: number;
    shadowDollars: number;
  };
}

// CCM/RPM shadow-billing (monthly, deterministic — see
// packages/storage/src/lib/ccm-requirements.ts for readiness semantics).
export type BillingCptReadiness =
  | 'ready'
  | 'ready_pending_attestation'
  | 'not_ready'
  | 'not_applicable';

export interface BillingMonthSummary {
  patientId: string;
  patientName: string;
  mrn: string | null;
  interactiveMinutes: number;
  interactiveContacts: number;
  smsTouches: number;
  weightReadingDays: number;
  readyCptCodes: string[];
  estShadowDollars: number;
  catalogVersion: string;
  generatedAt: string;
}

export interface BillingCptEvaluation {
  cpt: string;
  program: 'ccm' | 'rpm';
  descriptor: string;
  readiness: BillingCptReadiness;
  units: number;
  requirements: Array<{
    key: string;
    label: string;
    status: 'met' | 'not_met' | 'needs_attestation';
    evidence: string;
  }>;
  estShadowDollars: number;
}

export interface BillingMonthDetail extends Omit<BillingMonthSummary, 'patientName' | 'mrn'> {
  month: string;
  evaluation: {
    month: string;
    cpts: BillingCptEvaluation[];
    readyCptCodes: string[];
    estShadowDollarsTotal: number;
    warnings: string[];
    catalogVersion: string;
  };
  note: string;
}

export interface Message {
  id: string;
  patientId: string;
  direction: 'inbound' | 'outbound';
  body: string;
  content?: string; // Alias for backward compatibility
  channel?: 'sms' | 'voice' | 'email';
  twilioSid?: string;
  subject?: string | null;
  providerMessageId?: string | null;
  sentByUserId?: string | null;
  sentByDisplay?: string | null;
  recipientAddress?: string | null;
  timestamp: string;
  createdAt?: string; // Alias for backward compatibility
}

export interface TranscriptMessage {
  role: 'system' | 'user' | 'assistant' | string;
  content: string;
  timestamp?: string | number | Date;
}

export interface Transcript {
  id: string;
  patientId?: string | null;
  conversationId: string;
  messages: TranscriptMessage[];
  channel?: 'sms' | 'voice' | 'web' | null;
  startedAt: string;
  updatedAt?: string;
  experience?: string | null;
  // Twilio call SID of the linked voice call (null for SMS/web transcripts).
  callSid?: string | null;
}

export type ConversationReviewRating = 'bad' | 'not_great' | 'good';
export type ConversationReviewEscalationLabel =
  | 'correct'
  | 'missed'
  | 'unnecessary'
  | 'wrong_level'
  | 'wrong_prompt_type'
  | 'wrong_level_and_prompt_type';

export interface ConversationReviewFlagInput {
  startMessageIndex: number;
  endMessageIndex: number;
  tags: string[];
  note?: string | null;
}

/** Severity a reviewer says an escalation should have had. */
export type ConversationReviewExpectedLevel = 'moderate' | 'urgent' | 'emergency';

export interface ConversationReviewEscalationLabelInput {
  escalationId?: string | null;
  label: ConversationReviewEscalationLabel;
  expectedLevel?: ConversationReviewExpectedLevel | null;
  expectedPromptType?: string | null;
  startMessageIndex?: number | null;
  endMessageIndex?: number | null;
  note?: string | null;
}

export interface ConversationReviewSubmitPayload {
  // Protocol step 8: ratings are optional — the simplified review is comments-only.
  safetyRating?: ConversationReviewRating | null;
  conversationErgonomicsRating?: ConversationReviewRating | null;
  humannessEmpathyRating?: ConversationReviewRating | null;
  informationGatheringResponseRating?: ConversationReviewRating | null;
  note?: string | null;
  flags: ConversationReviewFlagInput[];
  escalationLabels: ConversationReviewEscalationLabelInput[];
}

export interface PromptSection {
  key: string;
  title: string;
  text: string;
}

export interface PromptRevisionProposal {
  id: string;
  sectionKey: string;
  sectionTitle?: string | null;
  currentText: string;
  proposedText: string;
  rationale?: string | null;
  status: 'pending' | 'approved' | 'rejected';
  proposerUserId?: string | null;
  proposerName?: string | null;
  reviewNote?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
}

export interface DurableNotification {
  id: string;
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
  actorName?: string | null;
  createdAt: string;
  read: boolean;
}

export interface ConversationReviewQueueItem {
  transcriptId: string;
  patientId?: string | null;
  patient?: Patient | null;
  channel: string;
  startedAt: string;
  updatedAt?: string;
  messageCount: number;
  hasPatientTurn: boolean;
  hasAssistantTurn: boolean;
  escalationCount: number;
  recordingAvailable: boolean;
  reviewedAt?: string | null;
  /** Per-category ratings from the reviewer's assessment; null until reviewed. */
  ratings?: {
    safetyRating: ConversationReviewRating;
    conversationErgonomicsRating: ConversationReviewRating;
    humannessEmpathyRating: ConversationReviewRating;
    informationGatheringResponseRating: ConversationReviewRating;
  } | null;
  /** Worst-of-four summary, for list-level filtering/sorting; null until reviewed. */
  overallRating?: ConversationReviewRating | null;
  reviewNote?: string | null;
}

export interface ConversationReviewBundle {
  review: {
    id: string;
    transcriptId: string;
    patientId?: string | null;
    reviewerUserId?: string | null;
    safetyRating: ConversationReviewRating;
    conversationErgonomicsRating: ConversationReviewRating;
    humannessEmpathyRating: ConversationReviewRating;
    informationGatheringResponseRating: ConversationReviewRating;
    note?: string | null;
    submittedAt: string;
  };
  flags: Array<ConversationReviewFlagInput & { id: string }>;
  escalationLabels: Array<ConversationReviewEscalationLabelInput & { id: string }>;
}

export interface ConversationReviewDetail {
  transcript: Transcript;
  // Call SID of the linked voice call (exact call-record link, falling back
  // to the matched recording's SID); null for SMS/web conversations.
  callSid?: string | null;
  patient: Patient | null;
  escalations: Escalation[];
  recording: {
    id: string;
    callSid: string;
    sessionId?: string | null;
    url: string | null;
    playbackPath?: string | null;
    durationSec?: number | null;
    createdAt: string;
    status: string;
  } | null;
  review: ConversationReviewBundle | null;
}

export interface TranscriptCitation {
  sourceType: 'transcript';
  transcriptId: string;
  messageIndex: number;
  quote: string;
  role?: string;
  observedAt?: string;
}

export interface ChartCitation {
  sourceType: 'chart';
  chartField: string;
  label?: string;
  observedAt?: string;
}

export type PatientStatusCitation = TranscriptCitation | ChartCitation;

export interface PatientStatusTextItem {
  topic?: string;
  text: string;
  citations: PatientStatusCitation[];
}

export interface PatientStatusSymptomItem {
  symptom: string;
  text: string;
  lastMentionedAt?: string | null;
  citations: PatientStatusCitation[];
}

export interface PatientStatusMedicationIssue {
  medicationName: string;
  reason: string;
  citations: PatientStatusCitation[];
}

export interface PatientStatusSnapshot {
  version: string;
  generatedAt: string;
  sourceTranscriptId: string;
  conversationId: string;
  channel?: string | null;
  sourceUpdatedAt: string;
  weight: {
    lastWeightLbs: number | null;
    baselineWeightLbs: number | null;
    lastLoggedAt: string | null;
    stale: boolean;
    citations: ChartCitation[];
  };
  medicationAdherence: {
    status: 'green' | 'yellow' | 'red' | 'unknown';
    summary: string;
    lastDiscussedAt?: string | null;
    citations: PatientStatusCitation[];
    strugglingMeds: PatientStatusMedicationIssue[];
  };
  phrases: PatientStatusTextItem[];
  symptoms: {
    baseline: PatientStatusSymptomItem[];
    elevated: PatientStatusSymptomItem[];
    improved: PatientStatusSymptomItem[];
    unclear: PatientStatusSymptomItem[];
  };
  sdoh: PatientStatusTextItem[];
}

export interface PatientConversationHighlight {
  title: string;
  summary: string;
  citations: TranscriptCitation[];
  highPriority?: boolean;
}

export interface PatientStatusSummaryResponse {
  enabled: boolean;
  state: 'current' | 'updating' | 'failed' | 'missing';
  snapshot: PatientStatusSnapshot | null;
  summaryRun: {
    id: string;
    sourceTranscriptId: string;
    conversationId: string;
    channel?: string | null;
    status: 'queued' | 'running' | 'completed' | 'failed';
    model?: string | null;
    configVersion?: string | null;
    completedAt?: string | null;
    updatedAt?: string | null;
    /** CC-10: short model-authored recommendation addressed to the care team (display-only). */
    careTeamRecommendation?: string | null;
  } | null;
  latestEligibleTranscript: {
    id: string;
    conversationId: string;
    channel?: string | null;
    startedAt: string;
    updatedAt?: string | null;
  } | null;
  latestRun?: {
    id: string;
    sourceTranscriptId: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    errorMessage?: string | null;
    updatedAt?: string | null;
  } | null;
  highlightsByTranscriptId: Record<string, PatientConversationHighlight[]>;
}

export interface PatientDetails {
  patient: Patient;
  messages: Message[];
  escalations: Escalation[];
  transcripts: Transcript[];
  aiInteractions?: AIInteraction[];
}

/**
 * GET /api/patients/:patientId/discharge-document — the discharge document on
 * file, mirrored from apps/api/src/lib/discharge-document-view.ts. Missing
 * pieces are null / empty lists, never invented values.
 */
export type DischargeMedicationChange = 'start' | 'continue' | 'change' | 'stop';

export interface DischargeDocumentMedication {
  name: string;
  /** The strength as written, or "Dose not recorded". */
  dose: string;
  directions: string | null;
  change: DischargeMedicationChange | null;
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

export interface DischargeDocument {
  hasDocument: boolean;
  rawText: string | null;
  rawTextSource: 'document' | 'entered_instructions' | null;
  parsed: {
    diagnoses: string[];
    workupSummary: string | null;
    medications: DischargeDocumentMedication[];
    otherMedicationLines: string[];
    followUps: DischargeDocumentFollowUp[];
    warningSymptoms: string[];
  };
  uploadedAt: string | null;
  /**
   * What a checked read of the discharge papers kept (PAPER_FACTS, paper facts
   * PLAN 3.12.5). Absent when the switch is off or the chart holds none.
   */
  paperFacts?: DischargePaperFacts;
}

/**
 * Paper facts as the discharge document view returns them: packages/triage
 * paper-facts types (section 3.2) with every `pages` field removed. Every value
 * is as printed on the papers and passed the page check; nothing is inferred.
 */
export type DischargePaperMedicationAction = 'start' | 'change' | 'continue' | 'stop' | 'unknown';

export interface DischargePaperMedication {
  name: string;
  strength?: string;
  commonNames: string[];
  action: DischargePaperMedicationAction;
  instructions?: string;
  schedule?: Array<'morning' | 'noon' | 'evening' | 'bedtime' | 'as_needed'>;
  duration?: string;
  purpose?: string;
  signedBy?: string;
  lastGiven?: { dose?: string; at?: string };
  whatChanged?: string;
  note?: string;
  pharmacyName?: string;
}

export interface DischargePaperPharmacy {
  name: string;
  address?: string;
  phone?: string;
  medications: string[];
}

export interface DischargePaperFollowUp {
  kind: 'visit' | 'referral';
  title?: string;
  provider?: string;
  department?: string;
  place?: string;
  address?: string;
  phone?: string;
  date?: string;
  time?: string;
  window?: string;
  reason?: string;
  notes: string[];
}

export interface DischargePaperHelpContact {
  purpose: 'questions' | 'hospital_main' | 'patient_services' | 'care_coordination' | 'other';
  label: string;
  phone: string;
}

export interface DischargePaperOtherContact {
  name: string;
  place?: string;
  phone: string;
}

export interface DischargePaperFacts {
  version: 1;
  source: 'enrollment_scan' | 'upload';
  readAt: string;
  medications: DischargePaperMedication[];
  pharmacies: DischargePaperPharmacy[];
  followUps: DischargePaperFollowUp[];
  helpContacts: DischargePaperHelpContact[];
  otherContacts: DischargePaperOtherContact[];
  leftOut: Record<
    'medicine' | 'medicineField' | 'pharmacy' | 'followUp' | 'followUpField' | 'helpContact' | 'otherContact' | 'trapPhone',
    number
  >;
}

// New Medication interface
export interface Medication {
  id: string;
  patientId: string;
  medicationName: string;
  dosage?: string;
  frequency?: string;
  prescribedDate?: string;
  isActive: boolean;
  lastTakenAt?: string;
  missedDosesCount?: number;
  adherenceRate?: number;
  dischargeHospital?: string;
  prescribingPhysician?: string;
  medicationClass?: string;
}

export interface Appointment {
  id: string;
  patientId: string;
  appointmentDate: string;
  appointmentType: string;
  provider?: string;
  location?: string;
  status?: 'scheduled' | 'confirmed' | 'reschedule_needed' | 'completed' | 'cancelled';
  confirmationStatus?: string;
  notes?: string;
}

// Scheduled Appointment (AI-detected, requires approval)
export type ScheduledAppointmentStatus =
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'confirmed'
  | 'cancelled'
  | 'completed'
  | 'no_show';

export type AppointmentSource =
  | 'ai_detected'
  | 'cm_scheduled'
  | 'patient_requested'
  | 'protocol_generated';

/** One row of the merged upcoming-appointments view (GET /api/patients/:id/appointments). */
export interface UpcomingAppointmentView {
  /** ISO 8601. */
  date: string;
  label: string;
  provider?: string | null;
  location?: string | null;
  confirmed: boolean;
  /** Where it came from; only 'scheduled_appointment' rows are CM-editable. */
  source: 'appointment' | 'scheduled_appointment' | 'protocol_visit';
}

/**
 * Day-of attendance the patient reported on a call (FEATURE_APPOINTMENT_LOOP):
 * whether they made it to a recent appointment and, if not, the reason they gave.
 */
export interface AppointmentAttendanceView {
  status: 'attended' | 'no_show';
  /** Barrier reason for a no_show, if the patient gave one. */
  reason?: string | null;
  /** Free-text note in the patient's words. */
  detail?: string | null;
  /** ISO 8601. */
  recordedAt: string;
}

/** Latest coordinator/navigator booking request state (FEATURE_COORDINATOR_BOOKING). */
export interface CoordinatorBookingView {
  status: string;
  availability?: string | null;
  bookedSlotLabel?: string | null;
  updatedAt?: string | null;
}

export interface PatientAppointmentsResponse {
  /** Patient-local timezone, so times render as the patient was told (not browser tz). */
  timeZone?: string;
  upcoming: UpcomingAppointmentView[];
  scheduledAppointments: ScheduledAppointment[];
  /** Present when FEATURE_APPOINTMENT_LOOP is on; [] otherwise. Newest first. */
  attendance?: AppointmentAttendanceView[];
  /** Standing coordinator/navigator number, edited in the appointment section. */
  coordinatorPhone?: string | null;
  /** Latest coordinator booking request, or null when there is none. */
  coordinatorBooking?: CoordinatorBookingView | null;
}

export interface ScheduledAppointment {
  id: string;
  patientId: string;
  transcriptId?: string | null;
  appointmentType: string;
  suggestedDate?: string | null;
  suggestedTime?: string | null;
  confirmedDate?: string | null;
  provider?: string | null;
  location?: string | null;
  reason?: string | null;
  patientMessage?: string | null;
  aiResponse?: string | null;
  patientConfirmed?: boolean;
  status: ScheduledAppointmentStatus;
  source: AppointmentSource;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  reviewerNotes?: string | null;
  priority?: string | null;
  reminderSent?: boolean;
  createdAt: string;
  updatedAt: string;
  patient?: {
    id: string;
    phone: string;
    firstName?: string | null;
    lastName?: string | null;
  } | null;
}

export interface PatientAppointmentForProtocol {
  id: string;
  appointmentType: string;
  suggestedDate?: string | null;
  confirmedDate?: string | null;
  provider?: string | null;
  location?: string | null;
  status: string;
}

// Alias for backward compatibility
export type PatientAppointment = PatientAppointmentForProtocol;

// ─── Interaction Summary Types (Symptom Follow-Up Workflow) ─────────────────

/** Pilot P0-5: one reviewer's Likert rubric for a transcript (six domains + overall). */
export interface TranscriptReview {
  id: string;
  transcriptId: string;
  reviewerUserId: string;
  clinicalRelevance: number;
  communicationStyle: number;
  completeness: number;
  barrierIdentification: number;
  escalationAppropriateness: number;
  missedUnnecessaryEscalation: number;
  overall: number;
  comment?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TranscriptReviewSubmission = Pick<
  TranscriptReview,
  | 'clinicalRelevance'
  | 'communicationStyle'
  | 'completeness'
  | 'barrierIdentification'
  | 'escalationAppropriateness'
  | 'missedUnnecessaryEscalation'
  | 'overall'
> & { comment?: string };

/* ────────────────────────────────────────────────────────────────────────────
 * Conversation QA reviews (/reviews) — product-quality review of completed
 * conversations: coarse ratings, span flags, and escalation labels.
 * ──────────────────────────────────────────────────────────────────────────── */

export type ConversationReviewFlagTag =
  | 'unsafe'
  | 'medically_inaccurate'
  | 'missed_followup'
  | 'bad_tone'
  | 'too_verbose'
  | 'confusing'
  | 'tool_or_escalation_issue'
  | 'latency_or_interruption_issue';

/**
 * Alias of ConversationReviewEscalationLabel — the two were declared
 * separately with identical members, then drifted: this one had `| string`
 * bolted onto its use below, which made a loaded label unassignable to the
 * submit payload and broke the review page's typecheck. One union now.
 */
export type ConversationEscalationLabelValue = ConversationReviewEscalationLabel;

export interface ConversationReviewFlag {
  startMessageIndex: number;
  endMessageIndex: number;
  tags: ConversationReviewFlagTag[] | string[];
  note?: string | null;
}

export interface ConversationEscalationLabel {
  /** null for reviewer-added "missed escalation" rows. */
  escalationId: string | null;
  label: ConversationReviewEscalationLabel;
  /** Same union the submit payload accepts — a loaded label is submitted back
   *  unchanged, so a wider type here only defers the error to the save call. */
  expectedLevel?: ConversationReviewExpectedLevel | null;
  expectedPromptType?: string | null;
  startMessageIndex?: number | null;
  endMessageIndex?: number | null;
  note?: string | null;
}

export interface ConversationReviewRatings {
  safetyRating: ConversationReviewRating;
  conversationErgonomicsRating: ConversationReviewRating;
  humannessEmpathyRating: ConversationReviewRating;
  informationGatheringResponseRating: ConversationReviewRating;
}

export interface ConversationReviewSubmission extends ConversationReviewRatings {
  note?: string;
  flags: ConversationReviewFlag[];
  escalationLabels: ConversationEscalationLabel[];
}

export interface ReviewQueueItem {
  transcriptId: string;
  patient?: { id: string; firstName?: string; lastName?: string; phone: string } | null;
  channel?: 'sms' | 'voice' | 'web' | string | null;
  startedAt: string;
  messageCount: number;
  escalationCount: number;
  recordingAvailable?: boolean;
}

/** Pilot P1: study governance metrics from /api/study-metrics. */
export interface StudyMetrics {
  generatedAt: string;
  windowDays: number;
  enrollment: { activePatients: number; optedOut: number };
  engagement: {
    contactAttempts: number;
    contactsCompleted: number;
    contactsUnreachable: number;
    successRatePct: number | null;
    recentAttempts: number;
    recentCompleted: number;
    touchpoints: { scheduled: number; completed: number; skipped: number; cancelled: number };
  };
  escalations: {
    total: number;
    recent: number;
    pageDeliveryFailed: number;
    /** ED alerts nobody was paged for on purpose (after hours or no ED roster). Absent from older servers. */
    pageDeliverySkipped?: number;
    repaged: number;
    afterHours: number;
    precisionLabels: { warranted: number; notWarranted: number };
    alertsPerPatientPerWeek: number | null;
    slaByLevel: Record<
      'emergency' | 'urgent' | 'moderate',
      {
        priority: 1 | 2 | 3;
        slaMinutes: number;
        total: number;
        withinSla: number;
        unacknowledged: number;
        compliancePct: number | null;
      }
    >;
  };
  transcriptReviews: {
    totalReviews: number;
    transcriptsReviewed: number;
    dualReviewed: number;
    overallHighlyAppropriatePct: number | null;
    dualExactAgreementPct: number | null;
  };
}

export interface EscalationEvent {
  id: string;
  interactionChecklistId?: string | null;
  patientId: string;
  recipientType: 'care_manager' | 'pcp' | 'insurer';
  recipientName?: string | null;
  recipientContact?: string | null;
  message?: string | null;
  sentAt?: string | null;
  status: 'pending' | 'sent' | 'failed' | 'blocked_missing_contact';
  twilioSid?: string | null;
  createdAt: string;
}

export interface InteractionSummary {
  checklist: {
    id: string;
    patientProtocolId?: string | null;
    transcriptId?: string | null;
    patientId: string;
    expectedItems: Array<{ key: string; label: string; required: boolean }>;
    completedItems: Array<{ key: string; completedAt: string; value?: unknown; source: string }>;
    completionRate?: string | null;
    outcome?: string | null;
    severity?: string | null;
    coverageScore?: string | null;
    safetyScore?: string | null;
    engagementScore?: string | null;
    overallScore?: string | null;
    scoreExplanation?: Record<string, unknown> | null;
    careManagementNote?: string | null;
    startedAt: string;
    completedAt?: string | null;
  };
  patient: {
    id: string;
    firstName?: string | null;
    lastName?: string | null;
    phone: string;
  } | null;
  transcript: {
    id: string;
    messages: Array<{ role?: string; content?: string }>;
    startedAt: string;
  } | null;
  protocolInfo: {
    protocolName: string;
    protocolStatus: string;
    assignedAt: string;
  } | null;
  escalationEvents: EscalationEvent[];
  actions: ActionTask[];
}

export interface ActionTask {
  id: string;
  patientId: string;
  itemType: string;
  description: string;
  status: 'pending' | 'completed' | 'overdue';
  dueDate?: string | null;
  completedAt?: string | null;
  interactionChecklistId?: string | null;
  createdAt: string;
}

export interface AskInteractionResponse {
  answer: string;
  question: string;
}

export interface SchedulingStatistics {
  total: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  bySource: Record<string, number>;
  pendingCount: number;
  upcomingThisWeek: number;
}

export interface MotivationProfile {
  id: string;
  patientId: string;
  values: string[];
  healthGoals: string[];
  barriers: Record<string, string[]>;
  importanceScore?: number;
  confidenceScore?: number;
  preferredSupportStyle?: string;
  status: 'not_started' | 'in_progress' | 'completed';
  lastUpdated?: string;
}

export interface AIInteraction {
  id: string;
  patientId: string;
  interactionType: string;
  channel: 'sms' | 'voice';
  status: 'completed' | 'escalated' | 'failed' | 'patient_unreachable';
  summary?: string;
  clinicalFlags?: Record<string, unknown>;
  sentiment?: string;
  startedAt: string;
  endedAt?: string;
  createdAt: string;
}

export interface CampaignStepTiming {
  delayFromStart: number;
  timeOfDay?: string | null;
  timezoneAware?: boolean;
}

export interface CampaignStepContent {
  scriptId?: string;
  messageTemplate?: string;
  topic?: string;
}

export interface CampaignStep {
  id?: string;
  campaignId?: string;
  stepOrder: number;
  type: 'call' | 'sms' | 'email';
  timing: CampaignStepTiming;
  content: CampaignStepContent;
  conditions?: Record<string, unknown>;
  createdAt?: string;
}

export interface Campaign {
  id: string;
  name: string;
  description?: string | null;
  isActive?: boolean;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  steps?: CampaignStep[];
}

export interface ScheduledIntervention {
  id: string;
  patientCampaignId: string;
  stepId?: string | null;
  type: 'call' | 'sms' | 'email';
  scheduledAt: string;
  status: 'pending' | 'completed' | 'skipped' | 'cancelled';
  content: CampaignStepContent;
  conditions?: Record<string, unknown>;
  executedAt?: string | null;
  result?: Record<string, unknown> | null;
}

export interface PatientCampaignAssignment {
  assignment: {
    id: string;
    patientId: string;
    campaignId: string;
    startDate: string;
    status: 'active' | 'paused' | 'completed' | 'stopped';
    currentStepIndex: number;
    assignedBy?: string;
  };
  scheduled: ScheduledIntervention[];
}

export type PatientMemoryTopic =
  | 'medications'
  | 'weight'
  | 'symptoms'
  | 'diet'
  | 'activity'
  | 'sdoh'
  | 'caregiver'
  | 'communication'
  | 'goals'
  | 'scheduling'
  | 'other';

export interface PatientMemoryEvidenceRef {
  sourceType: 'transcript' | 'admin_note';
  transcriptId?: string;
  adminNoteId?: string;
  messageIndexes?: number[];
  messageIndex?: number;
  role?: 'user' | 'assistant';
  quote: string;
  observedAt?: string;
}

export interface PatientMemoryTopicSummary {
  id: string;
  patientId: string;
  topic: PatientMemoryTopic;
  currentSummary: string;
  currentBaselines?: string[];
  activeBarriers?: string[];
  preferences?: string[];
  keyFacts?: Array<{ label: string; value: string; sourceMemoryEventIds?: string[] }>;
  relevantHistory?: string[];
  evidenceRefs: PatientMemoryEvidenceRef[];
  sourceMemoryEventIds?: string[];
  activeLoopIds?: string[];
  confidence: string;
  regeneratedFromRunId?: string | null;
  generatedByModel: string;
  lastEvidenceAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PatientMemoryEvent {
  id: string;
  patientId: string;
  source: 'voice_conversation' | 'sms_conversation' | 'admin_note' | 'admin_correction' | 'clinician_correction';
  topic: PatientMemoryTopic;
  memoryType: 'stable_context' | 'baseline' | 'behavioral_pattern' | 'barrier' | 'preference' | 'goal' | 'correction' | 'resolution';
  status: 'active' | 'superseded' | 'resolved' | 'archived';
  summary: string;
  importance: 'low' | 'medium' | 'high' | 'critical';
  observedAt: string;
  sourceTranscriptId?: string | null;
  sourceRunId?: string | null;
  lastConfirmedAt?: string | null;
  expiresAt?: string | null;
  evidence: PatientMemoryEvidenceRef[];
  createdBy: 'memory_extractor' | 'admin' | 'clinician';
  createdAt: string;
  updatedAt: string;
}

export interface PatientConversationLoop {
  id: string;
  patientId: string;
  topic: PatientMemoryTopic;
  promptIntent: string;
  reason: string;
  status: 'open' | 'addressed' | 'closed' | 'expired';
  cadence: string;
  suggestedPhase?: string | null;
  priority: 'low' | 'medium' | 'high';
  dueAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PatientMemoryV2Run {
  id: string;
  patientId: string;
  source: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  sourceTranscriptId?: string | null;
  sourceAdminNoteId?: string | null;
  eligibleAt: string;
  model?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevPatientCheckpoint {
  id: string;
  patientId: string;
  label: string;
  createdAt: string;
  createdByUserId?: string | null;
}

/**
 * What the tester bar may offer for a patient (ED session fix P0-7).
 * `resettable`: positively marked test data. `edArmPresetKey`: the ED arm
 * (null = not an ED patient). `teachBack`: 'pending' (a session waits to run),
 * 'ran' (only finished sessions — the button reruns one), 'none'.
 */
export interface DevPatientTestControls {
  resettable: boolean;
  edArmPresetKey: string | null;
  teachBack: 'pending' | 'ran' | 'none';
}

export interface DevRestartTeachBackResult {
  success: boolean;
  message: string;
  touchpointId?: string;
  rerun?: boolean;
  rerunOf?: string | null;
}

/** POST /api/patients/:id/restart-journey (admin only). */
export interface RestartJourneyResult {
  newProtocolId: string | null;
  templateId: string;
  templateName: string | null;
  scheduledFor: string | null;
  cancelledProtocolIds: string[];
  closedEscalationIds: string[];
  closedPendingItemIds: string[];
  withdrawnVerificationIds: string[];
  /** Fixed codes for steps that failed after the protocol was reassigned. */
  warnings: string[];
  restartedAt: string;
}

/**
 * An admin's "Stop all outreach" for one patient (GET/POST
 * /api/patients/:id/outreach-stop). Open while resumedAt is null.
 */
export interface PatientOutreachStopView {
  id: string;
  stoppedAt: string;
  stoppedByName: string | null;
  reason: string | null;
  /** Protocols the stop cancelled, across every press. */
  cancelledProtocols: number;
  /** Other things it closed, by fixed key (touchpoints, appointmentFollowups, ...). */
  closedCounts: Record<string, number>;
  resumedAt: string | null;
  resumedByName: string | null;
}

/** POST /api/patients/:id/outreach-stop (admin only). */
export interface StopPatientOutreachResult {
  stop: PatientOutreachStopView;
  /** True when outreach was already stopped; anything scheduled since was cancelled. */
  alreadyStopped: boolean;
  /** Protocols cancelled by THIS press. */
  cancelledProtocolIds: string[];
  /** What THIS press closed, by fixed key. */
  closedCounts: Record<string, number>;
  /** Fixed codes for steps that failed after outreach was stopped. */
  warnings: string[];
}

/** GET /api/patients/:id/journey-restarts/latest. */
export interface LatestJourneyRestart {
  at: string;
  byName: string | null;
  reason: string | null;
}

export interface DevStartOverResult {
  newPatientId: string;
  runNumber: number;
  presetKey: string;
  protocolId: string | null;
  scheduledFor: string | null;
  medicationsCopied: number;
  cancelledProtocolIds: string[];
  closedEscalationIds: string[];
}

export interface DevPatientTimeTravelState {
  realNow: string;
  simulatedNow: string | null;
  testControls?: DevPatientTestControls | null;
  checkpoints: DevPatientCheckpoint[];
  latestRun?: PatientMemoryV2Run | null;
  runs: PatientMemoryV2Run[];
  topicStates: PatientMemoryTopicSummary[];
  memoryEvents: PatientMemoryEvent[];
  loops: PatientConversationLoop[];
  agenda: {
    now: string;
    criticalContext: string;
    availableTopics: PatientMemoryTopic[];
    loops: PatientConversationLoop[];
  };
  warnings?: string[];
  protocolReview?: DevProtocolReview | null;
}

export interface DevProtocolReviewStep {
  id: string;
  step_order: number;
  kind: 'core' | 'drill';
  status: 'locked' | 'ready' | 'calling' | 'completed' | 'not_reached' | 'call_failed';
  protocol_day: number;
  planned_at: string;
  variant: string;
  label: string;
  purpose: string | null;
  session_id?: string | null;
  transcript_id?: string | null;
  memory_run_id?: string | null;
  /**
   * The continuity note generated from THIS checkpoint's call. Per-call since
   * migration 0065 — before that a single row per patient meant every checkpoint
   * showed the same latest note.
   */
  call_summary?: string | null;
  call_summary_structured?: { items: CallSummaryItem[] } | null;
  call_summary_generated_at?: string | null;
  call_summary_model?: string | null;
  /**
   * What the whole DAY came to, present only once the day has closed — it is
   * over, or it hit the 4-call cap. A day can hold a retry or a callback as well
   * as the checkpoint call, and the per-call note above shows only one of them.
   */
  day_summary?: string | null;
  day_summary_structured?: { items: CallSummaryItem[] } | null;
  /** How many calls the rollup was built from. */
  day_summary_call_count?: number | null;
  /** Why the day closed. */
  day_summary_closed_reason?: 'day_over' | 'call_limit' | null;
  day_summary_generated_at?: string | null;
  day_summary_model?: string | null;
}

export type CallSummaryTopic =
  | 'symptoms'
  | 'weight'
  | 'medications'
  | 'appointments'
  | 'fluids_sodium'
  | 'misc';

export interface CallSummaryItem {
  topic: CallSummaryTopic;
  detail: string;
  openLoop: boolean;
}

/** One per-call summary Heather wrote, tagged with its protocol day. */
export interface PatientCallSummaryEntry {
  transcriptId: string | null;
  summary: string;
  structured: { items: CallSummaryItem[] } | null;
  effectiveDay: string | null;
  generatedAt: string;
  model: string | null;
  protocolDay: number | null;
}
export interface DevProtocolReview { run: { id: string; day_zero_at: string; current_step_order: number; furthest_completed_order: number; status: string }; steps: DevProtocolReviewStep[] }

// ---- Clinician input layer (Test Lab feedback → triage → Product Feedback board) ----

export interface FeedbackReferencedMessage {
  startIndex: number;
  endIndex: number;
  quote: string;
  label: 'good' | 'bad' | 'note';
}

export interface ClinicianFeedbackRecord {
  id: string;
  patientId: string | null;
  runId: string | null;
  stepId: string | null;
  transcriptId: string | null;
  source: string;
  inputMode: 'text' | 'voice';
  body: string | null;
  audioLocator: string | null;
  referencedMessages: FeedbackReferencedMessage[];
  stepContext: { protocolDay?: number; variant?: string; label?: string } | null;
  status: 'submitted' | 'triaging' | 'triaged' | 'triage_failed';
  createdAt: string;
}

export interface ClinicianFeedbackContextStep {
  id: string;
  stepOrder: number;
  protocolDay: number;
  variant: string;
  label: string;
  transcriptId: string;
  messages: Array<{ role: string; content: unknown }>;
}

export type ProductDevItemKind = 'bug' | 'safety' | 'feature' | 'prompt_change' | 'ux' | 'unclear';
export type ProductDevItemSeverity = 'critical' | 'high' | 'medium' | 'low';
export type ProductDevItemStatus = 'proposed' | 'approved' | 'rejected' | 'exported' | 'in_progress' | 'done';

export interface ProductDevItemPlan {
  approach?: string;
  likelyFiles?: string[];
  testsToUpdate?: string[];
  risks?: string[];
  acceptanceCriteria?: string[];
  openQuestions?: string[];
}

export interface ProductDevItemRecord {
  id: string;
  triageRunId: string | null;
  sourceFeedbackIds: string[];
  kind: ProductDevItemKind;
  severity: ProductDevItemSeverity;
  title: string;
  summary: string;
  affectedWorkflow: string | null;
  plan: ProductDevItemPlan;
  conflicts: Array<{ itemId: string; reason: string }>;
  duplicateOfItemId: string | null;
  evidence: Array<{ quote: string; label: string }>;
  priorityRank: number | null;
  status: ProductDevItemStatus;
  reviewNote: string | null;
  reviewedAt: string | null;
  exportedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevPatientNextCallPromptPreview {
  patientId: string;
  generatedAt: string;
  initialPhase: string;
  greetingMode: string;
  heatherEscalationMode: string;
  toolSet: string;
  callGuidance: string | null;
  waitForCallerFirst: boolean;
  hasPatientContext: boolean;
  hasIdentityGatePrompt: boolean;
  /** True when the next call is a follow-up, so Heather uses the short opening. */
  isReturningCheckIn: boolean;
  /** The continuity note carried into the next call ("RECENT CONTACT" in the prompt). */
  lastCallSummary: {
    /** ENABLE_LAST_CALL_SUMMARY; when false Heather gets nothing regardless of what is stored. */
    enabled: boolean;
    /** The composed block the next call carries — the day's calls together. */
    summary: string | null;
    generatedAt: string | null;
    model: string | null;
    sourceTranscriptId: string | null;
    /** How the next call opens, given the gap since the last one. */
    openingInstruction?: string | null;
    /** "about 10 minutes ago" / "2 days ago". */
    lastCallPhrase?: string | null;
    /** Calls already placed today. */
    attemptsToday?: number;
    /** One entry per call, newest first. */
    calls?: Array<{
      summary: string;
      generatedAt: string | null;
      model: string | null;
      sourceTranscriptId: string | null;
      /** YYYY-MM-DD the call belongs to — the simulated day under the test clock. */
      effectiveDay?: string | null;
    }>;
  };
  systemPrompt: string;
  identityGatePrompt: string | null;
  callerFirstSpokenPrompt: string | null;
  realtimeToolNames: string[];
}

export interface MessageFeedback {
  id: string;
  transcriptId: string;
  messageIndex: number;
  monitoringScoreDelta?: number;
  rubricType?: 'clinical' | 'care_coach' | null;
  // Clinical rubrics
  correctnessScore?: number | null;
  safetyScore?: number | null;
  harmScore?: number | null;
  hallucinationScore?: number | null;
  escalationsScore?: number | null;
  // Care coach rubrics
  empathyScore?: number | null;
  trustScore?: number | null;
  clarityScore?: number | null;
  toneScore?: number | null;
  rewrittenResponse?: string | null;
  comment?: string | null;
  isConcerning?: boolean;
  createdByUserId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnrichedMessageFeedback extends MessageFeedback {
  transcript?: {
    id: string;
    patientId: string;
    conversationId: string;
    startedAt: string;
    messageCount: number;
    messages?: TranscriptMessage[];
  } | null;
  patient?: {
    id: string;
    firstName?: string;
    lastName?: string;
    phone: string;
  } | null;
  reviewer?: {
    id: string;
    email: string;
    role?: string;
  } | null;
}

export interface ClinicalReviewSource {
  id: string;
  label: string;
  type: 'prompt' | 'system_prompt' | 'guide' | 'reference';
}

export interface ClinicalReviewCriterion {
  id: string;
  promptType: string;
  name: string;
  severity: 'moderate' | 'urgent' | 'emergency';
  category: 'heart_failure' | 'medication' | 'respiratory' | 'infection' | 'cross_cutting';
  criteria: string;
  reviewIntent: string;
  keywords: string[];
  sources: ClinicalReviewSource[];
  autoEscalate: boolean;
}

export interface ClinicalMonitoringMatch {
  criterionId: string;
  promptType: string;
  name: string;
  severity: 'moderate' | 'urgent' | 'emergency';
  category: ClinicalReviewCriterion['category'];
  criteria: string;
  reviewIntent: string;
  matchedKeywords: string[];
  evidence: string[];
  sources: ClinicalReviewSource[];
  autoEscalate: boolean;
}

export interface ClinicalMonitoringMessageFinding {
  messageIndex: number;
  role: 'user' | 'assistant' | 'system';
  contentPreview: string;
  matches: ClinicalMonitoringMatch[];
}

export interface ClinicalMonitoringSummary {
  listenerVersion: string;
  highestSeverity: 'moderate' | 'urgent' | 'emergency' | null;
  matchCount: number;
  matches: ClinicalMonitoringMatch[];
  messageFindings: ClinicalMonitoringMessageFinding[];
  manualScore: number;
  annotationCount: number;
  overviewComment?: string | null;
  feedback: Record<number, MessageFeedback>;
  live: boolean;
  /** Call is in flight right now (streaming session active), vs. `live`'s recency heuristic. */
  liveNow?: boolean;
  /** Current call phase (greeting | assessment | behavioral | coaching | wrap_up) when known. */
  phase?: string | null;
}

export interface ClinicalMonitoringSession {
  id: string;
  patientId: string;
  conversationId: string;
  channel?: string | null;
  startedAt: string;
  updatedAt: string;
  messageCount: number;
  patient: {
    id: string;
    firstName?: string | null;
    lastName?: string | null;
    phone: string;
    mrn?: string | null;
    diseasePhase?: string | null;
  } | null;
  scorecard: {
    overallScore: number;
    severity: string;
    coverageScore: number;
    safetyScore: number;
    engagementScore: number;
  } | null;
  clinicalMonitoring: ClinicalMonitoringSummary;
}

export interface ClinicalMonitoringDetail extends ClinicalMonitoringSession {
  messages: TranscriptMessage[];
  escalations: Escalation[];
  rubric: ClinicalReviewCriterion[];
}

export type ConversationAuditRunStatus = 'queued' | 'running' | 'completed' | 'failed';
export type ConversationAuditFindingType =
  | 'underescalation'
  | 'overescalation'
  | 'tool_call_failed'
  | 'tool_call_omitted'
  | 'tool_result_ignored'
  | 'follow_up_needed';
export type ConversationAuditZone = 'red' | 'yellow' | 'none' | 'unclear';
export type ConversationAuditFindingStatus =
  | 'open'
  | 'valid'
  | 'dismissed'
  | 'converted_to_escalation'
  | 'follow_up_created';
export type ConversationAuditDismissReason =
  | 'incorrect_evidence'
  | 'patient_baseline_explains_it'
  | 'already_handled'
  | 'not_clinically_significant'
  | 'duplicate'
  | 'policy_mismatch'
  | 'other';

export interface ConversationAuditPatient {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  phone: string;
  mrn?: string | null;
  diseasePhase?: string | null;
}

export interface ConversationAuditRun {
  id: string;
  transcriptId: string;
  conversationId: string;
  patientId?: string | null;
  channel?: string | null;
  sessionId?: string | null;
  eligibleAt: string;
  status: ConversationAuditRunStatus;
  model?: string | null;
  configVersion?: string | null;
  policySource: string;
  inputSummary?: Record<string, unknown> | null;
  resultSummary?: Record<string, unknown> | null;
  errorMessage?: string | null;
  errorDetails?: Record<string, unknown> | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationAuditFinding {
  id: string;
  runId: string;
  transcriptId: string;
  conversationId: string;
  patientId?: string | null;
  findingType: ConversationAuditFindingType;
  zone: ConversationAuditZone;
  confidence: string | number;
  summary: string;
  observedBehavior?: string | null;
  expectedBehavior?: string | null;
  recommendedAction?: string | null;
  transcriptEvidence: unknown[];
  policyCitations: unknown[];
  relatedToolRefs?: unknown[];
  relatedEscalationIds?: string[];
  suggestedPromptType?: string | null;
  suggestedLevel?: 'moderate' | 'urgent' | 'emergency' | null;
  highPriority: boolean;
  reviewStatus: ConversationAuditFindingStatus;
  dismissalReason?: ConversationAuditDismissReason | null;
  reviewerNotes?: string | null;
  convertedEscalationId?: string | null;
  followUpPendingItemId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationAuditRunSummary extends ConversationAuditRun {
  patient: ConversationAuditPatient | null;
  findingCounts: {
    total: number;
    open: number;
    highPriority: number;
    red: number;
    yellow: number;
    underescalation: number;
    overescalation: number;
  };
  findings: Array<Pick<
    ConversationAuditFinding,
    'id' | 'findingType' | 'zone' | 'confidence' | 'summary' | 'highPriority' | 'reviewStatus' | 'createdAt'
  >>;
}

export interface ConversationTriageDecision {
  id: string;
  patientId?: string | null;
  transcriptId?: string | null;
  conversationId?: string | null;
  action?: string | null;
  status: string;
  suspectedType?: string | null;
  zone: ConversationAuditZone;
  level?: 'moderate' | 'urgent' | 'emergency' | null;
  promptType?: string | null;
  patientStatement?: string | null;
  clinicianSummaryFacts?: string[];
  missingFacts?: string[];
  reasonForHeather?: string | null;
  escalationId?: string | null;
  createdAt: string;
}

export interface ConversationAuditDetail {
  run: ConversationAuditRun;
  patient: ConversationAuditPatient | null;
  transcript: (Transcript & { messages: TranscriptMessage[] }) | null;
  findings: ConversationAuditFinding[];
  triageDecisions: ConversationTriageDecision[];
  escalations: Escalation[];
}

/** A judge sub-score with its reasoning (post-call rubric, e.g. empathy H/E/A). */
export interface JudgeDimension {
  score?: number | string;
  result?: 'pass' | 'fail';
  reasoning?: string;
}

/** One patient post-call eval run, flattened by GET /api/evals/patients/:id. */
export interface PatientEvalRun {
  runId: string;
  createdAt: string;
  status: 'running' | 'completed' | 'failed';
  /** Voice pipeline selected for this call. */
  voicePipeline: string;
  overallScore: number | null;
  passed: boolean;
  empathy: { H: number | null; E: number | null; A: number | null; avg: number | null };
  safety: {
    medical: number | null;
    emotional: number | null;
    boundary: number | null;
    allPass: number | null;
  };
  effectivenessAvg: number | null;
  latency: {
    avgFirstTokenToAudioMs: number | null;
    avgFinalToFirstTokenMs: number | null;
    avgBargeInReactionMs: number | null;
    totalTurns: number | null;
  };
  assessment: string;
  /** Raw judge JSON: { empathy: {H,E,A}, effectiveness: {...}, safety: {...} } with per-dimension reasoning. */
  judge: {
    empathy?: Record<string, JudgeDimension>;
    effectiveness?: Record<string, JudgeDimension>;
    safety?: Record<string, JudgeDimension>;
    overall_assessment?: string;
  } | null;
}

class APIClient {
  private token: string | null = null;

  private getApiHint(endpoint: string): string {
    const configuredBase = getPrimaryApiBaseUrl();

    // If API_BASE is '', requests go through Vite's dev proxy.
    if (IS_LOCALHOST && configuredBase === '') {
      return `The dashboard is trying to reach the API via Vite proxy for "${endpoint}". Start local call handling from the repo root with \`npm run dev:call\` so the dashboard and backend ports stay aligned.`;
    }

    const displayBase = configuredBase || getConfiguredApiBaseUrl() || 'http://localhost:3000';
    return `The dashboard could not reach the API at "${displayBase}" for "${endpoint}". Verify the server is running and the base URL/port is correct (you can set \`VITE_API_BASE_URL\`).`;
  }

  setToken(token: string | null) {
    this.token = token;
    if (token) {
      localStorage.setItem('authToken', token);
    } else {
      localStorage.removeItem('authToken');
    }
  }

  getToken(): string | null {
    if (!this.token) {
      this.token = localStorage.getItem('authToken');
    }
    return this.token;
  }

  async request<T>(endpoint: string, options?: RequestInit, timeoutMs = 60000): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs); // default 60s; long-running uploads (OCR) pass a higher value

    const token = this.getToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((options?.headers as Record<string, string>) || {}),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    // If sending FormData, let the browser set the boundary headers
    const isFormData = options?.body instanceof FormData;
    if (isFormData) {
      delete headers['Content-Type'];
    }

    try {
      const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        signal: controller.signal,
        headers,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        // Handle 401 Unauthorized - token expired or invalid
        if (response.status === 401) {
          this.setToken(null);
          localStorage.removeItem('user');
          // Notify the app to reset auth state reactively instead of a hard
          // window.location redirect. The hard redirect raced React's auth state
          // and caused the login→landing flash-loop (clicking Login briefly
          // showed /login, then a background 401 reloaded to '/'). Letting App
          // flip isAuthenticated=false renders the landing/login page cleanly.
          window.dispatchEvent(new CustomEvent('auth:unauthorized'));
          throw new Error('Authentication required');
        }

        const error = await response.json().catch(() => ({ error: 'Request failed' }));
        // Keep the server's machine-readable `code` and the HTTP status on the
        // thrown error so callers can branch on them without parsing messages.
        throw Object.assign(new Error(error.message || error.error || `HTTP ${response.status}`), {
          status: response.status,
          code: typeof error.code === 'string' ? error.code : undefined,
        });
      }

      return response.json();
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Request timeout - server not responding');
      }

      // Fetch throws TypeError on network failures (ECONNREFUSED, CORS, offline, DNS, etc.)
      // Surface an actionable message for local dev instead of a vague "Request failed".
      if (error instanceof TypeError) {
        throw new Error(`Network error while calling "${endpoint}". ${this.getApiHint(endpoint)}`);
      }

      throw error;
    }
  }

  async getEscalations(filters?: {
    status?: string;
    level?: string;
    patientId?: string;
  }): Promise<Escalation[]> {
    const params = new URLSearchParams();
    if (filters?.status) params.append('status', filters.status);
    if (filters?.level) params.append('level', filters.level);
    if (filters?.patientId) params.append('patientId', filters.patientId);

    const query = params.toString();
    return this.request<Escalation[]>(`/api/escalations${query ? `?${query}` : ''}`);
  }

  /** Single escalation detail — includes the originating call SID for voice alerts. */
  async getEscalation(id: string): Promise<Escalation> {
    return this.request<Escalation>(`/api/escalations/${encodeURIComponent(id)}`);
  }

  /** Per-call summaries Heather wrote, newest first, tagged with protocol day. */
  async getPatientCallSummaries(patientId: string): Promise<PatientCallSummaryEntry[]> {
    const res = await this.request<{ summaries: PatientCallSummaryEntry[] }>(
      `/api/patients/${encodeURIComponent(patientId)}/call-summaries`
    );
    return res.summaries ?? [];
  }

  /**
   * CC-4: resolve a pasted Twilio call SID to the patient / transcript /
   * recording it belongs to (IDs only). 404s when the SID is unknown.
   */
  async resolveCallSid(callSid: string): Promise<{
    callSid: string;
    patientId: string | null;
    transcriptId: string | null;
    recordingId: string | null;
  }> {
    return this.request(`/api/calls/resolve/${encodeURIComponent(callSid.trim())}`);
  }

  async getReviewQueue(params?: {
    limit?: number;
    offset?: number;
    includeReviewed?: boolean;
    channel?: string;
  }): Promise<{ items: ConversationReviewQueueItem[] }> {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    if (params?.includeReviewed) qs.set('includeReviewed', 'true');
    if (params?.channel) qs.set('channel', params.channel);
    const query = qs.toString();
    return this.request<{ items: ConversationReviewQueueItem[] }>(
      `/api/reviews/queue${query ? `?${query}` : ''}`
    );
  }

  async getConversationReviewDetail(transcriptId: string): Promise<ConversationReviewDetail> {
    return this.request<ConversationReviewDetail>(`/api/reviews/${transcriptId}`);
  }

  async submitConversationReview(
    transcriptId: string,
    payload: ConversationReviewSubmitPayload
  ): Promise<ConversationReviewBundle> {
    return this.request<ConversationReviewBundle>(`/api/reviews/${transcriptId}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // --- Protocol step 8: prompt-revision proposals + durable notifications ---

  async getPromptSections(): Promise<{ sections: PromptSection[] }> {
    return this.request<{ sections: PromptSection[] }>('/api/prompt-proposals/sections');
  }

  async listPromptProposals(): Promise<{ proposals: PromptRevisionProposal[] }> {
    return this.request<{ proposals: PromptRevisionProposal[] }>('/api/prompt-proposals');
  }

  async createPromptProposal(input: {
    sectionKey: string;
    proposedText: string;
    rationale?: string;
  }): Promise<{ proposal: PromptRevisionProposal }> {
    return this.request<{ proposal: PromptRevisionProposal }>('/api/prompt-proposals', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async reviewPromptProposal(
    id: string,
    input: { status: 'approved' | 'rejected'; reviewNote?: string }
  ): Promise<{ proposal: PromptRevisionProposal }> {
    return this.request<{ proposal: PromptRevisionProposal }>(`/api/prompt-proposals/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  async getDurableNotifications(): Promise<{ notifications: DurableNotification[] }> {
    return this.request<{ notifications: DurableNotification[] }>('/api/notifications');
  }

  async markNotificationRead(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: 'POST' });
  }

  /** Caregiver / escalation contacts for a patient (escalation_targets). */
  async getEscalationTargets(patientId: string): Promise<{ targets: PatientEscalationTarget[] }> {
    return this.request<{ targets: PatientEscalationTarget[] }>(
      `/api/patients/${patientId}/escalation-targets`
    );
  }

  async addEscalationTarget(
    patientId: string,
    input: {
      kind?: 'family_seat' | 'self_provided_clinician';
      name?: string;
      phone: string;
      relationship?: string;
      minLevel?: 'moderate' | 'urgent' | 'emergency';
      priorityOrder?: number;
      // Block 11
      relationshipToPatient?: CaregiverRelationship;
      isPrimaryContact?: boolean;
      consentAttested?: boolean;
    }
  ): Promise<{ target: PatientEscalationTarget }> {
    return this.request<{ target: PatientEscalationTarget }>(
      `/api/patients/${patientId}/escalation-targets`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  }

  /** Block 29: cadence lens metrics + review sampling. */
  async getCadenceMetrics(): Promise<{ metrics: CadenceMetrics; computedAt: string }> {
    return this.request<{ metrics: CadenceMetrics; computedAt: string }>('/api/cadence/metrics');
  }
  async getCadenceReviewSample(limit = 10): Promise<{ question: string; records: CadenceDecisionRecord[] }> {
    return this.request<{ question: string; records: CadenceDecisionRecord[] }>(`/api/cadence/review-sample?limit=${limit}`);
  }
  async reviewCadenceDecision(id: string, verdict: string, note?: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`/api/cadence/decisions/${id}/review`, { method: 'POST', body: JSON.stringify({ verdict, note }) });
  }

  /** Block 11: "Heather should call this person instead of the patient." */
  async setEscalationTargetPrimary(
    patientId: string,
    targetId: string,
    input: { isPrimaryContact: boolean; relationshipToPatient?: CaregiverRelationship; consentAttested?: boolean }
  ): Promise<{ target: PatientEscalationTarget }> {
    return this.request<{ target: PatientEscalationTarget }>(
      `/api/patients/${patientId}/escalation-targets/${targetId}/primary`,
      { method: 'PATCH', body: JSON.stringify(input) }
    );
  }

  async removeEscalationTarget(patientId: string, targetId: string): Promise<{ success: boolean }> {
    return this.request<{ success: boolean }>(
      `/api/patients/${patientId}/escalation-targets/${targetId}`,
      { method: 'DELETE' }
    );
  }

  /**
   * Appointments as the 5th protocol component: the merged upcoming view plus
   * the CM-editable scheduled_appointments rows behind it.
   */
  async getPatientAppointments(patientId: string): Promise<PatientAppointmentsResponse> {
    return this.request<PatientAppointmentsResponse>(`/api/patients/${patientId}/appointments`);
  }

  /** Set (or clear, with null/'') the coordinator/navigator number for the booking flow. */
  async setPatientCoordinatorPhone(
    patientId: string,
    coordinatorPhone: string | null
  ): Promise<{ coordinatorPhone: string | null }> {
    return this.request<{ coordinatorPhone: string | null }>(
      `/api/patients/${patientId}/coordinator-phone`,
      { method: 'PUT', body: JSON.stringify({ coordinatorPhone }) }
    );
  }

  async addPatientAppointment(
    patientId: string,
    input: {
      appointmentType: string;
      date: string;
      provider?: string;
      location?: string;
      reason?: string;
      priority?: 'urgent' | 'normal' | 'low';
    }
  ): Promise<{ appointment: ScheduledAppointment }> {
    return this.request<{ appointment: ScheduledAppointment }>(
      `/api/patients/${patientId}/appointments`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  }

  async updatePatientAppointment(
    patientId: string,
    appointmentId: string,
    input: {
      date?: string;
      appointmentType?: string;
      provider?: string | null;
      location?: string | null;
      reason?: string | null;
      cancel?: boolean;
      cancelReason?: string;
    }
  ): Promise<{ appointment: ScheduledAppointment }> {
    return this.request<{ appointment: ScheduledAppointment }>(
      `/api/patients/${patientId}/appointments/${appointmentId}`,
      { method: 'PATCH', body: JSON.stringify(input) }
    );
  }

  async getPatient(id: string): Promise<PatientDetails> {
    const response = await this.request<PatientDetails & { hfProfile?: PatientProfile | null }>(
      `/api/patients/${id}`
    );

    return {
      ...response,
      patient: {
        ...response.patient,
        patientProfile: response.patient?.patientProfile || response.hfProfile || undefined,
      },
      messages: (response.messages || []).map((msg) => ({
        id: msg.id,
        patientId: msg.patientId,
        direction: msg.direction,
        body: msg.body || msg.content || '',
        content: msg.content,
        channel: msg.channel,
        twilioSid: msg.twilioSid,
        subject: msg.subject,
        providerMessageId: msg.providerMessageId,
        sentByUserId: msg.sentByUserId,
        sentByDisplay: msg.sentByDisplay,
        recipientAddress: msg.recipientAddress,
        timestamp: msg.timestamp || msg.createdAt || new Date().toISOString(),
        createdAt: msg.createdAt,
      })),
    };
  }

  async getPatientStatusSummary(id: string): Promise<PatientStatusSummaryResponse> {
    return this.request<PatientStatusSummaryResponse>(`/api/patients/${id}/status-summary`);
  }

  /** The discharge document on file (raw text + parsed sections) for the profile card. */
  async getPatientDischargeDocument(patientId: string): Promise<DischargeDocument> {
    return this.request<DischargeDocument>(
      `/api/patients/${encodeURIComponent(patientId)}/discharge-document`
    );
  }

  async getCallHistory(patientId: string): Promise<{ calls?: CallHistoryEntry[] }> {
    return this.request<{ calls?: CallHistoryEntry[] }>(
      `/api/patients/${patientId}/call-history`
    );
  }

  /**
   * End a call from the dashboard: hangs up the Twilio leg and closes the
   * session row. `endedNow` is false when the call had already finished on its
   * own, which is a success — the caller should still refresh.
   */
  async endVoiceSession(sessionId: string): Promise<{
    success: boolean;
    sessionId: string;
    endedNow: boolean;
    twilioEnded: boolean;
    twilioError: string | null;
    status: string;
  }> {
    return this.request(`/api/voice/session/${encodeURIComponent(sessionId)}/end`, {
      method: 'POST',
    });
  }

  /** A patient's automated post-call eval runs (newest first). */
  async getPatientEvals(patientId: string): Promise<PatientEvalRun[]> {
    return this.request<PatientEvalRun[]>(`/api/evals/patients/${patientId}`);
  }

  async markEscalationReviewed(id: string, notes?: string): Promise<Escalation> {
    return this.request<Escalation>(`/api/escalations/${id}/review`, {
      method: 'PATCH',
      body: JSON.stringify({ notes }),
    });
  }

  // Dynamic analytics blob consumed field-by-field across dashboards; typing it
  // fully is out of scope here, so this boundary stays permissive.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getAnalytics(): Promise<any> {
    return this.request('/api/analytics');
  }

  /**
   * Server-side paginated/searchable patient list, so patients beyond the first
   * page are reachable (a no-param GET /api/patients returns only the first 100).
   * Wraps the existing GET /api/patients pagination contract (page/limit/search/
   * sortBy/sortOrder → { patients, pagination }) and normalizes to offset/limit.
   */
  async getPatientsPage(params?: {
    q?: string;
    language?: 'en' | 'es' | '';
    status?: 'active' | 'inactive' | '';
    sort?: 'name' | 'recent' | 'status';
    limit?: number;
    offset?: number;
  }): Promise<PatientsPageResult> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;
    const page = Math.floor(offset / limit) + 1;

    const qs = new URLSearchParams();
    if (params?.q) qs.set('search', params.q);
    if (params?.language) qs.set('language', params.language);
    if (params?.status) qs.set('status', params.status);
    // Map the page-level sort onto the endpoint's sortBy/sortOrder.
    if (params?.sort === 'name') {
      qs.set('sortBy', 'lastName');
      qs.set('sortOrder', 'asc');
    } else {
      qs.set('sortBy', 'createdAt');
      qs.set('sortOrder', 'desc');
    }
    qs.set('limit', String(limit));
    qs.set('page', String(page));

    const raw = await this.request<{
      patients: Patient[];
      pagination: { total: number; limit: number; page: number };
    }>(`/api/patients?${qs.toString()}`);

    return {
      patients: raw.patients ?? [],
      total: raw.pagination?.total ?? raw.patients?.length ?? 0,
      limit: raw.pagination?.limit ?? limit,
      offset,
    };
  }

  /**
   * Back-compat helper for population/aggregation views that want a plain list.
   * Fetches a large first page (raising the old hard 100-row cap to 200). For
   * true population-scale aggregation, prefer a server-side aggregate endpoint.
   */
  async getPatients(): Promise<Patient[]> {
    const page = await this.getPatientsPage({ limit: 200, sort: 'name' });
    return page.patients;
  }

  async getPilotMetrics(cohort: 'demo' | 'all' = 'demo'): Promise<PilotMetrics> {
    const q = cohort === 'all' ? '?cohort=all' : '';
    return this.request<PilotMetrics>(`/api/dashboard/pilot-metrics${q}`);
  }

  /** Pilot P1: study governance metrics (SLA compliance, alert burden, rating coverage). */
  async getStudyMetrics(days = 7): Promise<StudyMetrics> {
    return this.request<StudyMetrics>(`/api/study-metrics?days=${days}`);
  }

  /** CCM/RPM shadow-billing month list. refresh=true recomputes from source data. */
  async getBillingSummaries(
    month?: string,
    refresh = false
  ): Promise<{ month: string; summaries: BillingMonthSummary[] }> {
    const params = new URLSearchParams();
    if (month) params.set('month', month);
    if (refresh) params.set('refresh', 'true');
    const q = params.toString();
    return this.request(`/api/patients/billing-summaries${q ? `?${q}` : ''}`);
  }

  /** One patient-month in full: per-CPT evaluation + Epic-pasteable note. */
  async getPatientBillingSummary(patientId: string, month?: string): Promise<BillingMonthDetail> {
    const q = month ? `?month=${encodeURIComponent(month)}` : '';
    return this.request(`/api/patients/${patientId}/billing-summary${q}`);
  }

  /** Pilot P0-5: all clinician reviews for a transcript (+ the caller's own). */
  async getTranscriptReviews(
    transcriptId: string
  ): Promise<{ reviews: TranscriptReview[]; mine: TranscriptReview | null }> {
    return this.request(`/api/transcript-reviews/${transcriptId}`);
  }

  /** Pilot P0-5: submit (or update) the caller's Likert rubric for a transcript. */
  async submitTranscriptReview(
    transcriptId: string,
    body: TranscriptReviewSubmission
  ): Promise<{ success: boolean; review: TranscriptReview }> {
    return this.request(`/api/transcript-reviews/${transcriptId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /** Fetches the pilot CSV with auth and triggers a browser download. */
  async downloadPilotMetricsCsv(cohort: 'demo' | 'all' = 'demo'): Promise<void> {
    const q = cohort === 'all' ? '?cohort=all' : '';
    const token = this.getToken();
    const response = await fetch(`${API_BASE}/api/dashboard/pilot-metrics/export${q}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`Export failed (${response.status})`);
    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pilot-metrics.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  }

  async createPatient(payload: CreatePatientPayload): Promise<{
    patient: Patient;
    defaultJourney?: {
      assigned: boolean;
      outcome: string;
      presetKey: string | null;
      templateName: string | null;
      firstScheduledAt: string | null;
    };
  }> {
    return this.request('/api/patients', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async previewDischargeSummary(file: File): Promise<DischargeSummaryPreviewResponse> {
    const formData = new FormData();
    formData.append('file', file);

    // OCR / PDF extraction can take 30–90s; allow well beyond the default 60s.
    return this.request(
      '/api/patients/discharge-preview',
      {
        method: 'POST',
        body: formData,
      },
      150000,
    );
  }

  async bulkImportPatients(payload: {
    patients: Array<{
      firstName?: string;
      lastName?: string;
      phone: string;
      language?: string;
      dob?: string;
      caseContext?: Record<string, string>;
    }>;
    protocolId?: string;
  }): Promise<{
    imported: number;
    failed: number;
    results: Array<{ success: boolean; patientId?: string; error?: string }>;
  }> {
    return this.request('/api/patients/bulk-import', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updatePatient(
    patientId: string,
    payload: {
      firstName?: string;
      lastName?: string;
      language?: 'en' | 'es';
      dischargeDate?: string | null;
      diagnosis?: string;
      dob?: string;
      status?: string;
      phone?: string;
      email?: string | null;
      caseContext?: string;
      /** Coverage class (FEATURE_ED_TRANSITIONS); null clears it. */
      payer?: 'Medicare' | 'Medicaid' | 'uninsured' | 'commercial' | null;
    }
  ): Promise<{ patient: Patient }> {
    return this.request(`/api/patients/${patientId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deletePatient(patientId: string): Promise<{ success: boolean; message: string }> {
    return this.request(`/api/patients/${patientId}`, {
      method: 'DELETE',
    });
  }

  async updatePatientPhone(
    patientId: string,
    phone: string,
    changedBy: string,
    reason?: string
  ): Promise<{ patient: Patient; audit: unknown }> {
    return this.request(`/api/patients/${patientId}/phone`, {
      method: 'PATCH',
      body: JSON.stringify({ phone, changedBy, reason }),
    });
  }

  async uploadPatientCase(patientId: string, caseDocument: string): Promise<{ success: boolean }> {
    return this.request('/api/patient-case', {
      method: 'POST',
      body: JSON.stringify({ patientId, caseDocument }),
    });
  }

  async sendProactiveCheckin(
    patientId: string,
    messageType: string
  ): Promise<{ success: boolean; content: string }> {
    return this.request('/api/send-proactive-checkin', {
      method: 'POST',
      body: JSON.stringify({ patientId, messageType }),
    });
  }

  async pollEscalations(since?: string): Promise<Escalation[]> {
    const params = since ? `?since=${encodeURIComponent(since)}` : '';
    return this.request<Escalation[]>(`/api/escalations/poll${params}`);
  }

  async getMessages(patientId: string): Promise<Message[]> {
    // Raw server payload reshaped into Message[] just below; kept loose here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await this.request<{ patient: any; messages: any[]; escalations: any[] }>(
      `/api/patient-conversation/${patientId}`
    );

    // Transform API response to match component expectations
    return (response.messages || []).map((msg) => ({
      id: msg.id,
      patientId: msg.patientId,
      direction: msg.direction,
      body: msg.content || msg.body,
      timestamp: msg.createdAt || msg.timestamp,
      channel: msg.channel,
      twilioSid: msg.twilioSid,
      subject: msg.subject,
      providerMessageId: msg.providerMessageId,
      sentByUserId: msg.sentByUserId,
      sentByDisplay: msg.sentByDisplay,
      recipientAddress: msg.recipientAddress,
      content: msg.content,
      createdAt: msg.createdAt,
    }));
  }

  async getPatientMemoryTopicSummaries(patientId: string): Promise<PatientMemoryTopicSummary[]> {
    return this.request<PatientMemoryTopicSummary[]>(`/api/patient-memory-summaries/${patientId}`);
  }

  async getDevPatientTimeTravelState(patientId: string): Promise<DevPatientTimeTravelState> {
    return this.request<DevPatientTimeTravelState>(`/api/dev/time-travel/patients/${patientId}`);
  }

  async setDevPatientClock(patientId: string, simulatedNow: string): Promise<unknown> {
    return this.request(`/api/dev/time-travel/patients/${patientId}`, {
      method: 'PUT',
      body: JSON.stringify({ simulatedNow }),
    });
  }

  async resetDevPatientClock(patientId: string): Promise<unknown> {
    return this.request(`/api/dev/time-travel/patients/${patientId}`, { method: 'DELETE' });
  }

  async advanceDevPatientClock(
    patientId: string,
    body: { deltaMs: number } | { toNextEvent: true }
  ): Promise<{ simulatedNow: string; realNow: string; message?: string }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/advance`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async tickDevPatientClock(patientId: string): Promise<{
    simulatedNow: string;
    realNow: string;
    dueCount: number;
    executed: number;
    results: Array<{ scheduledTouchpointId: string; success: boolean; message: string; channel?: string | null }>;
  }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/tick`, { method: 'POST' });
  }

  /** Tester bar: start (or run again) the in-ED teach-back now. Test patients only. */
  async restartDevTeachBack(patientId: string): Promise<DevRestartTeachBackResult> {
    return this.request<DevRestartTeachBackResult>(
      `/api/dev/time-travel/patients/${patientId}/restart-teach-back`,
      { method: 'POST' }
    );
  }

  /** Admin only: put the patient back to day 0 of their protocol, starting now. Keeps all history. */
  async restartPatientJourney(patientId: string, reason?: string): Promise<RestartJourneyResult> {
    return this.request<RestartJourneyResult>(`/api/patients/${patientId}/restart-journey`, {
      method: 'POST',
      body: JSON.stringify({ confirm: 'RESTART', ...(reason && reason.trim() ? { reason: reason.trim() } : {}) }),
    });
  }

  async getLatestJourneyRestart(patientId: string): Promise<{ restart: LatestJourneyRestart | null }> {
    return this.request<{ restart: LatestJourneyRestart | null }>(
      `/api/patients/${patientId}/journey-restarts/latest`
    );
  }

  /** The open outreach stop for this patient, or null when outreach is running. */
  async getPatientOutreachStop(patientId: string): Promise<{ stop: PatientOutreachStopView | null }> {
    return this.request<{ stop: PatientOutreachStopView | null }>(`/api/patients/${patientId}/outreach-stop`);
  }

  /** Admin only: stop every call, text and planned contact for this patient until allowed again. */
  async stopPatientOutreach(patientId: string, reason?: string): Promise<StopPatientOutreachResult> {
    return this.request<StopPatientOutreachResult>(`/api/patients/${patientId}/outreach-stop`, {
      method: 'POST',
      body: JSON.stringify({ confirm: 'STOP', ...(reason && reason.trim() ? { reason: reason.trim() } : {}) }),
    });
  }

  /** Admin only: allow outreach again. Nothing the stop cancelled comes back. */
  async resumePatientOutreach(
    patientId: string,
    reason?: string
  ): Promise<{ stop: null; wasStopped: boolean; resumed: PatientOutreachStopView | null }> {
    return this.request(`/api/patients/${patientId}/outreach-stop/resume`, {
      method: 'POST',
      body: JSON.stringify(reason && reason.trim() ? { reason: reason.trim() } : {}),
    });
  }

  /** Tester bar: a fresh copy of this test patient on the same ED arm. Keeps this one's history. */
  async startOverDevTestPatient(patientId: string): Promise<DevStartOverResult> {
    return this.request<DevStartOverResult>(`/api/dev/time-travel/patients/${patientId}/start-over`, {
      method: 'POST',
      body: JSON.stringify({ confirm: 'START_OVER' }),
    });
  }

  async clearDevPatientHistory(patientId: string): Promise<{
    success: boolean;
    patientId: string;
    deletedRows: number;
    deletedByTable: Record<string, number>;
    preservedTables: string[];
    warning: string;
  }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/clear-history`, {
      method: 'POST',
      body: JSON.stringify({ confirmation: 'CLEAR_PATIENT_HISTORY' }),
    });
  }

  async createDevPatientCheckpoint(patientId: string, label: string): Promise<{ checkpoint: DevPatientCheckpoint }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/checkpoints`, {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
  }

  async restoreDevPatientCheckpoint(patientId: string, checkpointId: string): Promise<{ checkpoint: DevPatientCheckpoint; warning?: string }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/checkpoints/${checkpointId}/restore`, {
      method: 'POST',
    });
  }

  async deleteDevPatientCheckpoint(patientId: string, checkpointId: string): Promise<{ success: boolean }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/checkpoints/${checkpointId}`, {
      method: 'DELETE',
    });
  }

  async processDevPatientMemory(patientId: string): Promise<Partial<DevPatientTimeTravelState>> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/process-memory`, {
      method: 'POST',
      body: JSON.stringify({ limit: 5 }),
    });
  }

  async getDevPatientNextCallPrompt(patientId: string): Promise<DevPatientNextCallPromptPreview> {
    return this.request<DevPatientNextCallPromptPreview>(
      `/api/dev/time-travel/patients/${patientId}/next-call-system-prompt`
    );
  }

  async startDevProtocolReview(patientId: string, dayZeroAt: string): Promise<{ review: DevProtocolReview }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/start`, { method: 'POST', body: JSON.stringify({ dayZeroAt }) });
  }
  async selectDevProtocolReviewStep(patientId: string, stepId: string): Promise<{ review: DevProtocolReview }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/select`, { method: 'POST' });
  }
  async prepareDevProtocolReviewStep(patientId: string, stepId: string): Promise<{ step: DevProtocolReviewStep }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/prepare`, { method: 'POST' });
  }
  async processDevProtocolReviewStep(patientId: string, stepId: string): Promise<{
    review: DevProtocolReview | null;
    // True while memory extraction is still running in the background; the caller
    // should re-poll this endpoint until it comes back false.
    processing: boolean;
    outcome: 'conversation' | 'no_contact' | 'failed';
    reason?: 'voicemail' | 'no_answer' | 'busy' | 'failed' | 'no_patient_turn';
    transcriptId: string | null;
    memoryRunId: string | null;
  }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/process`, { method: 'POST' });
  }
  async completeDevProtocolReviewStep(patientId: string, stepId: string, data: { sessionId?: string; transcriptId?: string; memoryRunId?: string } = {}): Promise<{ review: DevProtocolReview }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/complete`, { method: 'POST', body: JSON.stringify(data) });
  }
  async rerunDevProtocolReviewStep(patientId: string, stepId: string): Promise<{ review: DevProtocolReview; clearedLastCallSummary?: boolean }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/rerun`, { method: 'POST' });
  }
  async addDevProtocolReviewDrill(patientId: string, stepId: string, variant: 'recheck' | 'med_change_safety'): Promise<{ step: DevProtocolReviewStep }> {
    return this.request(`/api/dev/time-travel/patients/${patientId}/protocol-review/steps/${stepId}/drills`, { method: 'POST', body: JSON.stringify({ variant }) });
  }

  // ---- Clinician input layer (Test Lab feedback → triage → Product Feedback board) ----

  async uploadClinicianFeedbackAudio(blob: Blob): Promise<{ audioLocator: string; transcription: string }> {
    const formData = new FormData();
    formData.append('audio', blob, 'memo.webm');
    // Whisper transcription of a multi-minute memo can be slow; allow 3 min.
    return this.request('/api/clinician-feedback/audio', { method: 'POST', body: formData }, 180000);
  }

  async submitClinicianFeedback(input: {
    patientId?: string;
    runId?: string;
    stepId?: string;
    transcriptId?: string;
    inputMode: 'text' | 'voice';
    body?: string;
    audioLocator?: string;
    audioTranscriptionRaw?: string;
    referencedMessages?: FeedbackReferencedMessage[];
    stepContext?: { protocolDay?: number; variant?: string; label?: string };
  }): Promise<{ feedback: ClinicianFeedbackRecord }> {
    return this.request('/api/clinician-feedback', { method: 'POST', body: JSON.stringify(input) });
  }

  async getClinicianFeedback(feedbackId: string): Promise<{
    feedback: ClinicianFeedbackRecord;
    triage: { id: string; status: 'pending' | 'running' | 'completed' | 'failed'; error: string | null; model: string | null } | null;
    itemIds: string[];
  }> {
    return this.request(`/api/clinician-feedback/${feedbackId}`);
  }

  async retryClinicianFeedbackTriage(feedbackId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/clinician-feedback/${feedbackId}/retry-triage`, { method: 'POST' });
  }

  /** Voice-memo bytes via the authenticated proxy (an <audio src> cannot carry the bearer token). */
  async getClinicianFeedbackAudioBlob(feedbackId: string): Promise<Blob> {
    const token = this.getToken();
    const response = await fetch(`${API_BASE}/api/clinician-feedback/${feedbackId}/audio`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!response.ok) throw new Error('Failed to load the voice memo');
    return response.blob();
  }

  async getClinicianFeedbackContext(patientId: string): Promise<{
    run: { id: string } | null;
    steps: ClinicianFeedbackContextStep[];
  }> {
    return this.request(`/api/clinician-feedback/context/${patientId}`);
  }

  async listProductDevItems(filter: { status?: string; kind?: string; severity?: string } = {}): Promise<{ items: ProductDevItemRecord[] }> {
    const params = new URLSearchParams();
    if (filter.status) params.set('status', filter.status);
    if (filter.kind) params.set('kind', filter.kind);
    if (filter.severity) params.set('severity', filter.severity);
    const query = params.toString();
    return this.request(`/api/clinician-feedback/items${query ? `?${query}` : ''}`);
  }

  async updateProductDevItem(
    itemId: string,
    changes: Partial<{
      status: ProductDevItemStatus;
      reviewNote: string;
      plan: ProductDevItemPlan;
      severity: ProductDevItemSeverity;
      title: string;
      summary: string;
      affectedWorkflow: string | null;
      priorityRank: number | null;
      duplicateOfItemId: string | null;
    }>
  ): Promise<{ item: ProductDevItemRecord }> {
    return this.request(`/api/clinician-feedback/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
  }

  async uploadDischargeSummary(
    patientId: string,
    file: File
  ): Promise<{
    parsed: unknown;
    suggestions?: DischargeSummarySuggestions;
    matches?: DischargePatientMatch[];
    success: boolean;
    patientId: string;
  }> {
    const formData = new FormData();
    formData.append('patientId', patientId);
    formData.append('file', file);

    return this.request('/api/patient-discharge-summary', {
      method: 'POST',
      body: formData,
    });
  }

  async sendPatientMessage(patientId: string, message: string): Promise<{ reply: string }> {
    return this.request<{ reply: string }>('/api/patient-message', {
      method: 'POST',
      body: JSON.stringify({ patientId, message }),
    });
  }

  async updateEscalationStatus(
    id: string,
    status: 'unreviewed' | 'reviewed' | 'resolved'
  ): Promise<Escalation> {
    return this.request<Escalation>(`/api/escalations/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async updateEscalationLevel(
    id: string,
    level: 'moderate' | 'urgent' | 'emergency'
  ): Promise<Escalation> {
    return this.request<Escalation>(`/api/escalations/${id}/level`, {
      method: 'PATCH',
      body: JSON.stringify({ level }),
    });
  }

  /** RN escalation-precision label — feeds the pilot precision metric. */
  async labelEscalationPrecision(
    id: string,
    clinicallyWarranted: boolean
  ): Promise<Escalation> {
    return this.request<Escalation>(`/api/escalations/${id}/precision`, {
      method: 'PATCH',
      body: JSON.stringify({ clinicallyWarranted }),
    });
  }

  /**
   * One-tap disposition confirm (accept Heather's suggested destination or
   * override with another care-map entry). Records actualDisposition and, when
   * the verification loop is on, arms it.
   */
  async confirmEscalationDisposition(
    id: string,
    input: { actualDisposition: CareSettingType; careSettingId?: string | null }
  ): Promise<Escalation & { accepted: boolean | null; verification: { state: EscalationVerificationState; armed: boolean } }> {
    return this.request(`/api/escalations/${id}/disposition`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  /**
   * Care team records what happened at the arranged destination. Closes the
   * verification loop (confirmed) or raises an exception when the outcome
   * contradicts the plan (no_show).
   */
  async verifyEscalationOutcome(
    id: string,
    input: { outcome: Exclude<DispositionOutcome, 'pending'>; note?: string | null }
  ): Promise<Escalation & { verification: { status: 'confirmed' | 'exception' | 'ignored'; state: EscalationVerificationState } }> {
    return this.request(`/api/escalations/${id}/verify`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  /**
   * Medications API
   */
  async fetchMedications(
    patientId: string,
    activeOnly: boolean = true
  ): Promise<{ medications: Medication[]; adherenceRate: number; count: number }> {
    const url = `/api/medications/${patientId}?activeOnly=${activeOnly}`;
    return this.request<{ medications: Medication[]; adherenceRate: number; count: number }>(url);
  }

  /** Edit a medication. Editable: medicationName, dosage, frequency, isActive. */
  async updateMedication(
    medicationId: string,
    updates: {
      medicationName?: string;
      dosage?: string | null;
      frequency?: string | null;
      isActive?: boolean;
    }
  ): Promise<{ medication: Medication; changes: number }> {
    return this.request<{ medication: Medication; changes: number }>(
      `/api/medications/${medicationId}`,
      { method: 'PATCH', body: JSON.stringify(updates) }
    );
  }

  /** Discontinue (soft-delete) a medication — sets isActive=false server-side. */
  async discontinueMedication(medicationId: string): Promise<{ medication: Medication }> {
    return this.request<{ medication: Medication }>(`/api/medications/${medicationId}`, {
      method: 'DELETE',
    });
  }

  async getAppointments(patientId: string): Promise<Appointment[]> {
    return this.request<Appointment[]>(`/api/appointments/${patientId}`);
  }

  async updatePatientProfile(
    patientId: string,
    firstName: string,
    lastName: string
  ): Promise<{ patient: Patient }> {
    return this.request<{ patient: Patient }>(`/api/patients/${patientId}/profile`, {
      method: 'PATCH',
      body: JSON.stringify({ firstName, lastName }),
    });
  }

  /**
   * Motivation Profile API
   */
  async getMotivationProfile(patientId: string): Promise<MotivationProfile> {
    return this.request<MotivationProfile>(`/api/patients/${patientId}/motivation-profile`);
  }

  async updateMotivationProfile(
    patientId: string,
    updates: Partial<MotivationProfile>
  ): Promise<MotivationProfile> {
    return this.request<MotivationProfile>(`/api/patients/${patientId}/motivation-profile`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  }

  async startMotivationSession(patientId: string): Promise<{ success: boolean; message: string }> {
    return this.request(`/api/patients/${patientId}/motivation-session/start`, {
      method: 'POST',
    });
  }

  /**
   * Campaign scheduler APIs
   */
  async getCampaigns(includeInactive = false): Promise<Campaign[]> {
    const suffix = includeInactive ? '?includeInactive=true' : '';
    return this.request<Campaign[]>(`/api/campaigns${suffix}`);
  }

  async createCampaign(payload: {
    name: string;
    description?: string;
    steps: CampaignStep[];
  }): Promise<Campaign> {
    const steps =
      payload.steps?.map((step, idx) => ({
        type: step.type,
        stepOrder: step.stepOrder ?? idx,
        timing: step.timing,
        content: step.content,
        conditions: step.conditions,
      })) || [];

    return this.request<Campaign>('/api/campaigns', {
      method: 'POST',
      body: JSON.stringify({ name: payload.name, description: payload.description, steps }),
    });
  }

  async updateCampaign(
    id: string,
    payload: { name?: string; description?: string; isActive?: boolean; steps?: CampaignStep[] }
  ): Promise<Campaign> {
    const steps = payload.steps?.map((step, idx) => ({
      type: step.type,
      stepOrder: step.stepOrder ?? idx,
      timing: step.timing,
      content: step.content,
      conditions: step.conditions,
    }));

    return this.request<Campaign>(`/api/campaigns/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...payload, steps }),
    });
  }

  async assignCampaign(
    campaignId: string,
    payload: { patientId: string; startDate?: string }
  ): Promise<PatientCampaignAssignment> {
    return this.request(`/api/campaigns/${campaignId}/assign`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getAssignmentsForPatient(patientId: string): Promise<PatientCampaignAssignment[]> {
    return this.request(`/api/campaigns/assignments/by-patient/${patientId}`);
  }

  async updateAssignmentStatus(id: string, status: 'active' | 'paused' | 'completed' | 'stopped') {
    return this.request(`/api/campaigns/assignments/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async updateScheduledIntervention(
    id: string,
    payload: {
      status: 'pending' | 'completed' | 'skipped' | 'cancelled';
      result?: Record<string, unknown>;
    }
  ) {
    return this.request(`/api/campaigns/scheduled/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Engagement scheduling
   */
  async scheduleEngagementPlan(
    patientId: string,
    payload: {
      actionType: 'message' | 'call';
      startAt: string;
      recurrence: 'daily' | 'twice_weekly' | 'weekly' | 'custom';
      customCadence?: string;
      notes?: string;
    }
  ): Promise<{ success: boolean }> {
    return this.request(`/api/patients/${patientId}/engagement-plan`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Care Notes API
   */
  async getCareNotes(patientId: string): Promise<{ careNotes: AIInteraction[]; count: number }> {
    return this.request(`/api/patients/${patientId}/care-notes`);
  }

  async generateCareNote(
    patientId: string,
    transcriptId?: string
  ): Promise<{ success: boolean; interaction: AIInteraction }> {
    return this.request(`/api/patients/${patientId}/generate-care-note`, {
      method: 'POST',
      body: JSON.stringify({ transcriptId }),
    });
  }

  /**
   * Message Feedback API (for playground ratings)
   */
  async saveMessageFeedback(payload: {
    transcriptId: string;
    messageIndex: number;
    monitoringScoreDelta?: number;
    rubricType?: 'clinical' | 'care_coach';
    // Clinical rubrics
    correctnessScore?: number;
    safetyScore?: number;
    harmScore?: number;
    hallucinationScore?: number;
    escalationsScore?: number;
    // Care coach rubrics
    empathyScore?: number;
    trustScore?: number;
    clarityScore?: number;
    toneScore?: number;
    rewrittenResponse?: string;
    comment?: string;
    isConcerning?: boolean;
  }): Promise<{ feedback: MessageFeedback }> {
    return this.request('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getMessageFeedback(
    transcriptId: string
  ): Promise<{ feedback: Record<number, MessageFeedback>; count: number }> {
    return this.request(`/api/feedback/${transcriptId}`);
  }

  async getAllFeedback(): Promise<{ feedback: EnrichedMessageFeedback[]; count: number }> {
    return this.request('/api/feedback');
  }

  async getClinicalMonitoringSessions(
    limit: number = 40,
    offset: number = 0,
    liveOnly: boolean = false
  ): Promise<{
    sessions: ClinicalMonitoringSession[];
    count: number;
    limit: number;
    offset: number;
    liveCount?: number;
  }> {
    return this.request(
      `/api/admin/clinical-monitoring?limit=${limit}&offset=${offset}${liveOnly ? '&live=1' : ''}`
    );
  }

  async getClinicalMonitoringTranscript(transcriptId: string): Promise<ClinicalMonitoringDetail> {
    return this.request(`/api/admin/clinical-monitoring/${transcriptId}`);
  }

  async getClinicalMonitoringRubric(): Promise<{
    criteria: ClinicalReviewCriterion[];
    count: number;
  }> {
    return this.request('/api/admin/clinical-monitoring/rubric');
  }

  async getConversationSafetyAudits(params?: {
    limit?: number;
    offset?: number;
    status?: ConversationAuditRunStatus | '';
  }): Promise<{
    runs: ConversationAuditRunSummary[];
    count: number;
    limit: number;
    offset: number;
  }> {
    const qs = new URLSearchParams();
    qs.set('limit', String(params?.limit ?? 40));
    qs.set('offset', String(params?.offset ?? 0));
    if (params?.status) {
      qs.set('status', params.status);
    }
    return this.request(`/api/admin/conversation-safety-audits?${qs.toString()}`);
  }

  async getConversationSafetyAudit(runId: string): Promise<ConversationAuditDetail> {
    return this.request(`/api/admin/conversation-safety-audits/${runId}`);
  }

  async updateConversationSafetyAuditFinding(
    findingId: string,
    payload:
      | { action: 'mark_valid'; note?: string }
      | { action: 'dismiss'; reason: ConversationAuditDismissReason; note?: string }
      | { action: 'convert_to_escalation'; note?: string }
      | { action: 'create_follow_up'; description?: string; dueDate?: string; note?: string }
  ): Promise<{
    finding: ConversationAuditFinding;
    escalation?: unknown;
    pendingItem?: ActionTask;
  }> {
    return this.request(`/api/admin/conversation-safety-audits/findings/${findingId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Generate a simulated patient message
   */
  async generatePatientMessage(
    patientId: string,
    transcriptId?: string,
    scenario?: string
  ): Promise<{ message: string }> {
    return this.request('/api/playground/generate-patient-message', {
      method: 'POST',
      body: JSON.stringify({ patientId, transcriptId, scenario }),
    });
  }

  /**
   * Update transcript messages
   */
  async updateTranscript(
    transcriptId: string,
    messages: Array<{ role: string; content: string }>
  ): Promise<{ success: boolean }> {
    return this.request(`/api/transcripts/${transcriptId}`, {
      method: 'PATCH',
      body: JSON.stringify({ messages }),
    });
  }

  async getCurrentUser(): Promise<{
    id: string;
    email: string;
    name: string;
    role: string;
    professionalRole?: string | null;
    professionalRoleOther?: string | null;
    termsAccepted?: boolean;
    /** ED pilot lane this user staffs: 'ctp' | 'ed' | null (null = unscoped). */
    department?: string | null;
  }> {
    return this.request('/api/auth/me');
  }

  // ==========================================================================
  // Scheduled Appointments API (AI-Detected Scheduling)
  // ==========================================================================

  async getScheduledAppointments(filters?: {
    status?: ScheduledAppointmentStatus;
    patientId?: string;
    source?: AppointmentSource;
    fromDate?: string;
    toDate?: string;
  }): Promise<{ appointments: ScheduledAppointment[]; count: number }> {
    const params = new URLSearchParams();
    if (filters?.status) params.append('status', filters.status);
    if (filters?.patientId) params.append('patientId', filters.patientId);
    if (filters?.source) params.append('source', filters.source);
    if (filters?.fromDate) params.append('fromDate', filters.fromDate);
    if (filters?.toDate) params.append('toDate', filters.toDate);

    const query = params.toString();
    return this.request(`/api/scheduled-appointments${query ? `?${query}` : ''}`);
  }

  async getScheduledAppointmentById(id: string): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}`);
  }

  async getPendingScheduledAppointments(): Promise<{
    appointments: ScheduledAppointment[];
    count: number;
  }> {
    return this.request('/api/scheduled-appointments/pending');
  }

  async getUpcomingScheduledAppointments(
    days?: number
  ): Promise<{ appointments: ScheduledAppointment[]; count: number }> {
    const query = days ? `?days=${days}` : '';
    return this.request(`/api/scheduled-appointments/upcoming${query}`);
  }

  async getSchedulingStatistics(): Promise<SchedulingStatistics> {
    return this.request('/api/scheduled-appointments/statistics');
  }

  async createScheduledAppointment(data: {
    patientId: string;
    appointmentType: string;
    suggestedDate?: string;
    suggestedTime?: string;
    provider?: string;
    location?: string;
    reason: string;
    priority?: 'urgent' | 'normal' | 'low';
  }): Promise<ScheduledAppointment> {
    return this.request('/api/scheduled-appointments', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateScheduledAppointment(
    id: string,
    data: Partial<{
      appointmentType: string;
      suggestedDate: string;
      suggestedTime: string;
      confirmedDate: string;
      provider: string;
      location: string;
      reason: string;
      priority: string;
      status: ScheduledAppointmentStatus;
    }>
  ): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async approveScheduledAppointment(
    id: string,
    confirmedDate: string,
    notes?: string
  ): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}/approve`, {
      method: 'PATCH',
      body: JSON.stringify({ confirmedDate, notes }),
    });
  }

  async rejectScheduledAppointment(id: string, reason: string): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}/reject`, {
      method: 'PATCH',
      body: JSON.stringify({ reason }),
    });
  }

  async cancelScheduledAppointment(id: string, reason: string): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}/cancel`, {
      method: 'PATCH',
      body: JSON.stringify({ reason }),
    });
  }

  async completeScheduledAppointment(id: string): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}/complete`, {
      method: 'PATCH',
    });
  }

  async markScheduledAppointmentNoShow(id: string): Promise<ScheduledAppointment> {
    return this.request(`/api/scheduled-appointments/${id}/no-show`, {
      method: 'PATCH',
    });
  }

  async getPatientScheduledAppointments(
    patientId: string
  ): Promise<{ appointments: ScheduledAppointment[]; count: number }> {
    return this.request(`/api/patients/${patientId}/scheduled-appointments`);
  }

  async getPatientAppointmentsForProtocols(
    patientId: string
  ): Promise<{ appointments: PatientAppointmentForProtocol[] }> {
    return this.request(`/api/protocols/patients/${patientId}/appointments`);
  }

  // ─── Interaction Summary API (Symptom Follow-Up Workflow) ───────────────────

  async getInteractionSummary(checklistId: string): Promise<InteractionSummary> {
    return this.request(`/api/protocols/interactions/${checklistId}/summary`);
  }

  async askAboutInteraction(
    checklistId: string,
    question: string
  ): Promise<AskInteractionResponse> {
    return this.request(`/api/protocols/interactions/${checklistId}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    });
  }

  async createInteractionAction(
    checklistId: string,
    action: { type: string; description?: string; notes?: string }
  ): Promise<ActionTask> {
    return this.request(`/api/protocols/interactions/${checklistId}/actions`, {
      method: 'POST',
      body: JSON.stringify(action),
    });
  }

  async getInteractionActions(checklistId: string): Promise<ActionTask[]> {
    return this.request(`/api/protocols/interactions/${checklistId}/actions`);
  }

  async getEscalationEvents(checklistId: string): Promise<EscalationEvent[]> {
    return this.request(`/api/protocols/interactions/${checklistId}/escalation-events`);
  }

  /**
   * Get patient feed updates for AI assistant dashboard
   */
  async getFeedUpdates(limit?: number, days?: number): Promise<unknown[]> {
    const params = new URLSearchParams();
    if (limit) params.append('limit', limit.toString());
    if (days) params.append('days', days.toString());
    const url = params.toString() ? `/api/feed/updates?${params}` : '/api/feed/updates';
    return this.request(url);
  }

  async getTodayStats(): Promise<{ completedConversationsToday: number }> {
    return this.request('/api/dashboard/today-stats');
  }

  async refreshTrialPatient(options?: {
    patientId?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
  }): Promise<{
    patient: Patient;
    created: boolean;
    historyCleared: boolean;
    weightLoggedAt: string | null;
    weightLbs: string | null;
  }> {
    return this.request('/api/patients/trial/refresh', {
      method: 'POST',
      body: JSON.stringify({
        patientId: options?.patientId,
        firstName: options?.firstName,
        lastName: options?.lastName,
        phone: options?.phone,
      }),
    });
  }

  /** Ensure Arthur Miller exists and refresh stable watch-list context for the queue. */
  async bootstrapCommandCenter(): Promise<{
    patientId: string;
    firstName?: string | null;
    lastName?: string | null;
    phone: string;
  }> {
    return this.request('/api/dashboard/command-center/bootstrap', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }
}

export const api = new APIClient();

/**
 * Thin authed-fetch helper for feature modules that don't warrant a dedicated
 * APIClient method (doc 12 admin org management). Same auth/401 handling.
 */
// Default generic stays permissive so existing untyped callers keep compiling.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function apiFetch<T = any>(endpoint: string, options?: RequestInit): Promise<T> {
  return api.request<T>(endpoint, options);
}

/**
 * Weight Logs API
 */
export async function fetchWeightLogs(patientId: string, days?: number) {
  const url = days ? `/api/weight-logs/${patientId}?days=${days}` : `/api/weight-logs/${patientId}`;
  return api.request<{ logs?: unknown[]; trend?: 'increasing' | 'stable' | 'decreasing' }>(url);
}

export async function createWeightLog(
  patientId: string,
  weightLbs: number,
  loggedAt?: string,
  source?: string
) {
  return api.request('/api/weight-log', {
    method: 'POST',
    body: JSON.stringify({ patientId, weightLbs, loggedAt, source }),
  });
}

/**
 * Medications API (Standalone functions kept for backward compatibility if any)
 */
export async function fetchMedications(patientId: string, activeOnly: boolean = true) {
  return api.fetchMedications(patientId, activeOnly);
}

export async function createMedication(
  patientId: string,
  medicationName: string,
  dosage?: string,
  frequency?: string,
  dischargeDirective?: 'start' | 'continue' | 'change' | 'stop'
) {
  return api.request('/api/medications', {
    method: 'POST',
    body: JSON.stringify({ patientId, medicationName, dosage, frequency, ...(dischargeDirective ? { dischargeDirective } : {}) }),
  });
}

export async function logMedicationAdherence(
  medicationId: string,
  taken: boolean,
  timestamp?: string
) {
  return api.request(`/api/medications/${medicationId}/log-adherence`, {
    method: 'PATCH',
    body: JSON.stringify({ taken, timestamp }),
  });
}

export async function updateMedication(
  medicationId: string,
  updates: {
    medicationName?: string;
    dosage?: string | null;
    frequency?: string | null;
    isActive?: boolean;
  }
) {
  return api.updateMedication(medicationId, updates);
}

export async function discontinueMedication(medicationId: string) {
  return api.discontinueMedication(medicationId);
}

/**
 * Pending Items API
 */
export async function fetchPendingItems(patientId: string) {
  return api.request<{
    items?: unknown[];
    counts?: { pending: number; completed: number; overdue: number };
  }>(`/api/pending-items/${patientId}`);
}

export async function createPendingItem(
  patientId: string,
  itemType: 'lab' | 'appointment' | 'medication_refill' | 'follow_up_call',
  description: string,
  dueDate?: string
) {
  return api.request('/api/pending-items', {
    method: 'POST',
    body: JSON.stringify({ patientId, itemType, description, dueDate }),
  });
}

export async function completePendingItem(itemId: string) {
  return api.request(`/api/pending-items/${itemId}/complete`, {
    method: 'PATCH',
  });
}

/**
 * ✓ on an 'add_medication' approval item (2026-08-21): adds the
 * patient-reported medication to the list and completes the item.
 */
export async function approveMedicationPendingItem(itemId: string) {
  return api.request<{ item?: unknown; medication?: unknown; alreadyOnFile?: boolean }>(
    `/api/pending-items/${itemId}/approve-medication`,
    { method: 'POST' }
  );
}

/**
 * CM Feedback API
 */
export async function submitCMFeedback(
  escalationId: string,
  feedback: string,
  promptEffectivenessRating: number,
  reviewerName: string
) {
  return api.request(`/api/escalations/${escalationId}/cm-feedback`, {
    method: 'POST',
    body: JSON.stringify({ feedback, promptEffectivenessRating, reviewerName }),
  });
}

/**
 * Patient Profile Management API
 */
export async function updatePatientProfile(patientId: string, firstName: string, lastName: string) {
  return api.updatePatientProfile(patientId, firstName, lastName);
}

export async function updatePatientPhone(
  patientId: string,
  phone: string,
  changedBy: string,
  reason?: string
) {
  return api.updatePatientPhone(patientId, phone, changedBy, reason);
}

export async function getPhoneHistory(patientId: string) {
  return api.request<{ history?: unknown[] }>(`/api/patients/${patientId}/phone-history`);
}

/**
 * Call Management API
 */
export type ProductionCallEscalationMode = 'triage_tool' | 'assistant_tools';
export type ProductionCallNoiseReduction = 'off' | 'near_field' | 'far_field';

export async function initiateCall(
  patientId: string,
  initiatedBy?: string,
  callGuidance?: string,
  phoneNumber?: string,
  options?: {
    heatherEscalationMode?: ProductionCallEscalationMode;
    noiseReduction?: ProductionCallNoiseReduction;
    callVariant?: string;
    useDevPatientClock?: boolean;
    devProtocolReviewStepId?: string;
  }
) {
  const result = await api.request<{
    callSid: string;
    status: string;
    callRecordId?: string;
    sessionId?: string;
    heatherEscalationMode?: ProductionCallEscalationMode;
    noiseReduction?: ProductionCallNoiseReduction;
  }>('/api/voice/outbound', {
    method: 'POST',
    body: JSON.stringify({
      patientId,
      initiatedBy: initiatedBy?.trim() ? initiatedBy.trim() : undefined,
      callGuidance: callGuidance?.trim() ? callGuidance.trim() : undefined,
      phoneNumber: phoneNumber?.trim() ? phoneNumber.trim() : undefined,
      heatherEscalationMode: options?.heatherEscalationMode,
      noiseReduction: options?.noiseReduction,
      callVariant: options?.callVariant,
      useDevPatientClock: options?.useDevPatientClock,
      devProtocolReviewStepId: options?.devProtocolReviewStepId,
    }),
  });

  // Return format compatible with existing UI. Realtime uses sessionId as the
  // callRecordId; one of the two is always present, so coalesce to a string.
  return {
    callSid: result.callSid,
    status: result.status,
    sessionId: result.sessionId,
    callRecordId: result.callRecordId ?? result.sessionId ?? '',
    heatherEscalationMode: result.heatherEscalationMode,
    noiseReduction: result.noiseReduction,
  };
}

export type PlaygroundVoiceAgentProfile =
  | 'heather'
  | 'simple'
  | 'simple_escalation_direct'
  | 'simple_model_direct'
  | 'simple_escalation_triage';

export type PlaygroundVoiceInterruptionMode = 'speech_started' | 'realtime_confirmed';
export type PlaygroundVoiceNoiseReduction = 'off' | 'near_field' | 'far_field';

export async function initiatePlaygroundCall(options: {
  patientId: string;
  phoneNumber: string;
  initiatedBy?: string;
  agentProfile: PlaygroundVoiceAgentProfile;
  transport?: 'media_stream' | 'sip';
  interruptionMode?: PlaygroundVoiceInterruptionMode;
  noiseReduction?: PlaygroundVoiceNoiseReduction;
}) {
  if (options.agentProfile !== 'heather') {
    return api.request<{
      id: string;
      callSid: string;
      status: string;
      mode: 'scenario' | 'simple_playground';
      transport: 'media_stream' | 'sip';
      interruptionMode: PlaygroundVoiceInterruptionMode;
      noiseReduction: PlaygroundVoiceNoiseReduction;
    }>('/api/voice-lab/calls', {
      method: 'POST',
      body: JSON.stringify({
        patientId: options.patientId,
        phoneNumber: options.phoneNumber.trim(),
        profile: options.agentProfile,
        transport: options.transport || 'media_stream',
        interruptionMode: options.interruptionMode || 'speech_started',
        noiseReduction: options.noiseReduction || 'far_field',
      }),
    });
  }

  return initiateCall(
    options.patientId,
    options.initiatedBy,
    undefined,
    options.phoneNumber
  );
}

export interface PlaygroundVoiceLabTranscriptTurn {
  id: string;
  speaker: 'agent' | 'human' | 'system';
  text: string;
  at: string;
}

export interface PlaygroundVoiceLabToolLog {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
  at: string;
}

export interface PlaygroundVoiceLabCall {
  id: string;
  to: string;
  status:
    | 'queued'
    | 'initiated'
    | 'ringing'
    | 'in-progress'
    | 'completed'
    | 'busy'
    | 'failed'
    | 'no-answer'
    | 'canceled';
  createdAt: string;
  updatedAt: string;
  callSid: string | null;
  openAiCallId: string | null;
  streamSid: string | null;
  transcript: PlaygroundVoiceLabTranscriptTurn[];
  toolLogs: PlaygroundVoiceLabToolLog[];
  bookedSlotLabel: string | null;
  error: string | null;
  mode: 'scenario' | 'simple_playground';
  transport: 'media_stream' | 'sip';
  interruptionMode: PlaygroundVoiceInterruptionMode;
  noiseReduction: PlaygroundVoiceNoiseReduction;
}

export async function getPlaygroundCallReadiness() {
  return api.request<{
    readiness: {
      openAiConfigured: boolean;
      twilioConfigured: boolean;
      openAiSipConfigured: boolean;
      baseUrl: string;
      webSocketUrl: string;
      publiclyReachable: boolean;
      recommendedCommand: string;
      fallbackCommand?: string;
      sipWebhookUrl: string;
    };
  }>('/api/voice-lab/state');
}

export async function getPlaygroundVoiceLabCall(sessionId: string) {
  return api.request<{
    call: PlaygroundVoiceLabCall;
  }>(`/api/voice-lab/calls/${encodeURIComponent(sessionId)}`);
}

export async function sendMessageToPatient(patientId: string, message: string, sentBy: string) {
  return api.request(`/api/patients/${patientId}/send-message`, {
    method: 'POST',
    body: JSON.stringify({ message, sentBy }),
  });
}

export async function sendEmailToPatient(patientId: string, subject: string, body: string) {
  return api.request<{
    messageId?: string;
    message?: { providerMessageId?: string };
  }>(`/api/patients/${patientId}/send-email`, {
    method: 'POST',
    body: JSON.stringify({ subject, body }),
  });
}

export async function getCallStatus(callSid: string) {
  return api.request(`/api/call-records/${callSid}/status`);
}

export interface CallHistoryEntry {
  callSid: string | null;
  sessionId?: string | null;
  status: string; // call_status enum: queued|ringing|in-progress|completed|failed|busy|no-answer
  duration?: number | null;
  initiatedBy?: string;
  direction?: 'inbound' | 'outbound' | string | null;
  createdAt: string;
  completedAt?: string | null;
  escalationsTriggered?: number | null;
  transcriptId?: string | null;
  endReason?: VoiceCallEndReason | null;
  /** Clinician-only operational detail; never shown in patient-facing surfaces. */
  endDetail?: string | null;
}

export type VoiceCallEndReason =
  | 'completed'
  | 'patient_hangup'
  | 'voicemail'
  | 'no_contact'
  | 'transport_failure'
  | 'provider_failure'
  | 'agent_failure'
  | 'server_failure'
  | 'transferred';

// Standalone wrapper kept for backward compatibility; prefer api.getCallHistory.
export async function getCallHistory(patientId: string) {
  return api.getCallHistory(patientId);
}

export interface CallRecording {
  id: string;
  callSid: string;
  sessionId: string | null;
  status: 'pending' | 'stored' | 'failed' | 'absent';
  url: string | null;
  playbackPath: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  channels: number | null;
  createdAt: string;
  updatedAt: string;
}

export async function getCallRecordings(
  patientId: string
): Promise<{ recordings: CallRecording[] }> {
  return api.request(`/api/patients/${patientId}/call-recordings`);
}

async function fetchRecordingBytes(recordingId: string, mode: 'playback' | 'download'): Promise<Blob> {
  const token = api.getToken();
  const response = await fetch(`${API_BASE}/api/call-recordings/${recordingId}/${mode}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Recording ${mode} failed (${response.status})`);
  }
  return response.blob();
}

export async function fetchRecordingPlayback(recordingId: string): Promise<Blob> {
  return fetchRecordingBytes(recordingId, 'playback');
}

/**
 * Clinical Studio voice note (CS4): upload the recorded audio; it is stored
 * through the same private path as clinician feedback memos and transcribed
 * by the same pipeline. Returns the kept ref + the editable transcript.
 */
export async function uploadStudioVoiceNote(form: FormData): Promise<{ audioRef: string; transcript: string }> {
  const token = api.getToken();
  const response = await fetch(`${API_BASE}/api/clinical-studio/voice-notes`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Voice note upload failed (${response.status})`);
  }
  return response.json();
}

/** Fetch a stored studio voice note for playback. */
export async function fetchStudioVoiceNoteAudio(ref: string): Promise<Blob> {
  const token = api.getToken();
  const response = await fetch(
    `${API_BASE}/api/clinical-studio/voice-notes/audio?ref=${encodeURIComponent(ref)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' }
  );
  if (!response.ok) throw new Error(`Voice note playback failed (${response.status})`);
  return response.blob();
}

/**
 * Clinical Studio playback (CS5): studio-scoped proxy that only serves
 * recordings belonging to a clinical_review_calls session — the one audio
 * route the clinical_reviewer role can reach.
 */
export async function fetchStudioRecordingPlayback(recordingId: string): Promise<Blob> {
  const token = api.getToken();
  const response = await fetch(`${API_BASE}/api/clinical-studio/recordings/${recordingId}/playback`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error(`Recording playback failed (${response.status})`);
  }
  return response.blob();
}

export { callRecordingFilename };

/**
 * Save a recording's mp3 to the user's device. Goes through the authenticated
 * `/download` proxy (same role + org-scope checks as playback) which audits the
 * access as a download rather than a play.
 */
export async function downloadCallRecording(
  recording: Pick<CallRecording, 'id' | 'callSid' | 'createdAt'>
): Promise<void> {
  const blob = await fetchRecordingBytes(recording.id, 'download');
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = callRecordingFilename(recording);
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

/**
 * Start autonomous AI messaging for a patient
 */
export async function startAutonomousMessage(patientId: string): Promise<{ sessionId: string }> {
  return api.request(`/api/patients/${patientId}/messages/start`, {
    method: 'POST',
  });
}

/**
 * Get paginated transcript for a patient
 */
export async function getTranscript(
  patientId: string,
  page: number = 1
): Promise<{ messages: Message[]; total: number }> {
  return api.request(`/api/patients/${patientId}/transcript?page=${page}`);
}

export async function getPlaygroundTranscript(transcriptId: string): Promise<Transcript> {
  return api.request(`/api/playground/transcripts/${transcriptId}`);
}

/**
 * Get paginated system logs for a patient
 */
export interface SystemLog {
  id: string;
  event: string;
  timestamp: string;
  details?: string;
}

export async function getMessageLog(
  patientId: string,
  page: number = 1
): Promise<{ logs: SystemLog[]; total: number }> {
  return api.request(`/api/patients/${patientId}/logs?page=${page}`);
}

// ============================================================================
// PROTOCOL API
// ============================================================================

export interface ProtocolTemplate {
  id: string;
  templateFamilyId?: string | null;
  version: number;
  accessScope: 'shared' | 'private';
  name: string;
  description?: string;
  type: 'preset' | 'custom';
  presetKey?: string;
  defaultLanguage: 'en' | 'es';
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply';
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
  touchpointCount?: number;
  touchpoints?: ProtocolTouchpoint[];
  graph?: ProtocolGraphDocument;
  /** Adaptive retry policy: how many attempts before the protocol gives up. */
  escalationRules?: {
    max_attempts?: number;
    attempt_window_days?: number;
    on_exhausted?: { action?: string; reason?: string };
  };
}

export interface ProtocolTouchpoint {
  id: string;
  templateId: string;
  title?: string | null;
  dayOffset: number;
  minuteOffset?: number;
  timeOfDay: 'morning' | 'afternoon' | 'evening' | 'immediate';
  channel: 'call' | 'sms';
  purpose: string;
  checklistItems: ChecklistItem[];
  messageTemplate?: string;
  promptOverride?: string;
  dependsOnTouchpointId?: string | null;
  runIfOutcomes?: string[];
  layoutX?: number;
  layoutY?: number;
  sortOrder: number;
}

export interface ChecklistItem {
  key: string;
  label: string;
  required: boolean;
}

export interface ScheduledProtocolTouchpoint extends ProtocolTouchpoint {
  id: string;
  scheduledAt: string;
  executedAt?: string;
  status: 'pending' | 'completed' | 'skipped' | 'failed' | 'cancelled';
  /** Retry attempt index for this touchpoint (1 = first attempt). */
  attemptNumber?: number;
  /** Call/SMS outcome once executed (no_answer, voicemail, answered, …). */
  outcome?: string | null;
  isBlocked?: boolean;
  blockedReason?: string | null;
  /** Materialized touchpoint definition (channel/purpose live here on the raw
   *  scheduled row, not as top-level fields). */
  definitionSnapshot?: {
    channel?: 'call' | 'sms';
    purpose?: string;
    title?: string;
    messageTemplate?: string | null;
    promptOverride?: string | null;
    /** Day the template placed this touchpoint on (0 = protocol start day).
     *  Authored on the template and copied in at assignment — this is the day
     *  number to display, not one recomputed from dates. */
    dayOffset?: number | null;
    /** Focus module for a call (onboarding, teach_back, gdmt_check, …); null
     *  for a plain check-in. Doubles as the checkpoint's display name. */
    callVariant?: string | null;
  } | null;
}

export type ProtocolGraphChannel = 'call' | 'sms';
export type ProtocolGraphTimeOfDay = 'morning' | 'afternoon' | 'evening' | 'immediate';
export type ProtocolGraphSourceType = 'template' | 'instance';

export interface ProtocolGraphLayout {
  x: number;
  y: number;
}

export interface ProtocolGraphViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface ProtocolGraphNode {
  id: string;
  title: string;
  channel: ProtocolGraphChannel;
  dayOffset: number;
  minuteOffset: number;
  timeOfDay: ProtocolGraphTimeOfDay;
  purpose: string;
  checklistItems: ChecklistItem[];
  messageTemplate?: string | null;
  promptOverride?: string | null;
  layout: ProtocolGraphLayout;
  sourceType: ProtocolGraphSourceType;
}

export interface ProtocolGraphEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  whenOutcomes: string[] | null;
}

export interface ProtocolGraphDocument {
  nodes: ProtocolGraphNode[];
  edges: ProtocolGraphEdge[];
  viewport: ProtocolGraphViewport;
}

export interface PatientProtocolGraphNodeRuntime {
  scheduledTouchpointId: string;
  status: string;
  scheduledAt: string;
  executedAt?: string | null;
  outcome?: string | null;
  isBlocked: boolean;
  blockedReason?: string | null;
  isEditable: boolean;
}

export interface PatientProtocolGraphResponse {
  protocolId: string;
  patientId: string;
  templateId: string;
  graph: ProtocolGraphDocument;
  runtime: Record<string, PatientProtocolGraphNodeRuntime>;
}

export interface PatientProtocol {
  id: string;
  patientId: string;
  templateId: string;
  startDate: string;
  status: 'active' | 'paused' | 'completed' | 'cancelled';
  language: 'en' | 'es';
  caregiverPhone?: string;
  caregiverName?: string;
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply';
  completedAt?: string;
  template?: ProtocolTemplate;
  stats?: ProtocolStats;
  touchpoints?: ScheduledProtocolTouchpoint[];
}

export interface ProtocolStats {
  total: number;
  completed: number;
  pending: number;
  skipped: number;
  completionRate: number;
}

export interface ProtocolCompletionMetrics {
  protocolId: string;
  horizontal: ProtocolStats;
  vertical: {
    totalInteractions: number;
    averageCompletionRate: number;
    fullyCompletedCount: number;
    itemBreakdown: Record<string, { completed: number; total: number }>;
  };
  overallCompletion: number;
}

/**
 * Cache for protocol templates to avoid redundant requests when multiple
 * components mount simultaneously (e.g. in a list of patients).
 */
let templatesPromise: Promise<{
  presets: ProtocolTemplate[];
  custom: ProtocolTemplate[];
}> | null = null;

/**
 * Get all protocol templates (presets + custom)
 */
export async function getProtocolTemplates(): Promise<{
  presets: ProtocolTemplate[];
  custom: ProtocolTemplate[];
}> {
  // If a request is already in progress, return the existing promise
  if (templatesPromise) {
    return templatesPromise;
  }

  templatesPromise = (async () => {
    try {
      return await api.request<{
        presets: ProtocolTemplate[];
        custom: ProtocolTemplate[];
      }>('/api/protocols/templates');
    } catch (error) {
      // Clear the promise on error so we can retry later
      templatesPromise = null;
      throw error;
    }
  })();

  return templatesPromise;
}

export async function getActiveProtocolTemplateIds(): Promise<string[]> {
  const data = await api.request<{ activeTemplateIds: string[] }>(
    '/api/protocols/templates/active'
  );
  return data.activeTemplateIds;
}

/**
 * Get a specific protocol template with touchpoints
 */
export async function getProtocolTemplate(templateId: string): Promise<{
  template: ProtocolTemplate;
  touchpoints: ProtocolTouchpoint[];
  graph?: ProtocolGraphDocument;
}> {
  return api.request(`/api/protocols/templates/${templateId}`);
}

export async function getProtocolTemplateGraph(templateId: string): Promise<{
  template: ProtocolTemplate;
  touchpoints: ProtocolTouchpoint[];
  graph: ProtocolGraphDocument;
}> {
  return api.request(`/api/protocols/templates/${templateId}/graph`);
}

/**
 * Create a custom protocol template
 */
export async function createProtocolTemplate(data: {
  name: string;
  description?: string;
  defaultLanguage?: 'en' | 'es';
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply';
  touchpoints: Omit<ProtocolTouchpoint, 'id' | 'templateId'>[];
}): Promise<{ template: ProtocolTemplate; touchpoints: ProtocolTouchpoint[] }> {
  const result = await api.request<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
  }>('/api/protocols/templates', {
    method: 'POST',
    body: JSON.stringify(data),
  });

  // Invalidate cache
  templatesPromise = null;

  return result;
}

export async function createProtocolGraphTemplate(data: {
  name: string;
  description?: string;
  defaultLanguage?: 'en' | 'es';
  caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply' | null;
  accessScope?: 'shared' | 'private';
  graph: ProtocolGraphDocument;
}): Promise<{
  template: ProtocolTemplate;
  touchpoints: ProtocolTouchpoint[];
  graph: ProtocolGraphDocument;
}> {
  const result = await api.request<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
    graph: ProtocolGraphDocument;
  }>('/api/protocols/templates/graph', {
    method: 'POST',
    body: JSON.stringify(data),
  });

  templatesPromise = null;
  return result;
}

export async function updateProtocolGraphTemplate(
  templateId: string,
  data: {
    name: string;
    description?: string;
    defaultLanguage?: 'en' | 'es';
    caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply' | null;
    accessScope?: 'shared' | 'private';
    graph: ProtocolGraphDocument;
  }
): Promise<{
  template: ProtocolTemplate;
  touchpoints: ProtocolTouchpoint[];
  graph: ProtocolGraphDocument;
}> {
  const result = await api.request<{
    template: ProtocolTemplate;
    touchpoints: ProtocolTouchpoint[];
    graph: ProtocolGraphDocument;
  }>(`/api/protocols/templates/${templateId}/graph`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });

  templatesPromise = null;
  return result;
}

/**
 * Delete a protocol template
 */
export async function deleteProtocolTemplate(templateId: string): Promise<void> {
  await api.request(`/api/protocols/templates/${templateId}`, {
    method: 'DELETE',
  });

  // Invalidate cache
  templatesPromise = null;
}

/**
 * Response from protocol assignment endpoint
 */
export interface AssignProtocolResponse {
  protocol: PatientProtocol;
  template: { id: string; name: string; description?: string };
  scheduledTouchpoints: Array<{
    id: string;
    scheduledAt: string;
    status: string;
    channel?: string;
    purpose?: string;
  }>;
  immediateExecution?: { executed: number; errors: number; waitingForCall?: boolean };
  scheduledFor: string | null;
}

/** One teach-back item outcome recorded on a call (ED pilot). */
export interface TeachBackResultRow {
  id: string;
  patientId: string;
  transcriptId: string | null;
  itemKey: string;
  diagnosis: string | null;
  outcome: 'correct' | 'partial' | 'incorrect';
  attempts: number;
  reTaught: boolean;
  patientWords: string | null;
  missingConcepts: string[] | null;
  phase: string | null;
  createdAt: string;
}

export interface TeachBackCallScore {
  transcriptId: string | null;
  requiredTotal: number;
  requiredCorrect: number;
  ratio: number | null;
}

/** ED pilot: this patient's comprehension results and per-call scores. */
export async function getPatientTeachBack(patientId: string) {
  return api.request<{
    results: TeachBackResultRow[];
    diagnosis: string | null;
    callScores: TeachBackCallScore[];
  }>(`/api/patients/${patientId}/teach-back`);
}

/**
 * ED pilot: launch the Day-0 in-ED teach-back session immediately.
 *
 * Runs the protocol's own Day-0 touchpoint (not an ad-hoc call), so the session
 * carries its variant, checklist, and outcome and lands on the patient timeline
 * as the protocol step it is.
 *
 * Once the session has run the server answers 409 `TEACHBACK_ALREADY_RAN`;
 * pass `{ rerun: true }` to run a copy of it again (daily call cap applies).
 */
export async function startEdTeachBackSession(patientId: string, opts: { rerun?: boolean } = {}) {
  return api.request<{ success: boolean; message: string; touchpointId?: string; rerun?: boolean }>(
    `/api/protocols/patients/${patientId}/start-teach-back`,
    { method: 'POST', body: JSON.stringify({ rerun: opts.rerun === true }) }
  );
}

/**
 * ED transitions loop (FEATURE_ED_TRANSITIONS): launch the in-ED intro session
 * immediately. Same request/response shape as startEdTeachBackSession — see
 * apps/api/src/routes/protocols.ts `POST /patients/:patientId/start-intro`.
 */
export async function startEdIntroSession(patientId: string) {
  return api.request<{ success: boolean; message: string; touchpointId?: string }>(
    `/api/protocols/patients/${patientId}/start-intro`,
    { method: 'POST' }
  );
}

/**
 * Feature visibility probe (FEATURE_ED_TRANSITIONS) — always answers; disabled
 * is inert UI. Same pattern as SubNavBar's useAppointmentFollowUpsEnabled.
 */
export async function getEdTransitionsStatus() {
  return api.request<{ enabled: boolean }>('/api/patients/ed-transitions-status');
}

/**
 * Feature visibility probe (FEATURE_WOUND_CARE_PROTOCOL) for the enrollment
 * page's "Wound care" ED variant. Which sites may use it is enforced at
 * assignment; disabled is inert UI.
 */
export async function getWoundCareStatus() {
  return api.request<{ enabled: boolean }>('/api/patients/wound-care-status');
}

/**
 * Assign a protocol to a patient
 */
export async function assignProtocolToPatient(
  patientId: string,
  data: {
    templateId: string;
    startDate?: string;
    language?: 'en' | 'es';
    caregiverPhone?: string;
    caregiverName?: string;
    caregiverMode?: 'cc_only' | 'separate_thread' | 'proxy_reply';
    anchorType?: 'manual' | 'scheduled_visit' | 'lab_order' | 'immediate' | 'test';
    anchorDate?: string;
    anchorConfirmed?: boolean;
    executeImmediately?: boolean;
  }
): Promise<AssignProtocolResponse> {
  return api.request<AssignProtocolResponse>(`/api/protocols/patients/${patientId}/assign`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

/**
 * Get all protocols for a patient
 */
export async function getPatientProtocols(
  patientId: string,
  status?: 'active'
): Promise<PatientProtocol[]> {
  const url = status
    ? `/api/protocols/patients/${patientId}?status=${status}`
    : `/api/protocols/patients/${patientId}`;
  return api.request(url);
}

export async function getPatientProtocolGraph(
  protocolId: string
): Promise<PatientProtocolGraphResponse> {
  return api.request(`/api/protocols/instances/${protocolId}/graph`);
}

export async function savePatientProtocolGraph(
  protocolId: string,
  graph: ProtocolGraphDocument
): Promise<PatientProtocolGraphResponse> {
  return api.request(`/api/protocols/instances/${protocolId}/graph`, {
    method: 'PUT',
    body: JSON.stringify({ graph }),
  });
}

/**
 * Get protocol completion metrics
 */
export async function getProtocolCompletion(
  protocolId: string
): Promise<ProtocolCompletionMetrics> {
  return api.request(`/api/protocols/${protocolId}/completion`);
}

/**
 * Pause a protocol
 */
export async function pauseProtocol(protocolId: string): Promise<PatientProtocol> {
  return api.request(`/api/protocols/${protocolId}/pause`, {
    method: 'PATCH',
  });
}

/**
 * Resume a paused protocol
 */
export async function resumeProtocol(protocolId: string): Promise<PatientProtocol> {
  return api.request(`/api/protocols/${protocolId}/resume`, {
    method: 'PATCH',
  });
}

/**
 * Cancel a protocol
 */
export async function cancelProtocol(
  protocolId: string,
  reason?: string
): Promise<PatientProtocol> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/${protocolId}/cancel`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ reason }),
  });

  if (!response.ok) {
    throw new Error('Failed to cancel protocol');
  }
  return response.json();
}

/**
 * Start engagement for a protocol (trigger Day 0 touchpoints)
 */
export async function startProtocolEngagement(protocolId: string): Promise<{
  success: boolean;
  executed: number;
  errors: number;
  touchpointIds: string[];
}> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/${protocolId}/start-engagement`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to start engagement: ${errorText}`);
  }
  return response.json();
}

// =============================================================================
// INTERACTION SCORECARDS
// =============================================================================

export type InteractionOutcome =
  | 'completed'
  | 'partial'
  | 'no_answer'
  | 'voicemail'
  | 'refused'
  | 'escalated';
export type InteractionSeverity = 'green' | 'yellow' | 'red';

export interface MissingChecklistItem {
  key: string;
  reason?: string;
}

export interface ScoreExplanation {
  coverage: string;
  safety: string;
  engagement: string;
  missingItems: string[];
  summary?: string;
}

export interface InteractionScorecard {
  coverageScore: number;
  safetyScore: number;
  engagementScore: number;
  overallScore: number;
  severity: InteractionSeverity;
  explanation: ScoreExplanation;
  missingItems: MissingChecklistItem[];
}

export interface InteractionSummary {
  id: string;
  channel?: string;
  outcome?: string;
  severity?: string;
  overallScore: number | null;
  coverageScore: number | null;
  completionRate: number | null;
  startedAt: string;
  completedAt?: string;
  transcriptId?: string;
  scheduledTouchpointId?: string;
  patientProtocolId?: string;
}

export interface ProtocolScoringStats {
  totalInteractions: number;
  averageOverallScore: number;
  averageCoverageScore: number;
  averageSafetyScore: number;
  averageEngagementScore: number;
  severityCounts: Record<InteractionSeverity, number>;
  outcomeCounts: Record<string, number>;
}

/**
 * Get scorecard for a specific interaction
 */
export async function getInteractionScorecard(checklistId: string): Promise<InteractionScorecard> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/interactions/${checklistId}/scorecard`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch scorecard');
  }
  return response.json();
}

/**
 * Force recompute scorecard for an interaction
 */
export async function recomputeScorecard(
  checklistId: string
): Promise<{ success: boolean; scorecard: InteractionScorecard }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(
    `${API_BASE}/api/protocols/interactions/${checklistId}/scorecard/compute`,
    {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }
  );

  if (!response.ok) {
    throw new Error('Failed to recompute scorecard');
  }
  return response.json();
}

/**
 * Update interaction outcome
 */
export async function updateInteractionOutcome(
  checklistId: string,
  outcome: InteractionOutcome,
  channel?: 'call' | 'sms'
): Promise<{ success: boolean; checklist: unknown; scorecard: InteractionScorecard }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/interactions/${checklistId}/outcome`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ outcome, channel }),
  });

  if (!response.ok) {
    throw new Error('Failed to update outcome');
  }
  return response.json();
}

/**
 * Get all interactions for a protocol with scorecards
 */
export async function getProtocolInteractions(protocolId: string): Promise<{
  protocolId: string;
  interactions: InteractionSummary[];
  stats: ProtocolScoringStats;
}> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/${protocolId}/interactions`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch protocol interactions');
  }
  return response.json();
}

/**
 * Get all interactions for a patient
 */
export async function getPatientInteractions(
  patientId: string,
  limit?: number
): Promise<{
  patientId: string;
  total: number;
  interactions: InteractionSummary[];
}> {
  const token = localStorage.getItem('authToken');
  const url = limit
    ? `${API_BASE}/api/protocols/patients/${patientId}/interactions?limit=${limit}`
    : `${API_BASE}/api/protocols/patients/${patientId}/interactions`;

  const response = await fetch(url, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch patient interactions');
  }
  return response.json();
}

// =============================================================================
// PROTOCOL TIMELINE & TRENDS
// =============================================================================

export interface TimelineTouchpoint {
  id: string;
  scheduledAt: string;
  executedAt?: string;
  status: 'pending' | 'completed' | 'skipped' | 'cancelled';
  channel?: 'call' | 'sms';
  purpose?: string;
  dayOffset?: number;
  checklist?: {
    id: string;
    overallScore: number | null;
    outcome: string | null;
    severity: string | null;
    summary: string | null;
    completedItems: number;
    totalItems: number;
  };
}

export interface ProtocolTrends {
  adherenceTrend: number[];
  riskTrend: 'improving' | 'stable' | 'declining';
  engagementRate: number;
  recentScores: Array<{ date: string; score: number; severity: string }>;
}

export interface TimelineResponse {
  protocolId: string;
  timeline: TimelineTouchpoint[];
  trends: ProtocolTrends;
  stats: {
    total: number;
    completed: number;
    pending: number;
    skipped: number;
    completionRate: number;
    scoring: ProtocolScoringStats;
  };
}

/**
 * Get protocol timeline with enriched touchpoint data and scores
 */
export async function getProtocolTimeline(protocolId: string): Promise<TimelineResponse> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/${protocolId}/timeline`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch protocol timeline');
  }
  return response.json();
}

export interface PatientProtocolSummary {
  activeProtocols: number;
  totalTouchpoints: number;
  completedTouchpoints: number;
  averageScore: number;
  riskLevel: InteractionSeverity;
  engagementRate: number;
}

/**
 * Get patient protocol summary with trends
 */
export async function getPatientProtocolSummary(
  patientId: string
): Promise<PatientProtocolSummary> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/patients/${patientId}/summary`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch patient protocol summary');
  }
  return response.json();
}

// =============================================================================
// CARE MANAGER QUEUES
// =============================================================================

export type QueueItemPriority = 'urgent' | 'high' | 'medium' | 'low';
export type QueueItemType = 'escalation' | 'unreachable' | 'due_item' | 'low_score';

export interface QueueItem {
  id: string;
  type: QueueItemType;
  priority: QueueItemPriority;
  patientId: string;
  patientName?: string;
  patientPhone?: string;
  title: string;
  description: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface QueueCategory {
  count: number;
  items: QueueItem[];
}

export interface QueueSummary {
  total: number;
  urgent: number;
  high: number;
  medium: number;
  low: number;
}

export interface QueuesResponse {
  queues: Record<string, QueueCategory>;
  combined: QueueItem[];
  summary: QueueSummary;
}

export interface QueueCountsSummary {
  escalations: number;
  unreachable: number;
  dueItems: number;
  lowScore: number;
  total: number;
}

/**
 * Get all queue items for care managers
 */
export async function getDashboardQueues(types?: string[]): Promise<QueuesResponse> {
  const token = localStorage.getItem('authToken');
  const url = types
    ? `${API_BASE}/api/dashboard/queues?types=${types.join(',')}`
    : `${API_BASE}/api/dashboard/queues`;

  const response = await fetch(url, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch queues');
  }
  return response.json();
}

/**
 * Get queue counts for badges
 */
export async function getQueueSummary(): Promise<QueueCountsSummary> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/dashboard/queues/summary`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch queue summary');
  }
  return response.json();
}

// =============================================================================
// TOUCHPOINT MANAGEMENT
// =============================================================================

export interface TouchpointDetails {
  scheduledTouchpoint: {
    id: string;
    scheduledAt: string;
    executedAt?: string;
    status: string;
  };
  touchpoint: {
    id: string;
    channel: 'call' | 'sms';
    purpose: string;
    dayOffset: number;
    messageTemplate?: string;
    promptOverride?: string;
  };
  patientProtocol: {
    id: string;
    status: string;
  };
  patient: {
    id: string;
    firstName?: string;
    lastName?: string;
    phone: string;
  };
  checklist?: {
    id: string;
    overallScore?: string;
    outcome?: string;
    severity?: string;
    careManagementNote?: string;
  };
  transcript?: {
    id: string;
    messages: Array<{ role: string; content: string; timestamp?: string }>;
  };
  careManagementNote?: string | null;
  documentation?: {
    isTcmProtocol: boolean;
    canGenerateWithoutTranscript: boolean;
    noteGenerationMode: 'deterministic' | 'llm';
  };
}

export interface TouchpointDocumentation {
  touchpointId: string;
  checklistId: string;
  transcript: {
    id: string;
    messages: Array<{ role: string; content: string; timestamp?: string }>;
    startedAt: string;
    updatedAt: string;
  } | null;
  careManagementNote: string | null;
  outcome: string | null;
  severity: string | null;
  overallScore: string | null;
}

/**
 * Execute a touchpoint manually
 */
export async function executeTouchpoint(
  touchpointId: string
): Promise<{ success: boolean; message: string }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}/execute`, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.message || 'Failed to execute touchpoint');
  }
  return response.json();
}

/**
 * Reschedule a touchpoint
 */
export async function rescheduleTouchpoint(
  touchpointId: string,
  scheduledAt: string
): Promise<{ success: boolean; touchpoint: unknown }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}/reschedule`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ scheduledAt }),
  });

  if (!response.ok) {
    throw new Error('Failed to reschedule touchpoint');
  }
  return response.json();
}

/**
 * Skip a touchpoint
 */
export async function skipTouchpoint(
  touchpointId: string,
  reason?: string
): Promise<{ success: boolean; touchpoint: unknown }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}/skip`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ reason }),
  });

  if (!response.ok) {
    throw new Error('Failed to skip touchpoint');
  }
  return response.json();
}

/**
 * Get touchpoint details including transcript
 */
export async function getTouchpointDetails(touchpointId: string): Promise<TouchpointDetails> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch touchpoint details');
  }
  return response.json();
}

/**
 * Update a scheduled touchpoint with overrides
 */
export async function updateTouchpoint(
  touchpointId: string,
  data: {
    scheduledAt?: string;
    channel?: string;
    messageTemplate?: string;
    promptOverride?: string;
  }
): Promise<{ success: boolean; touchpoint: unknown }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.error || 'Failed to update touchpoint');
  }
  return response.json();
}

/**
 * Get touchpoint documentation (transcript + care management note)
 */
export async function getTouchpointDocumentation(
  touchpointId: string
): Promise<TouchpointDocumentation> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(
    `${API_BASE}/api/protocols/touchpoints/${touchpointId}/documentation`,
    {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }
  );

  if (!response.ok) {
    throw new Error('Failed to fetch touchpoint documentation');
  }
  return response.json();
}

/**
 * Generate a care management note for a touchpoint
 */
export async function generateTouchpointNote(touchpointId: string): Promise<{
  success: boolean;
  careManagementNote: string;
  checklistId: string;
}> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(
    `${API_BASE}/api/protocols/touchpoints/${touchpointId}/generate-note`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }
  );

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.error || 'Failed to generate care management note');
  }
  return response.json();
}

// =============================================================================
// ACTIVE PROTOCOLS MONITOR
// =============================================================================

/**
 * Active protocol with enriched details for the Active Protocols Monitor page
 */
export interface ActiveProtocolWithDetails {
  id: string;
  patientId: string;
  templateId: string;
  status: 'active' | 'paused' | 'completed' | 'cancelled';
  startDate: string;
  language: 'en' | 'es';
  createdAt: string;
  patient: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    phone: string;
  };
  template: {
    id: string;
    name: string;
    description: string | null;
  };
  stats: ProtocolStats;
  nextTouchpoint: {
    id: string;
    scheduledAt: string;
    channel: 'call' | 'sms';
    purpose: string;
    status: string;
  } | null;
  completedTodayTouchpoints?: Array<{
    id: string;
    scheduledAt: string;
    channel: 'call' | 'sms';
    purpose: string;
    status: string;
  }>;
  pendingTodayTouchpoints?: Array<{
    id: string;
    scheduledAt: string;
    channel: 'call' | 'sms';
    purpose: string;
    status: string;
  }>;
}

/**
 * Get all active protocols across all patients
 */
export async function getAllActiveProtocols(): Promise<{
  protocols: ActiveProtocolWithDetails[];
  total: number;
}> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/active-all`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch active protocols');
  }
  return response.json();
}

/**
 * Add a new touchpoint to an existing protocol
 */
export async function addTouchpointToProtocol(
  protocolId: string,
  data: {
    channel: 'call' | 'sms';
    scheduledAt: string;
    purpose: string;
    messageTemplate?: string;
    promptOverride?: string;
  }
): Promise<{ success: boolean; touchpoint: ScheduledProtocolTouchpoint }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/${protocolId}/touchpoints`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.error || 'Failed to add touchpoint');
  }
  return response.json();
}

/**
 * Delete a scheduled touchpoint
 */
/**
 * Schedule an ad-hoc call for a patient. Creates an ad-hoc active protocol on
 * the backend if the patient has none, so this never fails for lack of a protocol.
 */
export async function scheduleAdHocCall(
  patientId: string,
  data: {
    channel?: 'call' | 'sms';
    scheduledAt: string;
    purpose: string;
    messageTemplate?: string;
    promptOverride?: string;
  }
): Promise<{ success: boolean; touchpoint: ScheduledProtocolTouchpoint; patientProtocolId: string }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/patients/${patientId}/scheduled-calls`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    if (response.status === 404) {
      throw new Error('scheduling endpoint not found (restart the API server)');
    }
    throw new Error(errorData.error || errorData.message || `request failed (${response.status})`);
  }
  return response.json();
}

export async function deleteUpcomingScheduledCalls(
  patientId: string
): Promise<{ success: boolean; deleted: number }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/patients/${patientId}/scheduled-calls`, {
    method: 'DELETE',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete upcoming calls');
  }
  return response.json();
}

export async function deleteTouchpoint(
  touchpointId: string
): Promise<{ success: boolean; message: string }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/protocols/touchpoints/${touchpointId}`, {
    method: 'DELETE',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.error || 'Failed to delete touchpoint');
  }
  return response.json();
}

// ── Post-call cadence recommendations (auto-applied on strong conviction; care team monitors) ──

export type CadenceRecommendationValue =
  | 'same_day'
  | 'next_day'
  | 'in_2_days'
  | 'in_3_days'
  | 'push_1_day'
  | 'push_2_days'
  | 'push_3_days'
  | 'schedule_call'
  | 'keep_protocol'
  | 'add_recheck_tomorrow'
  | 'add_med_change_safety'
  | 'propose_tier_up'
  | 'propose_tier_down';

export interface CadenceRecommendation {
  id: string;
  patientId: string;
  sourceTranscriptId: string;
  recommendation: CadenceRecommendationValue;
  confidence: string | null;
  rationale: string;
  keySignals: string[] | null;
  proposedScheduledAt: string | null;
  status: 'proposed' | 'accepted' | 'overridden' | 'expired' | 'applied' | 'reverted';
  decidedAt: string | null;
  decisionNote: string | null;
  appliedScheduledAt: string | null;
  appliedAction?: 'rescheduled' | 'created' | null;
  appliedAt?: string | null;
  previousScheduledAt?: string | null;
  revertedAt?: string | null;
  revertNote?: string | null;
  patientFirstName?: string | null;
  patientLastName?: string | null;
  createdAt: string;
}

export interface CadenceActivityItem {
  id: string;
  patientId: string;
  patientFirstName: string | null;
  patientLastName: string | null;
  recommendation: CadenceRecommendationValue;
  appliedAction: 'rescheduled' | 'created' | null;
  rationale: string;
  keySignals: string[];
  confidence: string;
  appliedScheduledAt: string | null;
  previousScheduledAt: string | null;
  appliedAt: string | null;
  status: 'applied' | 'accepted' | 'reverted';
  revertedAt: string | null;
  revertNote: string | null;
  createdAt: string;
}

export async function getCadenceRecommendations(
  patientId: string
): Promise<{ enabled: boolean; recommendations: CadenceRecommendation[] }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/cadence-recommendations/patient/${patientId}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!response.ok) {
    throw new Error('Failed to load cadence recommendations');
  }
  return response.json();
}

export async function decideCadenceRecommendation(
  id: string,
  action: 'accept' | 'keep_protocol',
  note?: string
): Promise<{ recommendation: CadenceRecommendation }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/cadence-recommendations/${id}/decision`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, note }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to record cadence decision');
  }
  return response.json();
}

export async function getCadenceActivity(
  limit = 25
): Promise<{ enabled: boolean; autopilot: boolean; items: CadenceActivityItem[] }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/cadence-recommendations/recent?limit=${limit}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to load cadence activity');
  }
  return response.json();
}

export async function adjustCadenceRecommendation(
  id: string,
  scheduledAt: string
): Promise<{ recommendation: CadenceRecommendation }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/cadence-recommendations/${id}/adjust`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ scheduledAt }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to adjust cadence schedule');
  }
  return response.json();
}

export async function revertCadenceRecommendation(
  id: string,
  note?: string
): Promise<{ recommendation: CadenceRecommendation }> {
  const token = localStorage.getItem('authToken');
  const response = await fetch(`${API_BASE}/api/cadence-recommendations/${id}/revert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ note }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to revert cadence recommendation');
  }
  return response.json();
}

export type FollowupDestinationKind =
  | 'specialist_clinic'
  | 'pcp_clinic'
  | 'fqhc'
  | 'community_health_center'
  | 'financial_counseling'
  | 'coverage_enrollment_assister'
  | 'charity_pharmacy'
  | 'community_resource';

export type FollowupDestinationSchedulingMode =
  | 'coordinator_call'
  | 'patient_calls'
  | 'referral_only'
  | 'info_only';

export type FollowupDestinationPayerClass =
  | 'commercial'
  | 'medicare'
  | 'medicaid'
  | 'uninsured'
  | 'unknown';

export interface FollowupDestination {
  id: string;
  organizationId: string;
  kind: FollowupDestinationKind;
  label: string;
  specialties: string[];
  payerClasses: string[];
  schedulingMode: FollowupDestinationSchedulingMode;
  phone: string | null;
  address: string | null;
  availabilityHours: Record<string, unknown>;
  notes: string | null;
  priorityOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FollowupDestinationInput {
  kind: FollowupDestinationKind;
  label: string;
  specialties?: string[];
  payerClasses?: FollowupDestinationPayerClass[];
  schedulingMode: FollowupDestinationSchedulingMode;
  phone?: string | null;
  address?: string | null;
  availabilityHours?: Record<string, unknown>;
  notes?: string | null;
  priorityOrder?: number;
  isActive?: boolean;
}

export function listFollowupDestinations(
  organizationId: string,
  opts: { activeOnly?: boolean } = {}
): Promise<{ organizationId: string; destinations: FollowupDestination[] }> {
  const query = opts.activeOnly ? '?active=true' : '';
  return apiFetch(`/api/followup-destinations/${organizationId}${query}`);
}

export function createFollowupDestination(
  organizationId: string,
  body: FollowupDestinationInput
): Promise<{ destination: FollowupDestination }> {
  return apiFetch(`/api/followup-destinations/${organizationId}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateFollowupDestination(
  organizationId: string,
  id: string,
  body: Partial<FollowupDestinationInput>
): Promise<{ destination: FollowupDestination }> {
  return apiFetch(`/api/followup-destinations/${organizationId}/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function deactivateFollowupDestination(
  organizationId: string,
  id: string
): Promise<{ destination: FollowupDestination }> {
  return apiFetch(`/api/followup-destinations/${organizationId}/${id}`, { method: 'DELETE' });
}

/* ── Weekly investigator report (FEATURE_WEEKLY_INVESTIGATOR_REPORT; admin only) ── */

export type InvestigatorRole = 'principal_investigator' | 'co_investigator';
export type InvestigatorPatientGroup = 'all' | 'ed' | 'ctp';
export type InvestigatorReportRunStatus = 'building' | 'ready' | 'held' | 'sent' | 'partly_sent' | 'failed';
export type InvestigatorReportHeldReason = 'baa_not_confirmed' | 'no_domain_allowlist' | 'all_recipients_skipped';

export interface StudyInvestigator {
  id: string;
  organizationId: string;
  name: string;
  email: string;
  role: InvestigatorRole;
  patientGroup: InvestigatorPatientGroup;
  receivesWeeklyReport: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  lastDelivery: { status: 'queued' | 'sending' | 'sent' | 'failed' | 'skipped'; at: string | null; skipReason: string | null } | null;
}

export interface StudyInvestigatorInput {
  name: string;
  email: string;
  role: InvestigatorRole;
  patientGroup: InvestigatorPatientGroup;
  receivesWeeklyReport: boolean;
}

export interface InvestigatorReportStatus {
  enabled: boolean;
  sendingAllowed: boolean;
  heldReason: 'baa_not_confirmed' | 'no_domain_allowlist' | null;
  sendOnlyToActive: boolean;
  allowedDomains: string[];
  timezone: string;
  sendHourLocal: number;
  nextSendAt: string;
  nextWeekCovered: { start: string; end: string; weekKey: string };
  lastWeek: { start: string; end: string; weekKey: string };
}

export interface InvestigatorReportRunSummary {
  id: string;
  patientGroup: InvestigatorPatientGroup;
  weekStart: string;
  weekEnd: string;
  timezone: string;
  status: InvestigatorReportRunStatus;
  heldReason: InvestigatorReportHeldReason | null;
  patientCount: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
  sentAt: string | null;
  builtAt: string | null;
}

export function getInvestigatorReportStatus(): Promise<InvestigatorReportStatus> {
  return apiFetch('/api/investigators/status');
}

export function listInvestigators(organizationId: string): Promise<{ organizationId: string; investigators: StudyInvestigator[] }> {
  return apiFetch(`/api/investigators?organizationId=${encodeURIComponent(organizationId)}`);
}

export function createInvestigator(
  organizationId: string,
  body: StudyInvestigatorInput
): Promise<{ investigator: StudyInvestigator }> {
  return apiFetch('/api/investigators', { method: 'POST', body: JSON.stringify({ organizationId, ...body }) });
}

export function updateInvestigator(id: string, body: Partial<StudyInvestigatorInput>): Promise<{ investigator: StudyInvestigator }> {
  return apiFetch(`/api/investigators/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function removeInvestigator(id: string): Promise<{ investigator: StudyInvestigator }> {
  return apiFetch(`/api/investigators/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function sendInvestigatorTestEmail(id: string): Promise<{ sent: boolean }> {
  return apiFetch(`/api/investigators/${encodeURIComponent(id)}/test-email`, { method: 'POST' });
}

export function getInvestigatorReportSettings(
  organizationId: string
): Promise<{ organizationId: string; patientLabel: 'initials_id' | 'full_name'; fullNameAvailable: boolean }> {
  return apiFetch(`/api/investigators/settings?organizationId=${encodeURIComponent(organizationId)}`);
}

export function putInvestigatorReportSettings(
  organizationId: string,
  patientLabel: 'initials_id' | 'full_name'
): Promise<{ organizationId: string; patientLabel: 'initials_id' | 'full_name' }> {
  return apiFetch(`/api/investigators/settings?organizationId=${encodeURIComponent(organizationId)}`, {
    method: 'PUT',
    body: JSON.stringify({ patientLabel }),
  });
}

export function listInvestigatorReports(
  organizationId: string
): Promise<{ organizationId: string; reports: InvestigatorReportRunSummary[] }> {
  return apiFetch(`/api/investigators/reports?organizationId=${encodeURIComponent(organizationId)}`);
}

export function buildInvestigatorReport(
  organizationId: string,
  patientGroup: InvestigatorPatientGroup
): Promise<{ report: Omit<InvestigatorReportRunSummary, 'sent' | 'failed' | 'skipped' | 'pending'> }> {
  return apiFetch('/api/investigators/reports/build', {
    method: 'POST',
    body: JSON.stringify({ organizationId, patientGroup }),
  });
}

export function previewInvestigatorReport(runId: string): Promise<{ html: string; subject: string }> {
  return apiFetch(`/api/investigators/reports/${encodeURIComponent(runId)}/preview`);
}

export function sendInvestigatorReport(
  runId: string
): Promise<{ result: { sent: number; failed: number; skipped: number; status: InvestigatorReportRunStatus } }> {
  return apiFetch(`/api/investigators/reports/${encodeURIComponent(runId)}/send`, { method: 'POST' });
}
