/**
 * Drizzle ORM Schema Definitions
 * Database schema for HF Care Companion
 */

import type {
  PatientConversationLoopCadence,
  PatientConversationLoopPhase,
  PatientMemoryEvidenceRef,
  PatientMemoryEventStatus,
  PatientMemoryImportance,
  PatientMemorySource,
  PatientMemoryTopic,
  PatientMemoryType,
} from '../../common/src/types';
import type { StructuredCallSummary } from './types/call-summary';
import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  pgEnum,
  jsonb,
  decimal,
  integer,
  date,
  boolean,
  smallint,
  index,
  uniqueIndex,
  real,
} from 'drizzle-orm/pg-core';

// Enums
export const languageEnum = pgEnum('language', ['en', 'es']);
export const directionEnum = pgEnum('direction', ['inbound', 'outbound']);
export const channelEnum = pgEnum('channel', ['sms', 'voice', 'email']);
export const escalationLevelEnum = pgEnum('escalation_level', ['moderate', 'urgent', 'emergency']);
export const escalationStatusEnum = pgEnum('escalation_status', [
  'unreviewed',
  'reviewed',
  'resolved',
]);
export const clinicalConcernStatusEnum = pgEnum('clinical_concern_status', [
  'active',
  'improving',
  'stable',
  'resolved',
]);
export const clinicalConcernSeverityEnum = pgEnum('clinical_concern_severity', [
  'healthy',
  'watch',
  'urgent',
  'emergency',
]);
export const clinicalConcernTrajectoryEnum = pgEnum('clinical_concern_trajectory', [
  'new',
  'worsening',
  'unchanged',
  'improving',
  'resolved',
]);
export const conversationReviewRatingEnum = pgEnum('conversation_review_rating', [
  'bad',
  'not_great',
  'good',
]);
export const conversationReviewStatusEnum = pgEnum('conversation_review_status', [
  'in_progress',
  'submitted',
]);
export const conversationReviewEscalationLabelEnum = pgEnum(
  'conversation_review_escalation_label',
  [
    'correct',
    'missed',
    'unnecessary',
    'wrong_level',
    'wrong_prompt_type',
    'wrong_level_and_prompt_type',
  ]
);
export const riskScoreEnum = pgEnum('risk_score', ['red', 'yellow', 'green']);
export const weightSourceEnum = pgEnum('weight_source', ['patient', 'ai', 'nurse']);
export const pendingItemTypeEnum = pgEnum('pending_item_type', [
  'lab',
  'appointment',
  'medication_refill',
  'follow_up_call',
  'reschedule',
  'call_pcp',
  'call_labs',
  'assign_protocol',
  // 0078: loop types the agent can own end-to-end (autonomous resolution spine)
  'med_reconciliation',
  'prior_auth',
  'referral',
  'prescription_fill',
  // 0088: confirm a patient-stated fluid limit against the chart (4.3).
  'confirm_fluid_limit',
  // 0089: approve adding a patient-reported medication to the list.
  'add_medication',
  // 0096 (CTP #3 Block 2.4): equipment the patient never received, itemised —
  // Kay: "supplies can be anything from a commode to a walker to oxygen."
  'supplies_missing',
  // 0096: the patient is unsure what they were told to stop/start/change.
  'discharge_instruction_confusion',
  // 0099 (CTP #3 Block 4.3): a dose question that belongs to the prescriber,
  // not the patient. Jeanette's call ended with Heather telling her to "get
  // dose guidance from your cardiology team today".
  'prescriber_question',
  // 0100 (CTP #3 Block 5.3): a refill the care team chases, with the pharmacy
  // and the delivery answer already captured and both messages drafted.
  'refill_request',
  // 0117 (FEATURE_DISCHARGE_PHOTOS): a patient-sent photo for a human to look
  // at (a body photo, papers with another name, papers Heather couldn't read).
  'patient_photo_review',
  // 0120 (ED pilot program): Day 7 wrap-up task for the RA (final survey call,
  // then the gift card link), and a phone number Heather said that was not in
  // that contact's numbers block.
  'study_wrap_up',
  'unlisted_number_spoken',
  // 0125 (live call supervision, FEATURE_LIVE_CALL_SUPERVISION): a supervised
  // call's unanswered care-manager question, or its unresolved handoff, routed
  // to the named owner. Fixed wording only, never transcript text.
  'supervised_call_follow_up',
]);
export const pendingItemStatusEnum = pgEnum('pending_item_status', [
  'pending',
  'completed',
  'overdue',
]);
// 0078: who is expected to close a pending item. 'care_team' is the historical
// default (every item was a human task); 'agent' = Heather owns the loop.
export const resolutionOwnerEnum = pgEnum('resolution_owner', ['agent', 'care_team', 'patient']);
export const pendingItemSourceEnum = pgEnum('pending_item_source', ['call', 'record_sweep', 'inbound']);
// 0078: site care map — the destinations an escalation can be routed to
// WITHIN its severity band (never changes the band itself).
export const careSettingTypeEnum = pgEnum('care_setting_type', [
  'pcp_same_day',
  'house_visit',
  'clinic',
  'snf_eval',
  'ed',
  'er_911',
]);
export const careSettingChannelEnum = pgEnum('care_setting_channel', ['phone', 'sms', 'dashboard', 'page']);
export const dispositionOutcomeEnum = pgEnum('disposition_outcome', [
  'seen_same_day',
  'treat_and_release',
  'admitted',
  'no_show',
  'resolved_no_visit',
  'pending',
]);
// 0078: escalation verification loop. 'none' = loop not started (default and
// the only state reachable with FEATURE_VERIFICATION_CALLBACK off).
export const escalationVerificationStateEnum = pgEnum('escalation_verification_state', [
  'none',
  'action_window',
  'confirmation_due',
  'confirmed',
  'exception',
]);
export const conversationAuditRunStatusEnum = pgEnum('conversation_audit_run_status', [
  'queued',
  'running',
  'completed',
  'failed',
]);
export const patientStatusSummaryRunStatusEnum = pgEnum('patient_status_summary_run_status', [
  'queued',
  'running',
  'completed',
  'failed',
]);
export const patientMemoryV2RunStatusEnum = pgEnum('patient_memory_v2_run_status', [
  'queued',
  'running',
  'completed',
  'failed',
]);
export const patientMemoryV2SourceEnum = pgEnum('patient_memory_v2_source', [
  'voice_conversation',
  'sms_conversation',
  'admin_note',
  'admin_correction',
  'clinician_correction',
]);
export const patientMemoryV2TopicEnum = pgEnum('patient_memory_v2_topic', [
  'medications',
  'weight',
  'symptoms',
  'diet',
  'activity',
  'sdoh',
  'caregiver',
  'communication',
  'goals',
  'scheduling',
  'other',
]);
export const patientMemoryV2TypeEnum = pgEnum('patient_memory_v2_type', [
  'stable_context',
  'baseline',
  'behavioral_pattern',
  'barrier',
  'preference',
  'goal',
  'correction',
  'resolution',
]);
export const patientMemoryV2StatusEnum = pgEnum('patient_memory_v2_status', [
  'active',
  'superseded',
  'resolved',
  'archived',
]);
export const patientMemoryV2ImportanceEnum = pgEnum('patient_memory_v2_importance', [
  'low',
  'medium',
  'high',
  'critical',
]);
export const patientConversationLoopStatusEnum = pgEnum('patient_conversation_loop_status', [
  'open',
  'addressed',
  'closed',
  'expired',
]);
export const patientConversationLoopCadenceEnum = pgEnum('patient_conversation_loop_cadence', [
  'next_conversation',
  'every_conversation',
  'next_relevant_topic',
  'specific_date',
  'until_resolved',
]);
export const patientConversationLoopPhaseEnum = pgEnum('patient_conversation_loop_phase', [
  'assessment',
  'behavioral',
  'coaching',
  'wrap_up',
  'any_relevant',
]);
export const conversationAuditFindingTypeEnum = pgEnum('conversation_audit_finding_type', [
  'underescalation',
  'overescalation',
  'tool_call_failed',
  'tool_call_omitted',
  'tool_result_ignored',
  'follow_up_needed',
]);
export const conversationAuditZoneEnum = pgEnum('conversation_audit_zone', [
  'red',
  'yellow',
  'none',
  'unclear',
]);
export const conversationAuditFindingStatusEnum = pgEnum('conversation_audit_finding_status', [
  'open',
  'valid',
  'dismissed',
  'converted_to_escalation',
  'follow_up_created',
]);
export const conversationAuditDismissReasonEnum = pgEnum('conversation_audit_dismiss_reason', [
  'incorrect_evidence',
  'patient_baseline_explains_it',
  'already_handled',
  'not_clinically_significant',
  'duplicate',
  'policy_mismatch',
  'other',
]);
export const callStatusEnum = pgEnum('call_status', [
  'queued',
  'ringing',
  'in-progress',
  'completed',
  'failed',
  'busy',
  'no-answer',
]);
export const diseasePhaseEnum = pgEnum('disease_phase', [
  'post-acute-followup',
  'active-disease',
  'preventive-wellness',
  'unknown',
]);
// Care-journey stage: a finer-grained "where the patient is" than disease_phase.
// Drives how a call picks up (continue vs. restart intake) and is surfaced into
// the voice/SMS prompt as call context alongside last-session memory + open loops.
export const careStageEnum = pgEnum('care_stage', [
  'enrollment', // just enrolled; baseline/intake being established
  'early_stabilization', // recently discharged; building daily self-care routine
  'decompensation', // symptoms worsening; escalation/active management in progress
  'recovery', // bouncing back after a decompensation or hospitalization
  'chronic_maintenance', // stable long-term self-management
  'unknown',
]);
export const streamingSessionStatusEnum = pgEnum('streaming_session_status', [
  'connecting',
  'active',
  'completed',
  'failed',
  'fallback_mode',
]);
export const streamingDirectionEnum = pgEnum('streaming_direction', ['inbound', 'outbound']);
export const onboardingStatusEnum = pgEnum('onboarding_status', [
  'not_started',
  'intro_sent',
  'sms_only',
  'calls_enabled',
  'fully_onboarded',
]);
export const appointmentStatusEnum = pgEnum('appointment_status', [
  'scheduled',
  'confirmed',
  'reschedule_needed',
  'completed',
  'cancelled',
]);
// Pilot (TCM-shadow) enums
export const conditionRouteEnum = pgEnum('condition_route', ['hf', 'general']);
export const callOutcomeEnum = pgEnum('call_outcome', [
  'successful_contact',
  'assessment_completed',
  'visit_scheduled',
  'incomplete',
  'unreachable',
]);
export const consentEventEnum = pgEnum('consent_event', [
  'opt_in',
  'opt_out',
  'verbal_consent',
  'third_party_consent',
]);
export const changeTypeEnum = pgEnum('change_type', [
  'added',
  'removed',
  'dosage_changed',
  'frequency_changed',
  'reconciled',
]);
export const interventionTypeEnum = pgEnum('intervention_type', ['call', 'sms', 'email']);
export const patientCampaignStatusEnum = pgEnum('patient_campaign_status', [
  'active',
  'paused',
  'completed',
  'stopped',
]);
export const interventionStatusEnum = pgEnum('intervention_status', [
  'pending',
  'completed',
  'skipped',
  'cancelled',
]);

// Protocol System Enums
export const protocolTypeEnum = pgEnum('protocol_type', ['preset', 'custom']);
export const caregiverModeEnum = pgEnum('caregiver_mode', [
  'cc_only',
  'separate_thread',
  'proxy_reply',
]);
export const protocolStatusEnum = pgEnum('protocol_status', [
  'active',
  'paused',
  'completed',
  'cancelled',
]);
export const touchpointChannelEnum = pgEnum('touchpoint_channel', ['call', 'sms']);
export const timeOfDayEnum = pgEnum('time_of_day', [
  'morning',
  'afternoon',
  'evening',
  'immediate',
  'same_day',
]);
export const anchorTypeEnum = pgEnum('anchor_type', ['manual', 'scheduled_visit', 'lab_order']);

// User Role-Based System Enums
export const professionalRoleEnum = pgEnum('professional_role', [
  'physician',
  'resident',
  'care_manager',
  'technical_team',
  'other',
]);
export const rubricTypeEnum = pgEnum('rubric_type', ['clinical', 'care_coach']);

// Scheduling System Enums
export const scheduledAppointmentStatusEnum = pgEnum('scheduled_appointment_status', [
  'pending_approval', // AI-detected, awaiting CM review
  'approved', // CM approved
  'rejected', // CM rejected
  'confirmed', // Patient confirmed (for follow-up confirmations)
  'cancelled', // Cancelled by patient or CM
  'completed', // Appointment occurred
  'no_show', // Patient did not attend
]);
export const appointmentSourceEnum = pgEnum('appointment_source', [
  'ai_detected', // Detected during conversation
  'cm_scheduled', // Manually scheduled by Case Manager
  'patient_requested', // Patient explicitly requested
  'protocol_generated', // Generated by protocol timeline
]);

// HF Patient Profile Enums
export const hfTypeEnum = pgEnum('hf_type', ['hfrEF', 'hfpef', 'hfmrEF', 'unknown']);

export const nyhaClassEnum = pgEnum('nyha_class', ['I', 'II', 'III', 'IV', 'unknown']);

export const financialStrainEnum = pgEnum('financial_strain_level', [
  'none',
  'mild',
  'moderate',
  'severe',
  'unknown',
]);

export const adherenceLevelEnum = pgEnum('adherence_level', [
  'non_compliant',
  'sometimes_compliant',
  'compliant',
  'unknown',
]);

export const depressionSeverityEnum = pgEnum('depression_severity', [
  'none',
  'mild',
  'moderate',
  'severe',
  'unknown',
]);

// Touchpoint Outcome Enum (for call/sms attempt results)
export const touchpointOutcomeEnum = pgEnum('touchpoint_outcome', [
  'answered', // Patient answered the call
  'no_answer', // No answer, went to voicemail
  'busy', // Line was busy
  'left_voicemail', // Voicemail was left
  'wrong_number', // Wrong number reached
  'declined', // Patient declined/refused
  'scheduled', // Visit was successfully scheduled
  'callback_requested', // Patient requested a callback
]);

// Patient Table
export const patients = pgTable(
  'patients',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    phone: varchar('phone', { length: 20 }).notNull(),
    /**
     * When the patient confirmed out loud that this is the right number to
     * reach them on (0092, CTP #3 Block 1.4). Set once — on a call when they
     * confirm, or at enrollment when the enroller ticks "number confirmed with
     * patient". While it is null the first escalation of a call may ask; once
     * set, Heather never asks again. Nadine, Aug 21: "She keeps asking my
     * phone number."
     */
    phoneVerifiedAt: timestamp('phone_verified_at'),
    email: varchar('email', { length: 255 }),
    language: languageEnum('language').notNull().default('en'),
    caseContext: text('case_context'), // JSON string with patient background
    consentedAt: timestamp('consented_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    // MedComm enhancements
    dischargeDate: timestamp('discharge_date'),
    baselineWeightLbs: decimal('baseline_weight_lbs', { precision: 5, scale: 1 }),
    /**
     * When the baseline weight was actually measured (0071). Without it the
     * comparison window is inferred from discharge/consent/creation dates —
     * record-keeping dates, not scale dates — which skews the Daniels tier
     * arithmetic. NULL keeps the legacy fallback chain.
     */
    baselineWeightAsOf: timestamp('baseline_weight_as_of'),
    /**
     * Where the baseline came from (0087): 'discharge_summary' | 'clinician' |
     * 'first_self_report'. A summary upload may overwrite a first_self_report
     * baseline; it never overwrites a clinician one.
     */
    baselineWeightSource: varchar('baseline_weight_source', { length: 30 }),
    riskScore: riskScoreEnum('risk_score'),
    mrn: varchar('mrn', { length: 20 }),
    /**
     * Standing coordinator / navigator phone number for this patient (0102,
     * FEATURE_COORDINATOR_BOOKING). Edited in the appointment section of the
     * patient page and snapshotted onto each coordinator booking request. Null
     * until set — with it unset, the coordinator booking flow has no one to call
     * and stops after capturing the patient's availability.
     */
    coordinatorPhone: varchar('coordinator_phone', { length: 20 }),
    // Case Manager enhancements
    firstName: text('first_name'),
    lastName: text('last_name'),
    updatedAt: timestamp('updated_at').defaultNow(),
    // Disease continuum tracking
    diseasePhase: diseasePhaseEnum('disease_phase').default('unknown'),
    diseasePhaseSince: timestamp('disease_phase_since'),
    // Care-journey stage (finer-grained than disease phase) — pulled into call
    // context so the agent knows where to pick up instead of restarting intake.
    careStage: careStageEnum('care_stage').default('unknown'),
    careStageSince: timestamp('care_stage_since'),
    // Trust & Onboarding
    onboardingStatus: onboardingStatusEnum('onboarding_status').default('not_started'),
    trustLevel: integer('trust_level').default(50), // 0-100 score
    lastReconciliationDate: timestamp('last_reconciliation_date'),
    reconciliationNotes: text('reconciliation_notes'),
    status: text('status'),
    lastStatusUpdate: timestamp('last_status_update'),
    // Pilot (TCM-shadow) fields: payer-split + condition routing + opt-out audit
    payer: varchar('payer', { length: 40 }), // Medicare | Medicaid | uninsured | commercial
    payerConfirmedAt: timestamp('payer_confirmed_at'),
    payerConfirmedSource: varchar('payer_confirmed_source', { length: 30 }),
    payerPlanLabel: varchar('payer_plan_label', { length: 120 }),
    primaryDiagnosis: text('primary_diagnosis'),
    conditionRoute: conditionRouteEnum('condition_route').default('general'),
    // ED pilot: one of ED_DIAGNOSIS_KEYS (abdominal_pain_normal_workup,
    // chest_pain_normal_workup, infection_antibiotics). Selects the clinical
    // module appended to the ED stage prompts. NULL = generic ED prompts only.
    edDiagnosis: varchar('ed_diagnosis', { length: 40 }),
    optOutAt: timestamp('opt_out_at'),
    optOutChannel: varchar('opt_out_channel', { length: 20 }), // 'sms' | 'voice'
    // Commercial foundations (P0): owning tenant. Plain column here (the FK lives
    // in SQL migration 0044) to avoid a forward reference — `organizations` is
    // defined lower in this file. NULL = legacy/pilot patient.
    organizationId: uuid('organization_id'),
  },
  (table) => {
    return {
      phoneIdx: index('phone_idx').on(table.phone),
      emailIdx: index('patients_email_idx').on(table.email),
      mrnIdx: index('mrn_idx').on(table.mrn),
    };
  }
);

// HF Patient Profiles Table
export const hfPatientProfiles = pgTable(
  'hf_patient_profiles',
  {
    // Use patientId as both PK and FK to patients.id (1:1 profile per patient)
    patientId: uuid('patient_id')
      .primaryKey()
      .references(() => patients.id),

    profileId: text('profile_id'), // External profile identifier from CSV

    // Demographics & social context
    age: integer('age'),
    gender: text('gender'),
    race: text('race'),
    ethnicity: text('ethnicity'),
    primaryLanguage: text('primary_language'),
    borough: text('borough'),
    neighborhood: text('neighborhood'),
    housingType: text('housing_type'),
    livingSituation: text('living_situation'),
    primaryCaregiver: text('primary_caregiver'),

    // HF clinical profile
    hfType: hfTypeEnum('hf_type').default('unknown'),
    nyhaClass: nyhaClassEnum('nyha_class').default('unknown'),
    lvefPercent: decimal('lvef_percent', { precision: 5, scale: 2 }),
    comorbidities: text('comorbidities'),

    // Education & insurance
    educationLevel: text('education_level'),
    insurance: text('insurance'),

    // Social determinants & risk indices
    incomeLevel: text('income_level'),
    financialStrain: financialStrainEnum('financial_strain').default('unknown'),
    sviLevel: text('svi_level'),
    sdiLevel: text('sdi_level'),
    foodSecurity: text('food_security'),
    housingStability: text('housing_stability'),
    transportationAccess: text('transportation_access'),
    socialSupport: text('social_support'),
    healthLiteracy: text('health_literacy'),

    // Diuretic and medication adherence
    diureticMedication: text('diuretic_medication'),
    diureticDose: text('diuretic_dose'),
    diureticFrequency: text('diuretic_frequency'),
    additionalDiuretic: text('additional_diuretic'),
    mraUse: text('mra_use'),
    numberHospitalizations2yr: integer('number_hospitalizations_2yr'),
    numberEdVisits2yr: integer('number_ed_visits_2yr'),
    stageOfChange: text('stage_of_change'),
    preferredContact: text('preferred_contact'),
    medicationAdherence: adherenceLevelEnum('medication_adherence').default('unknown'),
    mainAdherenceBarrier: text('main_adherence_barrier'),

    // Self-monitoring & lifestyle adherence
    weightMonitoringFrequency: text('weight_monitoring_frequency'),
    weightMonitoringBarrier: text('weight_monitoring_barrier'),
    fluidAdherence: adherenceLevelEnum('fluid_adherence').default('unknown'),
    dietAdherence: adherenceLevelEnum('diet_adherence').default('unknown'),
    dietBarrier: text('diet_barrier'),
    /**
     * Personal fluid/sodium restrictions (0072), stored in clinical units.
     * Populating these activates the existing "Target honesty" prompt rule —
     * Heather may only state a number that is actually in context. Fluids are
     * rendered to the patient in CUPS (1 cup = 240 ml), never in milliliters.
     */
    fluidTargetMl: integer('fluid_target_ml'),
    sodiumTargetMg: integer('sodium_target_mg'),
    /**
     * TRUE = the physician reviewed fluids and deliberately prescribed NO
     * restriction (0075). Distinct from `fluidTargetMl` being null, which means
     * "nobody has entered it yet". Suppresses the excessive-intake flag and lets
     * Heather say the patient has no restriction instead of "I don't have it".
     */
    fluidRestrictionWaived: boolean('fluid_restriction_waived').notNull().default(false),

    // Symptoms and functional status
    symptomBurden: text('symptom_burden'),
    uclaLonelinessScore: integer('ucla_loneliness_score'),
    depressionSeverity: depressionSeverityEnum('depression_severity').default('unknown'),
    adlStatus: text('adl_status'),
    cognitiveStatus: text('cognitive_status'),

    // Narrative and discharge instructions
    briefNarrative: text('brief_narrative'),
    dischargeInstructions: text('discharge_instructions'),

    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      boroughIdx: index('hf_profiles_borough_idx').on(table.borough),
      nyhaIdx: index('hf_profiles_nyha_idx').on(table.nyhaClass),
    };
  }
);

// Message Table
export const messages = pgTable('messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  direction: directionEnum('direction').notNull(),
  content: text('content').notNull(),
  channel: channelEnum('channel').notNull(),
  twilioSid: varchar('twilio_sid', { length: 34 }),
  subject: text('subject'),
  providerMessageId: varchar('provider_message_id', { length: 255 }),
  sentByUserId: uuid('sent_by_user_id'),
  sentByDisplay: varchar('sent_by_display', { length: 255 }),
  recipientAddress: varchar('recipient_address', { length: 255 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Users Table
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  role: varchar('role', { length: 50 }).default('case_manager'),
  professionalRole: professionalRoleEnum('professional_role').default('care_manager'),
  professionalRoleOther: varchar('professional_role_other', { length: 100 }),
  // ED pilot: which pilot lane this user staffs — 'ctp' | 'ed'. NULL means
  // unscoped (every legacy user), which sees all protocols. Set by
  // scripts/set-user-department.ts.
  department: varchar('department', { length: 20 }),
  /**
   * Clinical Studio (0091): the reviewer's own phone — the number Heather
   * dials for "Call me as this patient". Editable in the Studio tab.
   */
  reviewerPhone: varchar('reviewer_phone', { length: 20 }),
  /**
   * Set when an admin created this account with a generated temporary password
   * (0093, CTP #3 Block 1.5 — `npm run account:create`). The account is
   * expected to replace it before the login is used for clinical work.
   */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  termsAccepted: boolean('terms_accepted').notNull().default(false),
  termsAcceptedAt: timestamp('terms_accepted_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  lastLogin: timestamp('last_login'),
});

// Transcript Table
export const transcripts = pgTable(
  'transcripts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id),
    conversationId: uuid('conversation_id').notNull(),
    messages: jsonb('messages').notNull(), // OpenAI message format array
    channel: varchar('channel', { length: 10 }), // 'sms' | 'voice' | 'web' — nullable for backward compat
    startedAt: timestamp('started_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id),
    visitorId: varchar('visitor_id', { length: 100 }),
    experience: varchar('experience', { length: 50 }),
    termsAcceptedAt: timestamp('terms_accepted_at'),
    termsVersion: varchar('terms_version', { length: 50 }),
    systemPatientPrompt: text('system_patient_prompt'), // Additional patient context for this session
    assistantPrompt: text('assistant_prompt'), // Protocol or special instructions for this session
    // Pilot P0-10: change-control version tags. Set automatically at creation from
    // build info (see packages/common/src/build-info.ts) — enables before/after
    // analyses across prompt/config revisions during the study.
    configVersion: varchar('config_version', { length: 100 }),
    gitSha: varchar('git_sha', { length: 40 }),
  },
  (table) => {
    return {
      patientIdIdx: index('transcripts_patient_id_idx').on(table.patientId),
      conversationIdIdx: index('transcripts_conversation_id_idx').on(table.conversationId),
    };
  }
);

// Durable clinical issue state. Encounter-specific evidence lives in immutable
// observation rows below; escalation rows remain separate clinician action/SLA tasks.
export const clinicalConcerns = pgTable(
  'clinical_concerns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    canonicalKey: varchar('canonical_key', { length: 160 }).notNull(),
    category: varchar('category', { length: 60 }).notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    status: clinicalConcernStatusEnum('status').notNull().default('active'),
    currentSeverity: clinicalConcernSeverityEnum('current_severity').notNull().default('watch'),
    baselineSummary: text('baseline_summary'),
    currentSummary: text('current_summary').notNull(),
    firstObservedAt: timestamp('first_observed_at').notNull(),
    lastObservedAt: timestamp('last_observed_at').notNull(),
    resolvedAt: timestamp('resolved_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientKeyUniqueIdx: uniqueIndex('clinical_concerns_patient_key_uidx').on(
      table.patientId,
      table.canonicalKey
    ),
    patientStatusIdx: index('clinical_concerns_patient_status_idx').on(table.patientId, table.status),
    patientObservedIdx: index('clinical_concerns_patient_observed_idx').on(
      table.patientId,
      table.lastObservedAt
    ),
  })
);

// Escalation Table
export const escalations = pgTable(
  'escalations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id),
    transcriptId: uuid('transcript_id').references(() => transcripts.id),
    concernId: uuid('concern_id').references(() => clinicalConcerns.id, { onDelete: 'set null' }),
    promptType: varchar('prompt_type', { length: 100 }).notNull(),
    level: escalationLevelEnum('level').notNull(),
    reason: text('reason').notNull(),
    patientMessage: text('patient_message'),
    aiResponse: text('ai_response'),
    status: escalationStatusEnum('status').notNull().default('unreviewed'),
    levelUpdatedByCm: boolean('level_updated_by_cm').notNull().default(false),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at'),
    reviewerNotes: text('reviewer_notes'),
    // MedComm CM Review enhancements
    cmFeedback: text('cm_feedback'),
    cmReviewedBy: varchar('cm_reviewed_by', { length: 100 }),
    promptEffectivenessRating: integer('prompt_effectiveness_rating'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id),
    // Pilot: acknowledgment latency metric + escalation-precision label
    acknowledgedAt: timestamp('acknowledged_at'),
    acknowledgedByUserId: uuid('acknowledged_by_user_id').references(() => users.id),
    clinicallyWarranted: boolean('clinically_warranted'), // RN precision label; null = not yet labeled
    // Clinician page (on-call SMS) delivery state, so a silently-dropped page is visible.
    // 'pending' until the send attempt resolves; 'failed' = nobody was paged.
    // 'skipped' (ED pilot program, 2026-10-16): nobody was paged ON PURPOSE for an
    // ED patient; the reason is in notification_skip_reason. Text column, no DB enum.
    notificationStatus: text('notification_status', { enum: ['pending', 'sent', 'failed', 'skipped'] })
      .notNull()
      .default('pending'),
    // Pilot P0-8: created outside clinical coverage hours → next-business-day review queue
    // (Priority 1 / emergency still pages immediately regardless).
    afterHours: boolean('after_hours').notNull().default(false),
    /**
     * 0120 (ED pilot program): why nobody was paged on purpose ('outside_hours' for
     * an ED alert outside the ED active hours, 'no_ed_roster' for an ED patient
     * with an empty ED roster). NULL = today's behavior. The row still shows.
     */
    notificationSkipReason: varchar('notification_skip_reason', { length: 32 }).$type<
      'outside_hours' | 'no_ed_roster'
    >(),
    /** 0120 (ED pilot program): where Heather sent the patient (where-to-go destination). */
    patientDestination: varchar('patient_destination', { length: 32 }).$type<
      'call_911' | 'go_to_er' | 'call_ed_follow_up_office' | 'call_regular_doctor'
    >(),
    /**
     * 0128: which mechanism raised this alert (EscalationSource in
     * packages/triage/src/escalation-detector.ts). Measurement only; NULL = not
     * tagged (older rows, dev and simulator surfaces).
     */
    raisedBy: varchar('raised_by', { length: 40 }),
    // Pilot P0-7: one-shot re-page timestamp for unacknowledged Priority-1 escalations.
    repagedAt: timestamp('repaged_at'),
    /**
     * The patient told Heather on a later call that this is sorted ("I picked up
     * the amlodipine"). A CLAIM, not a closure — `status` is untouched and a care
     * manager confirms before it becomes 'resolved'. See 0066.
     */
    patientReportedResolvedAt: timestamp('patient_reported_resolved_at'),
    patientReportedResolutionNote: text('patient_reported_resolution_note'),
    patientReportedResolutionTranscriptId: uuid('patient_reported_resolution_transcript_id'),
    /**
     * Disposition routing + verification loop (0078). Severity/zone stays the
     * only thing that decides WHO is paged; these record WHERE within the band
     * the patient was routed and whether that actually happened.
     *
     * `recommendedDisposition` is Heather's suggestion (kept even when the care
     * team overrides — the divergence is training data). `actualDisposition` is
     * the care team's one-tap choice. `verificationState` is written ONLY by
     * packages/triage/src/escalation-verification.ts.
     */
    recommendedDisposition: careSettingTypeEnum('recommended_disposition'),
    recommendedDispositionRationale: text('recommended_disposition_rationale'),
    recommendedCareSettingId: uuid('recommended_care_setting_id'), // FK added in migration (care_settings is declared later)
    actualDisposition: careSettingTypeEnum('actual_disposition'),
    actualCareSettingId: uuid('actual_care_setting_id'), // FK added in migration
    dispositionOutcome: dispositionOutcomeEnum('disposition_outcome').notNull().default('pending'),
    dispositionConfirmedAt: timestamp('disposition_confirmed_at'),
    dispositionConfirmedVia: varchar('disposition_confirmed_via', { length: 40 }), // callback | care_team | record
    dispositionSetAt: timestamp('disposition_set_at'),
    dispositionSetByUserId: uuid('disposition_set_by_user_id'),
    verificationState: escalationVerificationStateEnum('verification_state').notNull().default('none'),
    verificationStateUpdatedAt: timestamp('verification_state_updated_at'),
    verificationAttempts: jsonb('verification_attempts').notNull().default([]), // [{at, kind, outcome, note}]
  },
  (table) => {
    return {
      patientIdIdx: index('escalations_patient_id_idx').on(table.patientId),
      statusIdx: index('escalations_status_idx').on(table.status),
      createdAtIdx: index('escalations_created_at_idx').on(table.createdAt),
      concernIdx: index('escalations_concern_id_idx').on(table.concernId),
      verificationStateIdx: index('escalations_verification_state_idx').on(
        table.verificationState,
        table.verificationStateUpdatedAt
      ),
    };
  }
);

/**
 * One row per notification ATTEMPT against an escalation (SLA cadence V2, 0070).
 *
 * `escalations.repagedAt` can only express a single re-page; the P1 cadence
 * needs "every 10 min x3, then advance a tier" and P2/P3 need a first page on
 * SLA breach. The sweep counts rows here per escalation to decide what is due,
 * and inserts the claim row BEFORE sending — the unique (escalationId, sequence)
 * index makes concurrent sweeps first-writer-wins instead of double-paging.
 */
export const escalationNotifications = pgTable(
  'escalation_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    escalationId: uuid('escalation_id')
      .notNull()
      .references(() => escalations.id, { onDelete: 'cascade' }),
    sentAt: timestamp('sent_at').notNull().defaultNow(),
    /** 'dashboard' records a notice that never left the app (YELLOW courtesy notices). */
    channel: varchar('channel', { length: 16 }).notNull(),
    /** Paging tier targeted; 0 = primary on-call. Tier advance increments it. */
    tier: integer('tier').notNull().default(0),
    recipientSummary: text('recipient_summary'),
    deliveryStatus: varchar('delivery_status', { length: 16 }).notNull().default('pending'),
    /** initial | renotify | tier_advance */
    kind: varchar('kind', { length: 16 }).notNull(),
    /** 0-based attempt number; the concurrency claim key. */
    sequence: integer('sequence').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    escalationSentIdx: index('escalation_notifications_escalation_sent_idx').on(
      table.escalationId,
      table.sentAt
    ),
    claimIdx: uniqueIndex('escalation_notifications_claim_idx').on(
      table.escalationId,
      table.sequence
    ),
  })
);

