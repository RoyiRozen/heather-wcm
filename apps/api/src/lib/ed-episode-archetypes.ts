/**
 * ED episode simulation archetypes — DATA ONLY.
 *
 * Every person, organization, destination, identifier, quote, and event below
 * is fictional. The simulation engine resolves this fixed data through the real
 * discharge, scheduling, coverage, routing, state-machine, diagnosis-module,
 * and episode-assembly functions.
 */

import type { DischargeSummaryParsed } from './discharge-parser';
import type { EdDiagnosisKey, RedFlag } from './ed-diagnosis-modules';
import type { EpisodeActionRow } from './ed-episode';
import type {
  FollowupDestination,
  RoutingDecision,
} from '../../../../packages/triage/src/followup-routing';
import type {
  ExceptionReason,
  ExceptionTemplateVars,
} from '../../../../packages/triage/src/exceptions';

export type ArchetypeKey =
  | 'uti_uninsured'
  | 'chest_pain_commercial'
  | 'abd_pain_medicaid_transport';

export type RequirementStatus =
  | 'unbooked'
  | 'booked'
  | 'attended'
  | 'missed'
  | 'waived'
  | 'cancelled';

export interface SimulationActionSpec {
  kind: EpisodeActionRow['kind'];
  actor: EpisodeActionRow['actor'];
  summary: string;
  outcome?: NonNullable<EpisodeActionRow['outcome']>;
  ref:
    | 'requirement'
    | 'coverage'
    | 'escalation'
    | 'routing_primary'
    | 'routing_transport'
    | `pending:${string}`;
  reason?: ExceptionReason;
  templateVars?: ExceptionTemplateVars;
  promisedToPatientAt?: { dayOffset: number; hour: number; minute: number };
  promiseKeptAt?: { dayOffset: number; hour: number; minute: number };
}

export interface SimulationPendingItemSpec {
  key: string;
  itemType: string;
  status: string;
  resolutionOwner?: 'agent' | 'care_team';
  requiresPatientAction?: boolean;
  resolvedAt?: { dayOffset: number; hour: number; minute: number };
  verifiedAt?: { dayOffset: number; hour: number; minute: number };
}

export interface SimulationTeachBackSpec {
  key: string;
  outcome: 'correct' | 'partial' | 'incorrect';
  required: boolean;
  reTaught?: boolean;
}

export interface SimulationEscalationSpec {
  promptType: string;
  level: 'emergency' | 'urgent' | 'moderate';
  verificationState?: 'confirmed' | 'unconfirmed';
  reviewedAt?: { dayOffset: number; hour: number; minute: number };
  dispositionConfirmedVia?: string;
  reviewedByRole?: string;
}

export interface SimulationEvent {
  id: string;
  dayOffset: number;
  hour: number;
  minute: number;
  narrative: string;
  touchpoint?: {
    purpose: string;
    channel: 'call' | 'sms';
    status: 'done' | 'reached' | 'not_reached' | 'skipped' | 'deferred' | 'upcoming';
  };
  actions?: SimulationActionSpec[];
  pendingItems?: SimulationPendingItemSpec[];
  teachBack?: SimulationTeachBackSpec[];
  escalation?: SimulationEscalationSpec;
  requirementTransition?: {
    to: RequirementStatus;
    bookedBy?: 'patient_self' | 'coordinator_call' | 'care_team' | 'pre_existing';
    scheduledAppointmentId?: string;
    appointmentState?: 'upcoming' | 'attended' | 'missed';
    appointmentAt?: { dayOffset: number; hour: number; minute: number };
  };
}

export interface EdEpisodeArchetype {
  key: ArchetypeKey;
  label: string;
  patient: {
    initials: string;
    shortId: string;
    language: 'English' | 'Spanish';
    timeZone: string;
    payerRecord: string | null;
    payerSaid: string;
    coverageMatchesRecord: boolean | null;
  };
  /** Fixed ISO instant. No simulation path reads the wall clock. */
  enrollmentInstant: string;
  dischargeDate: string;
  sameDayCallMinuteOffset: number;
  discharge: DischargeSummaryParsed;
  destinations: FollowupDestination[];
  sdohFlags: Array<'transportation' | 'financial_strain' | 'housing_stability'>;
  hasMedicationsToStart: boolean;
  diagnosisModule:
    | { kind: 'keyed'; key: EdDiagnosisKey }
    | {
        kind: 'generic';
        context: {
          dischargeDiagnosis: string;
          medications: string[];
          warningSymptoms: string[];
          followUpAppointment: {
            type: string;
            date: string;
            provider: string;
            location: string;
          };
        };
      };
  events: SimulationEvent[];
}

