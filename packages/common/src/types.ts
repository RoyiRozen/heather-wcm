/**
 * Common type definitions for HF Care Companion
 */

export interface SendSMSOptions {
  to: string;
  body: string;
  from?: string;
  /** Twilio delivery callback URL (patient summaries record delivered/undelivered). Absent = none, as before. */
  statusCallback?: string;
}

export interface SendEmailOptions {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  from?: string;
  /** Optional Reply-To address. */
  replyTo?: string;
}

export interface SMSResult {
  sid: string;
  status: string;
  to: string;
  from: string;
  body: string;
  dateCreated: Date;
}

export interface TwilioMessage {
  sid: string;
  status: string;
  from: string;
  to: string;
  body: string;
  direction: 'inbound' | 'outbound';
}

export interface CallResult {
  sid: string;
  status: string;
  to: string;
  from: string;
  dateCreated: Date;
}

export interface EmailResult {
  id: string;
  from: string;
  to: string[];
  subject: string;
}

export type MessageDirection = 'inbound' | 'outbound';
export type MessageChannel = 'sms' | 'voice' | 'email';
export type EscalationLevel = 'moderate' | 'urgent' | 'emergency';
export type EscalationStatus = 'unreviewed' | 'reviewed' | 'resolved';
export type PatientLanguage = 'en' | 'es';

export type CampaignInterventionType = 'call' | 'sms' | 'email';
export type PatientCampaignStatus = 'active' | 'paused' | 'completed' | 'stopped';
export type InterventionStatus = 'pending' | 'completed' | 'skipped' | 'cancelled';

export interface CampaignStepTiming {
  delayFromStart: number; // days from campaign start
  timeOfDay?: string | null; // e.g., "09:00"
  timezoneAware?: boolean;
}

export interface CampaignStepContent {
  scriptId?: string;
  messageTemplate?: string;
  topic?: string;
}

export interface CampaignStepConditions {
  onlyIfNoResponseToPrevious?: boolean;
  skipIfPatientInitiatedContact?: boolean;
}

export interface CampaignStep {
  id: string;
  campaignId?: string;
  stepOrder: number;
  type: CampaignInterventionType;
  timing: CampaignStepTiming;
  content: CampaignStepContent;
  conditions?: CampaignStepConditions;
  createdAt?: string;
}

export interface Campaign {
  id: string;
  name: string;
  description?: string | null;
  isActive?: boolean;
  createdBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
  steps?: CampaignStep[];
}

export interface ScheduledIntervention {
  id: string;
  patientCampaignId: string;
  stepId?: string | null;
  type: CampaignInterventionType;
  scheduledAt: string;
  status: InterventionStatus;
  content: CampaignStepContent;
  conditions?: CampaignStepConditions;
  executedAt?: string | null;
  result?: Record<string, any> | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PatientCampaign {
  id: string;
  patientId: string;
  campaignId: string;
  startDate: string;
  status: PatientCampaignStatus;
  currentStepIndex: number;
  assignedBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
  scheduledInterventions?: ScheduledIntervention[];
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

export type PatientMemoryType =
  | 'stable_context'
  | 'baseline'
  | 'behavioral_pattern'
  | 'barrier'
  | 'preference'
  | 'goal'
  | 'correction'
  | 'resolution';

export type PatientMemoryEventStatus = 'active' | 'superseded' | 'resolved' | 'archived';
export type PatientMemoryImportance = 'low' | 'medium' | 'high' | 'critical';
export type PatientMemorySource =
  | 'voice_conversation'
  | 'sms_conversation'
  | 'admin_note'
  | 'admin_correction'
  | 'clinician_correction';

export interface PatientMemoryEvidenceRef {
  sourceType: 'transcript' | 'admin_note';
  transcriptId?: string;
  messageIndexes?: number[];
  adminNoteId?: string;
  quote: string;
  role?: 'user' | 'assistant';
  observedAt?: string | null;
}

export interface PatientMemoryEvent {
  id: string;
  patientId: string;
  source: PatientMemorySource;
  topic: PatientMemoryTopic;
  memoryType: PatientMemoryType;
  status: PatientMemoryEventStatus;
  summary: string;
  structuredValue?: Record<string, unknown> | null;
  importance: PatientMemoryImportance;
  observedAt: string;
  lastConfirmedAt?: string | null;
  expiresAt?: string | null;
  sourceConversationId?: string | null;
  sourceTranscriptId?: string | null;
  sourceAdminNoteId?: string | null;
  evidence: PatientMemoryEvidenceRef[];
  supersedesMemoryEventIds?: string[] | null;
  relatedMemoryEventIds?: string[] | null;
  createdBy: 'memory_extractor' | 'admin' | 'clinician';
  createdAt: string;
  updatedAt: string;
}

export interface PatientMemoryTopicState {
  id: string;
  patientId: string;
  topic: PatientMemoryTopic;
  currentSummary: string;
  keyFacts: Array<{ label: string; value: string; sourceMemoryEventIds: string[] }>;
  currentBaselines: string[];
  activeBarriers: string[];
  preferences: string[];
  relevantHistory: string[];
  sourceMemoryEventIds: string[];
  generatedByModel?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PatientConversationLoopStatus = 'open' | 'addressed' | 'closed' | 'expired';
export type PatientConversationLoopCadence =
  | 'next_conversation'
  | 'every_conversation'
  | 'next_relevant_topic'
  | 'specific_date'
  | 'until_resolved';
export type PatientConversationLoopPhase =
  | 'assessment'
  | 'behavioral'
  | 'coaching'
  | 'wrap_up'
  | 'any_relevant';