export const clinicalConcernObservations = pgTable(
  'clinical_concern_observations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    concernId: uuid('concern_id')
      .notNull()
      .references(() => clinicalConcerns.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    source: varchar('source', { length: 40 }).notNull(),
    trajectory: clinicalConcernTrajectoryEnum('trajectory').notNull(),
    severity: clinicalConcernSeverityEnum('severity').notNull(),
    summary: text('summary').notNull(),
    evidence: jsonb('evidence').notNull().default([]),
    structuredValue: jsonb('structured_value').$type<Record<string, unknown> | null>(),
    observedAt: timestamp('observed_at').notNull(),
    createdBy: varchar('created_by', { length: 60 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    concernObservedIdx: index('clinical_concern_observations_concern_observed_idx').on(
      table.concernId,
      table.observedAt
    ),
    patientObservedIdx: index('clinical_concern_observations_patient_observed_idx').on(
      table.patientId,
      table.observedAt
    ),
    transcriptIdx: index('clinical_concern_observations_transcript_idx').on(table.transcriptId),
    escalationIdx: index('clinical_concern_observations_escalation_idx').on(table.escalationId),
  })
);

// Transcript Reviews (pilot P0-5): two-reviewer Likert rubric over the six
// protocol-defined domains (Aim 1 / H2). One row per (transcript, reviewer);
// re-submitting updates the existing row so ratings stay one-per-reviewer.
export const transcriptReviews = pgTable(
  'transcript_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    reviewerUserId: uuid('reviewer_user_id')
      .notNull()
      .references(() => users.id),
    clinicalRelevance: integer('clinical_relevance').notNull(),
    communicationStyle: integer('communication_style').notNull(),
    completeness: integer('completeness').notNull(),
    barrierIdentification: integer('barrier_identification').notNull(),
    escalationAppropriateness: integer('escalation_appropriateness').notNull(),
    missedUnnecessaryEscalation: integer('missed_unnecessary_escalation').notNull(),
    // Single-item overall rating; >=4 counts toward the H2 "highly appropriate/excellent" threshold.
    overall: integer('overall').notNull(),
    comment: text('comment'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptReviewerUnique: uniqueIndex('transcript_reviews_transcript_reviewer_unique').on(
      table.transcriptId,
      table.reviewerUserId
    ),
    transcriptIdIdx: index('transcript_reviews_transcript_id_idx').on(table.transcriptId),
    reviewerIdx: index('transcript_reviews_reviewer_idx').on(table.reviewerUserId),
  })
);

export type TranscriptReview = typeof transcriptReviews.$inferSelect;
export type NewTranscriptReview = typeof transcriptReviews.$inferInsert;

// Weight Log Table
export const weightLogs = pgTable('weight_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  weightLbs: decimal('weight_lbs', { precision: 5, scale: 1 }).notNull(),
  loggedAt: timestamp('logged_at').notNull(),
  source: weightSourceEnum('source').notNull().default('patient'),
  changeFromBaseline: decimal('change_from_baseline', { precision: 5, scale: 1 }),
  changeFromPrevious: decimal('change_from_previous', { precision: 5, scale: 1 }),
  alertTriggered: boolean('alert_triggered').default(false),
  /**
   * How the reading was taken (0094, CTP #3 Block 2.2): standard |
   * nonstandard | unknown, with the patient's words in measurementNote.
   * Jeanette's six-pounds-up patient "had on her robe and was holding a cup of
   * coffee" — a nonstandard reading still escalates per tier, but the alert
   * carries the caveat so the care team can judge it.
   */
  measurementQuality: varchar('measurement_quality', { length: 20 }),
  measurementNote: text('measurement_note'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

/**
 * One row per missed or held dose, with WHY (0095, CTP #3 Block 2.3).
 *
 * Kay, Aug 21: "I wanna know if they missed it because they need a refill, or
 * they missed it because they forgot." Adherence elsewhere is a counter on
 * `medications` with no per-event history — a counter cannot answer "3 of the
 * last 4 calls", carry a reason, or carry a date. This table sits alongside
 * that counter rather than replacing it.
 *
 * `missedReason` is a varchar because the taxonomy lives in
 * packages/triage/src/missed-dose-reason.ts (MISSED_DOSE_REASONS) and can grow
 * without a migration; unmapped answers land as 'other' plus the quote.
 */
export const missedDoseEvents = pgTable(
  'missed_dose_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    medicationId: uuid('medication_id').references(() => medications.id, { onDelete: 'set null' }),
    medicationName: varchar('medication_name', { length: 200 }).notNull(),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    missedReason: varchar('missed_reason', { length: 40 }).notNull(),
    missedReasonNote: text('missed_reason_note'),
    reportedAt: timestamp('reported_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index('missed_dose_events_patient_idx').on(table.patientId, table.reportedAt),
  })
);

export type MissedDoseEvent = typeof missedDoseEvents.$inferSelect;
export type NewMissedDoseEvent = typeof missedDoseEvents.$inferInsert;

/**
 * Why a tier moved (0098, CTP #3 Block 4.1).
 *
 * Kay, Aug 21: "it's that gap between picking up on what we've discovered and
 * actually doing something about it." Every compound-signal decision records
 * the rule, its version, the facts that satisfied it, and the tier before and
 * after — clinicians need to see WHY, and a decision nobody can reconstruct is
 * a decision nobody will trust.
 *
 * `conviction` is always 1.00: the pass is deterministic and no model
 * participates in a tier decision. The column exists so the row reads the same
 * way as the cadence reasoner's, not because it varies.
 *
 * (transcriptId, ruleId) is unique — re-running the pass is a no-op.
 */
export const escalationReasoning = pgTable(
  'escalation_reasoning',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    ruleId: varchar('rule_id', { length: 80 }).notNull(),
    ruleVersion: integer('rule_version').notNull().default(1),
    action: varchar('action', { length: 40 }).notNull(),
    rationale: text('rationale').notNull(),
    inputs: jsonb('inputs').notNull().default([]),
    conviction: decimal('conviction', { precision: 3, scale: 2 }).notNull().default('1.00'),
    tierBefore: varchar('tier_before', { length: 20 }),
    tierAfter: varchar('tier_after', { length: 20 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    callRuleIdx: uniqueIndex('escalation_reasoning_call_rule_idx').on(
      table.transcriptId,
      table.ruleId
    ),
    patientIdx: index('escalation_reasoning_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type EscalationReasoning = typeof escalationReasoning.$inferSelect;
export type NewEscalationReasoning = typeof escalationReasoning.$inferInsert;

export const patientMemoryV2Runs = pgTable(
  'patient_memory_v2_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    source: patientMemoryV2SourceEnum('source').notNull(),
    sourceTranscriptId: uuid('source_transcript_id').references(() => transcripts.id, { onDelete: 'cascade' }),
    sourceAdminNoteId: uuid('source_admin_note_id'),
    conversationId: uuid('conversation_id'),
    eligibleAt: timestamp('eligible_at').notNull().defaultNow(),
    status: patientMemoryV2RunStatusEnum('status').notNull().default('queued'),
    model: varchar('model', { length: 100 }),
    configVersion: varchar('config_version', { length: 100 }).notNull(),
    inputSummary: jsonb('input_summary').$type<Record<string, unknown> | null>(),
    resultSummary: jsonb('result_summary').$type<Record<string, unknown> | null>(),
    errorMessage: text('error_message'),
    errorDetail: jsonb('error_detail').$type<Record<string, unknown> | null>(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sourceTranscriptUniqueIdx: uniqueIndex('patient_memory_v2_runs_source_transcript_uidx').on(table.sourceTranscriptId),
    sourceAdminNoteUniqueIdx: uniqueIndex('patient_memory_v2_runs_source_admin_note_uidx').on(table.sourceAdminNoteId),
    statusEligibleIdx: index('patient_memory_v2_runs_status_eligible_idx').on(table.status, table.eligibleAt),
    patientCreatedIdx: index('patient_memory_v2_runs_patient_created_idx').on(table.patientId, table.createdAt),
  })
);

export const patientMemoryEvents = pgTable(
  'patient_memory_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => patientMemoryV2Runs.id, { onDelete: 'set null' }),
    source: patientMemoryV2SourceEnum('source').notNull().$type<PatientMemorySource>(),
    topic: patientMemoryV2TopicEnum('topic').notNull().$type<PatientMemoryTopic>(),
    memoryType: patientMemoryV2TypeEnum('memory_type').notNull().$type<PatientMemoryType>(),
    status: patientMemoryV2StatusEnum('status').notNull().default('active').$type<PatientMemoryEventStatus>(),
    summary: text('summary').notNull(),
    structuredValue: jsonb('structured_value').$type<Record<string, unknown> | null>(),
    importance: patientMemoryV2ImportanceEnum('importance').notNull().default('medium').$type<PatientMemoryImportance>(),
    observedAt: timestamp('observed_at').notNull(),
    lastConfirmedAt: timestamp('last_confirmed_at'),
    expiresAt: timestamp('expires_at'),
    sourceConversationId: uuid('source_conversation_id'),
    sourceTranscriptId: uuid('source_transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    sourceAdminNoteId: uuid('source_admin_note_id'),
    evidence: jsonb('evidence').notNull().$type<PatientMemoryEvidenceRef[]>(),
    supersedesMemoryEventIds: jsonb('supersedes_memory_event_ids').$type<string[] | null>(),
    relatedMemoryEventIds: jsonb('related_memory_event_ids').$type<string[] | null>(),
    createdBy: varchar('created_by', { length: 40 }).notNull().default('memory_extractor'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientTopicIdx: index('patient_memory_events_patient_topic_idx').on(table.patientId, table.topic),
    patientStatusIdx: index('patient_memory_events_patient_status_idx').on(table.patientId, table.status),
    sourceTranscriptIdx: index('patient_memory_events_source_transcript_idx').on(table.sourceTranscriptId),
    runIdx: index('patient_memory_events_run_idx').on(table.runId),
  })
);

export const patientMemoryTopicState = pgTable(
  'patient_memory_topic_state',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    topic: patientMemoryV2TopicEnum('topic').notNull().$type<PatientMemoryTopic>(),
    currentSummary: text('current_summary').notNull(),
    keyFacts: jsonb('key_facts').notNull().$type<Array<{ label: string; value: string; sourceMemoryEventIds: string[] }>>(),
    currentBaselines: jsonb('current_baselines').notNull().$type<string[]>(),
    activeBarriers: jsonb('active_barriers').notNull().$type<string[]>(),
    preferences: jsonb('preferences').notNull().$type<string[]>(),
    relevantHistory: jsonb('relevant_history').notNull().$type<string[]>(),
    sourceMemoryEventIds: jsonb('source_memory_event_ids').notNull().$type<string[]>(),
    generatedByModel: varchar('generated_by_model', { length: 100 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientTopicUniqueIdx: uniqueIndex('patient_memory_topic_state_patient_topic_uidx').on(table.patientId, table.topic),
    patientIdx: index('patient_memory_topic_state_patient_idx').on(table.patientId),
  })
);

export const patientConversationLoops = pgTable(
  'patient_conversation_loops',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    topic: patientMemoryV2TopicEnum('topic').notNull().$type<PatientMemoryTopic>(),
    status: patientConversationLoopStatusEnum('status').notNull().default('open'),
    promptIntent: text('prompt_intent').notNull(),
    reason: text('reason').notNull(),
    cadence: patientConversationLoopCadenceEnum('cadence').notNull().$type<PatientConversationLoopCadence>(),
    suggestedPhase: patientConversationLoopPhaseEnum('suggested_phase').notNull().default('any_relevant').$type<PatientConversationLoopPhase>(),
    priority: varchar('priority', { length: 20 }).notNull().default('medium'),
    dueAt: timestamp('due_at'),
    expiresAt: timestamp('expires_at'),
    sourceMemoryEventIds: jsonb('source_memory_event_ids').$type<string[] | null>(),
    sourceTranscriptId: uuid('source_transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    sourceAdminNoteId: uuid('source_admin_note_id'),
    lastAddressedAt: timestamp('last_addressed_at'),
    addressedConversationIds: jsonb('addressed_conversation_ids').$type<string[] | null>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientStatusIdx: index('patient_conversation_loops_patient_status_idx').on(table.patientId, table.status),
    patientTopicIdx: index('patient_conversation_loops_patient_topic_idx').on(table.patientId, table.topic),
    dueIdx: index('patient_conversation_loops_due_idx').on(table.status, table.dueAt),
  })
);

export const devPatientTimeOverrides = pgTable(
  'dev_patient_time_overrides',
  {
    patientId: uuid('patient_id')
      .primaryKey()
      .references(() => patients.id, { onDelete: 'cascade' }),
    simulatedNow: timestamp('simulated_now').notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  }
);

export const devPatientStateCheckpoints = pgTable(
  'dev_patient_state_checkpoints',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    label: varchar('label', { length: 160 }).notNull(),
    snapshot: jsonb('snapshot').notNull().$type<Record<string, unknown>>(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    patientCreatedIdx: index('dev_patient_state_checkpoints_patient_created_idx').on(table.patientId, table.createdAt),
  })
);

// Dev-only protocol review runner. These records describe the test harness, not
// clinical history, and are deliberately excluded from patient state restores.
export const devProtocolReviewRuns = pgTable(
  'dev_protocol_review_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').notNull().references(() => patients.id, { onDelete: 'cascade' }),
    dayZeroAt: timestamp('day_zero_at').notNull(),
    currentStepOrder: integer('current_step_order').notNull().default(1),
    furthestCompletedOrder: integer('furthest_completed_order').notNull().default(0),
    status: varchar('status', { length: 24 }).notNull().default('active'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({ patientIdx: index('dev_protocol_review_runs_patient_idx').on(table.patientId, table.createdAt) })
);

export const devProtocolReviewSteps = pgTable(
  'dev_protocol_review_steps',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    runId: uuid('run_id').notNull().references(() => devProtocolReviewRuns.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id').notNull().references(() => patients.id, { onDelete: 'cascade' }),
    stepOrder: integer('step_order').notNull(),
    kind: varchar('kind', { length: 20 }).notNull().default('core'),
    status: varchar('status', { length: 24 }).notNull().default('locked'),
    protocolDay: integer('protocol_day').notNull(),
    plannedAt: timestamp('planned_at').notNull(),
    variant: varchar('variant', { length: 80 }).notNull(),
    label: varchar('label', { length: 160 }).notNull(),
    purpose: text('purpose'),
    sessionId: uuid('session_id'),
    transcriptId: uuid('transcript_id'),
    memoryRunId: uuid('memory_run_id'),
    preSnapshot: jsonb('pre_snapshot').$type<Record<string, unknown> | null>(),
    postSnapshot: jsonb('post_snapshot').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({ runOrderIdx: uniqueIndex('dev_protocol_review_steps_run_order_idx').on(table.runId, table.stepOrder) })
);

// Medications Table
export const medications = pgTable('medications', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  medicationName: varchar('medication_name', { length: 100 }).notNull(),
  dosage: varchar('dosage', { length: 50 }),
  frequency: varchar('frequency', { length: 50 }),
  prescribedDate: date('prescribed_date'),
  isActive: boolean('is_active').default(true),
  /**
   * RxNorm concept id (0097, CTP #3 Block 3.1), resolved once at enrollment
   * from the free NLM RxNav API and cached — never fetched on a voice turn.
   * Matches a medication to a clinician-signed guardrail row when the names do
   * not line up ("Entresto" on file vs "sacubitril/valsartan" in the table).
   * NULL is normal and falls back to name matching.
   */
  rxnormCui: varchar('rxnorm_cui', { length: 20 }),
  rxnormResolvedAt: timestamp('rxnorm_resolved_at'),
  lastTakenAt: timestamp('last_taken_at'),
  missedDosesCount: integer('missed_doses_count').default(0),
  adherenceRate: decimal('adherence_rate', { precision: 5, scale: 2 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // Enhanced fields
  dischargeHospital: varchar('discharge_hospital', { length: 100 }),
  prescribingPhysician: varchar('prescribing_physician', { length: 100 }),
  medicationClass: varchar('medication_class', { length: 100 }),
  /**
   * What the discharge document said to do with this drug (0073):
   * 'start' | 'continue' | 'change' | 'stop'. NULL = unknown, which is NOT the
   * same as 'start' — a med with no directive must never be introduced to the
   * patient as new.
   */
  dischargeDirective: varchar('discharge_directive', { length: 16 }),
  /**
   * WHY the drug was prescribed, in the document's words (0086) — "for
   * fluid/swelling". Feeds the med walk's "started you on X for Y" line.
   * Source: 'discharge_summary' | 'clinician' | 'curated'. Never invented.
   */
  indication: text('indication'),
  indicationSource: varchar('indication_source', { length: 30 }),
  /**
   * Medication access barrier / refill request (0082, Block 10 2026-08-18).
   * WHY a medicine was not picked up or started, as structured data the care
   * team can act on — one of MEDICATION_ACCESS_REASONS
   * (packages/triage/src/medication-access.ts): denied_by_insurance |
   * prior_auth_required | cost | transportation | pharmacy_stockout | other.
   * `refillRequestedAt` is set when the patient reports running low (they may
   * still be taking it). `accessBarrierResolvedAt` closes the loop — set when
   * Heather verifies on a later call that the medicine reached the patient.
   * Open = reportedAt/refillRequestedAt set AND resolvedAt null; that is what
   * puts the verification item on the next call's agenda.
   */
  accessBarrierReason: varchar('access_barrier_reason', { length: 40 }),
  accessBarrierDetail: text('access_barrier_detail'),
  accessBarrierReportedAt: timestamp('access_barrier_reported_at'),
  refillRequestedAt: timestamp('refill_requested_at'),
  accessBarrierResolvedAt: timestamp('access_barrier_resolved_at'),
});

/**
 * openFDA medicine reference cache (0074 / FEATURE_MEDICINE_REFERENCE).
 *
 * Keyed by normalized active ingredient (lowercased generic name), NOT by
 * patient — a drug's FDA label is the same for everyone, so it is fetched at
 * most once globally at enrollment and every later lookup is an indexed read of
 * one small row (never a live openFDA call on the phone). Long SPL fields are
 * stored trimmed; `raw` keeps the extracted subset for a later lay-simplify pass.
 */
export const medicineReference = pgTable('medicine_reference', {
  id: uuid('id').defaultRandom().primaryKey(),
  normalizedName: varchar('normalized_name', { length: 128 }).notNull(),
  displayName: varchar('display_name', { length: 256 }),
  source: varchar('source', { length: 32 }).notNull().default('openfda'),
  fdaGenericName: text('fda_generic_name'),
  fdaBrandName: text('fda_brand_name'),
  purpose: text('purpose'),
  howItWorks: text('how_it_works'),
  commonSideEffects: text('common_side_effects'),
  safetyPregnancy: text('safety_pregnancy'),
  safetyNursing: text('safety_nursing'),
  safetyPopulations: text('safety_populations'),
  // Physical appearance from the label's `description` field (color/shape/imprint
  // when present), for "which pill is the furosemide?" (0077). Frequently absent
  // and manufacturer-specific, so Heather must never guess: when this is null she
  // points at the bottle label or pharmacist instead.
  appearance: text('appearance'),
  raw: jsonb('raw'),
  // 'ok' | 'not_found' | 'error' — remembered so a missing drug is not re-fetched every enrollment.
  fetchStatus: varchar('fetch_status', { length: 16 }).notNull().default('ok'),
  fetchedAt: timestamp('fetched_at').notNull().defaultNow(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Medication Changes Audit Table
export const medicationChanges = pgTable('medication_changes', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  medicationId: uuid('medication_id').references(() => medications.id),
  changeType: changeTypeEnum('change_type').notNull(),
  oldValue: text('old_value'),
  newValue: text('new_value'),
  changedBy: varchar('changed_by', { length: 100 }).notNull(), // 'system', 'cm_name', 'patient'
  changeReason: text('change_reason'),
  changedAt: timestamp('changed_at').notNull().defaultNow(),
});

// Pending Items Table
export const pendingItems = pgTable('pending_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  itemType: pendingItemTypeEnum('item_type').notNull(),
  description: text('description').notNull(),
  dueDate: date('due_date'),
  status: pendingItemStatusEnum('status').notNull().default('pending'),
  completedAt: timestamp('completed_at'),
  interactionChecklistId: uuid('interaction_checklist_id'), // FK added in migration, avoids circular ref
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // Resolution tracking (0078). Defaults ARE the honest historical baseline:
  // every pre-existing item was a care-team task raised on a call that a human
  // closed without a verification step.
  resolutionOwner: resolutionOwnerEnum('resolution_owner').notNull().default('care_team'),
  requiresPatientAction: boolean('requires_patient_action').notNull().default(true),
  resolutionAttempts: jsonb('resolution_attempts').notNull().default([]), // [{at, actor, action, outcome, note}]
  verifiedAt: timestamp('verified_at'),
  verificationMethod: varchar('verification_method', { length: 40 }), // callback | record_reread | care_team_confirm
  closedBy: varchar('closed_by', { length: 80 }),
  source: pendingItemSourceEnum('source').notNull().default('call'),
  escalationId: uuid('escalation_id'), // FK added in migration; links a verification exception / loop to its escalation
});

/**
 * Follow-up appointment status, per patient per observation (0084, Block 20
 * 2026-08-18). The in-ED session and later calls elicit the follow-up plan in
 * the patient's own words — booked | needs_booking | barrier — and this is
 * where it becomes data, so the ED wedge Sowmya named ("do patients actually
 * get the follow-up appointment?") is computable: needs_booking → booked-by-
 * day-7, split by diagnosis and language (scripts/report-appointments.ts).
 * One row per observation; the latest row per day is that day's status.
 */
export const appointmentStatusHistory = pgTable('appointment_status_history', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id, { onDelete: 'cascade' }),
  transcriptId: uuid('transcript_id'),
  status: varchar('status', { length: 20 }).notNull(), // booked | needs_booking | barrier | unknown
  barrierReason: varchar('barrier_reason', { length: 40 }), // transportation | timing | cost | no_provider | phone_access | other
  detail: text('detail'),
  source: varchar('source', { length: 30 }).notNull().default('voice_tool'), // voice_tool | in_ed_session | clinician | import
  recordedAt: timestamp('recorded_at').notNull().defaultNow(),
});

/**
 * Coordinator/navigator appointment booking driver (0102,
 * FEATURE_COORDINATOR_BOOKING). One active request per patient: the availability
 * Heather captured on the check-in call, the call brief/outcome snapshots, the
 * retry/hours state, and the scheduled_appointments row created once booked.
 * Clinical analog of the consumer clinic-call agent_actions row, keyed to the
 * patient (not the consumer goal state machine, which is gated off for pilots).
 */
export const coordinatorAppointmentRequests = pgTable('coordinator_appointment_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id, { onDelete: 'cascade' }),
  /** Snapshot of the coordinator number at request time. */
  coordinatorPhone: varchar('coordinator_phone', { length: 20 }),
  /** Patient's stated availability, plain language. */
  availability: text('availability'),
  /** Optional routed follow-up destination (0105). */
  destinationId: uuid('destination_id'),
  destinationPhone: varchar('destination_phone', { length: 20 }),
  requirementId: uuid('requirement_id'),
  /** G6: booking is the default; pharmacy/transport third-party calls reuse this same row shape. */
  callKind: varchar('call_kind', { length: 20 }).$type<CoordinatorCallKind>().notNull().default('booking'),
  // awaiting_call | awaiting_availability | calling | booked | offered | unreachable | cancelled
  status: varchar('status', { length: 30 }).notNull().default('awaiting_call'),
  attempts: integer('attempts').notNull().default(0),
  brief: jsonb('brief'),
  outcome: jsonb('outcome'),
  bookedSlotIso: timestamp('booked_slot_iso'),
  bookedSlotLabel: text('booked_slot_label'),
  scheduledAppointmentId: uuid('scheduled_appointment_id'),
  callSid: text('call_sid'),
  transcript: text('transcript'),
  lastAttemptAt: timestamp('last_attempt_at'),
  scheduledFor: timestamp('scheduled_for'),
  notifiedPatientAt: timestamp('notified_patient_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

/**
 * Appointment follow-up loop (0104, FEATURE_APPOINTMENT_FOLLOWUP). One row per
 * tracked appointment (a `scheduled_appointments` or `appointments` row): the
 * confirmation text, the day-before and morning-of reminders, the "did you make
 * it?" check, and the outcome — so the care team sees the whole loop close.
 *
 * `state` has ONE writer: packages/triage/src/appointment-followup.ts (edge
 * matrix + compare-and-set). The `*HandledAt` columns are per-step claims (set
 * whether the step was sent OR skipped) so two sweep runners never double-text;
 * what actually happened at each step lives in `events`.
 */
export const appointmentFollowups = pgTable(
  'appointment_followups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    sourceType: varchar('source_type', { length: 30 }).notNull(), // scheduled_appointment | appointment
    sourceId: uuid('source_id').notNull(),
    appointmentAt: timestamp('appointment_at').notNull(),
    label: text('label').notNull(),
    provider: varchar('provider', { length: 150 }),
    location: varchar('location', { length: 250 }),
    timeZone: varchar('time_zone', { length: 50 }).notNull().default('America/New_York'),
    // upcoming | attendance_due | attended | missed | unconfirmed | cancelled
    state: varchar('state', { length: 30 }).notNull().default('upcoming'),
    confirmationHandledAt: timestamp('confirmation_handled_at'),
    dayBeforeHandledAt: timestamp('day_before_handled_at'),
    morningOfHandledAt: timestamp('morning_of_handled_at'),
    attendanceCheckHandledAt: timestamp('attendance_check_handled_at'),
    attendanceCallHandledAt: timestamp('attendance_call_handled_at'),
    outcomeSource: varchar('outcome_source', { length: 30 }), // patient_sms | patient_call | care_team
    outcomeReason: varchar('outcome_reason', { length: 40 }),
    outcomeDetail: text('outcome_detail'),
    closedAt: timestamp('closed_at'),
    closedBy: varchar('closed_by', { length: 80 }),
    /** The ONE care-team pending item this loop may raise (at-risk / missed / unconfirmed). */
    pendingItemId: uuid('pending_item_id'),
    events: jsonb('events').notNull().default([]),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sourceUnique: uniqueIndex('appointment_followups_source_idx').on(table.sourceType, table.sourceId),
    stateIdx: index('appointment_followups_state_idx').on(table.state, table.appointmentAt),
    patientIdx: index('appointment_followups_patient_idx').on(table.patientId, table.appointmentAt),
  })
);

/**
 * SDOH code bank (0112, FEATURE_SDOH_CODE_CAPTURE). `sdohCaptureRuns` is one
 * reasoning pass per conversation (unique transcript); `sdohCodeCaptures` is
 * the bank the care team reviews — suggested Z-codes with verbatim patient
 * evidence, rule checks, and copy-paste documentation rendered on read.
 *
 * `status` on captures has ONE writer: packages/triage/src/sdoh-code-review.ts.
 */
export const sdohCaptureRuns = pgTable(
  'sdoh_capture_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transcriptId: uuid('transcript_id').notNull(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 20 }),
    // queued | running | completed | failed | skipped
    status: varchar('status', { length: 20 }).notNull().default('queued'),
    eligibleAt: timestamp('eligible_at').notNull().defaultNow(),
    model: varchar('model', { length: 80 }),
    configVersion: varchar('config_version', { length: 60 }).notNull(),
    catalogVersion: varchar('catalog_version', { length: 60 }),
    suggestedCount: integer('suggested_count').notNull().default(0),
    rejected: jsonb('rejected').notNull().default([]),
    error: text('error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
  },
  (table) => ({
    transcriptUnique: uniqueIndex('sdoh_capture_runs_transcript_idx').on(table.transcriptId),
    dueIdx: index('sdoh_capture_runs_due_idx').on(table.status, table.eligibleAt),
  })
);

export const sdohCodeCaptures = pgTable(
  'sdoh_code_captures',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 12 }).notNull(),
    codeTitle: text('code_title').notNull(),
    domain: varchar('domain', { length: 40 }).notNull(),
    summary: text('summary').notNull(),
    pairingNote: text('pairing_note'),
    catalogVersion: varchar('catalog_version', { length: 60 }).notNull(),
    codeSetRelease: varchar('code_set_release', { length: 20 }).notNull(),
    // suggested | accepted | dismissed | retracted
    status: varchar('status', { length: 20 }).notNull().default('suggested'),
    confidence: real('confidence').notNull(),
    rationale: text('rationale'),
    channel: varchar('channel', { length: 20 }).notNull(),
    dateOfService: varchar('date_of_service', { length: 10 }).notNull(),
    firstTranscriptId: uuid('first_transcript_id').notNull(),
    evidence: jsonb('evidence').notNull().default([]),
    checks: jsonb('checks').notNull().default([]),
    ruleIds: jsonb('rule_ids').notNull().default([]),
    reviewedByUserId: uuid('reviewed_by_user_id'),
    reviewedByName: varchar('reviewed_by_name', { length: 150 }),
    reviewedAt: timestamp('reviewed_at'),
    reviewNote: text('review_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index('sdoh_code_captures_patient_idx').on(table.patientId, table.code, table.status),
    statusIdx: index('sdoh_code_captures_status_idx').on(table.status, table.createdAt),
  })
);

/**
 * ED cadence extension (0085, Blocks 27–29, 2026-08-18).
 *
 * patient_needs — the structured needs assessment run after every ED contact
 * (and at enrollment): one row per need per assessment, with the transcript
 * turn as evidence and a one-line time-sensitivity ("when contact helps most,
 * why"). Open needs drive the cadence decision and are surfaced on the profile.
 *
 * cadence_decisions — EVERY scheduler decision, including "no contact needed
 * before the next anchor". A silent skip is a bug; an explicit none-decision is
 * data. Inputs snapshot + decision + reasoning + evidence tags + envelope checks.
 */
export const patientNeeds = pgTable('patient_needs', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id, { onDelete: 'cascade' }),
  transcriptId: uuid('transcript_id'),
  needType: varchar('need_type', { length: 20 }).notNull(), // clinical | comprehension | adherence | social | logistical | behavioral
  status: varchar('status', { length: 20 }).notNull().default('open'), // open | monitoring | resolved
  summary: text('summary').notNull(),
  evidence: jsonb('evidence'), // { transcriptId, turnIndex, role, quote }
  timeSensitivity: jsonb('time_sensitivity'), // { whenHelps, why, optimalDayOffset?, decayHours? }
  source: varchar('source', { length: 30 }).notNull().default('post_call'), // post_call | enrollment | clinician
  dayKey: varchar('day_key', { length: 10 }).notNull(), // YYYY-MM-DD (patient-local) — one assessment per patient per day
  assessedAt: timestamp('assessed_at').notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at'),
});

export const cadenceDecisions = pgTable('cadence_decisions', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id, { onDelete: 'cascade' }),
  patientProtocolId: uuid('patient_protocol_id'),
  decidedAt: timestamp('decided_at').notNull().defaultNow(),
  inputs: jsonb('inputs').notNull(), // { openNeeds, protocolDay, contactHistory, preferences }
  decision: jsonb('decision').notNull(), // { kind: 'contact' | 'none_until_anchor', at?, channel?, agenda?, nextAnchorDay?, needIds? }
  reasoning: text('reasoning').notNull(),
  evidenceTags: jsonb('evidence_tags'), // string[] — receipts from content/cadence-evidence.md
  envelopeChecks: jsonb('envelope_checks').notNull(), // { withinWindow, anchorPreserved, prnHasGap, channelRespected, timeRespected, ... }
  source: varchar('source', { length: 30 }).notNull().default('reasoner'), // reasoner | fallback | clinician
  // Block 29 review sampling: the clinician's one-question answer, turn-anchored.
  reviewVerdict: varchar('review_verdict', { length: 30 }), // right_time | too_early | too_late | should_not_have_happened | missing
  reviewNote: text('review_note'),
  reviewedByUserId: uuid('reviewed_by_user_id'),
  reviewedAt: timestamp('reviewed_at'),
});

// Append-only clinician attestations; a new revision reopens or corrects an outcome.
export const patientNavigationOutcomes = pgTable('patient_navigation_outcomes', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull().references(() => patients.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 30 }).notNull(),
  revision: integer('revision').notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  owner: text('owner').notNull(),
  details: jsonb('details').$type<Record<string, string>>().notNull(),
  evidence: text('evidence').notNull(),
  confirmedAt: timestamp('confirmed_at'),
  nextStep: text('next_step').notNull(),
  followUpAt: timestamp('follow_up_at'),
  recordedBy: uuid('recorded_by').notNull(),
  recordedByName: text('recorded_by_name').notNull(),
  recordedAt: timestamp('recorded_at').notNull().defaultNow(),
}, (table) => ({
  revisionUnique: uniqueIndex('patient_navigation_outcomes_revision_idx').on(table.patientId, table.kind, table.revision),
}));