/**
 * Test-only reviewed universal red flags for the generic-module simulation.
 * The production universal list is intentionally empty; these fictional lines
 * are passed in only by the pure simulator to exercise the real generic builder.
 */
export const TEST_ONLY_UNIVERSAL_RED_FLAGS: RedFlag[] = [
  {
    key: 'sim_universal_breathing',
    en: 'Severe trouble breathing or blue lips',
    es: 'Dificultad grave para respirar o labios azules',
  },
  {
    key: 'sim_universal_unresponsive',
    en: 'Fainting or being hard to wake',
    es: 'Desmayo o dificultad para despertar',
  },
];

// All destinations below are fictional simulation fixtures, not real clinics.
const FICTIONAL_DESTINATIONS: FollowupDestination[] = [
  {
    id: 'sim-dest-fqhc-riverbend',
    kind: 'fqhc',
    label: 'Riverbend Community Health (fictional)',
    specialties: [],
    payerClasses: ['uninsured', 'medicaid'],
    schedulingMode: 'patient_calls',
    phone: '+15550101001',
    priorityOrder: 10,
    isActive: true,
    networkStatus: 'unknown',
  },
  {
    id: 'sim-dest-financial-harbor',
    kind: 'financial_counseling',
    label: 'Harbor Financial Counseling (fictional)',
    specialties: [],
    payerClasses: [],
    schedulingMode: 'info_only',
    phone: '+15550101002',
    priorityOrder: 20,
    isActive: true,
  },
  {
    id: 'sim-dest-charity-pharmacy',
    kind: 'charity_pharmacy',
    label: 'Open Door Charity Pharmacy (fictional)',
    specialties: [],
    payerClasses: [],
    schedulingMode: 'info_only',
    phone: '+15550101003',
    priorityOrder: 30,
    isActive: true,
  },
  {
    id: 'sim-dest-cardiology-northstar',
    kind: 'specialist_clinic',
    label: 'Northstar Cardiology (fictional)',
    specialties: ['cardiology'],
    payerClasses: ['commercial'],
    schedulingMode: 'coordinator_call',
    phone: '+15550101004',
    priorityOrder: 10,
    isActive: true,
    networkStatus: 'in_network',
  },
  {
    id: 'sim-dest-community-transport',
    kind: 'community_resource',
    label: 'County Community Transport Line (fictional)',
    specialties: [],
    payerClasses: [],
    schedulingMode: 'info_only',
    phone: '+15550101005',
    notes: 'Fictional non-emergency transport resource.',
    priorityOrder: 10,
    isActive: true,
  },
];

const destinations = (): FollowupDestination[] =>
  FICTIONAL_DESTINATIONS.map((destination) => ({
    ...destination,
    specialties: [...destination.specialties],
    payerClasses: [...destination.payerClasses],
  }));