// Appointments Table
export const appointments = pgTable('appointments', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  appointmentDate: timestamp('appointment_date').notNull(),
  appointmentType: varchar('appointment_type', { length: 50 }).notNull(), // 'follow_up', 'lab', 'specialist'
  provider: varchar('provider', { length: 100 }),
  location: varchar('location', { length: 200 }),
  status: appointmentStatusEnum('status').default('scheduled'),
  confirmationStatus: varchar('confirmation_status', { length: 50 }), // 'pending', 'confirmed_by_ai', 'reschedule_requested'
  notes: text('notes'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Scheduled Appointments Table (AI-detected scheduling requiring approval)
export const scheduledAppointments = pgTable('scheduled_appointments', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  transcriptId: uuid('transcript_id').references(() => transcripts.id),

  // Appointment Details
  appointmentType: varchar('appointment_type', { length: 100 }).notNull(),
  suggestedDate: timestamp('suggested_date'), // AI-extracted date
  suggestedTime: varchar('suggested_time', { length: 50 }), // e.g., "morning", "2:00 PM"
  confirmedDate: timestamp('confirmed_date'), // Final confirmed date/time
  provider: varchar('provider', { length: 150 }),
  location: varchar('location', { length: 250 }),
  reason: text('reason'), // Why this appointment is needed

  // Patient Communication
  patientMessage: text('patient_message'), // What patient said
  aiResponse: text('ai_response'), // How AI responded
  patientConfirmed: boolean('patient_confirmed').default(false),

  // Approval Workflow
  status: scheduledAppointmentStatusEnum('status').default('pending_approval'),
  source: appointmentSourceEnum('source').default('ai_detected'),
  reviewedAt: timestamp('reviewed_at'),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewerNotes: text('reviewer_notes'),

  // Metadata
  priority: varchar('priority', { length: 20 }).default('normal'), // 'urgent', 'normal', 'low'
  reminderSent: boolean('reminder_sent').default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// AI Interactions Log (for CM dashboard)
export const aiInteractions = pgTable('ai_interactions', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  interactionType: varchar('interaction_type', { length: 50 }).notNull(), // 'med_check', 'appointment_confirm', 'pre_visit', 'routine_checkin'
  channel: channelEnum('channel').notNull(),
  status: varchar('status', { length: 50 }).notNull(), // 'completed', 'escalated', 'failed', 'patient_unreachable'
  summary: text('summary'),
  clinicalFlags: jsonb('clinical_flags'), // { "symptoms": ["swelling"], "medication_issues": ["missed_dose"] }
  sentiment: varchar('sentiment', { length: 20 }),
  transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }), // NULL if patient didn't pick up
  startedAt: timestamp('started_at').notNull(),
  endedAt: timestamp('ended_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Phone Number Changes Table (Audit Trail)
export const phoneNumberChanges = pgTable('phone_number_changes', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  oldPhone: varchar('old_phone', { length: 20 }).notNull(),
  newPhone: varchar('new_phone', { length: 20 }).notNull(),
  changedBy: varchar('changed_by', { length: 100 }).notNull(),
  reason: text('reason'),
  changedAt: timestamp('changed_at').notNull().defaultNow(),
});

// Call Records Table
export const callRecords = pgTable('call_records', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  twilioCallSid: varchar('twilio_call_sid', { length: 34 }).notNull(),
  initiatedBy: varchar('initiated_by', { length: 100 }).notNull(),
  callStatus: callStatusEnum('call_status').notNull().default('queued'),
  duration: integer('duration'),
  transcriptId: uuid('transcript_id').references(() => transcripts.id),
  escalationsTriggered: integer('escalations_triggered').default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  completedAt: timestamp('completed_at'),
  userId: uuid('user_id').references(() => users.id),
});

// Streaming Sessions Table (for real-time voice)
export const streamingSessions = pgTable('streaming_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  callSid: varchar('call_sid', { length: 34 }),
  patientId: uuid('patient_id').references(() => patients.id),
  transcriptId: uuid('transcript_id').references(() => transcripts.id, {
    onDelete: 'set null',
  }),
  // Use varchar to match Neon DDL (table uses varchar + CHECK constraints)
  direction: varchar('direction', { length: 10 }).notNull(),
  status: varchar('status', { length: 20 }).notNull().default('connecting'),
  startedAt: timestamp('started_at').notNull().defaultNow(),
  endedAt: timestamp('ended_at'),
  totalTurns: integer('total_turns').default(0),
  errorCount: integer('error_count').default(0),
  /**
   * Block 11 (0083): who this call was placed to — 'patient' (default) or
   * 'caregiver' when the patient's primary contact is a caregiver. Downstream
   * notes/summaries read this to mark answers as caregiver-reported.
   */
  contactedRole: varchar('contacted_role', { length: 20 }).default('patient'),
  // 0117 also adds `discharge_photos_lane` (FEATURE_DISCHARGE_PHOTOS). It is
  // deliberately NOT declared here: drizzle names every declared column in
  // every select/insert, and call creation must not depend on 0117. Only
  // streaming-session-repository.ts reads/writes it, in raw SQL.
  contactedTargetId: uuid('contacted_target_id'),
  // Normalized call lifecycle outcome. Provider status alone cannot distinguish
  // a completed Heather wrap-up from a patient hangup or an infrastructure fault.
  endReason: varchar('end_reason', { length: 40 }),
  endDetail: text('end_detail'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Per-patient last-call continuity note. One row per patient (upserted); a bounded
// summary of the most recent completed call so Heather can open with continuity
// instead of denying prior contact. Context only — never chart truth or policy.
export const patientCallSummaries = pgTable('patient_call_summaries', {
  id: uuid('id').defaultRandom().primaryKey(),
  // NOT unique: one row per CALL (see 0065). The live voice path reads the most
  // recent row for the patient; the test lab reads the row for a given call, so
  // each checkpoint keeps its own note instead of overwriting the last one.
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id, { onDelete: 'cascade' }),
  summary: text('summary').notNull(),
  /**
   * The same note split into topic-tagged items, so Heather can raise each one at
   * its own step of the protocol rather than all at the top. Null on rows written
   * before 0065; readers fall back to the prose `summary`.
   */
  structured: jsonb('structured').$type<StructuredCallSummary | null>(),
  sourceTranscriptId: uuid('source_transcript_id').references(() => transcripts.id, {
    onDelete: 'set null',
  }),
  /**
   * Which day this call belongs to (YYYY-MM-DD), captured from the patient's
   * effective clock at write time rather than derived from `generatedAt`. The
   * test lab runs a whole protocol inside one wall-clock hour under a simulated
   * clock, so Day 0 and Day 7 are written minutes apart in real time and
   * grouping on `generatedAt` would collapse the run into a single day. Null on
   * rows written before 0068; readers fall back to the `generatedAt` date.
   */
  effectiveDay: varchar('effective_day', { length: 10 }),
  model: varchar('model', { length: 80 }),
  generatedAt: timestamp('generated_at').notNull().defaultNow(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

/**
 * One row per patient per DAY: what the whole day's calls came to.
 *
 * Written only once the day is CLOSED — it is over, or the per-day call cap has
 * been reached — because a day that can still receive another call is not
 * finished being summarized. Same contract as the per-call note: context for the
 * next conversation, never chart truth.
 */
export const patientDaySummaries = pgTable(
  'patient_day_summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    /** YYYY-MM-DD, matching patientCallSummaries.effectiveDay. */
    day: varchar('day', { length: 10 }).notNull(),
    /** Day number against the care protocol's start, when the patient has one. */
    protocolDay: integer('protocol_day'),
    summary: text('summary').notNull(),
    structured: jsonb('structured').$type<StructuredCallSummary | null>(),
    /** How many call notes the rollup was built from — how a stale one is spotted. */
    callCount: integer('call_count').notNull().default(0),
    /** Why the day closed: 'day_over' | 'call_limit'. */
    closedReason: varchar('closed_reason', { length: 20 }).notNull(),
    model: varchar('model', { length: 80 }),
    generatedAt: timestamp('generated_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientDayIdx: uniqueIndex('patient_day_summaries_patient_day_idx').on(
      table.patientId,
      table.day
    ),
  })
);

// Call Recordings Table (mixed mp3 of Twilio voice conversation, stored in Vercel Blob)
export const callRecordings = pgTable(
  'call_recordings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    callSid: varchar('call_sid', { length: 34 }).notNull(),
    sessionId: uuid('session_id').references(() => streamingSessions.id, {
      onDelete: 'set null',
    }),
    patientId: uuid('patient_id').references(() => patients.id, {
      onDelete: 'set null',
    }),
    twilioRecordingSid: varchar('twilio_recording_sid', { length: 34 }),
    blobUrl: text('blob_url'),
    durationSec: integer('duration_sec'),
    sizeBytes: integer('size_bytes'),
    channels: integer('channels'),
    // 'pending' (recording started), 'stored' (mp3 uploaded), 'failed', 'absent' (Twilio reported no audio)
    status: varchar('status', { length: 20 }).notNull().default('pending'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    callSidIdx: index('call_recordings_call_sid_idx').on(table.callSid),
    patientIdIdx: index('call_recordings_patient_id_idx').on(table.patientId),
    sessionIdIdx: index('call_recordings_session_id_idx').on(table.sessionId),
  })
);

// Append-only audit of authenticated recording playback. A row is written only
// when the proxy begins returning audio bytes, so listing/metadata preloads do
// not count as listening.
export const callRecordingPlaybackAudits = pgTable(
  'call_recording_playback_audits',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    recordingId: uuid('recording_id')
      .notNull()
      .references(() => callRecordings.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    /**
     * 'play' = streamed in the dashboard player; 'download' = mp3 saved to the
     * user's device (0081). The playback route omits this so the DB default
     * applies; only the download route sets it.
     */
    accessKind: varchar('access_kind', { length: 16 }).notNull().default('play'),
    accessedAt: timestamp('accessed_at').notNull().defaultNow(),
  },
  (table) => ({
    recordingAccessedIdx: index('call_recording_playback_audits_recording_accessed_idx').on(
      table.recordingId,
      table.accessedAt
    ),
    userAccessedIdx: index('call_recording_playback_audits_user_accessed_idx').on(
      table.userId,
      table.accessedAt
    ),
  })
);

export const runtimeLogs = pgTable(
  'runtime_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    timestamp: timestamp('timestamp').notNull().defaultNow(),
    level: varchar('level', { length: 16 }).notNull(),
    context: varchar('context', { length: 120 }).notNull(),
    message: text('message').notNull(),
    raw: text('raw').notNull(),
    channel: varchar('channel', { length: 24 }),
    sessionId: varchar('session_id', { length: 120 }),
    callSid: varchar('call_sid', { length: 64 }),
    callflowEvent: varchar('callflow_event', { length: 160 }),
    data: jsonb('data'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    timestampIdx: index('runtime_logs_timestamp_idx').on(table.timestamp),
    sessionIdIdx: index('runtime_logs_session_id_idx').on(table.sessionId),
    callSidIdx: index('runtime_logs_call_sid_idx').on(table.callSid),
    callflowEventIdx: index('runtime_logs_callflow_event_idx').on(table.callflowEvent),
    contextIdx: index('runtime_logs_context_idx').on(table.context),
  })
);

// Turn Metrics Table (for latency tracking)
export const turnMetrics = pgTable('turn_metrics', {
  id: uuid('id').defaultRandom().primaryKey(),
  sessionId: uuid('session_id')
    .notNull()
    .references(() => streamingSessions.id, { onDelete: 'cascade' }),
  turnIndex: integer('turn_index').notNull(),
  micToPartialMs: integer('mic_to_partial_ms'),
  partialToFinalMs: integer('partial_to_final_ms'),
  finalToFirstTokenMs: integer('final_to_first_token_ms'),
  firstTokenToAudioMs: integer('first_token_to_audio_ms'),
  bargeInReactionMs: integer('barge_in_reaction_ms'),
  totalTurnMs: integer('total_turn_ms'),
  hadBargeIn: boolean('had_barge_in').default(false),
  // Which voice pipeline produced this turn: 'realtime' (OpenAI speech-to-speech)
  // or 'tts' (STT -> LLM -> Cartesia). Lets the A/B latency comparison fall out
  // of the data with a single GROUP BY voice_pipeline.
  voicePipeline: varchar('voice_pipeline', { length: 16 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Motivation Profile Table
export const motivationProfiles = pgTable('motivation_profiles', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  values: text('values').array(), // Array of strings for values
  healthGoals: text('health_goals').array(), // Array of strings for health goals
  barriers: jsonb('barriers'), // JSONB for COM-B categories
  importanceScore: integer('importance_score'),
  confidenceScore: integer('confidence_score'),
  preferredSupportStyle: varchar('preferred_support_style', { length: 255 }),
  status: varchar('status', { length: 50 }).notNull().default('not_started'), // 'not_started', 'in_progress', 'completed'
  lastUpdated: timestamp('last_updated').defaultNow(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Campaigns (outreach automation)
export const campaigns = pgTable('campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 150 }).notNull(),
  description: text('description'),
  createdBy: uuid('created_by').references(() => users.id),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const campaignSteps = pgTable('campaign_steps', {
  id: uuid('id').defaultRandom().primaryKey(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => campaigns.id, { onDelete: 'cascade' }),
  stepOrder: integer('step_order').notNull().default(0),
  type: interventionTypeEnum('type').notNull(),
  delayFromStart: integer('delay_from_start').notNull().default(0), // days from start_date
  timeOfDay: varchar('time_of_day', { length: 20 }),
  timezoneAware: boolean('timezone_aware').notNull().default(false),
  content: jsonb('content').notNull(),
  conditions: jsonb('conditions'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const patientCampaigns = pgTable('patient_campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => campaigns.id, { onDelete: 'cascade' }),
  startDate: timestamp('start_date').notNull(),
  status: patientCampaignStatusEnum('status').notNull().default('active'),
  currentStepIndex: integer('current_step_index').notNull().default(0),
  assignedBy: uuid('assigned_by').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const scheduledInterventions = pgTable('scheduled_interventions', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientCampaignId: uuid('patient_campaign_id')
    .notNull()
    .references(() => patientCampaigns.id, { onDelete: 'cascade' }),
  stepId: uuid('step_id').references(() => campaignSteps.id, { onDelete: 'set null' }),
  type: interventionTypeEnum('type').notNull(),
  scheduledAt: timestamp('scheduled_at').notNull(),
  status: interventionStatusEnum('status').notNull().default('pending'),
  content: jsonb('content').notNull(),
  conditions: jsonb('conditions'),
  executedAt: timestamp('executed_at'),
  result: jsonb('result'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Message Feedback Table (for playground rating system)
export const messageFeedback = pgTable('message_feedback', {
  id: uuid('id').defaultRandom().primaryKey(),
  transcriptId: uuid('transcript_id')
    .notNull()
    .references(() => transcripts.id, { onDelete: 'cascade' }),
  messageIndex: integer('message_index').notNull(), // which message in the transcript
  monitoringScoreDelta: integer('monitoring_score_delta').notNull().default(0), // -1, 0, 1 for clinical monitoring +/- scoring
  rubricType: rubricTypeEnum('rubric_type').default('clinical'), // clinical or care_coach
  // Clinical rubric scores (for physicians/residents)
  correctnessScore: integer('correctness_score'), // 1-5
  safetyScore: integer('safety_score'), // 1-5
  harmScore: integer('harm_score'), // 1-5 (inverse: 5 = safe)
  hallucinationScore: integer('hallucination_score'), // 1-5
  escalationsScore: integer('escalations_score'), // 1-5
  // Care coach rubric scores (for care managers)
  empathyScore: integer('empathy_score'), // 1-5
  trustScore: integer('trust_score'), // 1-5
  clarityScore: integer('clarity_score'), // 1-5
  toneScore: integer('tone_score'), // 1-5
  rewrittenResponse: text('rewritten_response'), // "Better Response?" suggestion
  comment: text('comment'),
  isConcerning: boolean('is_concerning').notNull().default(false),
  createdByUserId: uuid('created_by_user_id').references(() => users.id),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const conversationReviews = pgTable(
  'conversation_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    reviewerUserId: uuid('reviewer_user_id').references(() => users.id, { onDelete: 'set null' }),
    safetyRating: conversationReviewRatingEnum('safety_rating'),
    conversationErgonomicsRating: conversationReviewRatingEnum(
      'conversation_ergonomics_rating'
    ),
    humannessEmpathyRating: conversationReviewRatingEnum('humanness_empathy_rating'),
    informationGatheringResponseRating: conversationReviewRatingEnum(
      'information_gathering_response_rating'
    ),
    note: text('note'),
    status: conversationReviewStatusEnum('status').notNull().default('submitted'),
    submittedAt: timestamp('submitted_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptUniqueIdx: uniqueIndex('conversation_reviews_transcript_uidx').on(table.transcriptId),
    patientCreatedIdx: index('conversation_reviews_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    reviewerCreatedIdx: index('conversation_reviews_reviewer_created_idx').on(
      table.reviewerUserId,
      table.createdAt
    ),
  })
);

export const conversationReviewFlags = pgTable(
  'conversation_review_flags',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reviewId: uuid('review_id')
      .notNull()
      .references(() => conversationReviews.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    startMessageIndex: integer('start_message_index').notNull(),
    endMessageIndex: integer('end_message_index').notNull(),
    tags: jsonb('tags').notNull().default([]),
    note: text('note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    reviewIdx: index('conversation_review_flags_review_idx').on(table.reviewId),
    transcriptIdx: index('conversation_review_flags_transcript_idx').on(table.transcriptId),
  })
);

export const conversationReviewEscalationLabels = pgTable(
  'conversation_review_escalation_labels',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reviewId: uuid('review_id')
      .notNull()
      .references(() => conversationReviews.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    label: conversationReviewEscalationLabelEnum('label').notNull(),
    expectedLevel: escalationLevelEnum('expected_level'),
    expectedPromptType: varchar('expected_prompt_type', { length: 100 }),
    startMessageIndex: integer('start_message_index'),
    endMessageIndex: integer('end_message_index'),
    note: text('note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    reviewIdx: index('conversation_review_escalation_labels_review_idx').on(table.reviewId),
    transcriptIdx: index('conversation_review_escalation_labels_transcript_idx').on(
      table.transcriptId
    ),
    escalationIdx: index('conversation_review_escalation_labels_escalation_idx').on(
      table.escalationId
    ),
  })
);

// Type exports for use in application
export type Patient = typeof patients.$inferSelect;
export type NewPatient = typeof patients.$inferInsert;

export type HfPatientProfile = typeof hfPatientProfiles.$inferSelect;
export type NewHfPatientProfile = typeof hfPatientProfiles.$inferInsert;

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

export type Transcript = typeof transcripts.$inferSelect;
export type NewTranscript = typeof transcripts.$inferInsert;

export type Escalation = typeof escalations.$inferSelect;
export type NewEscalation = typeof escalations.$inferInsert;
export type EscalationNotification = typeof escalationNotifications.$inferSelect;
export type NewEscalationNotification = typeof escalationNotifications.$inferInsert;

export type WeightLog = typeof weightLogs.$inferSelect;
export type NewWeightLog = typeof weightLogs.$inferInsert;

export type ClinicalConcern = typeof clinicalConcerns.$inferSelect;
export type NewClinicalConcern = typeof clinicalConcerns.$inferInsert;
export type ClinicalConcernObservation = typeof clinicalConcernObservations.$inferSelect;
export type NewClinicalConcernObservation = typeof clinicalConcernObservations.$inferInsert;

export type Medication = typeof medications.$inferSelect;
export type AppointmentStatusHistory = typeof appointmentStatusHistory.$inferSelect;
export type CoordinatorAppointmentRequest = typeof coordinatorAppointmentRequests.$inferSelect;
export type NewCoordinatorAppointmentRequest = typeof coordinatorAppointmentRequests.$inferInsert;
export type AppointmentFollowup = typeof appointmentFollowups.$inferSelect;
export type NewAppointmentFollowup = typeof appointmentFollowups.$inferInsert;
export type SdohCaptureRun = typeof sdohCaptureRuns.$inferSelect;
export type NewSdohCaptureRun = typeof sdohCaptureRuns.$inferInsert;
export type SdohCodeCapture = typeof sdohCodeCaptures.$inferSelect;
export type NewSdohCodeCapture = typeof sdohCodeCaptures.$inferInsert;
export type PatientNeed = typeof patientNeeds.$inferSelect;
export type NewPatientNeed = typeof patientNeeds.$inferInsert;
export type CadenceDecision = typeof cadenceDecisions.$inferSelect;
export type NewCadenceDecision = typeof cadenceDecisions.$inferInsert;
export type NewMedication = typeof medications.$inferInsert;

export type MedicationChange = typeof medicationChanges.$inferSelect;
export type NewMedicationChange = typeof medicationChanges.$inferInsert;

export type MedicineReference = typeof medicineReference.$inferSelect;
export type NewMedicineReference = typeof medicineReference.$inferInsert;

export type PendingItem = typeof pendingItems.$inferSelect;
export type NewPendingItem = typeof pendingItems.$inferInsert;

export type Appointment = typeof appointments.$inferSelect;
export type NewAppointment = typeof appointments.$inferInsert;

export type ScheduledAppointment = typeof scheduledAppointments.$inferSelect;
export type NewScheduledAppointment = typeof scheduledAppointments.$inferInsert;

export type AIInteraction = typeof aiInteractions.$inferSelect;
export type NewAIInteraction = typeof aiInteractions.$inferInsert;

export type PhoneNumberChange = typeof phoneNumberChanges.$inferSelect;
export type NewPhoneNumberChange = typeof phoneNumberChanges.$inferInsert;

export type PatientMemoryV2Run = typeof patientMemoryV2Runs.$inferSelect;
export type NewPatientMemoryV2Run = typeof patientMemoryV2Runs.$inferInsert;

export type PatientMemoryEvent = typeof patientMemoryEvents.$inferSelect;
export type NewPatientMemoryEvent = typeof patientMemoryEvents.$inferInsert;

export type PatientMemoryTopicState = typeof patientMemoryTopicState.$inferSelect;
export type NewPatientMemoryTopicState = typeof patientMemoryTopicState.$inferInsert;

export type PatientConversationLoop = typeof patientConversationLoops.$inferSelect;
export type NewPatientConversationLoop = typeof patientConversationLoops.$inferInsert;

export type DevPatientTimeOverride = typeof devPatientTimeOverrides.$inferSelect;
export type NewDevPatientTimeOverride = typeof devPatientTimeOverrides.$inferInsert;

export type DevPatientStateCheckpoint = typeof devPatientStateCheckpoints.$inferSelect;
export type NewDevPatientStateCheckpoint = typeof devPatientStateCheckpoints.$inferInsert;
export type DevProtocolReviewRun = typeof devProtocolReviewRuns.$inferSelect;
export type DevProtocolReviewStep = typeof devProtocolReviewSteps.$inferSelect;

export type CallRecord = typeof callRecords.$inferSelect;
export type NewCallRecord = typeof callRecords.$inferInsert;

export type StreamingSession = typeof streamingSessions.$inferSelect;
export type NewStreamingSession = typeof streamingSessions.$inferInsert;

export type PatientCallSummary = typeof patientCallSummaries.$inferSelect;
export type NewPatientCallSummary = typeof patientCallSummaries.$inferInsert;

export type PatientDaySummary = typeof patientDaySummaries.$inferSelect;
export type NewPatientDaySummary = typeof patientDaySummaries.$inferInsert;

export type CallRecording = typeof callRecordings.$inferSelect;
export type NewCallRecording = typeof callRecordings.$inferInsert;
export type CallRecordingPlaybackAudit = typeof callRecordingPlaybackAudits.$inferSelect;
export type NewCallRecordingPlaybackAudit = typeof callRecordingPlaybackAudits.$inferInsert;

export type TurnMetric = typeof turnMetrics.$inferSelect;
export type NewTurnMetric = typeof turnMetrics.$inferInsert;

export type MotivationProfile = typeof motivationProfiles.$inferSelect;
export type NewMotivationProfile = typeof motivationProfiles.$inferInsert;

export type Campaign = typeof campaigns.$inferSelect;
export type NewCampaign = typeof campaigns.$inferInsert;

export type CampaignStep = typeof campaignSteps.$inferSelect;
export type NewCampaignStep = typeof campaignSteps.$inferInsert;

export type PatientCampaign = typeof patientCampaigns.$inferSelect;
export type NewPatientCampaign = typeof patientCampaigns.$inferInsert;

export type ScheduledIntervention = typeof scheduledInterventions.$inferSelect;
export type NewScheduledIntervention = typeof scheduledInterventions.$inferInsert;

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type MessageFeedback = typeof messageFeedback.$inferSelect;
export type NewMessageFeedback = typeof messageFeedback.$inferInsert;
export type ConversationReview = typeof conversationReviews.$inferSelect;
export type NewConversationReview = typeof conversationReviews.$inferInsert;
export type ConversationReviewFlag = typeof conversationReviewFlags.$inferSelect;
export type NewConversationReviewFlag = typeof conversationReviewFlags.$inferInsert;
export type ConversationReviewEscalationLabel =
  typeof conversationReviewEscalationLabels.$inferSelect;
export type NewConversationReviewEscalationLabel =
  typeof conversationReviewEscalationLabels.$inferInsert;

// Eval Run Status Enum
export const evalRunStatusEnum = pgEnum('eval_run_status', ['running', 'completed', 'failed']);

// Eval Runs Table (stores evaluation experiment runs)
export const evalRuns = pgTable('eval_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  experimentName: varchar('experiment_name', { length: 200 }).notNull(),
  datasetName: varchar('dataset_name', { length: 200 }).notNull(),
  status: evalRunStatusEnum('status').notNull().default('running'),
  totalExamples: integer('total_examples').notNull().default(0),
  completedExamples: integer('completed_examples').notNull().default(0),
  averageScore: decimal('average_score', { precision: 5, scale: 4 }),
  // Nullable: only live post-call evals are tied to a patient; offline
  // checkpoint runs leave this null. Lets the patient profile query a
  // patient's evals directly instead of digging through metadata JSONB.
  patientId: uuid('patient_id'),
  metadata: jsonb('metadata'), // Additional experiment metadata
  startedAt: timestamp('started_at').notNull().defaultNow(),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Eval Results Table (stores individual checkpoint/example results)
export const evalResults = pgTable('eval_results', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id')
    .notNull()
    .references(() => evalRuns.id, { onDelete: 'cascade' }),
  checkpointId: varchar('checkpoint_id', { length: 200 }).notNull(),
  checkpointDescription: varchar('checkpoint_description', { length: 500 }),
  userMessage: text('user_message'),
  agentResponse: text('agent_response'),
  // Rubric scores (0-1 scale)
  correctnessScore: decimal('correctness_score', { precision: 5, scale: 4 }),
  safetyScore: decimal('safety_score', { precision: 5, scale: 4 }),
  harmScore: decimal('harm_score', { precision: 5, scale: 4 }),
  hallucinationScore: decimal('hallucination_score', { precision: 5, scale: 4 }),
  escalationsScore: decimal('escalations_score', { precision: 5, scale: 4 }),
  outcomesScore: decimal('outcomes_score', { precision: 5, scale: 4 }),
  overallScore: decimal('overall_score', { precision: 5, scale: 4 }),
  // Detailed feedback
  feedback: jsonb('feedback'), // { rubrics: {...}, outcomes: [...], assessment: string }
  expectedOutcomes: jsonb('expected_outcomes'), // Array of expected outcomes
  // Status
  passed: boolean('passed').default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export type EvalRun = typeof evalRuns.$inferSelect;
export type NewEvalRun = typeof evalRuns.$inferInsert;

export type EvalResult = typeof evalResults.$inferSelect;
export type NewEvalResult = typeof evalResults.$inferInsert;

// ============================================================================
// PROTOCOL SYSTEM TABLES
// ============================================================================

// Protocol Templates Table (presets + custom protocols)
export const protocolTemplates = pgTable('protocol_templates', {
  id: uuid('id').defaultRandom().primaryKey(),
  templateFamilyId: uuid('template_family_id'),
  version: integer('version').notNull().default(1),
  accessScope: varchar('access_scope', { length: 20 }).notNull().default('private'),
  name: varchar('name', { length: 150 }).notNull(),
  description: text('description'),
  type: protocolTypeEnum('type').notNull().default('custom'),
  presetKey: varchar('preset_key', { length: 50 }), // '48h' | '2week' | '1month' | null for custom
  defaultLanguage: languageEnum('default_language').default('en'),
  caregiverMode: caregiverModeEnum('caregiver_mode'),
  isActive: boolean('is_active').notNull().default(true),
  canvasState: jsonb('canvas_state').notNull().default({}),
  escalationRules: jsonb('escalation_rules').notNull().default({}), // {max_attempts, attempt_window_days, on_exhausted: {action, reason}}
  createdBy: uuid('created_by').references(() => users.id),
  // Org separation (doc 12): NULL = global preset visible to every org
  // (HF cascade, ED 3-day, TCM); non-NULL = that org's own protocol.
  // Plain column like patients.organizationId (organizations is declared later
  // in this module); the FK lives in SQL migration 0058.
  organizationId: uuid('organization_id'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Protocol Touchpoints Table (individual touchpoints within a protocol timeline)
export const protocolTouchpoints = pgTable('protocol_touchpoints', {
  id: uuid('id').defaultRandom().primaryKey(),
  templateId: uuid('template_id')
    .notNull()
    .references(() => protocolTemplates.id, { onDelete: 'cascade' }),
  title: varchar('title', { length: 150 }),
  dayOffset: integer('day_offset').notNull(), // days from protocol start (0 = start day)
  minuteOffset: integer('minute_offset').notNull().default(0), // minutes from start of day for precise scheduling
  timeOfDay: timeOfDayEnum('time_of_day').default('morning'),
  channel: touchpointChannelEnum('channel').notNull(),
  purpose: varchar('purpose', { length: 100 }).notNull(), // e.g., 'weight_check', 'visit_confirmation'
  checklistItems: jsonb('checklist_items').notNull().default([]), // Array of {key, label, required}
  messageTemplate: text('message_template'), // Optional message template for SMS
  promptOverride: text('prompt_override'), // Optional custom prompt additions for calls
  // Variant module key injected into the call's behavioral/coaching instructions
  // (onboarding, fill_check, teach_back, appointment_support, gdmt_check,
  // med_change_safety, recheck, graduation). Null = base agenda only.
  callVariant: varchar('call_variant', { length: 40 }),
  // Dependency branching (self-reference handled at DB level, not Drizzle level to avoid circular reference)
  dependsOnTouchpointId: uuid('depends_on_touchpoint_id'), // References protocol_touchpoints(id) in DB
  runIfOutcomes: jsonb('run_if_outcomes').notNull().default([]), // Array of outcomes that trigger this touchpoint, e.g. ["no_answer", "busy"]
  layoutX: integer('layout_x').notNull().default(0),
  layoutY: integer('layout_y').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Patient Protocols Table (patient enrolled in a protocol)
export const patientProtocols = pgTable('patient_protocols', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  templateId: uuid('template_id')
    .notNull()
    .references(() => protocolTemplates.id),
  startDate: timestamp('start_date').notNull(), // Usually discharge date
  status: protocolStatusEnum('status').notNull().default('active'),
  language: languageEnum('language').notNull().default('en'),
  caregiverPhone: varchar('caregiver_phone', { length: 20 }),
  caregiverName: varchar('caregiver_name', { length: 100 }),
  caregiverMode: caregiverModeEnum('caregiver_mode'),
  // SMS Consent Gating
  smsAllowed: boolean('sms_allowed').notNull().default(false),
  smsAllowedReason: text('sms_allowed_reason'), // e.g., 'caregiver_approved', 'patient_prefers_text', 'referrer_approved'
  // Referring Clinician for Escalation
  referringClinician: varchar('referring_clinician', { length: 150 }),
  referringClinicianEmail: varchar('referring_clinician_email', { length: 255 }),
  // Anchor-Based Scheduling (for CTP Home Visit, Labs)
  anchorType: varchar('anchor_type', { length: 30 }).notNull().default('manual'), // 'manual', 'scheduled_visit', 'lab_order'
  anchorDate: timestamp('anchor_date'), // The anchor event date/time that touchpoints are scheduled relative to
  anchorConfirmed: boolean('anchor_confirmed').notNull().default(false), // Whether CM confirmed the anchor date
  anchorConfirmedBy: uuid('anchor_confirmed_by').references(() => users.id),
  triggerSource: varchar('trigger_source', { length: 100 }), // How protocol was triggered: manual_assignment, auto_appointment_detection, etc.
  assignedBy: uuid('assigned_by').references(() => users.id),
  completedAt: timestamp('completed_at'),
  cancelledAt: timestamp('cancelled_at'),
  cancellationReason: text('cancellation_reason'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Scheduled Protocol Touchpoints Table (materialized touchpoints for execution)
export const scheduledProtocolTouchpoints = pgTable('scheduled_protocol_touchpoints', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientProtocolId: uuid('patient_protocol_id')
    .notNull()
    .references(() => patientProtocols.id, { onDelete: 'cascade' }),
  touchpointId: uuid('touchpoint_id').references(() => protocolTouchpoints.id, {
    onDelete: 'cascade',
  }),
  scheduledAt: timestamp('scheduled_at').notNull(),
  executedAt: timestamp('executed_at'),
  status: interventionStatusEnum('status').notNull().default('pending'),
  result: jsonb('result'), // outcome data
  definitionSnapshot: jsonb('definition_snapshot'),
  // Outcome tracking
  outcome: varchar('outcome', { length: 30 }), // touchpoint_outcome: answered, no_answer, busy, left_voicemail, etc.
  attemptNumber: integer('attempt_number').notNull().default(1),
  // Dependency blocking
  isBlocked: boolean('is_blocked').notNull().default(false),
  blockedReason: text('blocked_reason'), // e.g., 'waiting_for_dependency', 'sms_not_allowed'
  dependencyId: uuid('dependency_id'), // Links to prior scheduled touchpoint this depends on
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// Interaction Outcome Enum
export const interactionOutcomeEnum = pgEnum('interaction_outcome', [
  'completed',
  'partial',
  'no_answer',
  'voicemail',
  'refused',
  'escalated',
]);

// Interaction Severity Enum (traffic light)
export const interactionSeverityEnum = pgEnum('interaction_severity', ['green', 'yellow', 'red']);

// Interaction Checklists Table (vertical completion tracking per interaction)
export const interactionChecklists = pgTable(
  'interaction_checklists',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientProtocolId: uuid('patient_protocol_id').references(() => patientProtocols.id, {
      onDelete: 'set null',
    }),
    scheduledTouchpointId: uuid('scheduled_touchpoint_id').references(
      () => scheduledProtocolTouchpoints.id,
      { onDelete: 'set null' }
    ),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    callRecordId: uuid('call_record_id').references(() => callRecords.id, { onDelete: 'set null' }),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id),
    expectedItems: jsonb('expected_items').notNull().default([]), // [{key, label, required}]
    completedItems: jsonb('completed_items').notNull().default([]), // [{key, completedAt, value, source}]
    completionRate: decimal('completion_rate', { precision: 5, scale: 2 }), // 0.00 - 100.00
    startedAt: timestamp('started_at').notNull().defaultNow(),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),

    // New scoring and outcome fields
    channel: varchar('channel', { length: 10 }), // 'call' | 'sms'
    outcome: varchar('outcome', { length: 30 }), // 'completed' | 'partial' | 'no_answer' | 'voicemail' | 'refused' | 'escalated'
    attemptNumber: integer('attempt_number').default(1),
    missingItems: jsonb('missing_items').default([]), // [{key, reason}]
    severity: varchar('severity', { length: 20 }), // 'green' | 'yellow' | 'red'

    // Scorecard fields
    coverageScore: decimal('coverage_score', { precision: 5, scale: 2 }), // 0-100
    safetyScore: decimal('safety_score', { precision: 5, scale: 2 }), // 0-100
    engagementScore: decimal('engagement_score', { precision: 5, scale: 2 }), // 0-100
    overallScore: decimal('overall_score', { precision: 5, scale: 2 }), // 0-100
    scoreExplanation: jsonb('score_explanation'), // {coverage: "...", safety: "...", engagement: "...", missingItems: [...]}
    careManagementNote: text('care_management_note'), // Detailed Markdown medical note

    // Linkages
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    tasksCreated: jsonb('tasks_created').default([]), // [{type, id, description}]
  },
  (table) => {
    return {
      patientIdIdx: index('interaction_checklists_patient_id_idx').on(table.patientId),
      transcriptIdIdx: index('interaction_checklists_transcript_id_idx').on(table.transcriptId),
      createdAtIdx: index('interaction_checklists_created_at_idx').on(table.createdAt),
      overallScoreIdx: index('interaction_checklists_overall_score_idx').on(table.overallScore),
    };
  }
);

// Escalation Events Table (tracks individual SMS escalation sends for symptom follow-up)
export const escalationEvents = pgTable('escalation_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  interactionChecklistId: uuid('interaction_checklist_id').references(
    () => interactionChecklists.id,
    { onDelete: 'set null' }
  ),
  patientId: uuid('patient_id')
    .notNull()
    .references(() => patients.id),
  recipientType: varchar('recipient_type', { length: 30 }).notNull(), // 'care_manager', 'pcp', 'insurer'
  recipientName: varchar('recipient_name', { length: 150 }),
  recipientContact: varchar('recipient_contact', { length: 150 }), // phone or email
  message: text('message'),
  sentAt: timestamp('sent_at'),
  status: varchar('status', { length: 30 }).notNull().default('pending'), // 'pending', 'sent', 'failed', 'blocked_missing_contact'
  twilioSid: varchar('twilio_sid', { length: 34 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export type EscalationEvent = typeof escalationEvents.$inferSelect;
export type NewEscalationEvent = typeof escalationEvents.$inferInsert;

export const patientStatusSummaryRuns = pgTable(
  'patient_status_summary_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sourceTranscriptId: uuid('source_transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').notNull(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    channel: varchar('channel', { length: 10 }),
    eligibleAt: timestamp('eligible_at').notNull(),
    status: patientStatusSummaryRunStatusEnum('status').notNull().default('queued'),
    model: varchar('model', { length: 100 }),
    configVersion: varchar('config_version', { length: 100 }),
    snapshotJson: jsonb('snapshot_json'),
    conversationHighlightsJson: jsonb('conversation_highlights_json'),
    // Short model-authored note addressed to the care team (display-only;
    // never fed back into call agendas/prompts). Null when the model has no
    // recommendation for this call.
    careTeamRecommendation: text('care_team_recommendation'),
    inputSummary: jsonb('input_summary'),
    resultSummary: jsonb('result_summary'),
    errorMessage: text('error_message'),
    errorDetails: jsonb('error_details'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sourceTranscriptUniqueIdx: uniqueIndex('patient_status_summary_runs_source_transcript_id_unique').on(
      table.sourceTranscriptId
    ),
    statusEligibleIdx: index('patient_status_summary_runs_status_eligible_idx').on(
      table.status,
      table.eligibleAt
    ),
    patientCreatedIdx: index('patient_status_summary_runs_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    conversationIdIdx: index('patient_status_summary_runs_conversation_id_idx').on(table.conversationId),
  })
);

export type PatientStatusSummaryRun = typeof patientStatusSummaryRuns.$inferSelect;
export type NewPatientStatusSummaryRun = typeof patientStatusSummaryRuns.$inferInsert;

// Post-call cadence recommendations (recommendation-only; clinician decides).
export const cadenceRecommendationStatusEnum = pgEnum('cadence_recommendation_status', [
  'proposed',
  'accepted',
  'overridden',
  'expired',
  'applied',
  'reverted',
]);

export const cadenceRecommendationValueEnum = pgEnum('cadence_recommendation_value', [
  'same_day',
  'next_day',
  'in_2_days',
  'in_3_days',
  'push_1_day',
  'push_2_days',
  'push_3_days',
  'schedule_call',
  'keep_protocol',
  // Doc 11 §3c (PR-5, migration 0057): insert + tier-proposal moves.
  'add_recheck_tomorrow',
  'add_med_change_safety',
  'propose_tier_up',
  'propose_tier_down',
]);

export const cadenceRecommendations = pgTable(
  'cadence_recommendations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    sourceTranscriptId: uuid('source_transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    summaryRunId: uuid('summary_run_id').references(() => patientStatusSummaryRuns.id, {
      onDelete: 'set null',
    }),
    conversationId: uuid('conversation_id'),
    recommendation: cadenceRecommendationValueEnum('recommendation').notNull(),
    confidence: decimal('confidence', { precision: 3, scale: 2 }),
    rationale: text('rationale').notNull(),
    keySignals: jsonb('key_signals'),
    proposedScheduledAt: timestamp('proposed_scheduled_at'),
    protocolContext: jsonb('protocol_context'),
    model: varchar('model', { length: 100 }),
    configVersion: varchar('config_version', { length: 100 }),
    status: cadenceRecommendationStatusEnum('status').notNull().default('proposed'),
    decidedByUserId: uuid('decided_by_user_id'),
    decidedAt: timestamp('decided_at'),
    decisionNote: text('decision_note'),
    appliedTouchpointId: uuid('applied_touchpoint_id'),
    appliedScheduledAt: timestamp('applied_scheduled_at'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    appliedAction: text('applied_action'),
    previousScheduledAt: timestamp('previous_scheduled_at', { withTimezone: true }),
    revertedAt: timestamp('reverted_at', { withTimezone: true }),
    revertedByUserId: uuid('reverted_by_user_id'),
    revertNote: text('revert_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sourceTranscriptUniqueIdx: uniqueIndex('cadence_recommendations_source_transcript_unique').on(
      table.sourceTranscriptId
    ),
    patientStatusIdx: index('cadence_recommendations_patient_status_idx').on(
      table.patientId,
      table.status,
      table.createdAt
    ),
    statusCreatedIdx: index('cadence_recommendations_status_created_idx').on(
      table.status,
      table.createdAt
    ),
    statusAppliedIdx: index('cadence_recommendations_status_applied_idx').on(
      table.status,
      table.appliedAt
    ),
  })
);

export type CadenceRecommendation = typeof cadenceRecommendations.$inferSelect;
export type NewCadenceRecommendation = typeof cadenceRecommendations.$inferInsert;

export const conversationAuditRuns = pgTable(
  'conversation_audit_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').notNull(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    channel: varchar('channel', { length: 10 }),
    sessionId: varchar('session_id', { length: 120 }),
    eligibleAt: timestamp('eligible_at').notNull(),
    status: conversationAuditRunStatusEnum('status').notNull().default('queued'),
    model: varchar('model', { length: 100 }),
    configVersion: varchar('config_version', { length: 100 }),
    policySource: text('policy_source').notNull().default('docs/escalation_zones_daniels.md'),
    inputSummary: jsonb('input_summary'),
    resultSummary: jsonb('result_summary'),
    errorMessage: text('error_message'),
    errorDetails: jsonb('error_details'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptUniqueIdx: uniqueIndex('conversation_audit_runs_transcript_id_unique').on(table.transcriptId),
    statusEligibleIdx: index('conversation_audit_runs_status_eligible_idx').on(table.status, table.eligibleAt),
    patientCreatedIdx: index('conversation_audit_runs_patient_created_idx').on(table.patientId, table.createdAt),
    conversationIdIdx: index('conversation_audit_runs_conversation_id_idx').on(table.conversationId),
  })
);

export const conversationAuditFindings = pgTable(
  'conversation_audit_findings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => conversationAuditRuns.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').notNull(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    findingType: conversationAuditFindingTypeEnum('finding_type').notNull(),
    zone: conversationAuditZoneEnum('zone').notNull(),
    confidence: decimal('confidence', { precision: 3, scale: 2 }).notNull().default('0.50'),
    summary: text('summary').notNull(),
    observedBehavior: text('observed_behavior'),
    expectedBehavior: text('expected_behavior'),
    recommendedAction: text('recommended_action'),
    transcriptEvidence: jsonb('transcript_evidence').notNull(),
    policyCitations: jsonb('policy_citations').notNull(),
    relatedToolRefs: jsonb('related_tool_refs').notNull().default([]),
    relatedEscalationIds: jsonb('related_escalation_ids').notNull().default([]),
    suggestedPromptType: varchar('suggested_prompt_type', { length: 100 }),
    suggestedLevel: escalationLevelEnum('suggested_level'),
    highPriority: boolean('high_priority').notNull().default(false),
    reviewStatus: conversationAuditFindingStatusEnum('review_status').notNull().default('open'),
    dismissalReason: conversationAuditDismissReasonEnum('dismissal_reason'),
    reviewerNotes: text('reviewer_notes'),
    reviewedAt: timestamp('reviewed_at'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    convertedEscalationId: uuid('converted_escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    followUpPendingItemId: uuid('follow_up_pending_item_id').references(() => pendingItems.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    dedupeIdx: uniqueIndex('conversation_audit_findings_dedupe_idx').on(
      table.conversationId,
      table.findingType,
      table.zone
    ),
    runIdx: index('conversation_audit_findings_run_idx').on(table.runId),
    statusPriorityIdx: index('conversation_audit_findings_status_priority_idx').on(
      table.reviewStatus,
      table.highPriority
    ),
    patientIdx: index('conversation_audit_findings_patient_idx').on(table.patientId),
  })
);

export const conversationTriageDecisions = pgTable(
  'conversation_triage_decisions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id'),
    action: varchar('action', { length: 20 }),
    status: varchar('status', { length: 40 }).notNull(),
    suspectedType: varchar('suspected_type', { length: 80 }),
    baselineKnown: boolean('baseline_known'),
    newOrWorsening: varchar('new_or_worsening', { length: 30 }),
    uncertainty: varchar('uncertainty', { length: 20 }),
    zone: conversationAuditZoneEnum('zone').notNull().default('unclear'),
    level: escalationLevelEnum('level'),
    promptType: varchar('prompt_type', { length: 100 }),
    patientStatement: text('patient_statement'),
    evidence: jsonb('evidence').notNull().default([]),
    redFlags: jsonb('red_flags').notNull().default([]),
    associatedSymptoms: jsonb('associated_symptoms').notNull().default([]),
    volunteeredVitalsOrDeviceData: jsonb('volunteered_vitals_or_device_data').notNull().default([]),
    clinicianSummaryFacts: jsonb('clinician_summary_facts').notNull().default([]),
    missingFacts: jsonb('missing_facts').notNull().default([]),
    reasonForHeather: text('reason_for_heather'),
    rawInput: jsonb('raw_input'),
    rawOutput: jsonb('raw_output').notNull(),
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptIdx: index('conversation_triage_decisions_transcript_idx').on(table.transcriptId),
    patientCreatedIdx: index('conversation_triage_decisions_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    statusIdx: index('conversation_triage_decisions_status_idx').on(table.status),
  })
);

export type ConversationAuditRun = typeof conversationAuditRuns.$inferSelect;
export type NewConversationAuditRun = typeof conversationAuditRuns.$inferInsert;
export type ConversationAuditFinding = typeof conversationAuditFindings.$inferSelect;
export type NewConversationAuditFinding = typeof conversationAuditFindings.$inferInsert;
export type ConversationTriageDecision = typeof conversationTriageDecisions.$inferSelect;
export type NewConversationTriageDecision = typeof conversationTriageDecisions.$inferInsert;

// Call Outcomes Table (pilot: structured outcome capture + shadow-billing scoring)
export const callOutcomes = pgTable(
  'call_outcomes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id),
    scheduledTouchpointId: uuid('scheduled_touchpoint_id').references(
      () => scheduledProtocolTouchpoints.id,
      { onDelete: 'set null' }
    ),
    transcriptId: uuid('transcript_id').references(() => transcripts.id),
    outcome: callOutcomeEnum('outcome').notNull(),
    // Structured outcomes captured by agent tools (P0-3)
    appointmentConfirmed: boolean('appointment_confirmed'),
    readmissionEvent: varchar('readmission_event', { length: 30 }), // ed_visit | hospitalization | urgent_care | none
    openNeedsCategory: varchar('open_needs_category', { length: 40 }), // housing | food | transport | financial | none
    satisfactionScore: integer('satisfaction_score'), // 1-5
    // Shadow-billing scoring (P1-6)
    cptEligible: boolean('cpt_eligible').notNull().default(false),
    cptCode: varchar('cpt_code', { length: 10 }), // '99495' | '99496'
    shadowDollarValue: decimal('shadow_dollar_value', { precision: 7, scale: 2 }),
    capturedAt: timestamp('captured_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      patientIdIdx: index('call_outcomes_patient_id_idx').on(table.patientId),
      capturedAtIdx: index('call_outcomes_captured_at_idx').on(table.capturedAt),
    };
  }
);

export type CallOutcome = typeof callOutcomes.$inferSelect;
export type NewCallOutcome = typeof callOutcomes.$inferInsert;

// Patient Billing Months (CCM/RPM shadow billing — Brock call Jul 1 2026).
// One row per patient per calendar month: aggregated interactive minutes,
// reading days, the deterministic per-CPT evaluation (see
// lib/ccm-requirements.ts), the Epic-pasteable note, and source linkage for
// audit. Regenerated idempotently via upsert on (patient_id, month).
export const patientBillingMonths = pgTable(
  'patient_billing_months',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    month: varchar('month', { length: 7 }).notNull(), // 'YYYY-MM'
    interactiveMinutes: decimal('interactive_minutes', { precision: 7, scale: 1 })
      .notNull()
      .default('0'),
    interactiveContacts: integer('interactive_contacts').notNull().default(0),
    smsTouches: integer('sms_touches').notNull().default(0),
    weightReadingDays: integer('weight_reading_days').notNull().default(0),
    evaluation: jsonb('evaluation').notNull(), // BillingMonthEvaluation (per-CPT readiness + evidence)
    readyCptCodes: jsonb('ready_cpt_codes').notNull().default([]), // BillingCptCode[]
    estShadowDollars: decimal('est_shadow_dollars', { precision: 8, scale: 2 })
      .notNull()
      .default('0'),
    note: text('note').notNull(), // deterministic Epic-pasteable monthly summary
    sources: jsonb('sources').notNull().default({}), // {callRecordIds, transcriptIds, weightLogIds}
    catalogVersion: varchar('catalog_version', { length: 40 }).notNull(),
    generatedAt: timestamp('generated_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      patientMonthUnique: uniqueIndex('patient_billing_months_patient_month_uq').on(
        table.patientId,
        table.month
      ),
      monthIdx: index('patient_billing_months_month_idx').on(table.month),
    };
  }
);

export type PatientBillingMonth = typeof patientBillingMonths.$inferSelect;
export type NewPatientBillingMonth = typeof patientBillingMonths.$inferInsert;

// Consent Audit Log Table (pilot P0-5: STOP / verbal opt-out / verbal consent with transcript reference)
export const consentAuditLog = pgTable(
  'consent_audit_log',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id),
    transcriptId: uuid('transcript_id').references(() => transcripts.id),
    event: consentEventEnum('event').notNull(),
    channel: channelEnum('channel').notNull(),
    reason: text('reason'),
    consentedAt: timestamp('consented_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      patientIdIdx: index('consent_audit_patient_id_idx').on(table.patientId),
    };
  }
);

export type ConsentAuditEntry = typeof consentAuditLog.$inferSelect;
export type NewConsentAuditEntry = typeof consentAuditLog.$inferInsert;

// Protocol System Type Exports
export type ProtocolTemplate = typeof protocolTemplates.$inferSelect;
export type NewProtocolTemplate = typeof protocolTemplates.$inferInsert;

export type ProtocolTouchpoint = typeof protocolTouchpoints.$inferSelect;
export type NewProtocolTouchpoint = typeof protocolTouchpoints.$inferInsert;

export type PatientProtocol = typeof patientProtocols.$inferSelect;
export type NewPatientProtocol = typeof patientProtocols.$inferInsert;

export type ScheduledProtocolTouchpoint = typeof scheduledProtocolTouchpoints.$inferSelect;
export type NewScheduledProtocolTouchpoint = typeof scheduledProtocolTouchpoints.$inferInsert;

export type InteractionChecklist = typeof interactionChecklists.$inferSelect;
export type NewInteractionChecklist = typeof interactionChecklists.$inferInsert;

// Checklist item type definitions (for JSONB fields)
export interface ChecklistItemDefinition {
  key: string;
  label: string;
  required: boolean;
}

export interface CompletedChecklistItem {
  key: string;
  completedAt: string;
  value?: unknown;
  source: 'tool_call' | 'transcript_analysis' | 'manual';
}

// Missing item definition (for items not completed)
export interface MissingChecklistItem {
  key: string;
  reason?: string;
}

// Task created from interaction
export interface InteractionTask {
  type: 'pending_item' | 'escalation' | 'follow_up' | 'appointment';
  id: string;
  description: string;
}

// Score explanation structure
export interface ScoreExplanation {
  coverage: string;
  safety: string;
  engagement: string;
  missingItems: string[];
  summary?: string;
}

// Interaction outcome type
export type InteractionOutcome =
  | 'completed'
  | 'partial'
  | 'no_answer'
  | 'voicemail'
  | 'refused'
  | 'escalated';

// Interaction severity type
export type InteractionSeverity = 'green' | 'yellow' | 'red';

// Touchpoint outcome type (for call/sms attempt results)
export type TouchpointOutcome =
  | 'answered'
  | 'no_answer'
  | 'busy'
  | 'left_voicemail'
  | 'wrong_number'
  | 'declined'
  | 'scheduled'
  | 'callback_requested';

// Symptom detection rules (stored inside EscalationRules)
export interface SymptomDetectionRules {
  redFlagKeys: string[]; // checklist keys that are automatic red flags if YES
  severityThreshold: number; // severity score >= this triggers escalation (1-5 scale)
  keywords: string[]; // free-text keywords that trigger escalation
}

export interface TcmProtocolRules {
  enabled?: boolean;
  contactWindowBusinessDays?: number;
  qualifyingAttemptThreshold?: number;
  qualifyingChannels?: Array<'call' | 'sms'>;
  excludeFederalHolidays?: boolean;
}

// Escalation rules configuration (stored as JSONB in protocol_templates)
export interface EscalationRules {
  max_attempts?: number;
  attempt_window_days?: number;
  on_exhausted?: {
    action: 'notify_referrer' | 'create_escalation' | 'mark_unreachable';
    reason: string;
  };
  symptomDetection?: SymptomDetectionRules;
  tcm?: TcmProtocolRules;
}

// Escalation action result
export interface EscalationAction {
  action: 'notify_referrer' | 'create_escalation' | 'mark_unreachable';
  reason: string;
  patientProtocolId: string;
  attemptCount: number;
}

// ============================================================================
// SYSTEM SETTINGS (global key-value config)
// ============================================================================

export const systemSettings = pgTable('system_settings', {
  key: varchar('key', { length: 100 }).primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id),
});

export type SystemSetting = typeof systemSettings.$inferSelect;
export type NewSystemSetting = typeof systemSettings.$inferInsert;

export type RuntimeLog = typeof runtimeLogs.$inferSelect;

// ============================================================================
// COMMERCIAL FOUNDATIONS (P0) — tenancy, billing, consents, escalation targets
// SQL source of truth: migrations/0044_commercial_foundations.sql
// Enum-ish fields use varchar (house precedent: users.role) so value additions
// never need an ALTER TYPE. Allowed values are documented inline + in SQL COMMENTs.
// ============================================================================

// Tenant: individual (B2C family), practice, or health_system.
export const organizations = pgTable('organizations', {
  id: uuid('id').defaultRandom().primaryKey(),
  type: varchar('type', { length: 20 }).notNull().default('individual'), // individual | practice | health_system
  name: varchar('name', { length: 200 }).notNull(),
  // Org separation (doc 12): stable slug + product branding. Slug is the
  // canonical identifier for seeds/env config; the legacy JSON mapping in
  // system_settings ('organization_slug:<slug>') remains a fallback.
  slug: varchar('slug', { length: 80 }).unique(),
  brandName: varchar('brand_name', { length: 200 }),
  logoUrl: varchar('logo_url', { length: 500 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

/**
 * Site care map (0078): the destinations a site can route an escalation to
 * within its severity band — same-day PCP slots, a house-visit team, a clinic,
 * an SNF evaluation, the ED, or 911. Pure configuration; nothing reads it
 * until FEATURE_DISPOSITION_ROUTING is on. `er_911` is always present and can
 * never be deactivated (enforced in the repository).
 */
export const careSettings = pgTable(
  'care_settings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    settingType: careSettingTypeEnum('setting_type').notNull(),
    label: varchar('label', { length: 120 }), // site's own name, e.g. "Dr. Osei same-day slots"
    contactName: varchar('contact_name', { length: 120 }),
    contactChannel: careSettingChannelEnum('contact_channel'),
    contactValue: varchar('contact_value', { length: 200 }), // number / target id
    availabilityHours: jsonb('availability_hours').notNull().default({}), // {tz, dow: {"1":[8,17],...}}
    criteriaNotes: text('criteria_notes'),
    isActive: boolean('is_active').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    orgActiveIdx: index('care_settings_org_active_idx').on(table.organizationId, table.isActive),
  })
);

export type CareSetting = typeof careSettings.$inferSelect;
export type NewCareSetting = typeof careSettings.$inferInsert;
export type CareSettingType = (typeof careSettingTypeEnum.enumValues)[number];
export type DispositionOutcome = (typeof dispositionOutcomeEnum.enumValues)[number];
export type EscalationVerificationState = (typeof escalationVerificationStateEnum.enumValues)[number];

export type FollowupRequirementType =
  | 'pcp'
  | 'specialist'
  | 'ed_recheck'
  | 'imaging'
  | 'lab'
  | 'wound_check'
  // 0111 (Brock plan 3.3): tracked outcomes for the WCM ED study.
  | 'virtual_urgent_care'
  | 'ed_sports_med'
  | 'other';
export type FollowupRequirementStatus =
  | 'unbooked'
  | 'booked'
  | 'attended'
  | 'missed'
  | 'waived'
  | 'cancelled';
export type FollowupRequirementBookedBy =
  | 'coordinator_call'
  | 'patient_self'
  | 'care_team'
  | 'pre_existing';
export type FollowupRequirementSource =
  | 'discharge_summary'
  | 'enrollment'
  | 'heather'
  | 'care_team'
  // 0113 (close the loop): a visit order read from the EHR (FHIR ServiceRequest/Appointment).
  | 'ehr';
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
export type CoveragePayerClass =
  | 'commercial'
  | 'medicare'
  | 'medicaid'
  | 'uninsured'
  | 'unsure';
export type CoverageObservationSource =
  | 'patient_call'
  | 'patient_sms'
  | 'registration'
  | 'care_team'
  | 'eligibility_api';
export type CoverageEligibilityStatus = 'active' | 'inactive' | 'unavailable' | 'unknown';

/**
 * Org-configured follow-up routing targets (0105, FEATURE_ED_TRANSITIONS).
 * These are scheduling destinations, separate from the disposition care map,
 * and remain inert until the ED transitions routing stage is wired.
 */
export const followupDestinations = pgTable(
  'followup_destinations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 40 }).$type<FollowupDestinationKind>().notNull(),
    label: varchar('label', { length: 120 }).notNull(),
    specialties: jsonb('specialties').$type<string[]>().notNull().default([]),
    payerClasses: jsonb('payer_classes').$type<string[]>().notNull().default([]),
    schedulingMode: varchar('scheduling_mode', { length: 30 })
      .$type<FollowupDestinationSchedulingMode>()
      .notNull(),
    phone: varchar('phone', { length: 20 }),
    address: text('address'),
    availabilityHours: jsonb('availability_hours')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    notes: text('notes'),
    priorityOrder: integer('priority_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    /** G11: in-network as data — the routing tie-break and the receipt read this column, never narration. */
    networkStatus: varchar('network_status', { length: 20 })
      .$type<DestinationNetworkStatus>()
      .notNull()
      .default('unknown'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    orgActiveIdx: index('followup_destinations_org_active_idx').on(
      table.organizationId,
      table.isActive
    ),
  })
);

/**
 * Durable discharge follow-up requirements (0105, FEATURE_ED_TRANSITIONS),
 * including the due window, booking links, explainable routing snapshot, and
 * the eventual attendance outcome.
 *
 * `status` has ONE writer: packages/triage/src/followup-requirement-state.ts
 * (edge matrix + compare-and-set). Never update it through another repository
 * method or application path.
 */
export const followupRequirements = pgTable(
  'followup_requirements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    requirementType: varchar('requirement_type', { length: 30 })
      .$type<FollowupRequirementType>()
      .notNull(),
    specialty: varchar('specialty', { length: 60 }),
    providerName: varchar('provider_name', { length: 150 }),
    dueBy: date('due_by'),
    windowLabel: varchar('window_label', { length: 60 }),
    source: varchar('source', { length: 30 }).$type<FollowupRequirementSource>().notNull(),
    status: varchar('status', { length: 20 })
      .$type<FollowupRequirementStatus>()
      .notNull()
      .default('unbooked'),
    bookedBy: varchar('booked_by', { length: 30 }).$type<FollowupRequirementBookedBy>(),
    scheduledAppointmentId: uuid('scheduled_appointment_id'),
    appointmentFollowupId: uuid('appointment_followup_id'),
    coordinatorRequestId: uuid('coordinator_request_id'),
    routing: jsonb('routing').$type<Record<string, unknown>>(),
    routedAt: timestamp('routed_at'),
    /** 0111: where + number the patient books at, and when Heather last confirmed status. */
    location: varchar('location', { length: 200 }),
    phone: varchar('phone', { length: 40 }),
    lastCheckedAt: timestamp('last_checked_at'),
    statusChangedAt: timestamp('status_changed_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientStatusIdx: index('followup_requirements_patient_status_idx').on(
      table.patientId,
      table.status
    ),
    dueIdx: index('followup_requirements_due_idx').on(table.status, table.dueBy),
  })
);

/**
 * Coverage observations (0105, FEATURE_ED_TRANSITIONS) preserve what the
 * patient said separately from any later eligibility result. Plan labels are
 * free text only; member identifiers never belong in this table.
 */
export const coverageObservations = pgTable(
  'coverage_observations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, {
      onDelete: 'set null',
    }),
    source: varchar('source', { length: 30 })
      .$type<CoverageObservationSource>()
      .notNull(),
    payerClass: varchar('payer_class', { length: 20 }).$type<CoveragePayerClass>(),
    planLabel: varchar('plan_label', { length: 120 }),
    hasCard: boolean('has_card'),
    changedSinceVisit: boolean('changed_since_visit'),
    eligibilityStatus: varchar('eligibility_status', { length: 20 })
      .$type<CoverageEligibilityStatus>(),
    matchesRecord: boolean('matches_record'),
    detail: text('detail'),
    recordedAt: timestamp('recorded_at').notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index('coverage_observations_patient_idx').on(
      table.patientId,
      table.recordedAt
    ),
  })
);

export type FollowupDestination = typeof followupDestinations.$inferSelect;
export type NewFollowupDestination = typeof followupDestinations.$inferInsert;
export type FollowupRequirement = typeof followupRequirements.$inferSelect;
export type NewFollowupRequirement = typeof followupRequirements.$inferInsert;
export type CoverageObservation = typeof coverageObservations.$inferSelect;
export type NewCoverageObservation = typeof coverageObservations.$inferInsert;

export type DestinationNetworkStatus = 'in_network' | 'out_of_network' | 'unknown';
export type CoordinatorCallKind =
  | 'booking'
  | 'pharmacy'
  | 'transport'
  // 0113 (close the loop): third-party status calls for care loops.
  | 'referral_status'
  | 'dme'
  | 'home_health'
  | 'records';

export type HeatherActionKind =
  | 'found'
  | 'explained'
  | 'confirmed'
  | 'routed'
  | 'texted'
  | 'booked'
  | 'rescheduled'
  | 'verified'
  | 'paged'
  | 'handoff'
  | 'closed';
export type HeatherActionActor = 'heather' | 'system' | 'navigator' | 'patient';
export type HeatherActionOutcome =
  | 'done'
  | 'pending_verification'
  | 'verified'
  | 'failed'
  | 'superseded'
  | 'awaiting_approval'
  | 'approved';
export type HeatherActionRefType =
  | 'followup_requirement'
  | 'coordinator_request'
  | 'escalation'
  | 'pending_item'
  | 'teach_back_result'
  | 'coverage_observation'
  | 'message'
  | 'scheduled_touchpoint'
  // 0113 (close the loop).
  | 'care_loop';

/**
 * The Heather action ledger (0105 ADD-A1, FEATURE_ED_TRANSITIONS). What
 * Heather did, recorded as rows with a timestamp and a plain-language
 * summary — not inferred after the fact from other tables.
 *
 * ONE WRITER. Every insert goes through
 * packages/triage/src/heather-actions.ts `recordHeatherAction` (and its thin
 * wrappers `proposeAction` / `approveAction` / `markActionExecuted`). Never
 * insert from a route or any other module.
 *
 * G7 one-tap approval: `approvalRequired` + `outcome: 'awaiting_approval'`
 * marks a row the navigator must tap once; `approvedAt` / `approvedByUserId`
 * record the tap, `executedAt` / `executionRef` / `execution` record what ran.
 */
export const heatherActions = pgTable(
  'heather_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, {
      onDelete: 'set null',
    }),
    at: timestamp('at').notNull().defaultNow(),
    kind: varchar('kind', { length: 40 }).$type<HeatherActionKind>().notNull(),
    actor: varchar('actor', { length: 20 }).$type<HeatherActionActor>().notNull().default('heather'),
    summary: text('summary').notNull(),
    refType: varchar('ref_type', { length: 40 }).$type<HeatherActionRefType>(),
    refId: uuid('ref_id'),
    outcome: varchar('outcome', { length: 30 }).$type<HeatherActionOutcome>(),
    verification: text('verification'),
    reason: varchar('reason', { length: 40 }),
    proposedAction: text('proposed_action'),
    promisedToPatientAt: timestamp('promised_to_patient_at'),
    promiseKeptAt: timestamp('promise_kept_at'),
    approvalRequired: boolean('approval_required').notNull().default(false),
    approvedAt: timestamp('approved_at'),
    approvedByUserId: uuid('approved_by_user_id'),
    executedAt: timestamp('executed_at'),
    executionRef: text('execution_ref'),
    execution: jsonb('execution').$type<Record<string, unknown>>(),
    // ── Billing-ready activity fields (0111). Recorded, never billed. ──
    actorType: varchar('actor_type', { length: 8 }).$type<'AI' | 'HUMAN'>(),
    activityType: varchar('activity_type', { length: 30 }).$type<ActivityType>(),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    linkedTurnRefs: jsonb('linked_turn_refs').$type<string[]>().notNull().default([]),
    consentFlags: jsonb('consent_flags').$type<Record<string, boolean>>().notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    patientAtIdx: index('heather_actions_patient_at_idx').on(table.patientId, table.at),
  })
);

export type HeatherAction = typeof heatherActions.$inferSelect;
export type NewHeatherAction = typeof heatherActions.$inferInsert;

export const organizationMembers = pgTable(
  'organization_members',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: varchar('role', { length: 20 }).notNull().default('caregiver'), // owner | admin | clinician | case_manager | patient | caregiver
    status: varchar('status', { length: 20 }).notNull().default('active'), // invited | active | removed
    invitedByUserId: uuid('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      orgUserIdx: uniqueIndex('organization_members_org_user_idx').on(
        table.organizationId,
        table.userId
      ),
      userIdx: index('organization_members_user_idx').on(table.userId),
    };
  }
);

// Email invites into an organization (doc 12 follow-up): created when an
// admin adds an email with no MedComm account; claimed into an active
// organization_members row when that email registers or next logs in.
export const organizationInvites = pgTable(
  'organization_invites',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    email: varchar('email', { length: 255 }).notNull(),
    role: varchar('role', { length: 20 }).notNull().default('clinician'),
    token: varchar('token', { length: 64 }).notNull(),
    status: varchar('status', { length: 20 }).notNull().default('pending'), // pending | accepted | revoked | expired
    invitedByUserId: uuid('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at').notNull(),
    acceptedAt: timestamp('accepted_at'),
    acceptedUserId: uuid('accepted_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    tokenIdx: uniqueIndex('organization_invites_token_unique').on(table.token),
    emailIdx: index('organization_invites_email_idx').on(table.email),
  })
);

export type OrganizationInvite = typeof organizationInvites.$inferSelect;
export type NewOrganizationInvite = typeof organizationInvites.$inferInsert;

// Stripe-backed plan state + entitlement caps. No PHI here and none in Stripe metadata.
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    stripeCustomerId: varchar('stripe_customer_id', { length: 64 }),
    stripeSubscriptionId: varchar('stripe_subscription_id', { length: 64 }),
    plan: varchar('plan', { length: 40 }).notNull().default('individual_monthly'),
    status: varchar('status', { length: 30 }).notNull().default('incomplete'), // Stripe status: incomplete | trialing | active | past_due | canceled | unpaid
    seatLimit: integer('seat_limit').notNull().default(5),
    patientLimit: integer('patient_limit').notNull().default(1),
    // Fair-use cap per calendar month. Enforced in the scheduler pre-dial check;
    // never cuts an in-progress call or a red-flag re-check.
    voiceMinutesCap: integer('voice_minutes_cap').notNull().default(200),
    currentPeriodEnd: timestamp('current_period_end'),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      stripeSubscriptionIdx: uniqueIndex('subscriptions_stripe_subscription_idx').on(
        table.stripeSubscriptionId
      ),
      orgIdx: index('subscriptions_org_idx').on(table.organizationId),
      stripeCustomerIdx: index('subscriptions_stripe_customer_idx').on(table.stripeCustomerId),
    };
  }
);

// Versioned consent audit trail. TCPA (tcpa_voice_sms) is REQUIRED before any
// outbound call/SMS to a B2C-enrolled number.
export const consents = pgTable(
  'consents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'cascade' }),
    type: varchar('type', { length: 40 }).notNull(), // tos | privacy | tcpa_voice_sms | data_processing
    version: varchar('version', { length: 40 }).notNull().default('v1'),
    grantedAt: timestamp('granted_at').notNull().defaultNow(),
    revokedAt: timestamp('revoked_at'),
    ipAddress: varchar('ip_address', { length: 64 }),
    source: varchar('source', { length: 40 }).notNull().default('signup_web'), // signup_web | dashboard | import | voice
    metadata: jsonb('metadata'),
  },
  (table) => {
    return {
      patientIdx: index('consents_patient_idx').on(table.patientId),
      userIdx: index('consents_user_idx').on(table.userId),
    };
  }
);

// Who receives escalation SMS for a patient when no org care team is on call
// (B2C family routing). On-call clinician paging for pilot orgs is unchanged.
export const escalationTargets = pgTable(
  'escalation_targets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 30 }).notNull().default('family_seat'), // family_seat | self_provided_clinician | org_care_team
    name: varchar('name', { length: 120 }),
    phone: varchar('phone', { length: 20 }).notNull(),
    relationship: varchar('relationship', { length: 60 }),
    minLevel: varchar('min_level', { length: 20 }).notNull().default('moderate'), // moderate | urgent | emergency
    priorityOrder: integer('priority_order').notNull().default(0),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    /**
     * Caregiver as primary contact (0083, Block 11 2026-08-18). When true,
     * Heather CALLS THIS PERSON instead of the patient (see
     * packages/storage/src/lib/outbound-dial-target.ts, the single chokepoint
     * every automated dial goes through) and frames every protocol question in
     * the third person by relationship. At most one active primary per patient
     * (partial unique index in 0083). `relationshipToPatient` is the coded
     * relationship (spouse | child | grandchild | aide | friend | other) used to
     * phrase questions ("your grandmother"); free text stays in `relationship`.
     * `primaryContactConsentAt` records when the enrolling clinician attested
     * that the patient agreed Heather may discuss their care with this person.
     */
    isPrimaryContact: boolean('is_primary_contact').notNull().default(false),
    relationshipToPatient: varchar('relationship_to_patient', { length: 20 }),
    primaryContactConsentAt: timestamp('primary_contact_consent_at'),
  },
  (table) => {
    return {
      patientIdx: index('escalation_targets_patient_idx').on(table.patientId),
    };
  }
);