const UTI_UNINSURED: EdEpisodeArchetype = {
  key: 'uti_uninsured',
  label: 'UTI · uninsured · Spanish',
  patient: {
    initials: 'LM',
    shortId: 'U101',
    language: 'Spanish',
    timeZone: 'America/New_York',
    payerRecord: null,
    payerSaid: 'no insurance',
    coverageMatchesRecord: null,
  },
  enrollmentInstant: '2026-06-01T17:00:00.000Z', // 13:00 EDT
  dischargeDate: '2026-06-01',
  sameDayCallMinuteOffset: 240,
  discharge: {
    diagnoses: ['Urinary tract infection'],
    medicationsToStart: ['Fictional antibiotic exactly as written on the discharge list'],
    followUp: ['Follow up with primary care or a community clinic in 3-5 days.'],
    warningSymptoms: [
      'Return for fever that comes back.',
      'Return for worsening side or back pain.',
      'Return if you cannot keep fluids or medicine down.',
    ],
    rawText: 'SIMULATION ONLY — fictional UTI discharge summary.',
    extractedAt: '2026-06-01T17:00:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: ['financial_strain'],
  hasMedicationsToStart: true,
  diagnosisModule: {
    kind: 'generic',
    context: {
      dischargeDiagnosis: 'Urinary tract infection',
      medications: ['Fictional antibiotic exactly as written'],
      warningSymptoms: [
        'Return for fever that comes back.',
        'Return for worsening side or back pain.',
        'Return if you cannot keep fluids or medicine down.',
      ],
      followUpAppointment: {
        type: 'Primary care or community clinic',
        date: 'within 3 to 5 days',
        provider: 'Not yet selected',
        location: 'Community clinic',
      },
    },
  },
  events: [
    {
      id: 'intro', dayOffset: 0, hour: 13, minute: 3,
      narrative: 'D0 13:03 — Heather introduced the fictional program in Spanish.',
      touchpoint: { purpose: 'intro', channel: 'call', status: 'done' },
      actions: [
        { kind: 'explained', actor: 'heather', summary: 'Explained the post-ED follow-up program in Spanish.', outcome: 'done', ref: 'requirement' },
      ],
    },
    {
      id: 'same-day', dayOffset: 0, hour: 17, minute: 0,
      narrative: 'D0 17:00 — Patient said the antibiotic was picked up and they have no insurance. PCP/community follow-up was routed to the fictional FQHC for the patient to call; financial counseling and charity-pharmacy resources were texted. Two return precautions were correct; one was re-taught and then correct.',
      touchpoint: { purpose: 'same_day_assessment', channel: 'call', status: 'reached' },
      actions: [
        { kind: 'confirmed', actor: 'heather', summary: 'Confirmed the antibiotic was picked up.', outcome: 'verified', ref: 'pending:medication_access' },
        { kind: 'routed', actor: 'heather', summary: 'Routed primary-care follow-up using the real payer-aware routing decision.', outcome: 'done', ref: 'routing_primary' },
        { kind: 'texted', actor: 'heather', summary: 'Texted the fictional financial-counseling resource.', outcome: 'done', ref: 'pending:resource_delivery' },
        { kind: 'texted', actor: 'heather', summary: 'Texted the fictional charity-pharmacy resource.', outcome: 'done', ref: 'pending:resource_delivery' },
        { kind: 'explained', actor: 'heather', summary: 'Re-taught the missed return precaution and heard it back correctly.', outcome: 'verified', ref: 'pending:return_precaution' },
      ],
      pendingItems: [
        { key: 'medication_access', itemType: 'medication_access_confirmed', status: 'completed', resolutionOwner: 'agent', requiresPatientAction: false, verifiedAt: { dayOffset: 0, hour: 17, minute: 4 } },
        { key: 'resource_delivery', itemType: 'uninsured_resources_delivered', status: 'completed', resolutionOwner: 'agent', requiresPatientAction: false, verifiedAt: { dayOffset: 0, hour: 17, minute: 8 } },
      ],
      teachBack: [
        { key: 'return_fever', outcome: 'correct', required: true },
        { key: 'return_back_pain', outcome: 'correct', required: true },
        { key: 'return_keep_medicine_down', outcome: 'incorrect', required: true, reTaught: true },
        { key: 'return_keep_medicine_down', outcome: 'correct', required: true },
      ],
    },
    {
      id: 'sms-ok', dayOffset: 1, hour: 11, minute: 0,
      narrative: 'D1 11:00 — Patient replied “ok” to the check-in text.',
      touchpoint: { purpose: 'day_1_check_in', channel: 'sms', status: 'reached' },
      actions: [{ kind: 'confirmed', actor: 'patient', summary: 'Patient replied “ok” to the day-one text.', outcome: 'done', ref: 'requirement' }],
    },
    {
      id: 'patient-books', dayOffset: 2, hour: 14, minute: 0,
      narrative: 'D2 14:00 — Fever was gone. Patient had called the fictional FQHC and booked a day-five visit.',
      touchpoint: { purpose: 'symptom_and_booking_check', channel: 'call', status: 'reached' },
      requirementTransition: { to: 'booked', bookedBy: 'patient_self', scheduledAppointmentId: 'sim-uti-appt-001', appointmentState: 'upcoming', appointmentAt: { dayOffset: 5, hour: 10, minute: 0 } },
      actions: [{ kind: 'booked', actor: 'patient', summary: 'Patient booked the fictional FQHC visit for day five.', outcome: 'verified', ref: 'requirement' }],
    },
    {
      id: 'day-four-sms', dayOffset: 4, hour: 10, minute: 0,
      narrative: 'D4 10:00 — Appointment reminder text sent.',
      touchpoint: { purpose: 'appointment_reminder', channel: 'sms', status: 'done' },
      actions: [{ kind: 'texted', actor: 'heather', summary: 'Sent the day-five appointment reminder.', outcome: 'done', ref: 'requirement' }],
    },
    {
      id: 'antibiotic-call', dayOffset: 5, hour: 16, minute: 0,
      narrative: 'D5 16:00 — Patient said they were still taking the antibiotic as written.',
      touchpoint: { purpose: 'antibiotic_adherence', channel: 'call', status: 'reached' },
      actions: [{ kind: 'confirmed', actor: 'heather', summary: 'Confirmed the antibiotic was still being taken.', outcome: 'verified', ref: 'pending:medication_access' }],
    },
    {
      id: 'close-out', dayOffset: 7, hour: 13, minute: 0,
      narrative: 'D7 13:00 — Attendance was confirmed, all teach-back items were correct, and the fictional survey/SUS was offered.',
      touchpoint: { purpose: 'episode_close_out', channel: 'call', status: 'reached' },
      requirementTransition: { to: 'attended', bookedBy: 'patient_self', scheduledAppointmentId: 'sim-uti-appt-001', appointmentState: 'attended', appointmentAt: { dayOffset: 5, hour: 10, minute: 0 } },
      actions: [
        { kind: 'verified', actor: 'heather', summary: 'Verified attendance at the fictional FQHC visit.', outcome: 'verified', ref: 'requirement' },
        { kind: 'closed', actor: 'heather', summary: 'Closed the episode after all required items were correct.', outcome: 'done', ref: 'requirement' },
      ],
    },
  ],
};

const CHEST_PAIN_COMMERCIAL: EdEpisodeArchetype = {
  key: 'chest_pain_commercial',
  label: 'Chest pain · commercial coverage',
  patient: {
    initials: 'AR',
    shortId: 'C202',
    language: 'English',
    timeZone: 'America/New_York',
    payerRecord: 'commercial',
    payerSaid: 'employer plan',
    coverageMatchesRecord: true,
  },
  // 20:10 EDT. DEFAULT_CALL_WINDOW ends at 20:00; 19:10 did not defer in the real function.
  enrollmentInstant: '2026-06-09T00:10:00.000Z',
  dischargeDate: '2026-06-08',
  sameDayCallMinuteOffset: 0,
  discharge: {
    diagnoses: ['Chest pain with normal ED workup'],
    followUp: ['Follow up with cardiology in 1-2 weeks.'],
    warningSymptoms: ['Seek urgent evaluation for new or different chest pain.'],
    rawText: 'SIMULATION ONLY — fictional chest-pain discharge summary.',
    extractedAt: '2026-06-09T00:10:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: [],
  hasMedicationsToStart: false,
  diagnosisModule: { kind: 'keyed', key: 'chest_pain_normal_workup' },
  events: [
    {
      id: 'intro', dayOffset: 0, hour: 20, minute: 13,
      narrative: 'D0 20:13 — Heather introduced the fictional program.',
      touchpoint: { purpose: 'intro', channel: 'call', status: 'done' },
      actions: [{ kind: 'explained', actor: 'heather', summary: 'Explained the post-ED follow-up program.', outcome: 'done', ref: 'requirement' }],
    },
    {
      id: 'deferred-call', dayOffset: 1, hour: 9, minute: 0,
      narrative: 'D1 09:00 — The same-day call was deferred after the calling window. Cardiology follow-up in one to two weeks routed to coordinator calling; availability was captured, the fictional clinic booked day nine, and a confirmation text was sent.',
      touchpoint: { purpose: 'same_day_assessment', channel: 'call', status: 'reached' },
      requirementTransition: { to: 'booked', bookedBy: 'coordinator_call', scheduledAppointmentId: 'sim-chest-appt-001', appointmentState: 'upcoming', appointmentAt: { dayOffset: 9, hour: 11, minute: 30 } },
      actions: [
        { kind: 'routed', actor: 'heather', summary: 'Routed cardiology follow-up using the real payer-aware routing decision.', outcome: 'done', ref: 'routing_primary' },
        { kind: 'confirmed', actor: 'heather', summary: 'Captured appointment availability for the coordinator.', outcome: 'verified', ref: 'pending:booking_confirmation' },
        { kind: 'booked', actor: 'navigator', summary: 'Coordinator call booked the fictional day-nine cardiology visit.', outcome: 'verified', ref: 'requirement' },
        { kind: 'texted', actor: 'heather', summary: 'Sent the fictional appointment confirmation text.', outcome: 'done', ref: 'pending:booking_confirmation' },
      ],
      pendingItems: [
        { key: 'booking_confirmation', itemType: 'appointment_confirmation_sent', status: 'completed', resolutionOwner: 'agent', requiresPatientAction: false, verifiedAt: { dayOffset: 1, hour: 9, minute: 20 } },
        { key: 'attendance_verification', itemType: 'future_appointment_attendance_verification', status: 'open' },
      ],
      teachBack: [
        { key: 'new_or_different_pain', outcome: 'correct', required: true },
        { key: 'cardiology_followup', outcome: 'correct', required: true },
      ],
    },
    {
      id: 'urgent-pain', dayOffset: 2, hour: 10, minute: 14,
      narrative: 'D2 10:14 — Patient reported “new pain, different from before.” Heather advised urgent re-evaluation and promised a navigator follow-up. The navigator closed the handoff at 11:02.',
      touchpoint: { purpose: 'symptom_check', channel: 'call', status: 'reached' },
      escalation: { promptType: 'chest_pain_changed', level: 'urgent', verificationState: 'confirmed', reviewedAt: { dayOffset: 2, hour: 11, minute: 2 }, dispositionConfirmedVia: 'care_team', reviewedByRole: 'navigator' },
      actions: [
        { kind: 'handoff', actor: 'heather', summary: 'Handed new or different chest pain to the navigator for urgent re-evaluation.', outcome: 'verified', ref: 'escalation', reason: 'urgent_red_flag', promisedToPatientAt: { dayOffset: 2, hour: 10, minute: 14 }, promiseKeptAt: { dayOffset: 2, hour: 11, minute: 2 } },
      ],
    },
    {
      id: 'day-four-sms', dayOffset: 4, hour: 12, minute: 0,
      narrative: 'D4 12:00 — Follow-up and return-precaution text sent.',
      touchpoint: { purpose: 'day_4_check_in', channel: 'sms', status: 'done' },
      actions: [{ kind: 'texted', actor: 'heather', summary: 'Sent the day-four follow-up text.', outcome: 'done', ref: 'requirement' }],
    },
    {
      id: 'day-seven', dayOffset: 7, hour: 14, minute: 0,
      narrative: 'D7 14:00 — The day-nine cardiology visit was still in the future and all teach-back items were correct.',
      touchpoint: { purpose: 'episode_close_out', channel: 'call', status: 'reached' },
      actions: [{ kind: 'confirmed', actor: 'heather', summary: 'Confirmed the day-nine cardiology visit remained booked.', outcome: 'verified', ref: 'requirement' }],
    },
  ],
};

const ABD_PAIN_MEDICAID_TRANSPORT: EdEpisodeArchetype = {
  key: 'abd_pain_medicaid_transport',
  label: 'Abdominal pain · Medicaid · transport barrier',
  patient: {
    initials: 'JT',
    shortId: 'A303',
    language: 'English',
    timeZone: 'America/New_York',
    payerRecord: 'Medicaid',
    payerSaid: 'Medicaid',
    coverageMatchesRecord: true,
  },
  enrollmentInstant: '2026-06-15T16:00:00.000Z', // 12:00 EDT
  dischargeDate: '2026-06-15',
  sameDayCallMinuteOffset: 180,
  discharge: {
    diagnoses: ['Abdominal pain with normal ED workup'],
    followUp: ['Return to the ED for a re-check within 24 hours.'],
    warningSymptoms: ['Return sooner if the pain worsens or changes.'],
    rawText: 'SIMULATION ONLY — fictional abdominal-pain discharge summary.',
    extractedAt: '2026-06-15T16:00:00.000Z',
  },
  destinations: destinations(),
  sdohFlags: ['transportation'],
  hasMedicationsToStart: false,
  diagnosisModule: { kind: 'keyed', key: 'abdominal_pain_normal_workup' },
  events: [
    {
      id: 'intro', dayOffset: 0, hour: 12, minute: 3,
      narrative: 'D0 12:03 — Heather introduced the fictional program with the care partner participating.',
      touchpoint: { purpose: 'intro', channel: 'call', status: 'done' },
      actions: [{ kind: 'explained', actor: 'heather', summary: 'Explained the post-ED follow-up program to the patient and care partner.', outcome: 'done', ref: 'requirement' }],
    },
    {
      id: 'same-day', dayOffset: 0, hour: 15, minute: 0,
      narrative: 'D0 15:00 — Pain was unchanged. The required 24-hour ED re-check routed to a care-team task, and Heather told the patient a navigator would follow up. A transportation barrier added the fictional community transport line as a secondary destination and that resource was texted.',
      touchpoint: { purpose: 'same_day_assessment', channel: 'call', status: 'reached' },
      actions: [
        { kind: 'handoff', actor: 'heather', summary: 'Handed the required 24-hour ED re-check to the navigator.', outcome: 'pending_verification', ref: 'requirement', reason: 'ed_recheck_required', promisedToPatientAt: { dayOffset: 0, hour: 15, minute: 0 }, promiseKeptAt: { dayOffset: 2, hour: 9, minute: 15 } },
        { kind: 'texted', actor: 'heather', summary: 'Texted the fictional community transport resource.', outcome: 'done', ref: 'routing_transport' },
      ],
      pendingItems: [
        { key: 'transport_resource', itemType: 'transport_resource_delivered', status: 'completed', resolutionOwner: 'agent', requiresPatientAction: false, verifiedAt: { dayOffset: 0, hour: 15, minute: 7 } },
        { key: 'care_partner_plan', itemType: 'care_partner_recheck_plan_confirmed', status: 'completed', resolutionOwner: 'agent', requiresPatientAction: true, resolvedAt: { dayOffset: 0, hour: 15, minute: 10 } },
      ],
    },
    {
      id: 'recheck-complete', dayOffset: 2, hour: 9, minute: 15,
      narrative: 'D2 09:15 — The navigator-booked ED re-check happened; the patient promise was marked kept.',
      touchpoint: { purpose: 'recheck_verification', channel: 'call', status: 'reached' },
      requirementTransition: { to: 'booked', bookedBy: 'care_team', scheduledAppointmentId: 'sim-abd-appt-001', appointmentState: 'attended', appointmentAt: { dayOffset: 1, hour: 14, minute: 0 } },
      actions: [{ kind: 'booked', actor: 'navigator', summary: 'Navigator booked the fictional ED re-check.', outcome: 'verified', ref: 'requirement' }],
    },
    {
      id: 'recheck-attended', dayOffset: 2, hour: 9, minute: 16,
      narrative: 'D2 09:16 — Attendance at the ED re-check was reconciled.',
      requirementTransition: { to: 'attended', bookedBy: 'care_team', scheduledAppointmentId: 'sim-abd-appt-001', appointmentState: 'attended', appointmentAt: { dayOffset: 1, hour: 14, minute: 0 } },
      actions: [{ kind: 'verified', actor: 'navigator', summary: 'Verified the fictional ED re-check attendance.', outcome: 'verified', ref: 'requirement' }],
    },
    {
      id: 'day-seven', dayOffset: 7, hour: 13, minute: 0,
      narrative: 'D7 13:00 — The re-check remained recorded as attended and the episode closed.',
      touchpoint: { purpose: 'episode_close_out', channel: 'call', status: 'reached' },
      actions: [{ kind: 'closed', actor: 'heather', summary: 'Closed the episode with the re-check attended.', outcome: 'done', ref: 'requirement' }],
    },
  ],
};

export const ED_EPISODE_ARCHETYPES: Record<ArchetypeKey, EdEpisodeArchetype> = {
  uti_uninsured: UTI_UNINSURED,
  chest_pain_commercial: CHEST_PAIN_COMMERCIAL,
  abd_pain_medicaid_transport: ABD_PAIN_MEDICAID_TRANSPORT,
};

/** Type-only marker documenting that routing decisions are produced by the engine. */
export type ArchetypeRoutingDecision = RoutingDecision;