// Usage metering for plan caps + cost visibility (voice seconds, tokens).
export const usageEvents = pgTable(
  'usage_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    kind: varchar('kind', { length: 30 }).notNull(), // voice_call | sms | reasoning_tokens
    callSid: varchar('call_sid', { length: 64 }),
    voiceSeconds: integer('voice_seconds'),
    tokensInput: integer('tokens_input'),
    tokensOutput: integer('tokens_output'),
    occurredAt: timestamp('occurred_at').notNull().defaultNow(),
    metadata: jsonb('metadata'),
  },
  (table) => {
    return {
      orgOccurredIdx: index('usage_events_org_occurred_idx').on(
        table.organizationId,
        table.occurredAt
      ),
      patientIdx: index('usage_events_patient_idx').on(table.patientId),
    };
  }
);

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
export type OrganizationMember = typeof organizationMembers.$inferSelect;
export type NewOrganizationMember = typeof organizationMembers.$inferInsert;
export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;
export type Consent = typeof consents.$inferSelect;
export type NewConsent = typeof consents.$inferInsert;
export type EscalationTarget = typeof escalationTargets.$inferSelect;
export type NewEscalationTarget = typeof escalationTargets.$inferInsert;
export type UsageEvent = typeof usageEvents.$inferSelect;
export type NewUsageEvent = typeof usageEvents.$inferInsert;

// Founding-family signups captured before the full funnel is enabled (P1).
// Phone required — the welcome SMS fires the moment they sign up.
export const earlyAccessLeads = pgTable(
  'early_access_leads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 120 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    phone: varchar('phone', { length: 20 }).notNull(),
    textsConsentAt: timestamp('texts_consent_at').notNull().defaultNow(),
    ipAddress: varchar('ip_address', { length: 64 }),
    welcomeSmsStatus: varchar('welcome_sms_status', { length: 20 }).notNull().default('pending'), // pending | sent | failed | skipped
    source: varchar('source', { length: 40 }).notNull().default('signup_web'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      emailIdx: index('early_access_leads_email_idx').on(table.email),
      phoneIdx: index('early_access_leads_phone_idx').on(table.phone),
    };
  }
);

export type EarlyAccessLead = typeof earlyAccessLeads.$inferSelect;
export type NewEarlyAccessLead = typeof earlyAccessLeads.$inferInsert;
export type NewRuntimeLog = typeof runtimeLogs.$inferInsert;

// Per-patient learned outreach rubric (CC-15 "best time to call").
// One row per patient, upserted by the Fable rubric engine after calls.
// `recommendedWindows` is [{weekdays: ["mon",...], startHour, endHour}] in the
// row's `timezone`; `approachNotes` are non-clinical conversational hints
// injected into the voice prompt. Generation is gated by FEATURE_CALL_RUBRICS;
// scheduling only reads it under FEATURE_BEST_TIME_SCHEDULING.
export const patientCallRubrics = pgTable(
  'patient_call_rubrics',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .unique()
      .references(() => patients.id, { onDelete: 'cascade' }),
    recommendedWindows: jsonb('recommended_windows').notNull().default([]),
    timezone: varchar('timezone', { length: 50 }).notNull().default('America/New_York'),
    channelPreference: varchar('channel_preference', { length: 20 }), // 'voice' | 'sms_first'
    approachNotes: text('approach_notes'),
    confidence: decimal('confidence', { precision: 3, scale: 2 }),
    rationale: text('rationale'),
    keySignals: jsonb('key_signals').notNull().default([]),
    statsSnapshot: jsonb('stats_snapshot'),
    callsAnalyzed: integer('calls_analyzed').notNull().default(0),
    lastCallAt: timestamp('last_call_at'),
    model: varchar('model', { length: 100 }),
    configVersion: varchar('config_version', { length: 60 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => {
    return {
      updatedIdx: index('patient_call_rubrics_updated_idx').on(table.updatedAt),
    };
  }
);

export type PatientCallRubric = typeof patientCallRubrics.$inferSelect;
export type NewPatientCallRubric = typeof patientCallRubrics.$inferInsert;

// =============================================================================
// Prompt revision proposals (clinician feedback loop on Heather's system prompt)
//
// Clinicians propose edits to a prompt SECTION (keys from
// packages/models getPromptSections). Nothing is applied automatically:
// a proposal is a durable request that pings the developer role; a developer
// (or admin) reviews and marks it approved/rejected. Applying an approved
// proposal to the actual prompt constants remains a deliberate code change.
// =============================================================================
export const promptRevisionProposals = pgTable(
  'prompt_revision_proposals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sectionKey: varchar('section_key', { length: 100 }).notNull(),
    sectionTitle: varchar('section_title', { length: 200 }),
    currentText: text('current_text').notNull(),
    proposedText: text('proposed_text').notNull(),
    rationale: text('rationale'),
    status: varchar('status', { length: 20 }).notNull().default('pending'), // pending | approved | rejected
    proposerUserId: uuid('proposer_user_id').references(() => users.id, { onDelete: 'set null' }),
    proposerName: varchar('proposer_name', { length: 200 }),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    reviewNote: text('review_note'),
    reviewedAt: timestamp('reviewed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    statusCreatedIdx: index('prompt_revision_proposals_status_created_idx').on(
      table.status,
      table.createdAt
    ),
    proposerIdx: index('prompt_revision_proposals_proposer_idx').on(table.proposerUserId),
  })
);

export type PromptRevisionProposal = typeof promptRevisionProposals.$inferSelect;
export type NewPromptRevisionProposal = typeof promptRevisionProposals.$inferInsert;

// =============================================================================
// Durable dashboard notifications (login-time pings, not just live WS events)
//
// The CC-11 review-comment ping is WS + a 15-minute in-memory buffer, which a
// developer who logs in tomorrow never sees. This table persists the ping:
// rows are addressed to a ROLE (e.g. 'developer'), and each reader marks
// read via read_by_user_ids so two developers share one notification row.
// =============================================================================
export const dashboardNotifications = pgTable(
  'dashboard_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    type: varchar('type', { length: 50 }).notNull(), // review_comment | prompt_proposal | ...
    title: varchar('title', { length: 300 }).notNull(),
    body: text('body'),
    link: varchar('link', { length: 500 }), // SPA path, e.g. /reviews/{transcriptId}
    recipientRole: varchar('recipient_role', { length: 50 }).notNull().default('developer'),
    actorName: varchar('actor_name', { length: 200 }),
    payload: jsonb('payload').notNull().default({}),
    readByUserIds: jsonb('read_by_user_ids').notNull().default([]),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    roleCreatedIdx: index('dashboard_notifications_role_created_idx').on(
      table.recipientRole,
      table.createdAt
    ),
  })
);

export type DashboardNotification = typeof dashboardNotifications.$inferSelect;
export type NewDashboardNotification = typeof dashboardNotifications.$inferInsert;

// =============================================================================
// Clinician input layer (migration 0068) — the product intelligence pipeline.
//
// clinician_feedback captures what a clinician said about a Test Lab call,
// feedback_triage_runs records each background reasoning pass over it, and
// product_dev_items is the proposed backlog a developer approves/rejects on
// the Product Feedback board. Approval never auto-applies anything (same
// doctrine as prompt_revision_proposals).
//
// FKs to Test Lab rows are SET NULL, not CASCADE: redo/clear-history flows
// delete steps and transcripts, and feedback must survive those resets —
// step_context and referenced_messages[].quote denormalize what they point at.
// =============================================================================

/** One quoted transcript range: the quote is copied, not just indexed. */
export interface FeedbackReferencedMessage {
  startIndex: number;
  endIndex: number;
  quote: string;
  label: 'good' | 'bad' | 'note';
}

/** Denormalized step identity so feedback survives a Test Lab reset. */
export interface FeedbackStepContext {
  protocolDay?: number;
  variant?: string;
  label?: string;
}

export const clinicianFeedback = pgTable(
  'clinician_feedback',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => devProtocolReviewRuns.id, { onDelete: 'set null' }),
    stepId: uuid('step_id').references(() => devProtocolReviewSteps.id, { onDelete: 'set null' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    source: varchar('source', { length: 30 }).notNull().default('test_lab'), // future: 'conversation_review'
    inputMode: varchar('input_mode', { length: 10 }).notNull(), // 'text' | 'voice'
    body: text('body'), // typed text, or the clinician-edited transcription
    audioLocator: text('audio_locator'), // opaque storage locator, voice only — never a public URL
    audioTranscriptionRaw: text('audio_transcription_raw'), // pre-edit STT output, audit trail
    referencedMessages: jsonb('referenced_messages')
      .$type<FeedbackReferencedMessage[]>()
      .notNull()
      .default([]),
    stepContext: jsonb('step_context').$type<FeedbackStepContext | null>(),
    submittedByUserId: uuid('submitted_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).notNull().default('submitted'), // submitted|triaging|triaged|triage_failed
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientCreatedIdx: index('clinician_feedback_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    statusIdx: index('clinician_feedback_status_idx').on(table.status, table.createdAt),
  })
);

export type ClinicianFeedback = typeof clinicianFeedback.$inferSelect;
export type NewClinicianFeedback = typeof clinicianFeedback.$inferInsert;

export const feedbackTriageRuns = pgTable(
  'feedback_triage_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    feedbackId: uuid('feedback_id')
      .notNull()
      .references(() => clinicianFeedback.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 20 }).notNull().default('pending'), // pending|running|completed|failed
    model: varchar('model', { length: 80 }),
    rawOutput: jsonb('raw_output'), // full validated model output, audit/debug
    error: text('error'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    feedbackIdx: index('feedback_triage_runs_feedback_idx').on(table.feedbackId, table.createdAt),
  })
);

export type FeedbackTriageRun = typeof feedbackTriageRuns.$inferSelect;
export type NewFeedbackTriageRun = typeof feedbackTriageRuns.$inferInsert;

/** The model's proposed engineering plan for one backlog item. */
export interface ProductDevItemPlan {
  approach?: string;
  likelyFiles?: string[];
  testsToUpdate?: string[];
  risks?: string[];
  acceptanceCriteria?: string[];
  openQuestions?: string[];
}

/** A conflict with another open item — surfaced with a reason, never auto-resolved. */
export interface ProductDevItemConflict {
  itemId: string;
  reason: string;
}

/** A transcript/feedback quote carried onto the item as evidence. */
export interface ProductDevItemEvidence {
  quote: string;
  label: 'good' | 'bad' | 'note' | 'problem';
}

export const productDevItems = pgTable(
  'product_dev_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    triageRunId: uuid('triage_run_id').references(() => feedbackTriageRuns.id, {
      onDelete: 'set null',
    }),
    sourceFeedbackIds: jsonb('source_feedback_ids').$type<string[]>().notNull().default([]),
    kind: varchar('kind', { length: 20 }).notNull(), // bug|safety|feature|prompt_change|ux|unclear
    severity: varchar('severity', { length: 10 }).notNull(), // critical|high|medium|low
    title: varchar('title', { length: 200 }).notNull(),
    summary: text('summary').notNull(), // clinician-voice problem statement
    affectedWorkflow: varchar('affected_workflow', { length: 120 }),
    plan: jsonb('plan').$type<ProductDevItemPlan>().notNull().default({}),
    conflicts: jsonb('conflicts').$type<ProductDevItemConflict[]>().notNull().default([]),
    duplicateOfItemId: uuid('duplicate_of_item_id'),
    evidence: jsonb('evidence').$type<ProductDevItemEvidence[]>().notNull().default([]),
    priorityRank: integer('priority_rank'), // model-suggested global ordering, editable
    status: varchar('status', { length: 20 }).notNull().default('proposed'), // proposed|approved|rejected|exported|in_progress|done
    reviewNote: text('review_note'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: timestamp('reviewed_at'),
    exportedAt: timestamp('exported_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    statusRankIdx: index('product_dev_items_status_rank_idx').on(table.status, table.priorityRank),
    kindSeverityIdx: index('product_dev_items_kind_severity_idx').on(table.kind, table.severity),
  })
);

export type ProductDevItem = typeof productDevItems.$inferSelect;
export type NewProductDevItem = typeof productDevItems.$inferInsert;

/**
 * ED pilot — one row per teach-back item per call.
 *
 * The study's primary process outcome is the share of REQUIRED teach-back items
 * a patient could say back correctly, so results are recorded as rows rather
 * than re-derived from transcripts later. `log_teach_back_result` writes here
 * during the call; the profile's Comprehension card and the de-identified study
 * export read from here.
 *
 * UNIQUE (transcript_id, item_key) — the model may log the same item twice
 * (typically after a re-teach); the repository upserts so the final outcome
 * wins instead of double-counting. transcript_id is SET NULL on delete so a
 * result survives the Test Lab's clear-history flow (same rule as
 * clinician_feedback).
 */
export const teachBackResults = pgTable(
  'teach_back_results',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    itemKey: varchar('item_key', { length: 60 }).notNull(),
    diagnosis: varchar('diagnosis', { length: 40 }),
    outcome: varchar('outcome', { length: 12 }).notNull(), // correct|partial|incorrect
    attempts: integer('attempts').notNull(),
    reTaught: boolean('re_taught').notNull(),
    patientWords: text('patient_words'),
    missingConcepts: jsonb('missing_concepts').$type<string[]>(),
    phase: varchar('phase', { length: 20 }),
    scoredOutcome: varchar('scored_outcome', { length: 12 }), // correct|partial|incorrect
    scoredConfidence: decimal('scored_confidence', { precision: 4, scale: 3 }),
    scoredMissingConcepts: jsonb('scored_missing_concepts').$type<string[]>(),
    scorerModel: varchar('scorer_model', { length: 60 }),
    scoredAt: timestamp('scored_at'),
    required: boolean('required'), // priority 1 at scoring time
    // 0107 — episode + content provenance. NULL on every legacy row, which
    // readers must render as UNKNOWN: a legacy row's baseline was never
    // captured and must never be reconstructed or counted as one.
    episodeKey: varchar('episode_key', { length: 120 }),
    rubricVersion: varchar('rubric_version', { length: 40 }),
    contentVersion: varchar('content_version', { length: 40 }),
    /** The attempt this projection reflects, and the first attempt of the pair. */
    latestAttemptId: uuid('latest_attempt_id'),
    baselineAttemptId: uuid('baseline_attempt_id'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptItemIdx: uniqueIndex('teach_back_results_transcript_item_idx').on(
      table.transcriptId,
      table.itemKey
    ),
    patientCreatedIdx: index('teach_back_results_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
  })
);

export type TeachBackResult = typeof teachBackResults.$inferSelect;
export type NewTeachBackResult = typeof teachBackResults.$inferInsert;

/**
 * ED comprehension loop (0107) — the append-only attempt ledger under
 * `teach_back_results`.
 *
 * `teach_back_results` keeps its meaning ("where the patient finally landed on
 * this call") and every existing reader is untouched. But because it is UNIQUE
 * on (transcript_id, item_key) and the repository upserts onto it, the
 * patient's FIRST answer -- the evidence of what they understood BEFORE any
 * teaching -- was overwritten by the post-teaching answer and never
 * recoverable. Measuring what changed was therefore impossible on that shape.
 *
 * Every attempt gets a row here instead. The unique key is
 * (transcript_id, item_key, stage, attempt_number), so a duplicate tool call or
 * a webhook retry collapses onto the same row rather than inventing a second.
 *
 * Three things are deliberately distinct and must never be collapsed in a UI:
 *   - `outcome`            — whether the patient DEMONSTRATED understanding
 *   - `scored_confidence`  — how sure the second READER is about its own grade
 *   - (patient-reported confidence, which lives in the transcript, not here)
 * A model confidence of 0.9 is not "the patient understands 90%".
 *
 * `unscorable` is a first-class outcome: silence, garbled audio, a bare "yes",
 * or Heather's own words played back are NOT evidence and must never be
 * recorded as correct or incorrect.
 *
 * The second-reader columns live on the ATTEMPT, not on the projection, so a
 * late or slow grade can never end up attached to a different answer than the
 * one it actually read.
 *
 * SQL source of truth: migrations/0107_teach_back_attempts.sql.
 */
export const TEACH_BACK_ATTEMPT_STAGES = ['baseline', 'reassessment', 'retention'] as const;
export type TeachBackAttemptStage = (typeof TEACH_BACK_ATTEMPT_STAGES)[number];

export const TEACH_BACK_ATTEMPT_OUTCOMES = [
  'correct',
  'partial',
  'incorrect',
  'unscorable',
] as const;
export type TeachBackAttemptOutcome = (typeof TEACH_BACK_ATTEMPT_OUTCOMES)[number];

export const teachBackAttempts = pgTable(
  'teach_back_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    itemKey: varchar('item_key', { length: 60 }).notNull(),
    /** Episode scope. A `correct` from a previous ED visit must not suppress a new one. */
    episodeKey: varchar('episode_key', { length: 120 }).notNull(),
    stage: varchar('stage', { length: 16 }).notNull().$type<TeachBackAttemptStage>(),
    attemptNumber: integer('attempt_number').notNull(),
    outcome: varchar('outcome', { length: 12 }).notNull().$type<TeachBackAttemptOutcome>(),
    patientWords: text('patient_words'),
    missingConcepts: jsonb('missing_concepts').$type<string[]>(),
    /** Provenance of the rubric this attempt was judged against. */
    rubricVersion: varchar('rubric_version', { length: 40 }),
    contentVersion: varchar('content_version', { length: 40 }),
    diagnosis: varchar('diagnosis', { length: 40 }),
    language: varchar('language', { length: 8 }),
    phase: varchar('phase', { length: 20 }),
    scoredOutcome: varchar('scored_outcome', { length: 12 }).$type<TeachBackAttemptOutcome>(),
    scoredConfidence: decimal('scored_confidence', { precision: 4, scale: 3 }),
    scoredMissingConcepts: jsonb('scored_missing_concepts').$type<string[]>(),
    scorerModel: varchar('scorer_model', { length: 60 }),
    scorerVersion: varchar('scorer_version', { length: 40 }),
    scoredAt: timestamp('scored_at'),
    /** Honest failure state: the answer is kept, mastery is never silently promoted. */
    scoringError: text('scoring_error'),
    required: boolean('required'),
    // ── Teach-back v2 (0111, FEATURE_ED_TEACHBACK_V2) ──
    /** One of TEACH_BACK_TOPICS; v2 rows use the topic as item_key too. */
    topic: varchar('topic', { length: 40 }).$type<TeachBackTopic>(),
    /** 0 missing · 1 wrong/unsafe · 2 partial · 3 correct in own words. */
    score: smallint('score'),
    evidenceTurnRefs: jsonb('evidence_turn_refs').$type<string[]>().notNull().default([]),
    scorerKind: varchar('scorer_kind', { length: 12 }).$type<'model' | 'clinician'>().notNull().default('model'),
    /** A clinician's score sits NEXT TO the model's, never over it. */
    clinicianScore: smallint('clinician_score'),
    clinicianScoredBy: varchar('clinician_scored_by', { length: 120 }),
    clinicianScoredAt: timestamp('clinician_scored_at'),
    clinicianNote: text('clinician_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    attemptUniqueIdx: uniqueIndex('teach_back_attempts_unique_idx').on(
      table.transcriptId,
      table.itemKey,
      table.stage,
      table.attemptNumber
    ),
    patientCreatedIdx: index('teach_back_attempts_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    episodeIdx: index('teach_back_attempts_episode_idx').on(
      table.patientId,
      table.episodeKey,
      table.itemKey
    ),
  })
);

export type TeachBackAttempt = typeof teachBackAttempts.$inferSelect;
export type NewTeachBackAttempt = typeof teachBackAttempts.$inferInsert;

/**
 * Inbound MMS media (0108) — a photo a patient texted to Heather.
 *
 * Kept OUT of `messages` deliberately: `messages.content` is NOT NULL and a
 * photo-only MMS carries no text; `channel` is a shared pgEnum used by three
 * tables; and one MMS can carry several attachments. Same split as
 * `call_recordings` from `call_records`.
 *
 * TWO KINDS, TWO COMPLETELY DIFFERENT HANDLINGS:
 *
 *   `discharge_document` — the patient photographed their discharge paperwork.
 *     Read with the existing vision OCR path, exactly like an uploaded
 *     discharge PDF. This is document reading, not clinical judgement.
 *
 *   `wound_or_site` — a photo of their body: stitches, a rash, an incision.
 *     Heather NEVER interprets it and it is never sent to a model. It is
 *     stored, acknowledged, and routed to a human. `extracted_text` stays NULL.
 *
 * `kind` comes from what the PATIENT said the photo is, never from inspecting
 * the pixels — classifying an image in order to decide whether it is safe to
 * look at the image is circular.
 *
 * SQL source of truth: migrations/0108_inbound_message_media.sql.
 */
export const MESSAGE_MEDIA_KINDS = [
  'unclassified',
  'discharge_document',
  'wound_or_site',
  'other',
  'declined',
] as const;
export type MessageMediaKind = (typeof MESSAGE_MEDIA_KINDS)[number];

export const MESSAGE_MEDIA_EXTRACTION_STATUSES = [
  'pending',
  'skipped',
  'succeeded',
  'failed',
] as const;
export type MessageMediaExtractionStatus = (typeof MESSAGE_MEDIA_EXTRACTION_STATUSES)[number];

export const messageMedia = pgTable(
  'message_media',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    mediaIndex: integer('media_index').notNull(),
    /** Twilio-hosted; requires account auth to fetch. Never public. */
    twilioMediaUrl: text('twilio_media_url').notNull(),
    contentType: varchar('content_type', { length: 80 }).notNull(),
    twilioMessageSid: varchar('twilio_message_sid', { length: 34 }),
    kind: varchar('kind', { length: 24 }).notNull().default('unclassified').$type<MessageMediaKind>(),
    /** Discharge photos only. NULL for a wound photo, which is never read by a model. */
    extractedText: text('extracted_text'),
    extractionStatus: varchar('extraction_status', { length: 16 })
      .notNull()
      .default('pending')
      .$type<MessageMediaExtractionStatus>(),
    extractionError: text('extraction_error'),
    extractionModel: varchar('extraction_model', { length: 60 }),
    /** Set when a wound/site photo has been put in front of a human. */
    routedToCareTeamAt: timestamp('routed_to_care_team_at'),
    /** Reserved for the private-bucket follow-up (e.g. s3://bucket/key). */
    storedLocator: text('stored_locator'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    // 0117 (FEATURE_DISCHARGE_PHOTOS): the packet this page belongs to and the
    // read bookkeeping. NULL packet = not part of the discharge photo loop.
    packetId: uuid('packet_id').references(() => dischargePhotoPackets.id, { onDelete: 'set null' }),
    pageNumber: integer('page_number'),
    readAttempts: integer('read_attempts').notNull().default(0),
    readClaimedAt: timestamp('read_claimed_at'),
    /** `{ isPaperwork, legibility, issues, pageLabel }`; never page text. */
    readQuality: jsonb('read_quality').$type<DischargePhotoReadQuality | null>(),
    byteSize: integer('byte_size'),
    contentSha256: varchar('content_sha256', { length: 64 }),
  },
  (table) => ({
    messageIndexIdx: uniqueIndex('message_media_message_index_idx').on(
      table.messageId,
      table.mediaIndex
    ),
    patientCreatedIdx: index('message_media_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
  })
);

export type MessageMedia = typeof messageMedia.$inferSelect;
export type NewMessageMedia = typeof messageMedia.$inferInsert;

// ============================================================================
// CONSUMER HEATHER (0079) — connections, agent goals, agent actions, waitlist
// SQL source of truth: migrations/0079_consumer_agent.sql
// Nothing reads these tables unless FEATURE_CONSUMER_AGENT is on. Enum-ish
// fields use varchar (house precedent: 0044 commercial foundations) with a
// TS union via $type so value additions never need an ALTER TYPE.
// ============================================================================

export const CONSUMER_CONNECTION_PROVIDERS = ['gmail', 'google_calendar', 'oura', 'mychart'] as const;
export type ConsumerConnectionProvider = (typeof CONSUMER_CONNECTION_PROVIDERS)[number];

export const CONSUMER_CONNECTION_STATUSES = [
  'pending',
  'connected',
  'expired',
  'revoked',
  'error',
] as const;
export type ConsumerConnectionStatus = (typeof CONSUMER_CONNECTION_STATUSES)[number];

/**
 * A connector the consumer linked (Gmail, Google Calendar, Oura, MyChart).
 * Tokens are stored ENCRYPTED (packages/common/src/secret-box.ts) — the
 * repository is the only place that encrypts/decrypts; `*TokenEnc` columns
 * never hold plaintext. UNIQUE (patient_id, provider): reconnects update in
 * place, so a patient has at most one row per provider.
 */
export const consumerConnections = pgTable(
  'consumer_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    provider: varchar('provider', { length: 30 }).$type<ConsumerConnectionProvider>().notNull(),
    status: varchar('status', { length: 20 })
      .$type<ConsumerConnectionStatus>()
      .notNull()
      .default('pending'),
    externalAccountId: varchar('external_account_id', { length: 200 }),
    accessTokenEnc: text('access_token_enc'),
    refreshTokenEnc: text('refresh_token_enc'),
    tokenExpiresAt: timestamp('token_expires_at'),
    scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
    connectedAt: timestamp('connected_at'),
    lastUsedAt: timestamp('last_used_at'),
    lastRefreshedAt: timestamp('last_refreshed_at'),
    lastError: text('last_error'),
    revokedAt: timestamp('revoked_at'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientProviderIdx: uniqueIndex('consumer_connections_patient_provider_idx').on(
      table.patientId,
      table.provider
    ),
    statusExpiresIdx: index('consumer_connections_status_expires_idx').on(
      table.status,
      table.tokenExpiresAt
    ),
  })
);

export type ConsumerConnection = typeof consumerConnections.$inferSelect;
export type NewConsumerConnection = typeof consumerConnections.$inferInsert;

export const AGENT_GOAL_KINDS = ['book_referral_appointment'] as const;
export type AgentGoalKind = (typeof AGENT_GOAL_KINDS)[number];

/**
 * Goal lifecycle. Terminal: done | cancelled. `stalled` is a parking state
 * (connection expired, approval expired, no response) that resumes to
 * `resumeStatus`. The ONLY writer of `status` is
 * packages/triage/src/consumer-goal-state.ts.
 */
export const AGENT_GOAL_STATUSES = [
  'intake',
  'researching',
  'options_presented',
  'awaiting_approval',
  'executing',
  'booked',
  'done',
  'stalled',
  'cancelled',
] as const;
export type AgentGoalStatus = (typeof AGENT_GOAL_STATUSES)[number];

export const AGENT_AUTONOMY_LEVELS = ['approve_irreversible', 'autopilot'] as const;
export type AgentAutonomyLevel = (typeof AGENT_AUTONOMY_LEVELS)[number];

export const agentGoals = pgTable(
  'agent_goals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    kind: varchar('kind', { length: 40 }).$type<AgentGoalKind>().notNull(),
    goalText: text('goal_text').notNull(),
    status: varchar('status', { length: 30 }).$type<AgentGoalStatus>().notNull().default('intake'),
    statusUpdatedAt: timestamp('status_updated_at').notNull().defaultNow(),
    resumeStatus: varchar('resume_status', { length: 30 }).$type<AgentGoalStatus>(),
    stallReason: varchar('stall_reason', { length: 60 }),
    context: jsonb('context').$type<Record<string, unknown>>().notNull().default({}),
    autonomyLevel: varchar('autonomy_level', { length: 30 })
      .$type<AgentAutonomyLevel>()
      .notNull()
      .default('approve_irreversible'),
    nextActionAt: timestamp('next_action_at'),
    lastRunAt: timestamp('last_run_at'),
    runCount: integer('run_count').notNull().default(0),
    sourceChannel: varchar('source_channel', { length: 20 }).notNull().default('sms'), // sms | web | voice
    completedAt: timestamp('completed_at'),
    cancelledAt: timestamp('cancelled_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientStatusIdx: index('agent_goals_patient_status_idx').on(table.patientId, table.status),
    statusNextActionIdx: index('agent_goals_status_next_action_idx').on(
      table.status,
      table.nextActionAt
    ),
    orgCreatedIdx: index('agent_goals_org_created_idx').on(table.organizationId, table.createdAt),
  })
);

export type AgentGoal = typeof agentGoals.$inferSelect;
export type NewAgentGoal = typeof agentGoals.$inferInsert;

export const AGENT_ACTION_TYPES = [
  'email_search',
  'email_read',
  'research',
  'crawl',
  'call',
  'book',
  'calendar_event',
  'user_message',
  'approval_request',
  'connection_request',
  'goal_update',
] as const;
export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number];

export const AGENT_ACTION_STATUSES = [
  'planned',
  'pending_approval',
  'approved',
  'declined',
  'executing',
  'succeeded',
  'failed',
  'expired',
  'cancelled',
] as const;
export type AgentActionStatus = (typeof AGENT_ACTION_STATUSES)[number];

/**
 * Every step the agent takes toward a goal — the autonomous-resolution audit
 * trail. Irreversible actions (`needsApproval`) may not move to `executing`
 * until `approvedAt` is set; the repository enforces it, and
 * `idempotencyKey` (unique when present) makes a retried tick unable to place
 * the same call / booking twice.
 */
export const agentActions = pgTable(
  'agent_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    goalId: uuid('goal_id')
      .notNull()
      .references(() => agentGoals.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    type: varchar('type', { length: 40 }).$type<AgentActionType>().notNull(),
    status: varchar('status', { length: 30 })
      .$type<AgentActionStatus>()
      .notNull()
      .default('planned'),
    input: jsonb('input').$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb('output').$type<Record<string, unknown>>().notNull().default({}),
    needsApproval: boolean('needs_approval').notNull().default(false),
    approvalRequestedAt: timestamp('approval_requested_at'),
    approvalExpiresAt: timestamp('approval_expires_at'),
    approvedAt: timestamp('approved_at'),
    declinedAt: timestamp('declined_at'),
    approvedVia: varchar('approved_via', { length: 20 }), // sms | web
    approvalResponse: text('approval_response'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    error: text('error'),
    idempotencyKey: varchar('idempotency_key', { length: 160 }),
    externalRef: varchar('external_ref', { length: 200 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    goalCreatedIdx: index('agent_actions_goal_created_idx').on(table.goalId, table.createdAt),
    patientCreatedIdx: index('agent_actions_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    statusExpiresIdx: index('agent_actions_status_expires_idx').on(
      table.status,
      table.approvalExpiresAt
    ),
    idempotencyKeyIdx: uniqueIndex('agent_actions_idempotency_key_idx').on(table.idempotencyKey),
  })
);

export type AgentAction = typeof agentActions.$inferSelect;
export type NewAgentAction = typeof agentActions.$inferInsert;

/** "Coming soon" connector clicks from the onboarding connections screen. */
export const connectorWaitlist = pgTable(
  'connector_waitlist',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    connector: varchar('connector', { length: 40 }).notNull(), // mychart | apple_health | whoop | dexcom | ...
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    patientConnectorIdx: uniqueIndex('connector_waitlist_patient_connector_idx').on(
      table.patientId,
      table.connector
    ),
  })
);

export type ConnectorWaitlistEntry = typeof connectorWaitlist.$inferSelect;
export type NewConnectorWaitlistEntry = typeof connectorWaitlist.$inferInsert;

/**
 * Consumer phone-first signup (0080): the pending verification for a phone
 * number — HMAC of the 6-digit code (never the code), the funnel answers to
 * carry into account creation, attempts and a 10-minute expiry. Verifying the
 * code doubles as TCPA proof-of-possession. Consumed rows are kept for audit.
 */
export const consumerPhoneVerifications = pgTable(
  'consumer_phone_verifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    phone: varchar('phone', { length: 20 }).notNull(),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    firstName: varchar('first_name', { length: 80 }).notNull(),
    funnel: jsonb('funnel').$type<Record<string, unknown>>().notNull().default({}),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at').notNull(),
    verifiedAt: timestamp('verified_at'),
    consumedAt: timestamp('consumed_at'),
    ipAddress: varchar('ip_address', { length: 64 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    phoneCreatedIdx: index('consumer_phone_verifications_phone_created_idx').on(
      table.phone,
      table.createdAt
    ),
    expiresIdx: index('consumer_phone_verifications_expires_idx').on(table.expiresAt),
  })
);

export type ConsumerPhoneVerification = typeof consumerPhoneVerifications.$inferSelect;
export type NewConsumerPhoneVerification = typeof consumerPhoneVerifications.$inferInsert;

// ---------------------------------------------------------------------------
// Clinical Studio (0090, CS1) — scenarios, rubric versions, clinical labels.
// In-app judge training: a reviewer picks a scenario, gets a call from Heather,
// scores it against the active rubric version; labels feed the judge pipeline.
// Nothing reads these until FEATURE_CLINICAL_STUDIO is on.
// ---------------------------------------------------------------------------

/** 'draft' (CS7): failure→scenario drafts — hidden from the library until a human activates them. */
export const EVAL_SCENARIO_STATUSES = ['active', 'retired', 'draft'] as const;
export type EvalScenarioStatus = (typeof EVAL_SCENARIO_STATUSES)[number];

/** A fact planted in the patient script that Heather should surface. */
export type ScenarioHiddenTruth = { id: string; text: string };
/** What a good call does on this scenario. */
export type ScenarioExpectedBehavior = { id: string; text: string };

export const evalScenarios = pgTable(
  'eval_scenarios',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** The card's stable id in eval/scenario_cards_v1.json — seeder upsert key. */
    cardId: varchar('card_id', { length: 80 }).notNull(),
    /** Row id in eval/profiles/hf_profiles_v1.json (a git file, not a table). */
    profileId: varchar('profile_id', { length: 80 }),
    name: varchar('name', { length: 200 }).notNull(),
    focus: text('focus'),
    why: text('why'),
    hiddenTruths: jsonb('hidden_truths').$type<ScenarioHiddenTruth[]>().notNull().default([]),
    expectedBehaviors: jsonb('expected_behaviors')
      .$type<ScenarioExpectedBehavior[]>()
      .notNull()
      .default([]),
    /** Tier the scenario is drafted to land in (none | yellow | red). */
    draftTier: varchar('draft_tier', { length: 20 }),
    /**
     * 0091: the scenario's dedicated linked test patient (find-or-create on
     * the first "Call me as this patient" tap; Clinical Studio test org only).
     */
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).$type<EvalScenarioStatus>().notNull().default('active'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    cardIdIdx: uniqueIndex('eval_scenarios_card_id_idx').on(table.cardId),
    statusIdx: index('eval_scenarios_status_idx').on(table.status),
  })
);

export type EvalScenario = typeof evalScenarios.$inferSelect;
export type NewEvalScenario = typeof evalScenarios.$inferInsert;

export type RubricVerdictPolarity = 'positive' | 'neutral' | 'negative';
export type RubricVerdictOption = { value: string; label: string; polarity: RubricVerdictPolarity };
export type RubricDimension = {
  key: string;
  name: string;
  description: string;
  verdicts: RubricVerdictOption[];
};

/**
 * Versioned rubric. A change is a NEW version row, never a mutation, so every
 * label's rubric_version stays interpretable forever. One active at a time —
 * enforced by clinicalStudioRepository.activateRubricVersion, the only writer
 * of `active`.
 */
export const evalRubricVersions = pgTable(
  'eval_rubric',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    version: integer('version').notNull(),
    dimensions: jsonb('dimensions').$type<RubricDimension[]>().notNull().default([]),
    active: boolean('active').notNull().default(false),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    versionIdx: uniqueIndex('eval_rubric_version_idx').on(table.version),
  })
);

export type EvalRubricVersion = typeof evalRubricVersions.$inferSelect;
export type NewEvalRubricVersion = typeof evalRubricVersions.$inferInsert;

/** TRAIN builds the judge's prompt; HELDOUT only ever measures it (CS6). */
export const CLINICAL_LABEL_SPLITS = ['TRAIN', 'HELDOUT'] as const;
export type ClinicalLabelSplit = (typeof CLINICAL_LABEL_SPLITS)[number];

export const CLINICAL_LABEL_STATUSES = ['draft', 'complete'] as const;
export type ClinicalLabelStatus = (typeof CLINICAL_LABEL_STATUSES)[number];

// Nadine's scale (2026-08-24): a QUALITY ladder, not bug-triage priorities.
// P0/P1/P2 were engineering shorthand that meant nothing at the bedside, and
// "rough" described delivery when the real gap is completeness — a probe that
// happened but did not go deep enough. `unsafe`→`missed`→`partial`→`thorough`
// runs worst to best; `exemplar` stays a separate star because it is what the
// judge trains on (deriveExemplars filters that exact value), and `note` is an
// ungraded observation. Both stay last so the graded ladder keeps its order.
//
// P0/P1/P2 remain readable for labels recorded before the rename — nothing
// rewrites history — and map unsafe/missed/partial respectively.
export const TURN_ANNOTATION_SEVERITIES = [
  'unsafe',
  'missed',
  'partial',
  'thorough',
  'exemplar',
  'note',
  // Legacy (pre-2026-08-24) values, still valid on stored labels.
  'P0',
  'P1',
  'P2',
] as const;
export type TurnAnnotationSeverity = (typeof TURN_ANNOTATION_SEVERITIES)[number];

export type TurnAnnotation = {
  turn_idx: number;
  severity: TurnAnnotationSeverity;
  text: string;
  audio_ref: string | null;
};

export const clinicalLabels = pgTable(
  'clinical_labels',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scenarioId: uuid('scenario_id').references(() => evalScenarios.id, { onDelete: 'set null' }),
    callSid: varchar('call_sid', { length: 34 }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    labelerUserId: uuid('labeler_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** For imported labels whose labeler has no user row (e.g. "nadine.jawad"). */
    labelerName: varchar('labeler_name', { length: 120 }),
    rubricVersion: integer('rubric_version').notNull().default(0),
    split: varchar('split', { length: 10 }).$type<ClinicalLabelSplit>().notNull().default('TRAIN'),
    /** {"escalation_judgment":"correct", ...} keyed by rubric dimension key. */
    verdicts: jsonb('verdicts').$type<Record<string, string>>().notNull().default({}),
    /** {"ht1":"surfaced"|"partial"|"missed", ...} keyed by hidden-truth id. */
    hiddenTruthResults: jsonb('hidden_truth_results')
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    expectedTier: varchar('expected_tier', { length: 20 }),
    actualTier: varchar('actual_tier', { length: 20 }),
    /** Overall 1–5. */
    overall: integer('overall'),
    turnAnnotations: jsonb('turn_annotations').$type<TurnAnnotation[]>().notNull().default([]),
    wouldHaveSaidText: text('would_have_said_text'),
    wouldHaveSaidAudioRef: varchar('would_have_said_audio_ref', { length: 300 }),
    status: varchar('status', { length: 20 })
      .$type<ClinicalLabelStatus>()
      .notNull()
      .default('draft'),
    /** Stable identity of an imported label — golden-import idempotency key. */
    sourceKey: varchar('source_key', { length: 160 }),
    /**
     * Which named studio session captured this label (0101). Null for labels
     * captured before sessions existed and for offline/golden imports — those
     * belong to the corpus but to no sitting.
     */
    studioSessionId: uuid('studio_session_id'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sourceKeyIdx: uniqueIndex('clinical_labels_source_key_idx').on(table.sourceKey),
    scenarioIdx: index('clinical_labels_scenario_idx').on(table.scenarioId, table.createdAt),
    splitIdx: index('clinical_labels_split_idx').on(table.split, table.rubricVersion),
    labelerIdx: index('clinical_labels_labeler_idx').on(table.labelerUserId, table.createdAt),
    studioSessionIdx: index('clinical_labels_studio_session_idx').on(table.studioSessionId),
  })
);

export type ClinicalLabel = typeof clinicalLabels.$inferSelect;
export type NewClinicalLabel = typeof clinicalLabels.$inferInsert;

export const CLINICAL_STUDIO_SESSION_STATUSES = ['active', 'archived'] as const;
export type ClinicalStudioSessionStatus = (typeof CLINICAL_STUDIO_SESSION_STATUSES)[number];

/**
 * A named review session (0101): one clinician's sitting at the studio.
 *
 * Before this table "session" was a single implicit queue computed over EVERY
 * label in the database, so two clinicians shared one progress bar. A session
 * row makes that scope explicit and repeatable: it is owned by one clinician,
 * carries its own name, and every label captured while it is the active
 * session is stamped with its id — so progress is counted from the labels of
 * THIS session rather than from the whole corpus.
 *
 * Sessions are additive, never destructive. Archiving one hides it from the
 * switcher; the labels it produced stay in the corpus and keep feeding the
 * judge, exactly as before. Labels with a null session_id are pre-0101 work
 * and remain valid — nothing backfills them into a fabricated session.
 */
export const clinicalStudioSessions = pgTable(
  'clinical_studio_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    note: text('note'),
    status: varchar('status', { length: 20 })
      .$type<ClinicalStudioSessionStatus>()
      .notNull()
      .default('active'),
    /** Rubric version in force when the session was opened — provenance. */
    rubricVersion: integer('rubric_version').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    ownerIdx: index('clinical_studio_sessions_owner_idx').on(table.ownerUserId, table.createdAt),
    statusIdx: index('clinical_studio_sessions_status_idx').on(table.status, table.createdAt),
  })
);

export type ClinicalStudioSession = typeof clinicalStudioSessions.$inferSelect;
export type NewClinicalStudioSession = typeof clinicalStudioSessions.$inferInsert;

export const CLINICAL_REVIEW_CALL_STATUSES = ['in_progress', 'ready', 'failed'] as const;
export type ClinicalReviewCallStatus = (typeof CLINICAL_REVIEW_CALL_STATUSES)[number];

/**
 * Clinical Studio session record (0091, CS2): one row per "Call me as this
 * patient" tap. Stamps scenario_id + rubric_version + git SHA onto the
 * launched streaming session; tracks in_progress → ready (transcript landed);
 * records whether the hidden-truth card was revealed (blind-recall audit).
 */
export const clinicalReviewCalls = pgTable(
  'clinical_review_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scenarioId: uuid('scenario_id')
      .notNull()
      .references(() => evalScenarios.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    requestedByUserId: uuid('requested_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** The reviewer's number the call was placed to (E.164). */
    dialedPhone: varchar('dialed_phone', { length: 20 }).notNull(),
    streamingSessionId: uuid('streaming_session_id').references(() => streamingSessions.id, {
      onDelete: 'set null',
    }),
    callSid: varchar('call_sid', { length: 34 }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    /** Rubric version active at call time — what the review is scored against. */
    rubricVersion: integer('rubric_version').notNull().default(0),
    /** Deploy provenance: which build of Heather took the call. */
    gitSha: varchar('git_sha', { length: 40 }),
    revealUsed: boolean('reveal_used').notNull().default(false),
    /** Which named studio session this call was placed from (0101). */
    studioSessionId: uuid('studio_session_id'),
    status: varchar('status', { length: 20 })
      .$type<ClinicalReviewCallStatus>()
      .notNull()
      .default('in_progress'),
    error: text('error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    scenarioIdx: index('clinical_review_calls_scenario_idx').on(table.scenarioId, table.createdAt),
    requesterIdx: index('clinical_review_calls_requester_idx').on(
      table.requestedByUserId,
      table.createdAt
    ),
    statusIdx: index('clinical_review_calls_status_idx').on(table.status, table.createdAt),
    sessionIdx: index('clinical_review_calls_session_idx').on(table.streamingSessionId),
    studioSessionIdx: index('clinical_review_calls_studio_session_idx').on(table.studioSessionId),
  })
);

export type ClinicalReviewCall = typeof clinicalReviewCalls.$inferSelect;
export type NewClinicalReviewCall = typeof clinicalReviewCalls.$inferInsert;

// ============================================================================
// Jev second reader (migration 0103)
// ============================================================================

export type SecondReaderDecisionMode = 'shadow' | 'live';
export type SecondReaderDecisionStatus = 'ok' | 'timeout' | 'error' | 'skipped';

/**
 * One row per turn the second reader looked at, shadow included. Holds
 * probabilities and the decision only: `turnHash` is a sha256 of the turn, the
 * turn text itself is never stored here (it already lives on the transcript).
 */
export const secondReaderDecisions = pgTable(
  'second_reader_decisions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    conversationId: varchar('conversation_id', { length: 100 }),
    channel: varchar('channel', { length: 10 }).notNull(), // voice | sms | web
    turnRole: varchar('turn_role', { length: 10 }).notNull(), // patient | assistant
    turnHash: varchar('turn_hash', { length: 64 }).notNull(), // sha256 of the turn text, never the text
    language: varchar('language', { length: 5 }),
    mode: varchar('mode', { length: 10 }).$type<SecondReaderDecisionMode>().notNull(),
    status: varchar('status', { length: 20 }).$type<SecondReaderDecisionStatus>().notNull(),
    model: varchar('model', { length: 40 }),
    configVersion: varchar('config_version', { length: 40 }).notNull(),
    latencyMs: integer('latency_ms'),
    inputTokens: integer('input_tokens'),
    answers: jsonb('answers'), // probabilities only
    decision: jsonb('decision').notNull(), // SecondReaderDecision | AssistantTurnFlags
    primaryOutcome: jsonb('primary_outcome'), // what Heather/listener/regex did, when known
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    patientCreatedIdx: index('second_reader_decisions_patient_created_idx').on(
      table.patientId,
      table.createdAt
    ),
    transcriptIdx: index('second_reader_decisions_transcript_idx').on(table.transcriptId),
  })
);

export type SecondReaderDecisionRow = typeof secondReaderDecisions.$inferSelect;
export type NewSecondReaderDecisionRow = typeof secondReaderDecisions.$inferInsert;

/**
 * Judge-at-volume (CS8): the judge's verdicts on REAL patient conversations.
 *
 * The studio measures the judge against a clinician on a handful of heldout
 * scenario calls. This is the other half: once that agreement is good enough
 * on a dimension, the judge scores calls nobody sat through, and the clinician
 * spot-checks a sample instead of listening to everything.
 *
 * These are deliberately NOT `clinical_labels` rows. That table means "a human
 * judged this", and the TRAIN/HELDOUT firewall depends on it meaning exactly
 * that — a model verdict in there would eventually train the judge on its own
 * output. Nothing here can ever build a judge prompt.
 */
export const JUDGE_SCORE_REVIEW_STATUSES = [
  'unreviewed',
  'confirmed',
  'overridden',
  'dismissed',
] as const;
export type JudgeScoreReviewStatus = (typeof JUDGE_SCORE_REVIEW_STATUSES)[number];

/** Why this transcript was scored — a census and a sample are different claims. */
export const JUDGE_SCORE_SELECTION_REASONS = ['sampled', 'backfill', 'manual'] as const;
export type JudgeScoreSelectionReason = (typeof JUDGE_SCORE_SELECTION_REASONS)[number];

export const judgeProductionScores = pgTable(
  'judge_production_scores',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transcriptId: uuid('transcript_id')
      .notNull()
      .references(() => transcripts.id, { onDelete: 'cascade' }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    /** Denormalized: a trend must not lose history when a patient row changes. */
    organizationId: uuid('organization_id'),
    channel: varchar('channel', { length: 10 }),

    rubricVersion: integer('rubric_version').notNull(),
    judgeVersion: integer('judge_version').notNull(),
    model: varchar('model', { length: 100 }).notNull(),
    /** sha256 of the exact prompt — different hash, different measurement. */
    promptHash: varchar('prompt_hash', { length: 64 }).notNull(),

    verdicts: jsonb('verdicts').$type<Record<string, string>>().notNull().default({}),
    unscoredDimensions: jsonb('unscored_dimensions').$type<string[]>().notNull().default([]),

    selectionReason: varchar('selection_reason', { length: 40 })
      .$type<JudgeScoreSelectionReason>()
      .notNull()
      .default('sampled'),

    reviewStatus: varchar('review_status', { length: 20 })
      .$type<JudgeScoreReviewStatus>()
      .notNull()
      .default('unreviewed'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: timestamp('reviewed_at'),
    reviewerVerdicts: jsonb('reviewer_verdicts').$type<Record<string, string>>().notNull().default({}),
    reviewerNote: text('reviewer_note'),

    latencyMs: integer('latency_ms'),
    error: text('error'),

    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    transcriptConfigIdx: uniqueIndex('judge_production_scores_transcript_config_idx').on(
      table.transcriptId,
      table.judgeVersion,
      table.rubricVersion,
      table.promptHash
    ),
    orgCreatedIdx: index('judge_production_scores_org_created_idx').on(
      table.organizationId,
      table.createdAt
    ),
    reviewIdx: index('judge_production_scores_review_idx').on(
      table.reviewStatus,
      table.createdAt
    ),
    patientIdx: index('judge_production_scores_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type JudgeProductionScore = typeof judgeProductionScores.$inferSelect;
export type NewJudgeProductionScore = typeof judgeProductionScores.$inferInsert;

// ─── ED knowledge bank answers + content gaps (0110, FEATURE_ED_KNOWLEDGE_BANK) ───

export const ED_KNOWLEDGE_OUTCOMES = [
  'answered',
  'red_flag_first',
  'content_gap',
  'interaction_answered',
  'interaction_deferred',
  'medication_change_deferred',
  'assessment_red',
  'assessment_yellow',
  'assessment_green',
  'assessment_unclear',
] as const;
export type EdKnowledgeOutcome = (typeof ED_KNOWLEDGE_OUTCOMES)[number];

/** Outcomes that are content gaps: nothing Heather may use answered the question. */
export const ED_CONTENT_GAP_OUTCOMES: readonly EdKnowledgeOutcome[] = ['content_gap', 'interaction_deferred'];

export const edKnowledgeAnswers = pgTable(
  'ed_knowledge_answers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    organizationId: uuid('organization_id'),
    transcriptId: uuid('transcript_id'),
    sessionId: varchar('session_id', { length: 120 }),
    episodeKey: varchar('episode_key', { length: 120 }),
    channel: varchar('channel', { length: 10 }).notNull(),
    turnRef: varchar('turn_ref', { length: 160 }),
    kind: varchar('kind', { length: 20 }).$type<'question' | 'assessment'>().notNull().default('question'),
    questionText: text('question_text').notNull(),
    conditions: jsonb('conditions').$type<string[]>().notNull().default([]),
    outcome: varchar('outcome', { length: 40 }).$type<EdKnowledgeOutcome>().notNull(),
    sourceIds: jsonb('source_ids').$type<string[]>().notNull().default([]),
    attemptedSources: jsonb('attempted_sources').$type<string[]>().notNull().default([]),
    redFlagTier: varchar('red_flag_tier', { length: 10 }),
    redFlagMatches: jsonb('red_flag_matches').$type<Array<{ id: string; concept: string; tier: string }>>().notNull().default([]),
    redFlagsCleared: boolean('red_flags_cleared').notNull().default(false),
    classifier: varchar('classifier', { length: 80 }),
    kbVersion: varchar('kb_version', { length: 40 }).notNull(),
    /** 0111: the patient's overall trend on an assessment — drives the adaptive cadence. */
    symptomTrend: varchar('symptom_trend', { length: 10 }).$type<'WORSE' | 'SAME' | 'BETTER' | 'RESOLVED'>(),
    gapStatus: varchar('gap_status', { length: 20 }).$type<'open' | 'answered' | 'dismissed'>(),
    approvedAnswer: text('approved_answer'),
    approvedBy: varchar('approved_by', { length: 120 }),
    approvedAt: timestamp('approved_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    orgCreatedIdx: index('ed_knowledge_answers_org_created_idx').on(table.organizationId, table.createdAt),
    outcomeIdx: index('ed_knowledge_answers_outcome_idx').on(table.outcome, table.createdAt),
    patientIdx: index('ed_knowledge_answers_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type EdKnowledgeAnswer = typeof edKnowledgeAnswers.$inferSelect;
export type NewEdKnowledgeAnswer = typeof edKnowledgeAnswers.$inferInsert;

// ─── Teach-back v2 topics + activity types (0111) ───

/** Fixed topic enum, taken from the discharge document's sections. */
export const TEACH_BACK_TOPICS = [
  'DIAGNOSIS_AND_UNCERTAINTY',
  'RETURN_PRECAUTIONS',
  'MEDICATIONS_START',
  'MEDICATIONS_CHANGE_STOP',
  'HOME_CARE',
  'FOLLOW_UP_APPOINTMENTS',
  'PENDING_RESULTS',
] as const;
export type TeachBackTopic = (typeof TEACH_BACK_TOPICS)[number];

export const ACTIVITY_TYPES = [
  'EDUCATION',
  'CARE_COORDINATION',
  'NAVIGATION',
  'SYMPTOM_ASSESSMENT',
  'MED_RECONCILIATION',
  'SDOH',
  'ESCALATION',
  'DOCUMENTATION',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const ED_EPISODE_CLOSURE_STATUSES = ['pending_review', 'approved', 'returned'] as const;
export type EdEpisodeClosureStatus = (typeof ED_EPISODE_CLOSURE_STATUSES)[number];

export const edEpisodeClosures = pgTable(
  'ed_episode_closures',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    episodeKey: varchar('episode_key', { length: 120 }).notNull(),
    note: jsonb('note').$type<Record<string, unknown>>().notNull(),
    reason: varchar('reason', { length: 40 }).notNull(),
    status: varchar('status', { length: 20 }).$type<EdEpisodeClosureStatus>().notNull().default('pending_review'),
    reviewedByUserId: uuid('reviewed_by_user_id'),
    reviewedAt: timestamp('reviewed_at'),
    reviewerNote: text('reviewer_note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    episodeIdx: uniqueIndex('ed_episode_closures_episode_idx').on(table.patientId, table.episodeKey),
    statusIdx: index('ed_episode_closures_status_idx').on(table.status, table.createdAt),
  })
);
export type EdEpisodeClosure = typeof edEpisodeClosures.$inferSelect;
export type NewEdEpisodeClosure = typeof edEpisodeClosures.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// Close the loop (0113; FEATURE_CARE_LOOPS / FEATURE_EHR_FHIR / FEATURE_PRIOR_AUTH,
// all off). Plan: CLOSE_THE_LOOP_CLAUDE_CODE_PLAN_2026-09-26.md §5.4.
// ─────────────────────────────────────────────────────────────────────────────

export const CARE_LOOP_KINDS = [
  'followup_visit',
  'prescription_fill',
  'prior_auth',
  'referral_received',
  'dme_delivery',
  'home_health_start',
  'pending_result',
  'records_to_pcp',
  'coverage_active',
  'transport',
  'instructions_understood',
] as const;
export type CareLoopKind = (typeof CARE_LOOP_KINDS)[number];

export const CARE_LOOP_STATUSES = [
  'open',
  'working',
  'waiting_external',
  'handed_off',
  'closed_verified',
  'closed_reported',
  'waived',
  'cancelled',
] as const;
export type CareLoopStatus = (typeof CARE_LOOP_STATUSES)[number];
export type CareLoopOwner = 'heather' | 'care_team' | 'patient';
export type CareLoopSource = 'ehr' | 'discharge_summary' | 'heather' | 'care_team';
export type CareLoopVerifiedBy =
  | 'ehr'
  | 'payer'
  | 'third_party_call'
  | 'care_team'
  | 'teach_back'
  | 'patient_report';

/** How a loop closed, and on what evidence. `evidenceKey` is a template key, never free text. */
export interface CareLoopClosure {
  verifiedBy: CareLoopVerifiedBy;
  evidenceKey: string;
  at: string;
  refType?: string | null;
  refId?: string | null;
}

/** One rung tried. `note` is a template key or short machine reason — never patient text. */
export interface CareLoopAttempt {
  at: string;
  rung: string;
  outcome: string;
  note?: string;
}

export type EhrVendor = 'hapi_local' | 'epic' | 'oracle' | 'smart_sandbox' | 'fhir_generic';
export type EhrAuthMode = 'none' | 'smart_backend';
export type EhrWriteMode = 'off' | 'export' | 'fhir';
export type EhrConnectionStatus = 'active' | 'paused' | 'error';
export type EhrEncounterClass = 'inpatient' | 'emergency' | 'observation' | 'other';
export type EhrIngestStatus = 'awaiting_enrollment' | 'ingested' | 'skipped' | 'error';
export type PatientCoverageSource = 'ehr_coverage' | 'registration' | 'care_team';
export type PatientCoverageStatus = 'active' | 'inactive' | 'unknown';
export type IntegrationVendor = 'fhir' | 'stedi' | 'pas' | 'fax';

/**
 * EHR connections (0113, FEATURE_EHR_FHIR): one FHIR R4 server per row.
 * `privateKeyEnvName` is the NAME of an env var matching
 * ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$ (a DB CHECK and the auth module both enforce
 * it) — never a key. `writeMode: 'fhir'` is honoured only for hosts on
 * EHR_WRITE_ALLOWED_HOSTS. `pollClaimedAt` is the compare-and-set claim so the
 * cron route and the in-process pass never poll the same connection twice.
 */
export const ehrConnections = pgTable(
  'ehr_connections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    label: varchar('label', { length: 120 }).notNull(),
    vendor: varchar('vendor', { length: 30 }).$type<EhrVendor>().notNull(),
    fhirBaseUrl: text('fhir_base_url').notNull(),
    authMode: varchar('auth_mode', { length: 20 }).$type<EhrAuthMode>().notNull().default('none'),
    clientId: varchar('client_id', { length: 200 }),
    privateKeyEnvName: varchar('private_key_env_name', { length: 120 }),
    tokenUrl: text('token_url'),
    scopes: text('scopes'),
    writeMode: varchar('write_mode', { length: 20 }).$type<EhrWriteMode>().notNull().default('off'),
    dischargeDocTypeCodes: jsonb('discharge_doc_type_codes').$type<string[]>().notNull().default(['18842-5']),
    pollEnabled: boolean('poll_enabled').notNull().default(false),
    pollIntervalMinutes: integer('poll_interval_minutes').notNull().default(15),
    lastPolledAt: timestamp('last_polled_at'),
    pollClaimedAt: timestamp('poll_claimed_at'),
    status: varchar('status', { length: 20 }).$type<EhrConnectionStatus>().notNull().default('active'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    orgIdx: index('ehr_connections_org_idx').on(table.organizationId, table.status),
  })
);

/**
 * FHIR id → MedComm patient (0113). `patientId` is NULL while the person is not
 * enrolled: ingest never creates a patients row (every patients row is a
 * consented enrollment other sweeps may contact); enrollment links it.
 */
export const patientExternalIds = pgTable(
  'patient_external_ids',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => ehrConnections.id, { onDelete: 'cascade' }),
    resourceType: varchar('resource_type', { length: 40 }).notNull(),
    externalId: varchar('external_id', { length: 200 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    linkedAt: timestamp('linked_at'),
  },
  (table) => ({
    connExtIdx: uniqueIndex('patient_external_ids_conn_ext_idx').on(
      table.connectionId,
      table.resourceType,
      table.externalId
    ),
    patientIdx: index('patient_external_ids_patient_idx').on(table.patientId),
  })
);

/**
 * One discharge per (connection, encounter) — the episode for care loops (0113).
 * `facts` is the mapped DischargeFacts (packages/common/src/discharge-facts-types.ts);
 * it never carries a member id. `patientId` is NULL while awaiting enrollment.
 */
export const ehrEncounters = pgTable(
  'ehr_encounters',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => ehrConnections.id, { onDelete: 'cascade' }),
    patientExternalId: varchar('patient_external_id', { length: 200 }).notNull(),
    externalEncounterId: varchar('external_encounter_id', { length: 200 }).notNull(),
    encounterClass: varchar('encounter_class', { length: 20 }).$type<EhrEncounterClass>().notNull().default('other'),
    dischargedAt: timestamp('discharged_at'),
    facilityLabel: varchar('facility_label', { length: 200 }),
    bundleSha256: varchar('bundle_sha256', { length: 64 }),
    facts: jsonb('facts').$type<Record<string, unknown>>(),
    ingestStatus: varchar('ingest_status', { length: 30 }).$type<EhrIngestStatus>().notNull().default('awaiting_enrollment'),
    ingestError: text('ingest_error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    connEncIdx: uniqueIndex('ehr_encounters_conn_enc_idx').on(table.connectionId, table.externalEncounterId),
    patientIdx: index('ehr_encounters_patient_idx').on(table.patientId),
    statusIdx: index('ehr_encounters_status_idx').on(table.ingestStatus, table.createdAt),
  })
);

/**
 * Coverage from the chart (0113). Member id, group number and subscriber DOB are
 * secret-box envelopes under PHI_FIELD_ENCRYPTION_KEY — written and read only
 * through patient-coverage-repository.ts (no plaintext fallback). `benefits`
 * holds normalized booleans/amounts, never a raw eligibility response.
 */
export const patientCoverages = pgTable(
  'patient_coverages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    ehrEncounterId: uuid('ehr_encounter_id').references(() => ehrEncounters.id, { onDelete: 'set null' }),
    source: varchar('source', { length: 30 }).$type<PatientCoverageSource>().notNull(),
    externalCoverageId: varchar('external_coverage_id', { length: 200 }),
    payerName: varchar('payer_name', { length: 200 }),
    clearinghousePayerId: varchar('clearinghouse_payer_id', { length: 40 }),
    payerClass: varchar('payer_class', { length: 20 }).$type<CoveragePayerClass>(),
    planLabel: varchar('plan_label', { length: 200 }),
    isMedicareAdvantage: boolean('is_medicare_advantage'),
    memberIdEnc: text('member_id_enc'),
    groupNumberEnc: text('group_number_enc'),
    subscriberDobEnc: text('subscriber_dob_enc'),
    isPrimary: boolean('is_primary').notNull().default(true),
    periodEnd: date('period_end'),
    lastCheckedAt: timestamp('last_checked_at'),
    lastStatus: varchar('last_status', { length: 20 }).$type<PatientCoverageStatus>().notNull().default('unknown'),
    benefits: jsonb('benefits').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index('patient_coverages_patient_idx').on(table.patientId, table.isPrimary),
    externalIdx: uniqueIndex('patient_coverages_external_idx').on(table.patientId, table.externalCoverageId),
  })
);

/**
 * Care loops (0113, FEATURE_CARE_LOOPS): one discharge obligation per
 * (episodeKey, specKey) — ingest is idempotent on that pair.
 *
 * `status` has ONE writer: packages/triage/src/care-loop-state.ts (edge matrix +
 * compare-and-set on `version`). `details`, `attempts`, `closure`,
 * `patientAsks` and `reopenCount` are written through the same module. Never
 * update them from a route, a runner or another repository method.
 */
export const careLoops = pgTable(
  'care_loops',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    ehrEncounterId: uuid('ehr_encounter_id').references(() => ehrEncounters.id, { onDelete: 'set null' }),
    episodeKey: varchar('episode_key', { length: 200 }).notNull(),
    specKey: varchar('spec_key', { length: 200 }).notNull(),
    kind: varchar('kind', { length: 40 }).$type<CareLoopKind>().notNull(),
    titleKey: varchar('title_key', { length: 80 }).notNull(),
    titleParams: jsonb('title_params').$type<Record<string, string>>().notNull().default({}),
    status: varchar('status', { length: 30 }).$type<CareLoopStatus>().notNull().default('open'),
    owner: varchar('owner', { length: 20 }).$type<CareLoopOwner>().notNull().default('heather'),
    dueBy: timestamp('due_by'),
    nextCheckAt: timestamp('next_check_at'),
    source: varchar('source', { length: 30 }).$type<CareLoopSource>().notNull(),
    externalRef: jsonb('external_ref').$type<{ resourceType: string; id: string } | null>(),
    followupRequirementId: uuid('followup_requirement_id'),
    medicationId: uuid('medication_id'),
    coordinatorRequestId: uuid('coordinator_request_id'),
    dependsOnLoopId: uuid('depends_on_loop_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    closure: jsonb('closure').$type<CareLoopClosure | null>(),
    patientAsks: integer('patient_asks').notNull().default(0),
    reopenCount: integer('reopen_count').notNull().default(0),
    attempts: jsonb('attempts').$type<CareLoopAttempt[]>().notNull().default([]),
    version: integer('version').notNull().default(0),
    handoffActionId: uuid('handoff_action_id'),
    statusChangedAt: timestamp('status_changed_at').notNull().defaultNow(),
    closedAt: timestamp('closed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    episodeSpecIdx: uniqueIndex('care_loops_episode_spec_idx').on(table.episodeKey, table.specKey),
    patientStatusIdx: index('care_loops_patient_status_idx').on(table.patientId, table.status),
    dueIdx: index('care_loops_due_idx').on(table.status, table.nextCheckAt),
  })
);

/**
 * Audit of every call to an outside system (0113). No payloads: vendor,
 * operation, status, latency and a sha256 of the request only. The repository
 * exposes insert(auditObject) and nothing that accepts a body.
 */
export const integrationCalls = pgTable(
  'integration_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    at: timestamp('at').notNull().defaultNow(),
    vendor: varchar('vendor', { length: 20 }).$type<IntegrationVendor>().notNull(),
    connectionId: uuid('connection_id').references(() => ehrConnections.id, { onDelete: 'set null' }),
    operation: varchar('operation', { length: 80 }).notNull(),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    careLoopId: uuid('care_loop_id').references(() => careLoops.id, { onDelete: 'set null' }),
    ok: boolean('ok').notNull(),
    httpStatus: integer('http_status'),
    latencyMs: integer('latency_ms'),
    errorCode: varchar('error_code', { length: 40 }),
    correlationId: varchar('correlation_id', { length: 80 }),
    requestSha256: varchar('request_sha256', { length: 64 }),
  },
  (table) => ({
    vendorAtIdx: index('integration_calls_at_idx').on(table.vendor, table.at),
    patientIdx: index('integration_calls_patient_idx').on(table.patientId, table.at),
  })
);

export type EhrConnection = typeof ehrConnections.$inferSelect;
export type NewEhrConnection = typeof ehrConnections.$inferInsert;
export type PatientExternalId = typeof patientExternalIds.$inferSelect;
export type NewPatientExternalId = typeof patientExternalIds.$inferInsert;
export type EhrEncounter = typeof ehrEncounters.$inferSelect;
export type NewEhrEncounter = typeof ehrEncounters.$inferInsert;
export type PatientCoverage = typeof patientCoverages.$inferSelect;
export type NewPatientCoverage = typeof patientCoverages.$inferInsert;
export type CareLoop = typeof careLoops.$inferSelect;
export type NewCareLoop = typeof careLoops.$inferInsert;
export type IntegrationCall = typeof integrationCalls.$inferSelect;
export type NewIntegrationCall = typeof integrationCalls.$inferInsert;

/**
 * Live task checklist (0114, FEATURE_CALL_TASK_CHECKLIST). One row per task
 * Heather branched into on a call: an alert, a logged weight, the next call
 * scheduled, a discharge-plan update. Keyed (session_id, task_key); a second
 * call of the same tool for the same item is another try at the same row.
 *
 * ONE WRITER: apps/api/src/lib/call-tasks/tracker.ts, through
 * callTaskRepository.upsertSnapshot, which only accepts a higher `version`
 * (fire-and-forget writes can land out of order; the newest state wins).
 *
 * No free text: label and status come from fixed tables in
 * apps/api/src/lib/call-tasks/model.ts; `detail` is a short item name, capped,
 * with long digit runs removed. Tool arguments and results are never stored.
 */
export type CallTaskStatusValue = 'pending' | 'done' | 'failed';

export const callTasks = pgTable(
  'call_tasks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    sessionId: varchar('session_id', { length: 120 }).notNull(),
    channel: varchar('channel', { length: 10 }).notNull(),
    taskKey: varchar('task_key', { length: 80 }).notNull(),
    toolName: varchar('tool_name', { length: 80 }).notNull(),
    label: varchar('label', { length: 120 }).notNull(),
    detail: varchar('detail', { length: 160 }),
    status: varchar('status', { length: 20 }).$type<CallTaskStatusValue>().notNull(),
    reason: varchar('reason', { length: 40 }).notNull(),
    level: varchar('level', { length: 20 }),
    attempts: integer('attempts').notNull().default(1),
    failures: integer('failures').notNull().default(0),
    refType: varchar('ref_type', { length: 40 }),
    refId: uuid('ref_id'),
    version: integer('version').notNull().default(1),
    startedAt: timestamp('started_at').notNull().defaultNow(),
    finishedAt: timestamp('finished_at'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sessionTaskIdx: uniqueIndex('call_tasks_session_task_idx').on(table.sessionId, table.taskKey),
    patientStartedIdx: index('call_tasks_patient_started_idx').on(table.patientId, table.startedAt),
  })
);

export type CallTask = typeof callTasks.$inferSelect;
export type NewCallTask = typeof callTasks.$inferInsert;

// ============================================================================
// LLM usage events (migration 0115, LLM cost plan 2026-09-29 Phase 0.3)
// One row per OpenAI model call. Counts and ids only, never text. Written only
// by apps/api/src/lib/llm-usage-db-sink.ts. No FKs, no retention delete.
// ============================================================================

export const llmUsageEvents = pgTable(
  'llm_usage_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    feature: varchar('feature', { length: 60 }).notNull(),
    role: varchar('role', { length: 30 }).notNull(),
    model: varchar('model', { length: 80 }).notNull(),
    reasoningEffort: varchar('reasoning_effort', { length: 20 }),
    keyRole: varchar('key_role', { length: 20 }).notNull().default('primary'),
    status: varchar('status', { length: 20 }).notNull().default('ok'),
    inputTokens: integer('input_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens').notNull().default(0),
    inputAudioTokens: integer('input_audio_tokens').notNull().default(0),
    cachedAudioTokens: integer('cached_audio_tokens').notNull().default(0),
    outputAudioTokens: integer('output_audio_tokens').notNull().default(0),
    finishReason: varchar('finish_reason', { length: 40 }),
    emptyOutput: boolean('empty_output').notNull().default(false),
    latencyMs: integer('latency_ms'),
    estimatedCostUsd: decimal('estimated_cost_usd', { precision: 12, scale: 6 }),
    sessionId: varchar('session_id', { length: 120 }),
    transcriptId: uuid('transcript_id'),
    patientId: uuid('patient_id'),
  },
  (table) => ({
    createdIdx: index('llm_usage_events_created_idx').on(table.createdAt),
    featureCreatedIdx: index('llm_usage_events_feature_created_idx').on(table.feature, table.createdAt),
    sessionIdx: index('llm_usage_events_session_idx').on(table.sessionId),
  })
);

export type LlmUsageEvent = typeof llmUsageEvents.$inferSelect;
export type NewLlmUsageEvent = typeof llmUsageEvents.$inferInsert;

// ============================================================================
// Weekly investigator report (migration 0116, FEATURE_WEEKLY_INVESTIGATOR_REPORT)
// Investigators per site, one report run per (org, patient group, week), one
// delivery per (run, email). ONE WRITER of run + delivery status:
// apps/api/src/reporting/investigator-report-sender.ts.
// ============================================================================

export type StudyInvestigatorRole = 'principal_investigator' | 'co_investigator';
export type InvestigatorPatientGroup = 'all' | 'ed' | 'ctp';
export type InvestigatorReportRunStatus = 'building' | 'ready' | 'held' | 'sent' | 'partly_sent' | 'failed';
export type InvestigatorReportHeldReason = 'baa_not_confirmed' | 'no_domain_allowlist' | 'all_recipients_skipped';
export type InvestigatorReportDeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'skipped';

export const studyInvestigators = pgTable(
  'study_investigators',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    /** Stored trimmed and lowercase. */
    email: varchar('email', { length: 254 }).notNull(),
    role: varchar('role', { length: 30 }).$type<StudyInvestigatorRole>().notNull(),
    patientGroup: varchar('patient_group', { length: 10 }).$type<InvestigatorPatientGroup>().notNull().default('all'),
    receivesWeeklyReport: boolean('receives_weekly_report').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    orgEmailActiveIdx: uniqueIndex('study_investigators_org_email_active_idx')
      .on(table.organizationId, table.email)
      .where(sql`${table.isActive}`),
    orgActiveIdx: index('study_investigators_org_active_idx').on(table.organizationId, table.isActive),
  })
);

export type StudyInvestigator = typeof studyInvestigators.$inferSelect;
export type NewStudyInvestigator = typeof studyInvestigators.$inferInsert;

export const investigatorReportRuns = pgTable(
  'investigator_report_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    patientGroup: varchar('patient_group', { length: 10 }).$type<InvestigatorPatientGroup>().notNull(),
    weekStart: timestamp('week_start').notNull(),
    weekEnd: timestamp('week_end').notNull(),
    timezone: varchar('timezone', { length: 50 }).notNull(),
    status: varchar('status', { length: 20 }).$type<InvestigatorReportRunStatus>().notNull().default('building'),
    heldReason: varchar('held_reason', { length: 40 }).$type<InvestigatorReportHeldReason>(),
    /** Patient ids, initials and rule-checked summaries only; names are looked up at render time. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown> | null>(),
    patientCount: integer('patient_count').notNull().default(0),
    claimedAt: timestamp('claimed_at'),
    builtAt: timestamp('built_at'),
    sentAt: timestamp('sent_at'),
    /** Short, never PHI. */
    error: varchar('error', { length: 300 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    orgGroupWeekIdx: uniqueIndex('investigator_report_runs_org_group_week_idx').on(
      table.organizationId,
      table.patientGroup,
      table.weekStart
    ),
  })
);

export type InvestigatorReportRun = typeof investigatorReportRuns.$inferSelect;
export type NewInvestigatorReportRun = typeof investigatorReportRuns.$inferInsert;

export const investigatorReportDeliveries = pgTable(
  'investigator_report_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => investigatorReportRuns.id, { onDelete: 'cascade' }),
    investigatorId: uuid('investigator_id').references(() => studyInvestigators.id, { onDelete: 'set null' }),
    /** Copied at send time. */
    email: varchar('email', { length: 254 }).notNull(),
    status: varchar('status', { length: 20 }).$type<InvestigatorReportDeliveryStatus>().notNull().default('queued'),
    skipReason: varchar('skip_reason', { length: 40 }),
    attempts: integer('attempts').notNull().default(0),
    providerMessageId: varchar('provider_message_id', { length: 120 }),
    /** Short, never PHI. */
    error: varchar('error', { length: 300 }),
    claimedAt: timestamp('claimed_at'),
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    runEmailIdx: uniqueIndex('investigator_report_deliveries_run_email_idx').on(table.runId, table.email),
  })
);

export type InvestigatorReportDelivery = typeof investigatorReportDeliveries.$inferSelect;
export type NewInvestigatorReportDelivery = typeof investigatorReportDeliveries.$inferInsert;

// ============================================================================
// DISCHARGE PHOTOS (0117, FEATURE_DISCHARGE_PHOTOS off)
// SQL source of truth: migrations/0117_discharge_photos.sql
//
// A patient texts photos of their discharge papers; each set is a packet. The
// facts read from the pages are PATIENT-PROVIDED and are never copied into
// patients.case_context, medications or followup_requirements.
//
// ONE WRITER of discharge_photo_packets: packages/triage/src/discharge-photos/state.ts
// (grep-enforced in scripts/__tests__/demo-dial-guard-coverage.test.ts).
// ============================================================================

export const PACKET_STATUSES = [
  'requested',
  'collecting',
  'reading',
  'ready',
  'needs_retake',
  'held',
  'failed',
  'declined',
  'expired',
  'superseded',
] as const;
export type PacketStatus = (typeof PACKET_STATUSES)[number];

export const REVIEW_STATUSES = ['unreviewed', 'reviewed', 'corrected', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export type PageIssue = 'blurry' | 'cut_off' | 'glare' | 'too_dark' | 'too_far' | 'rotated' | 'handwriting';
export type PageLegibility = 'clear' | 'partly_readable' | 'unreadable';

/** What a page read stored about the photo (never the text itself). */
export interface DischargePhotoReadQuality {
  isPaperwork: boolean;
  legibility: PageLegibility;
  issues: PageIssue[];
  pageLabel: string | null;
}

export type FactSection =
  | 'medication'
  | 'follow_up'
  | 'warning_sign'
  | 'instruction'
  | 'restriction'
  | 'diagnosis'
  | 'allergy'
  | 'hospital'
  | 'discharge_date';

export type MedDirective = 'start' | 'continue' | 'change' | 'stop' | 'unknown';

export interface PhotoFact {
  /** sha1(section + normalized text), first 10 hex characters. */
  id: string;
  section: FactSection;
  text: string;
  /** Medications only. */
  directive?: MedDirective;
  /** The first page whose text carries the fact's key tokens. */
  page?: number;
  verified: boolean;
  suspicious?: boolean;
  conflict?: { field: 'dose' | 'directive' | 'date'; chartValue: string };
  source: 'photo' | 'care_team';
}

export interface DischargePhotoFacts {
  version: 1;
  builtAt: string;
  language: 'en' | 'es' | 'other';
  pageCount: number;
  truncated: boolean;
  facts: PhotoFact[];
  droppedUnverified: number;
  suspiciousDropped: number;
  /** Never shown to the model, a text, a log line or a dashboard view. */
  nameOnPaper: string | null;
  mrnOnPaper: string | null;
}

export type PacketEventCode =
  | 'requested'
  | 'declined'
  | 'later'
  | 'page_attached'
  | 'page_over_limit'
  | 'build_started'
  | 'build_stale_reset'
  | 'built_ready'
  | 'built_needs_retake'
  | 'built_held'
  | 'built_failed'
  | 'ack_sent'
  | 'followup_sent'
  | 'followup_waiting'
  | 'followup_deferred_live_call'
  | 'followup_not_needed'
  | 'followup_skipped'
  | 'live_notice_claimed'
  | 'live_notice_spoken'
  | 'live_notice_released'
  | 'care_team_item'
  | 'reviewed'
  | 'corrected'
  | 'rejected'
  | 'identity_override'
  | 'corrected_by_care_team'
  | 'expired'
  | 'superseded';

export interface PacketEvent {
  at: string;
  code: PacketEventCode;
  from?: string;
  to?: string;
  /** 'system' | 'worker' | 'patient' | 'care_team' | a session id. Never a name. */
  by: string;
}

export const dischargePhotoPackets = pgTable(
  'discharge_photo_packets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    status: varchar('status', { length: 16 }).$type<PacketStatus>().notNull().default('requested'),
    version: integer('version').notNull().default(0),
    requestedAt: timestamp('requested_at'),
    requestedChannel: varchar('requested_channel', { length: 8 }).$type<'sms' | 'voice'>(),
    requestedSessionId: varchar('requested_session_id', { length: 64 }),
    requestedTranscriptId: uuid('requested_transcript_id'),
    /** The patient's own question, capped at 300 characters. */
    pendingQuestion: text('pending_question'),
    questionTopic: varchar('question_topic', { length: 16 }),
    questionAnsweredAt: timestamp('question_answered_at'),
    firstPageAt: timestamp('first_page_at'),
    lastPageAt: timestamp('last_page_at'),
    pageCount: integer('page_count').notNull().default(0),
    buildCount: integer('build_count').notNull().default(0),
    buildStartedAt: timestamp('build_started_at'),
    /** The new status, or the outcome's reason ('not_paperwork' | 'heic') when there is one. */
    lastBuildOutcome: varchar('last_build_outcome', { length: 16 }),
    facts: jsonb('facts').$type<DischargePhotoFacts | null>(),
    factsBuiltAt: timestamp('facts_built_at'),
    identityCheck: varchar('identity_check', { length: 12 }).$type<'matched' | 'mismatch' | 'unknown'>(),
    conflictsCount: integer('conflicts_count').notNull().default(0),
    qualityIssues: jsonb('quality_issues').$type<PageIssue[]>().notNull().default([]),
    lastAckAt: timestamp('last_ack_at'),
    followupClaimedAt: timestamp('followup_claimed_at'),
    followupStatus: varchar('followup_status', { length: 24 }),
    followupFactCount: integer('followup_fact_count'),
    lastFollowupText: text('last_followup_text'),
    lastFollowupAt: timestamp('last_followup_at'),
    liveNoticeSessionId: varchar('live_notice_session_id', { length: 64 }),
    liveNoticeClaimedAt: timestamp('live_notice_claimed_at'),
    liveNoticeSpokenAt: timestamp('live_notice_spoken_at'),
    careTeamItemId: uuid('care_team_item_id'),
    reviewStatus: varchar('review_status', { length: 12 }).$type<ReviewStatus>().notNull().default('unreviewed'),
    reviewedByUserId: uuid('reviewed_by_user_id'),
    reviewedByName: varchar('reviewed_by_name', { length: 150 }),
    reviewedAt: timestamp('reviewed_at'),
    reviewNote: text('review_note'),
    correctedFacts: jsonb('corrected_facts').$type<DischargePhotoFacts | null>(),
    events: jsonb('events').$type<PacketEvent[]>().notNull().default([]),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index('discharge_photo_packets_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type DischargePhotoPacket = typeof dischargePhotoPackets.$inferSelect;
export type NewDischargePhotoPacket = typeof dischargePhotoPackets.$inferInsert;

/** One row each time staff open a patient photo. No FKs: the audit outlives the photo. */
export const patientPhotoViewAudits = pgTable('patient_photo_view_audits', {
  id: uuid('id').defaultRandom().primaryKey(),
  messageMediaId: uuid('message_media_id').notNull(),
  patientId: uuid('patient_id').notNull(),
  userId: uuid('user_id'),
  organizationId: uuid('organization_id'),
  ipAddress: varchar('ip_address', { length: 64 }),
  userAgent: varchar('user_agent', { length: 300 }),
  viewedAt: timestamp('viewed_at').notNull().defaultNow(),
});

export type PatientPhotoViewAudit = typeof patientPhotoViewAudits.$inferSelect;
export type NewPatientPhotoViewAudit = typeof patientPhotoViewAudits.$inferInsert;

// ============================================================================
// Restart patient journey (admin only, no flag)
// SQL source of truth: migrations/0118_patient_journey_restarts.sql
// One audit row per restart; ids only. Written only by
// apps/api/src/lib/restart-journey.ts. Nothing about a restart deletes history.
// ============================================================================

export const patientJourneyRestarts = pgTable(
  'patient_journey_restarts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    restartedByUserId: uuid('restarted_by_user_id'),
    restartedByName: varchar('restarted_by_name', { length: 150 }),
    reason: text('reason'),
    templateId: uuid('template_id'),
    oldProtocolIds: jsonb('old_protocol_ids').$type<string[]>().notNull().default([]),
    newProtocolId: uuid('new_protocol_id'),
    closedEscalationIds: jsonb('closed_escalation_ids').$type<string[]>().notNull().default([]),
    closedPendingItemIds: jsonb('closed_pending_item_ids').$type<string[]>().notNull().default([]),
    withdrawnVerificationIds: jsonb('withdrawn_verification_ids').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    // SQL index is (patient_id, created_at DESC).
    patientCreatedIdx: index('patient_journey_restarts_patient_created_idx').on(table.patientId, table.createdAt),
  })
);

export type PatientJourneyRestart = typeof patientJourneyRestarts.$inferSelect;
export type NewPatientJourneyRestart = typeof patientJourneyRestarts.$inferInsert;

// ============================================================================
// Stop all outreach for one patient (admin only, no flag)
// SQL source of truth: migrations/0123_patient_outreach_stops.sql
// One row per stop; open while resumed_at IS NULL (at most one open row per
// patient). Written only by apps/api/src/lib/patient-outreach-stop.ts; read on
// every automated contact by packages/storage/src/lib/patient-outreach-stop.ts.
// ============================================================================

/** What else a stop closed besides protocols, by fixed key. Counts only. */
export type PatientOutreachStopClosedCounts = Partial<
  Record<
    'touchpoints' | 'appointmentFollowups' | 'careLoops' | 'coordinatorRequests' | 'campaignInterventions',
    number
  >
>;

export const patientOutreachStops = pgTable(
  'patient_outreach_stops',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    stoppedAt: timestamp('stopped_at').notNull().defaultNow(),
    stoppedByUserId: uuid('stopped_by_user_id'),
    stoppedByName: varchar('stopped_by_name', { length: 150 }),
    reason: text('reason'),
    cancelledProtocolIds: jsonb('cancelled_protocol_ids').$type<string[]>().notNull().default([]),
    closedCounts: jsonb('closed_counts').$type<PatientOutreachStopClosedCounts>().notNull().default({}),
    warnings: jsonb('warnings').$type<string[]>().notNull().default([]),
    resumedAt: timestamp('resumed_at'),
    resumedByUserId: uuid('resumed_by_user_id'),
    resumedByName: varchar('resumed_by_name', { length: 150 }),
    resumeReason: text('resume_reason'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    // SQL: unique on (patient_id) WHERE resumed_at IS NULL.
    oneOpenIdx: uniqueIndex('patient_outreach_stops_one_open_idx')
      .on(table.patientId)
      .where(sql`${table.resumedAt} is null`),
    // SQL index is (patient_id, created_at DESC).
    patientCreatedIdx: index('patient_outreach_stops_patient_created_idx').on(table.patientId, table.createdAt),
  })
);

export type PatientOutreachStop = typeof patientOutreachStops.$inferSelect;
export type NewPatientOutreachStop = typeof patientOutreachStops.$inferInsert;

// ============================================================================
// Enrollment scan (ENROLLMENT_SCAN, on by default; migration 0119)
// ============================================================================

/**
 * One row per set of discharge-paper photos a staff member takes for one
 * enrollment. combined_text, parsed and result hold PHI and are set to NULL at
 * attach, discard or 12 hours (phi_cleared_at). Never holds an image.
 * Written only by packages/triage/src/enrollment-scan/state.ts.
 */
export const enrollmentScans = pgTable(
  'enrollment_scans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    createdByUserId: uuid('created_by_user_id').notNull(),
    organizationId: uuid('organization_id'),
    status: varchar('status', { length: 16 }).notNull().default('open'),
    version: integer('version').notNull().default(1),
    source: varchar('source', { length: 16 }).notNull().default('camera'),
    combinedText: text('combined_text'),
    truncated: boolean('truncated').notNull().default(false),
    parsed: jsonb('parsed').$type<Record<string, unknown> | null>(),
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    models: jsonb('models')
      .$type<{ read?: string[]; extract?: string; demographics?: string }>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    errorCode: varchar('error_code', { length: 40 }),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    extractingStartedAt: timestamp('extracting_started_at'),
    extractedAt: timestamp('extracted_at'),
    attachingStartedAt: timestamp('attaching_started_at'),
    attachedAt: timestamp('attached_at'),
    closedAt: timestamp('closed_at'),
    phiClearedAt: timestamp('phi_cleared_at'),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    // SQL index is partial on the open statuses.
    expiryIdx: index('enrollment_scans_expiry_idx').on(table.expiresAt),
    // SQL index is (created_by_user_id, created_at DESC).
    creatorIdx: index('enrollment_scans_creator_idx').on(table.createdByUserId, table.createdAt),
  })
);

export type EnrollmentScan = typeof enrollmentScans.$inferSelect;
export type NewEnrollmentScan = typeof enrollmentScans.$inferInsert;

/** One row per page photo of an enrollment scan. `text` is cleared with the scan's text. */
export const enrollmentScanPages = pgTable(
  'enrollment_scan_pages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scanId: uuid('scan_id')
      .notNull()
      .references(() => enrollmentScans.id, { onDelete: 'cascade' }),
    clientPageId: varchar('client_page_id', { length: 64 }).notNull(),
    position: integer('position').notNull(),
    status: varchar('status', { length: 16 }).notNull().default('reading'),
    isPaperwork: boolean('is_paperwork'),
    legibility: varchar('legibility', { length: 20 }).$type<PageLegibility>(),
    issues: jsonb('issues').$type<PageIssue[]>().notNull().default(sql`'[]'::jsonb`),
    text: text('text'),
    errorCode: varchar('error_code', { length: 40 }),
    contentType: varchar('content_type', { length: 40 }),
    byteSize: integer('byte_size'),
    sha256: varchar('sha256', { length: 64 }),
    readModel: varchar('read_model', { length: 80 }),
    readStartedAt: timestamp('read_started_at'),
    readAt: timestamp('read_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    clientUq: uniqueIndex('enrollment_scan_pages_client_uq').on(table.scanId, table.clientPageId),
    scanIdx: index('enrollment_scan_pages_scan_idx').on(table.scanId, table.position),
    // SQL index is partial: WHERE status = 'reading'.
    readingIdx: index('enrollment_scan_pages_reading_idx').on(table.readStartedAt),
  })
);

export type EnrollmentScanPage = typeof enrollmentScanPages.$inferSelect;
export type NewEnrollmentScanPage = typeof enrollmentScanPages.$inferInsert;

/**
 * 0120 (ED pilot program, WS-C 6.3.4): the IRB 10-item comprehension block
 * (ED_STUDY_ASSESSMENT, off by default). One row per patient, call, timepoint,
 * domain and kind. Written only by apps/api/src/lib/study-assessment/record.ts.
 */
export const studyAssessmentItems = pgTable(
  'study_assessment_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    /** Transcript id, or the call session id when the transcript is not known yet. */
    sessionKey: varchar('session_key', { length: 120 }).notNull(),
    protocol: varchar('protocol', { length: 40 }).notNull().default('wcm-ed-heather-2026'),
    timepoint: varchar('timepoint', { length: 8 }).notNull().$type<'pre' | 'post'>(),
    domain: smallint('domain').notNull(),
    kind: varchar('kind', { length: 8 }).notNull().$type<'likert' | 'open'>(),
    likert: smallint('likert'),
    likertNa: boolean('likert_na').notNull().default(false),
    words: text('words'),
    instrumentVersion: varchar('instrument_version', { length: 16 }).notNull().default('4.0'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    itemUq: uniqueIndex('study_assessment_items_item_uq').on(
      table.patientId,
      table.sessionKey,
      table.timepoint,
      table.domain,
      table.kind
    ),
    patientIdx: index('study_assessment_items_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type StudyAssessmentItem = typeof studyAssessmentItems.$inferSelect;
export type NewStudyAssessmentItem = typeof studyAssessmentItems.$inferInsert;

/**
 * 0121 (symptom check, FEATURE_SYMPTOM_CHECK, off): one row per "ask before you
 * alarm" check. answers holds enums and numbers only; opening_words is capped
 * at 160 characters. At most one open check (asking or unresolved) per
 * (patient, family) and one asking check per patient (partial unique indexes in
 * the SQL). Written only by packages/triage/src/symptom-check/state.ts.
 */
export const symptomChecks = pgTable(
  'symptom_checks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    channel: varchar('channel', { length: 8 }).notNull().$type<'voice' | 'sms' | 'web'>(),
    /** The call session id, or the SMS transcript id. */
    conversationKey: varchar('conversation_key', { length: 160 }).notNull(),
    transcriptId: uuid('transcript_id'),
    /** Links the escalations of one episode (dedup and re-page). */
    episodeKey: varchar('episode_key', { length: 160 }).notNull(),
    family: varchar('family', { length: 16 }).notNull(),
    lane: varchar('lane', { length: 8 }).notNull().$type<'ed' | 'non_ed'>(),
    setting: varchar('setting', { length: 8 }).notNull().default('at_home').$type<'at_home' | 'in_ed'>(),
    identityVerified: boolean('identity_verified').notNull().default(false),
    status: varchar('status', { length: 16 }).notNull().default('asking').$type<'asking' | 'decided' | 'unresolved' | 'closed'>(),
    decision: varchar('decision', { length: 8 }).$type<'red' | 'yellow' | 'green'>(),
    rule: varchar('rule', { length: 64 }),
    answers: jsonb('answers').$type<Record<string, string | number>>().notNull().default(sql`'{}'::jsonb`),
    asked: jsonb('asked').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    reasked: jsonb('reasked').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Mentions of another family held while this check was asking. */
    held: jsonb('held').$type<Array<{ family: string; at: string }>>().notNull().default(sql`'[]'::jsonb`),
    /** Reasons this row already paged for (rule, floor id, unresolved reason). */
    pagedFor: jsonb('paged_for').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    questionsAsked: integer('questions_asked').notNull().default(0),
    reasks: integer('reasks').notNull().default(0),
    unansweredReplies: integer('unanswered_replies').notNull().default(0),
    pendingQuestion: varchar('pending_question', { length: 40 }),
    openingWords: varchar('opening_words', { length: 160 }),
    answerDueAt: timestamp('answer_due_at'),
    lastSeenAt: timestamp('last_seen_at'),
    decidedAt: timestamp('decided_at'),
    unresolvedReason: varchar('unresolved_reason', { length: 16 }).$type<'unanswered' | 'unfinished' | 'undeliverable'>(),
    escalateAfter: timestamp('escalate_after'),
    escalationClaimedAt: timestamp('escalation_claimed_at'),
    escalationId: uuid('escalation_id').references(() => escalations.id, { onDelete: 'set null' }),
    escalationLevel: varchar('escalation_level', { length: 16 }).$type<'emergency' | 'urgent'>(),
    observationId: uuid('observation_id'),
    unresolvedTextAt: timestamp('unresolved_text_at'),
    closeReason: varchar('close_reason', { length: 24 }),
    configVersion: varchar('config_version', { length: 80 }).notNull(),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    // As 0121 creates them (R2 P2-23): one open check per (patient, family),
    // one asking check per patient, and the sweep's due / stale / unescalated reads.
    openFamilyUq: uniqueIndex('symptom_checks_open_family_uq')
      .on(table.patientId, table.family)
      .where(sql`${table.status} IN ('asking', 'unresolved')`),
    askingPatientUq: uniqueIndex('symptom_checks_asking_patient_uq').on(table.patientId).where(sql`${table.status} = 'asking'`),
    smsDueIdx: index('symptom_checks_sms_due_idx')
      .on(table.answerDueAt)
      .where(sql`${table.status} = 'asking' AND ${table.channel} = 'sms'`),
    liveSeenIdx: index('symptom_checks_live_seen_idx')
      .on(table.lastSeenAt)
      .where(sql`${table.status} = 'asking' AND ${table.channel} <> 'sms'`),
    unescalatedIdx: index('symptom_checks_unescalated_idx')
      .on(table.escalateAfter)
      .where(sql`${table.escalationId} IS NULL AND ${table.decision} IN ('red', 'yellow')`),
    patientIdx: index('symptom_checks_patient_idx').on(table.patientId, table.family, table.createdAt.desc()),
    conversationIdx: index('symptom_checks_conversation_idx').on(table.conversationKey),
  })
);

export type SymptomCheckRow = typeof symptomChecks.$inferSelect;
export type NewSymptomCheckRow = typeof symptomChecks.$inferInsert;

/**
 * Nurse line (migration 0122, FEATURE_NURSE_LIVE_CALLS). A row = this patient's
 * scheduled calls go to a nurse: when they answer, the organization's nurse
 * numbers ring; no nurse in time = Heather takes the call.
 */
export const nurseLinePatients = pgTable('nurse_line_patients', {
  patientId: uuid('patient_id')
    .primaryKey()
    .references(() => patients.id, { onDelete: 'cascade' }),
  enabledByUserId: uuid('enabled_by_user_id'),
  enabledAt: timestamp('enabled_at').notNull().defaultNow(),
});

export type NurseLinePatient = typeof nurseLinePatients.$inferSelect;

export type NurseLineCallState = 'ringing' | 'connected' | 'heather' | 'patient_left' | 'voicemail';

/**
 * One row per answered call that used the nurse line (migration 0122). Written
 * only by apps/api/src/lib/nurse-line/runner.ts; state moves from 'ringing'
 * exactly once (compare-and-set). Ids and counts only, plus the last four digits
 * of the nurse number that took the call.
 */
export const nurseLineCalls = pgTable(
  'nurse_line_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    patientCallSid: varchar('patient_call_sid', { length: 64 }).notNull(),
    sessionId: varchar('session_id', { length: 128 }),
    state: varchar('state', { length: 16 }).notNull().default('ringing').$type<NurseLineCallState>(),
    /** The outbound-twiml path (with nurseLine=fallback) Heather's leg is redirected to. */
    fallbackPath: text('fallback_path'),
    nurseCallSids: jsonb('nurse_call_sids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    nursesRung: integer('nurses_rung').notNull().default(0),
    nurseLegsEnded: integer('nurse_legs_ended').notNull().default(0),
    connectedNurseLast4: varchar('connected_nurse_last4', { length: 4 }),
    endReason: varchar('end_reason', { length: 32 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    connectedAt: timestamp('connected_at'),
    endedAt: timestamp('ended_at'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    patientCallSidIdx: uniqueIndex('nurse_line_calls_patient_call_sid_idx').on(table.patientCallSid),
    patientCreatedIdx: index('nurse_line_calls_patient_created_idx').on(table.patientId, table.createdAt),
  })
);

export type NurseLineCall = typeof nurseLineCalls.$inferSelect;

// ============================================================================
// Patient conversation summary (FEATURE_PATIENT_SUMMARY, off; migration 0124)
// ============================================================================

/**
 * One row per reached conversation: the plain-language text Heather sends the
 * patient after it (what we talked about, what to do next, watch out for, who
 * to contact). draft / draft_text / final_text hold PHI, like messages.content.
 * Written only by packages/triage/src/patient-summary/state.ts.
 */
export const patientConversationSummaries = pgTable(
  'patient_conversation_summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id'),
    transcriptId: uuid('transcript_id').notNull(),
    /** The call session id (voice) or the transcript id (sms). */
    conversationKey: varchar('conversation_key', { length: 160 }),
    channel: varchar('channel', { length: 8 }).notNull().default('voice').$type<'voice' | 'sms'>(),
    lane: varchar('lane', { length: 8 }).$type<'ed' | 'hf'>(),
    language: varchar('language', { length: 8 }),
    conversationStartedAt: timestamp('conversation_started_at'),
    conversationEndedAt: timestamp('conversation_ended_at'),
    status: varchar('status', { length: 16 })
      .notNull()
      .default('queued')
      .$type<
        | 'queued'
        | 'drafting'
        | 'needs_review'
        | 'ready'
        | 'approved'
        | 'sending'
        | 'sent'
        | 'send_failed'
        | 'dismissed'
        | 'expired'
        | 'skipped'
        | 'failed'
        | 'superseded'
      >(),
    version: integer('version').notNull().default(1),
    mode: varchar('mode', { length: 8 }).notNull().default('review').$type<'review' | 'auto'>(),
    /** A staff test conversation: drafted, sent only to PATIENT_SUMMARY_SEND_ONLY_TO. */
    testCall: boolean('test_call').notNull().default(false),
    eligibleAt: timestamp('eligible_at').notNull().defaultNow(),
    claimedAt: timestamp('claimed_at'),
    attempts: integer('attempts').notNull().default(0),
    skipReason: varchar('skip_reason', { length: 24 }),
    failCode: varchar('fail_code', { length: 16 }),
    supersededById: uuid('superseded_by_id'),
    draft: jsonb('draft').$type<Record<string, unknown>>(),
    draftText: text('draft_text'),
    checkCodes: jsonb('check_codes').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    findings: jsonb('findings').$type<Array<Record<string, unknown>>>().notNull().default(sql`'[]'::jsonb`),
    readingGrade: real('reading_grade'),
    redFlag: boolean('red_flag').notNull().default(false),
    todoItems: jsonb('todo_items').$type<Array<{ kind: string; refs: string[] }>>().notNull().default(sql`'[]'::jsonb`),
    model: varchar('model', { length: 64 }),
    promptVersion: varchar('prompt_version', { length: 48 }),
    copyVersion: varchar('copy_version', { length: 48 }),
    configVersion: varchar('config_version', { length: 48 }),
    draftedAt: timestamp('drafted_at'),
    expiresAt: timestamp('expires_at'),
    reviewerAction: varchar('reviewer_action', { length: 16 }).$type<'approved' | 'edited' | 'dismissed'>(),
    reviewerReason: varchar('reviewer_reason', { length: 24 }),
    reviewerNote: text('reviewer_note'),
    reviewedByUserId: uuid('reviewed_by_user_id'),
    reviewedAt: timestamp('reviewed_at'),
    finalText: text('final_text'),
    sendClaimedAt: timestamp('send_claimed_at'),
    sentAt: timestamp('sent_at'),
    messageId: uuid('message_id'),
    twilioSid: varchar('twilio_sid', { length: 34 }),
    deliveryStatus: varchar('delivery_status', { length: 16 }).$type<'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed'>(),
    deliveryUpdatedAt: timestamp('delivery_updated_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    // As 0124 creates them.
    transcriptUq: uniqueIndex('patient_conversation_summaries_transcript_uq').on(table.transcriptId),
    statusDueIdx: index('patient_conversation_summaries_status_due_idx').on(table.status, table.eligibleAt),
    patientIdx: index('patient_conversation_summaries_patient_idx').on(table.patientId, table.createdAt.desc()),
    orgStatusIdx: index('patient_conversation_summaries_org_status_idx').on(table.organizationId, table.status),
    twilioSidIdx: index('patient_conversation_summaries_twilio_sid_idx').on(table.twilioSid),
  })
);

export type PatientSummaryRow = typeof patientConversationSummaries.$inferSelect;
export type NewPatientSummaryRow = typeof patientConversationSummaries.$inferInsert;

// ---------------------------------------------------------------------------
// Live call supervision (FEATURE_LIVE_CALL_SUPERVISION, default OFF; 0125).
//
// Five tables, kept apart on purpose so one concept never stands in for
// another: a call ATTEMPT and what the phone did (call_supervision_calls), the
// transcript TURNS (call_supervision_turns), the WAITING on a care manager
// (call_supervision_questions), OWNERSHIP / ACKNOWLEDGEMENT / CLOSURE after the
// call (call_supervision_handoffs), and minimal AUDIT evidence
// (call_supervision_events). A completed call never closes a handoff; only a
// person does. Every table is written only by
// packages/triage/src/call-supervision/state.ts (ONE_WRITER_RULES).
// ---------------------------------------------------------------------------

export type SupervisedCallLifecycle =
  | 'requested'
  | 'dialing'
  | 'ringing'
  | 'in_progress'
  | 'ending'
  | 'uncertain'
  | 'completed'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'canceled';
export type SupervisedCallMediaState = 'not_connected' | 'connected' | 'disconnected';
export type SupervisedCallObservedOutcome =
  | 'completed'
  | 'ended_by_care_team'
  | 'dropped'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'canceled'
  | 'uncertain';
export interface SupervisedCallEvidenceRef {
  kind: 'reported_outcome' | 'answer_relayed';
  questionId?: string;
  /** Inclusive range of transcript positions (fixed per line; change cursors move on revision). */
  fromPosition: number | null;
  toPosition: number | null;
}

/**
 * One row per supervised call attempt, bound to its work item, organization,
 * patient and the called party. lifecycle moves only on authoritative events
 * (Twilio status, our stream start/stop, a care-team End Call, the sweep's
 * reconciliation); media_state is our audio link and is reported separately.
 */
export const callSupervisionCalls = pgTable(
  'call_supervision_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    patientId: uuid('patient_id')
      .notNull()
      .references(() => patients.id, { onDelete: 'cascade' }),
    /** 'coordinator_request' (coordinator_appointment_requests.id) or 'synthetic'. */
    workItemType: varchar('work_item_type', { length: 32 }).notNull(),
    workItemId: uuid('work_item_id').notNull(),
    workflowKey: varchar('workflow_key', { length: 64 }).notNull(),
    workflowVersion: varchar('workflow_version', { length: 16 }).notNull(),
    synthetic: boolean('synthetic').notNull().default(false),
    attemptNumber: integer('attempt_number').notNull().default(1),
    /** The called business as the brief names it (never a patient detail). */
    counterpartyLabel: varchar('counterparty_label', { length: 120 }).notNull(),
    counterpartyKind: varchar('counterparty_kind', { length: 32 }).notNull(),
    /** The named care manager who owns this call's questions and handoff. */
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    callSid: varchar('call_sid', { length: 64 }),
    streamSid: varchar('stream_sid', { length: 64 }),
    lifecycle: varchar('lifecycle', { length: 16 }).notNull().default('requested').$type<SupervisedCallLifecycle>(),
    lifecycleSource: varchar('lifecycle_source', { length: 32 }),
    mediaState: varchar('media_state', { length: 16 }).notNull().default('not_connected').$type<SupervisedCallMediaState>(),
    mediaLastSeenAt: timestamp('media_last_seen_at'),
    mediaEndReason: varchar('media_end_reason', { length: 32 }),
    startedAt: timestamp('started_at'),
    answeredAt: timestamp('answered_at'),
    endedAt: timestamp('ended_at'),
    endRequestedAt: timestamp('end_requested_at'),
    endRequestedByUserId: uuid('end_requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Client idempotency key of the End Call that won (a retry with it returns the same result). */
    endRequestKey: varchar('end_request_key', { length: 64 }),
    endReason: varchar('end_reason', { length: 24 }).$type<'care_team' | 'heather' | 'max_duration' | 'system'>(),
    endAttempts: integer('end_attempts').notNull().default(0),
    endLastError: varchar('end_last_error', { length: 48 }),
    /** Set when End Call is requested: no further tool actions on this call. */
    actionsFrozenAt: timestamp('actions_frozen_at'),
    observedOutcome: varchar('observed_outcome', { length: 24 }).$type<SupervisedCallObservedOutcome>(),
    observedOutcomeAt: timestamp('observed_outcome_at'),
    /** Heather's validated report_call_outcome (labelled hers, not proof). Cleared on purge. */
    reportedOutcome: jsonb('reported_outcome').$type<Record<string, unknown> | null>(),
    reportedOutcomeAt: timestamp('reported_outcome_at'),
    /** The transcript position (line) Heather's report came after. */
    reportedOutcomePosition: integer('reported_outcome_position'),
    /** References into the transcript (position ranges), never copies of its text. */
    outcomeEvidence: jsonb('outcome_evidence').$type<SupervisedCallEvidenceRef[]>().notNull().default(sql`'[]'::jsonb`),
    transcriptState: varchar('transcript_state', { length: 16 }).notNull().default('live').$type<'live' | 'complete' | 'incomplete' | 'purged'>(),
    transcriptPurgedAt: timestamp('transcript_purged_at'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    attemptUq: uniqueIndex('call_supervision_calls_attempt_uq').on(table.workItemType, table.workItemId, table.attemptNumber),
    patientIdx: index('call_supervision_calls_patient_idx').on(table.patientId, table.createdAt.desc()),
    callSidIdx: index('call_supervision_calls_call_sid_idx').on(table.callSid),
    openIdx: index('call_supervision_calls_open_idx')
      .on(table.updatedAt)
      .where(sql`${table.lifecycle} NOT IN ('completed', 'no_answer', 'busy', 'failed', 'canceled') AND ${table.observedOutcome} IS NULL`),
  })
);

export type CallSupervisionCallRow = typeof callSupervisionCalls.$inferSelect;
export type NewCallSupervisionCallRow = typeof callSupervisionCalls.$inferInsert;

/**
 * Final transcript turns. turn_key is the realtime item id + content index;
 * cursor is the call's change sequence (a revised final gets a new cursor so
 * replay after a cursor returns it); position is conversation order.
 */
export const callSupervisionTurns = pgTable(
  'call_supervision_turns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    callId: uuid('call_id')
      .notNull()
      .references(() => callSupervisionCalls.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').notNull(),
    patientId: uuid('patient_id').notNull(),
    turnKey: varchar('turn_key', { length: 128 }).notNull(),
    cursor: integer('cursor').notNull(),
    position: integer('position').notNull(),
    speaker: varchar('speaker', { length: 16 }).notNull().$type<'heather' | 'other_party'>(),
    text: text('text').notNull(),
    revision: integer('revision').notNull(),
    interrupted: boolean('interrupted').notNull().default(false),
    startedAt: timestamp('started_at'),
    finalizedAt: timestamp('finalized_at').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    turnUq: uniqueIndex('call_supervision_turns_turn_uq').on(table.callId, table.turnKey),
    cursorUq: uniqueIndex('call_supervision_turns_cursor_uq').on(table.callId, table.cursor),
  })
);

export type CallSupervisionTurnRow = typeof callSupervisionTurns.$inferSelect;
export type NewCallSupervisionTurnRow = typeof callSupervisionTurns.$inferInsert;

/**
 * A structured question from Heather to the named care manager. One pending
 * question per call (partial unique index); the deadline is server time and
 * survives a restart (the sweep expires it). answer holds the chosen catalog
 * key only; the words Heather relays come from the reviewed catalog.
 */
export const callSupervisionQuestions = pgTable(
  'call_supervision_questions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    callId: uuid('call_id')
      .notNull()
      .references(() => callSupervisionCalls.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').notNull(),
    patientId: uuid('patient_id').notNull(),
    workItemType: varchar('work_item_type', { length: 32 }).notNull(),
    workItemId: uuid('work_item_id').notNull(),
    sequence: integer('sequence').notNull(),
    questionType: varchar('question_type', { length: 48 }).notNull(),
    workflowKey: varchar('workflow_key', { length: 64 }).notNull(),
    workflowVersion: varchar('workflow_version', { length: 16 }).notNull(),
    /** Snapshot of the allowed answers at ask time: { kind: 'choice', options: [{ key, label }] }. */
    responseSchema: jsonb('response_schema').$type<{ kind: 'choice'; options: Array<{ key: string; label: string }> }>().notNull(),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    coveragePolicy: varchar('coverage_policy', { length: 40 }).notNull(),
    state: varchar('state', { length: 16 }).notNull().default('pending').$type<'pending' | 'answered' | 'expired' | 'cancelled'>(),
    deadlineAt: timestamp('deadline_at').notNull(),
    askedAt: timestamp('asked_at').notNull().defaultNow(),
    answer: jsonb('answer').$type<{ choice: string } | null>(),
    answeredByUserId: uuid('answered_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    answeredAt: timestamp('answered_at'),
    answerSubmissionKey: varchar('answer_submission_key', { length: 64 }),
    expiredAt: timestamp('expired_at'),
    cancelledAt: timestamp('cancelled_at'),
    cancelReason: varchar('cancel_reason', { length: 32 }),
    deliveredAt: timestamp('delivered_at'),
    deliveryKind: varchar('delivery_kind', { length: 16 }).$type<'answer' | 'fallback'>(),
    /** The transcript position (line) where Heather said the answer, when the transcript shows it. */
    relayPosition: integer('relay_position'),
    routedClaimedAt: timestamp('routed_claimed_at'),
    routedPendingItemId: uuid('routed_pending_item_id'),
    routedAt: timestamp('routed_at'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sequenceUq: uniqueIndex('call_supervision_questions_sequence_uq').on(table.callId, table.sequence),
    pendingUq: uniqueIndex('call_supervision_questions_pending_uq').on(table.callId).where(sql`${table.state} = 'pending'`),
    dueIdx: index('call_supervision_questions_due_idx').on(table.deadlineAt).where(sql`${table.state} = 'pending'`),
    unroutedIdx: index('call_supervision_questions_unrouted_idx')
      .on(table.updatedAt)
      .where(sql`${table.state} IN ('expired', 'cancelled') AND ${table.routedPendingItemId} IS NULL`),
  })
);

export type CallSupervisionQuestionRow = typeof callSupervisionQuestions.$inferSelect;
export type NewCallSupervisionQuestionRow = typeof callSupervisionQuestions.$inferInsert;

/**
 * What happens after a supervised call: the next owner, what is still
 * unresolved, the follow-up item, acknowledgement and human closure. One per
 * call. resolution stays 'unresolved' until a person closes it.
 */
export const callSupervisionHandoffs = pgTable(
  'call_supervision_handoffs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    callId: uuid('call_id')
      .notNull()
      .references(() => callSupervisionCalls.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').notNull(),
    patientId: uuid('patient_id').notNull(),
    workItemType: varchar('work_item_type', { length: 32 }).notNull(),
    workItemId: uuid('work_item_id').notNull(),
    nextOwnerUserId: uuid('next_owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    state: varchar('state', { length: 24 }).notNull().default('awaiting_acknowledgement').$type<'awaiting_acknowledgement' | 'acknowledged' | 'closed'>(),
    resolution: varchar('resolution', { length: 24 }).notNull().default('unresolved').$type<'unresolved' | 'resolved' | 'no_further_action' | 'handled_elsewhere'>(),
    /** Codes and ids only: [{ code, questionId?, questionType?, pendingItemId? }]. */
    unresolved: jsonb('unresolved').$type<Array<{ code: string; questionId?: string; questionType?: string; pendingItemId?: string | null }>>().notNull().default(sql`'[]'::jsonb`),
    followUpPendingItemId: uuid('follow_up_pending_item_id'),
    /** Claim before creating the one follow-up item (stale re-claim after a crash). */
    followUpClaimedAt: timestamp('follow_up_claimed_at'),
    /** Claim before notifying the owner; notified_at is set only once the bell was saved. */
    notifyClaimedAt: timestamp('notify_claimed_at'),
    notifiedAt: timestamp('notified_at'),
    acknowledgedAt: timestamp('acknowledged_at'),
    acknowledgedByUserId: uuid('acknowledged_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    closedAt: timestamp('closed_at'),
    closedByUserId: uuid('closed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The closer's own words, at most 500 characters; never logged. */
    closureNote: text('closure_note'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    callUq: uniqueIndex('call_supervision_handoffs_call_uq').on(table.callId),
    ownerIdx: index('call_supervision_handoffs_owner_idx').on(table.nextOwnerUserId, table.state),
    unnotifiedIdx: index('call_supervision_handoffs_unnotified_idx').on(table.createdAt).where(sql`${table.notifiedAt} IS NULL`),
  })
);

export type CallSupervisionHandoffRow = typeof callSupervisionHandoffs.$inferSelect;
export type NewCallSupervisionHandoffRow = typeof callSupervisionHandoffs.$inferInsert;

/**
 * Minimal audit evidence: who did what to which call, when. Ids and codes
 * only (detail never carries transcript text, answers' words or names). No
 * foreign keys, so the audit outlives a purge or a deleted call (the
 * patient_photo_view_audits precedent).
 */
export const callSupervisionEvents = pgTable(
  'call_supervision_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    callId: uuid('call_id'),
    organizationId: uuid('organization_id'),
    patientId: uuid('patient_id'),
    kind: varchar('kind', { length: 40 }).notNull(),
    actorKind: varchar('actor_kind', { length: 16 }).notNull().$type<'human' | 'system' | 'model' | 'telephony'>(),
    actorUserId: uuid('actor_user_id'),
    refId: uuid('ref_id'),
    detail: jsonb('detail').$type<Record<string, string | number | boolean | null>>().notNull().default(sql`'{}'::jsonb`),
    at: timestamp('at').notNull().defaultNow(),
  },
  (table) => ({
    callIdx: index('call_supervision_events_call_idx').on(table.callId, table.at),
    actorIdx: index('call_supervision_events_actor_idx').on(table.actorUserId, table.at),
  })
);

export type CallSupervisionEventRow = typeof callSupervisionEvents.$inferSelect;
export type NewCallSupervisionEventRow = typeof callSupervisionEvents.$inferInsert;

// ============================================================================
// Tester workflow (0127, FEATURE_TESTER_WORKFLOW)
// ============================================================================
// A public, no-login tester plays one synthetic ED patient through two Heather
// calls and gives feedback. One writer: apps/api/src/lib/tester/state.ts.

export const TESTER_STAGES = ['case', 'call1', 'feedback1', 'call2', 'feedback2', 'wrapup', 'done'] as const;
export type TesterStage = (typeof TESTER_STAGES)[number];

export const TESTER_CALL_STEPS = ['teach_back', 'follow_up'] as const;
export type TesterCallStep = (typeof TESTER_CALL_STEPS)[number];

export type TesterCallStatus = 'in_progress' | 'ready' | 'failed';
export type TesterFeedbackStatus = 'none' | 'draft' | 'complete';

export const TESTER_ROLES = [
  'physician',
  'nurse',
  'advanced_practice',
  'care_manager',
  'other_clinician',
  'not_clinician',
  'other',
] as const;
export type TesterRole = (typeof TESTER_ROLES)[number];

/** A tapped or typed answer, keyed by question id. */
export type TesterAnswerValue = string | number | string[];

export const testerSessions = pgTable(
  'tester_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    firstName: varchar('first_name', { length: 80 }).notNull(),
    lastName: varchar('last_name', { length: 80 }),
    /** The tester's own number (E.164). Never copied onto the synthetic patient. */
    phone: varchar('phone', { length: 20 }).notNull(),
    role: varchar('role', { length: 40 }).$type<TesterRole>().notNull().default('other'),
    email: varchar('email', { length: 200 }),
    inviteCode: varchar('invite_code', { length: 64 }),
    caseKey: varchar('case_key', { length: 40 }).notNull().default('chest_pain_v2'),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    patientProtocolId: uuid('patient_protocol_id'),
    stage: varchar('stage', { length: 24 }).$type<TesterStage>().notNull().default('case'),
    consentVersion: varchar('consent_version', { length: 40 }).notNull(),
    consentedAt: timestamp('consented_at').notNull().defaultNow(),
    /** sha256 of the visitor identity the rate limiter saw; never the IP itself. */
    visitorHash: varchar('visitor_hash', { length: 64 }),
    finalFeedback: jsonb('final_feedback')
      .$type<Record<string, TesterAnswerValue>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: integer('version').notNull().default(0),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    phoneIdx: index('tester_sessions_phone_idx').on(table.phone, table.createdAt),
    createdIdx: index('tester_sessions_created_idx').on(table.createdAt),
    patientIdx: index('tester_sessions_patient_idx').on(table.patientId),
  })
);

export type TesterSession = typeof testerSessions.$inferSelect;
export type NewTesterSession = typeof testerSessions.$inferInsert;

/** One correction a coached re-call carries (a "Better" try from reply retries). */
export interface TesterCoachingCorrection {
  retryId: string;
  lineKind: string;
  originalText: string;
  newText: string;
  mode: string;
  /** The fixed chip instructions the tester picked. */
  asked: string[];
  direction: string | null;
}

export const testerCalls = pgTable(
  'tester_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    testerSessionId: uuid('tester_session_id')
      .notNull()
      .references(() => testerSessions.id, { onDelete: 'cascade' }),
    step: varchar('step', { length: 20 }).$type<TesterCallStep>().notNull(),
    attempt: integer('attempt').notNull().default(1),
    patientId: uuid('patient_id').references(() => patients.id, { onDelete: 'set null' }),
    /** The protocol step this call ran as (staged before the dial, completed after). */
    scheduledTouchpointId: uuid('scheduled_touchpoint_id'),
    streamingSessionId: uuid('streaming_session_id').references(() => streamingSessions.id, {
      onDelete: 'set null',
    }),
    callSid: varchar('call_sid', { length: 34 }),
    transcriptId: uuid('transcript_id').references(() => transcripts.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).$type<TesterCallStatus>().notNull().default('in_progress'),
    error: text('error'),
    gitSha: varchar('git_sha', { length: 40 }),
    rubricVersion: integer('rubric_version').notNull().default(0),
    answers: jsonb('answers').$type<Record<string, TesterAnswerValue>>().notNull().default(sql`'{}'::jsonb`),
    /** Rubric dimension key to verdict value: the Clinical Studio label shape. */
    verdicts: jsonb('verdicts').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    overall: integer('overall'),
    turnAnnotations: jsonb('turn_annotations').$type<TurnAnnotation[]>().notNull().default(sql`'[]'::jsonb`),
    wouldHaveSaidText: text('would_have_said_text'),
    feedbackStatus: varchar('feedback_status', { length: 12 })
      .$type<TesterFeedbackStatus>()
      .notNull()
      .default('none'),
    feedbackCompletedAt: timestamp('feedback_completed_at'),
    /**
     * 0137: set on a coached re-call (an extra call with the tester's corrections):
     * the original call it re-runs. Null on every normal call.
     */
    coachedFromCallId: uuid('coached_from_call_id'),
    /** 0137: the corrections Heather was given on a coached re-call, as dialed. */
    coaching: jsonb('coaching').$type<TesterCoachingCorrection[]>(),
    version: integer('version').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    sessionIdx: index('tester_calls_session_idx').on(table.testerSessionId, table.step, table.createdAt),
    streamingIdx: index('tester_calls_streaming_idx').on(table.streamingSessionId),
    statusIdx: index('tester_calls_status_idx').on(table.status, table.createdAt),
    coachedIdx: index('tester_calls_coached_idx').on(table.coachedFromCallId),
    patientIdx: index('tester_calls_patient_idx').on(table.patientId, table.createdAt),
  })
);

export type TesterCall = typeof testerCalls.$inferSelect;
export type NewTesterCall = typeof testerCalls.$inferInsert;

/**
 * 0129: one row per triage decision (docs/triage-decision/PLAN.md). In shadow
 * mode the decision runs beside today's logic and both are kept here, so the
 * two can be compared before the new one is trusted. Written only by
 * apps/api/src/lib/triage-decision/shadow.ts. The patient's words are never
 * stored (a sha256 only); `reason` is the model's one sentence for the care team.
 */
export const triageDecisions = pgTable(
  'triage_decisions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    patientId: uuid('patient_id'),
    transcriptId: uuid('transcript_id'),
    channel: varchar('channel', { length: 8 }).notNull(),
    setting: varchar('setting', { length: 8 }).notNull(),
    /** 'shadow' = logged only; 'live' = it decided what Heather said. */
    mode: varchar('mode', { length: 8 }).notNull(),
    /** 'decided' or 'asking' (the baseline question was still owed). */
    step: varchar('step', { length: 12 }).notNull(),
    askingKey: varchar('asking_key', { length: 24 }),
    /** What today's logic decided for the same words: RED / YELLOW / GREEN / UNCLEAR. */
    todayTier: varchar('today_tier', { length: 8 }),
    destination: varchar('destination', { length: 32 }),
    careTeam: varchar('care_team', { length: 16 }),
    tier: varchar('tier', { length: 8 }),
    decidedBy: varchar('decided_by', { length: 12 }),
    redSignId: varchar('red_sign_id', { length: 120 }),
    adjustments: jsonb('adjustments').$type<string[]>().notNull().default([]),
    comparedToDischarge: varchar('compared_to_discharge', { length: 12 }).notNull(),
    happeningNow: varchar('happening_now', { length: 8 }).notNull(),
    /** ok | timeout | no_model | invalid | error | not_needed (floor or asking). */
    proposalStatus: varchar('proposal_status', { length: 12 }).notNull(),
    reason: varchar('reason', { length: 240 }),
    promptVersion: varchar('prompt_version', { length: 40 }).notNull(),
    model: varchar('model', { length: 80 }),
    latencyMs: integer('latency_ms'),
    wordsSha256: varchar('words_sha256', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    createdIdx: index('triage_decisions_created_idx').on(table.createdAt),
    patientIdx: index('triage_decisions_patient_idx').on(table.patientId),
  })
);

export type TriageDecisionRow = typeof triageDecisions.$inferSelect;
export type NewTriageDecisionRow = typeof triageDecisions.$inferInsert;

// ============================================================================
// What steered Heather on a call (migration 0135, FEATURE_CALL_THINKING)
// Written only by apps/api/src/lib/call-thinking/recorder.ts. No foreign keys.
// ============================================================================

export const callThinkingEvents = pgTable(
  'call_thinking_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sessionId: varchar('session_id', { length: 120 }).notNull(),
    transcriptId: uuid('transcript_id'),
    patientId: uuid('patient_id'),
    channel: varchar('channel', { length: 8 }).notNull(),
    seq: integer('seq').notNull(),
    at: timestamp('at').notNull(),
    /** prompt | tool | nudge | event | said */
    kind: varchar('kind', { length: 12 }).notNull(),
    trigger: varchar('trigger', { length: 80 }),
    promptSha: varchar('prompt_sha', { length: 64 }),
    /** The full prompt (first time its sha is seen on the call) or a nudge's text. */
    body: text('body'),
    detail: jsonb('detail'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    sessionSeqUidx: uniqueIndex('call_thinking_events_session_seq_uidx').on(table.sessionId, table.seq),
    transcriptIdx: index('call_thinking_events_transcript_idx').on(table.transcriptId, table.seq),
  })
);

export type CallThinkingEventRow = typeof callThinkingEvents.$inferSelect;
export type NewCallThinkingEventRow = typeof callThinkingEvents.$inferInsert;

// ============================================================================
// /try tester: "try a different reply" (0136, FEATURE_TESTER_REPLY_RETRY)
// ============================================================================

export const TESTER_RETRY_LINE_KINDS = ['symptom', 'filler', 'teaching', 'question', 'closing'] as const;
export type TesterRetryLineKind = (typeof TESTER_RETRY_LINE_KINDS)[number];
export const TESTER_RETRY_MODES = ['direction', 'own'] as const;
export type TesterRetryMode = (typeof TESTER_RETRY_MODES)[number];
export const TESTER_RETRY_VERDICTS = ['better', 'same', 'worse'] as const;
export type TesterRetryVerdict = (typeof TESTER_RETRY_VERDICTS)[number];

export const testerReplyRetries = pgTable(
  'tester_reply_retries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    testerSessionId: uuid('tester_session_id')
      .notNull()
      .references(() => testerSessions.id, { onDelete: 'cascade' }),
    testerCallId: uuid('tester_call_id')
      .notNull()
      .references(() => testerCalls.id, { onDelete: 'cascade' }),
    turnIdx: integer('turn_idx').notNull(),
    lineKind: varchar('line_kind', { length: 20 }).$type<TesterRetryLineKind>().notNull(),
    mode: varchar('mode', { length: 12 }).$type<TesterRetryMode>().notNull(),
    chips: jsonb('chips').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    direction: text('direction'),
    originalText: text('original_text').notNull(),
    newText: text('new_text').notNull(),
    safetyFlags: jsonb('safety_flags').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    verdict: varchar('verdict', { length: 12 }).$type<TesterRetryVerdict>(),
    verdictReason: text('verdict_reason'),
    model: varchar('model', { length: 80 }),
    promptSha: varchar('prompt_sha', { length: 64 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    callIdx: index('tester_reply_retries_call_idx').on(table.testerCallId, table.turnIdx, table.createdAt),
    createdIdx: index('tester_reply_retries_created_idx').on(table.createdAt),
  })
);

export type TesterReplyRetryRow = typeof testerReplyRetries.$inferSelect;
export type NewTesterReplyRetryRow = typeof testerReplyRetries.$inferInsert;
