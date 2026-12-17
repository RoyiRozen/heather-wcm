/**
 * Billing-simulation archetypes — DATA ONLY.
 *
 * An archetype is a fictional patient plus a timeline of events expressed as
 * day offsets from discharge. The engine (`billing-simulation.ts`) resolves the
 * offsets to dates and runs the real billing catalogs over them.
 *
 * Nothing here is a real person or a real chart. Every rendered surface and
 * every generated document says so.
 */

import type { TcmDischargeSetting } from '../../../../packages/storage/src/lib/tcm-billing-requirements';

export type SimulationActor = 'hospital' | 'system' | 'heather' | 'navigator' | 'practitioner';

export type SimulationEventKind =
  | 'discharge'
  | 'enrollment'
  | 'heather_call'
  | 'heather_missed_call'
  | 'navigator_call'
  | 'navigator_task'
  | 'medication_reconciliation'
  | 'face_to_face_visit'
  | 'pin_consent';

export interface ArchetypeEvent {
  id: string;
  /** Days after discharge (discharge day = 0). */
  dayOffset: number;
  actor: SimulationActor;
  kind: SimulationEventKind;
  title: string;
  detail: string;
  /** Minutes Heather spent on a completed call. Feeds CCM/RPM, exactly like `call_records.duration`. */
  heatherMinutes?: number;
  /** Documented navigator minutes. Feeds TCM support (inside the window) or PIN (after it). Never both. */
  staffMinutes?: number;
  /** Navigator activity label for the PIN time log. */
  staffActivity?: string;
  /** True when a two-way exchange with the patient happened (TCM contact evidence). */
  reachedPatient?: boolean;
  /** Counts as one SMS thread touched (0 minutes, as in production). */
  smsTouch?: boolean;
  /** An escalation Heather raised on this event. */
  escalation?: { level: 'yellow'; reason: string };
}

export interface ArchetypeMedication {
  name: string;
  dose: string;
  status: 'new' | 'continued' | 'changed' | 'discontinued';
  note?: string;
}

export interface BillingArchetype {
  id: string;
  label: string;
  condition: 'heart_failure';
  patient: {
    displayName: string;
    initials: string;
    age: number;
    sex: string;
    mrn: string;
    payer: string;
    language: string;
    livingSituation: string;
  };
  admission: {
    reason: string;
    lengthOfStayNights: number;
    setting: TcmDischargeSetting;
    dischargedToCommunity: boolean;
    disposition: string;
  };
  principalCondition: { label: string; icd10: string };
  chronicConditions: Array<{ label: string; icd10: string }>;
  dischargeMedications: ArchetypeMedication[];
  /** What the patient told Heather she was actually taking on the first call. */
  patientReportedDiscrepancy: { medication: string; finding: string; risk: string; resolution: string };
  baselineWeightLbs: number;
  defaultDischargeDate: string;
  /** Number of calendar months to evaluate, starting with the discharge month. */
  monthsToSimulate: number;
  events: ArchetypeEvent[];
  /** Day offsets with a recorded (voice-reported) weight. */
  weightDayOffsets: number[];
}

function range(from: number, to: number, skip: number[] = []): number[] {
  const skipSet = new Set(skip);
  const out: number[] = [];
  for (let day = from; day <= to; day += 1) {
    if (!skipSet.has(day)) out.push(day);
  }
  return out;
}

export const HF_DISCHARGE_NAVIGATION: BillingArchetype = {
  id: 'hf_discharge_navigation',
  label: 'Heart failure — discharge to navigation',
  condition: 'heart_failure',
  patient: {
    displayName: 'Eleanor W. (simulated)',
    initials: 'EW',
    age: 74,
    sex: 'Female',
    mrn: 'SIM-HF-001',
    payer: 'Medicare fee-for-service',
    language: 'English',
    livingSituation: 'Lives alone; daughter nearby, helps with pharmacy runs',
  },
  admission: {
    reason: 'Acute decompensated heart failure',
    lengthOfStayNights: 5,
    setting: 'inpatient_acute',
    dischargedToCommunity: true,
    disposition: 'Home, self-care',
  },
  principalCondition: {
    label: 'Chronic systolic heart failure with reduced ejection fraction (EF 30%)',
    icd10: 'I50.22',
  },
  chronicConditions: [
    { label: 'Hypertension', icd10: 'I10' },
    { label: 'Type 2 diabetes mellitus', icd10: 'E11.9' },
    { label: 'Chronic kidney disease, stage 3a', icd10: 'N18.31' },
  ],
  dischargeMedications: [
    { name: 'Sacubitril/valsartan', dose: '24/26 mg twice daily', status: 'new', note: 'Replaces lisinopril' },
    { name: 'Empagliflozin', dose: '10 mg daily', status: 'new' },
    { name: 'Metoprolol succinate', dose: '50 mg daily', status: 'continued' },
    { name: 'Spironolactone', dose: '25 mg daily', status: 'continued' },
    { name: 'Furosemide', dose: '40 mg daily', status: 'changed', note: 'Increased from 20 mg' },
    { name: 'Lisinopril', dose: '20 mg daily', status: 'discontinued', note: 'Stopped at discharge — not to be taken with sacubitril/valsartan' },
  ],
  patientReportedDiscrepancy: {
    medication: 'Lisinopril 20 mg',
    finding: 'Patient reports still taking lisinopril from an old bottle alongside the new sacubitril/valsartan',
    risk: 'An ACE inhibitor must not be combined with sacubitril/valsartan (angioedema risk)',
    resolution:
      'RN navigator reviewed with the covering cardiology NP; patient told to stop lisinopril per the discharge list and set the bottle aside; pharmacy asked to cancel lisinopril refills',
  },
  baselineWeightLbs: 182.4,
  defaultDischargeDate: '2026-06-01',
  monthsToSimulate: 3,
  events: [
    // ---- Transition: the 30-day TCM window (day 0–29) ----------------------
    {
      id: 'e01', dayOffset: 0, actor: 'hospital', kind: 'discharge',
      title: 'Discharged home',
      detail: 'Five-night inpatient admission for acute decompensated heart failure. Discharged home, self-care.',
    },
    {
      id: 'e02', dayOffset: 0, actor: 'system', kind: 'enrollment',
      title: 'Discharge summary parsed; enrolled in the HF post-discharge journey',
      detail: 'Diagnoses, six medication lines and the follow-up instruction were read from the discharge summary. Welcome text sent.',
      smsTouch: true,
    },
    {
      id: 'e03', dayOffset: 1, actor: 'heather', kind: 'heather_call',
      title: 'Heather — first post-discharge call',
      detail: 'Medication walk-through found lisinopril still being taken with the new sacubitril/valsartan. Baseline weight 182.4 lb. No red-flag symptoms.',
      heatherMinutes: 11.5, reachedPatient: true,
      escalation: { level: 'yellow', reason: 'Medication discrepancy: discontinued ACE inhibitor still being taken with sacubitril/valsartan' },
    },
    {
      id: 'e04', dayOffset: 1, actor: 'navigator', kind: 'navigator_call',
      title: 'RN navigator — same-day callback',
      detail: 'Reviewed the alert, called the patient (14 min), confirmed the plan with the cardiology NP and the pharmacy (8 min). Patient stopped lisinopril.',
      staffMinutes: 22, staffActivity: 'Escalation callback + NP/pharmacy coordination', reachedPatient: true,
    },
    {
      id: 'e05', dayOffset: 3, actor: 'heather', kind: 'heather_call',
      title: 'Heather — symptom and diet check',
      detail: 'Symptoms stable. Low-sodium teach-back passed. Patient has no ride to Friday\'s cardiology visit.',
      heatherMinutes: 8, reachedPatient: true,
    },
    {
      id: 'e06', dayOffset: 3, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — ride arranged',
      detail: 'Booked non-emergency medical transport for the day-4 visit and confirmed the appointment with the clinic.',
      staffMinutes: 12, staffActivity: 'Transportation + visit confirmation',
    },
    {
      id: 'e07', dayOffset: 3, actor: 'navigator', kind: 'medication_reconciliation',
      title: 'Medication reconciliation completed in the chart',
      detail: 'Discharge list reconciled against patient-reported medications using Heather\'s draft. Lisinopril discrepancy resolved and documented.',
      staffMinutes: 15, staffActivity: 'Medication reconciliation',
    },
    {
      id: 'e08', dayOffset: 4, actor: 'practitioner', kind: 'face_to_face_visit',
      title: 'Cardiology NP — face-to-face TCM visit',
      detail: 'Attended; confirmed by the care team. Heart failure documented as a serious high-risk condition; navigation recommended. Labs ordered.',
    },
    {
      id: 'e09', dayOffset: 7, actor: 'heather', kind: 'heather_call',
      title: 'Heather — post-visit check',
      detail: 'Patient repeats the visit plan correctly. Taking all five medications as listed.',
      heatherMinutes: 9, reachedPatient: true,
    },
    {
      id: 'e10', dayOffset: 10, actor: 'heather', kind: 'heather_call',
      title: 'Heather — weight gain flagged',
      detail: 'Weight 185.8 lb, up 3.4 lb in two days, with mild ankle swelling. No shortness of breath at rest.',
      heatherMinutes: 7, reachedPatient: true,
      escalation: { level: 'yellow', reason: 'Weight gain of 3.4 lb in 2 days with new ankle swelling' },
    },
    {
      id: 'e11', dayOffset: 10, actor: 'navigator', kind: 'navigator_call',
      title: 'RN navigator — diuretic adjustment relayed',
      detail: 'Called the patient (10 min); NP ordered furosemide 40 mg twice daily for three days; order relayed and documented (6 min).',
      staffMinutes: 16, staffActivity: 'Escalation callback + diuretic order relay', reachedPatient: true,
    },
    {
      id: 'e12', dayOffset: 11, actor: 'heather', kind: 'heather_call',
      title: 'Heather — verification callback',
      detail: 'Patient confirms she took the extra dose. Weight 184.6 lb and falling. Escalation confirmed resolved as an outpatient.',
      heatherMinutes: 5, reachedPatient: true,
    },
    {
      id: 'e13', dayOffset: 14, actor: 'heather', kind: 'heather_call',
      title: 'Heather — weekly check-in',
      detail: 'Weight back to 182.9 lb. Swelling gone.',
      heatherMinutes: 7, reachedPatient: true,
    },
    {
      id: 'e14', dayOffset: 21, actor: 'heather', kind: 'heather_call',
      title: 'Heather — weekly check-in',
      detail: 'Stable. Asked about a lower-cost pharmacy for empagliflozin; passed to the navigator.',
      heatherMinutes: 6.5, reachedPatient: true,
    },
    {
      id: 'e15', dayOffset: 25, actor: 'navigator', kind: 'pin_consent',
      title: 'RN navigator — navigation program explained, verbal consent',
      detail: 'Explained monthly navigation and the Medicare cost-share. Patient agreed; verbal consent documented.',
      staffMinutes: 9, staffActivity: 'PIN consent conversation', reachedPatient: true,
    },
    {
      id: 'e16', dayOffset: 28, actor: 'heather', kind: 'heather_call',
      title: 'Heather — end-of-transition check-in',
      detail: 'Stable at 182.2 lb. Knows her warning signs and who to call.',
      heatherMinutes: 8, reachedPatient: true,
    },

    // ---- Navigation month 1 (day 30–60) ------------------------------------
    {
      id: 'e17', dayOffset: 31, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — person-centered assessment and care plan',
      detail: 'Goals, barriers and the HF action plan reviewed with the patient and written into the care plan.',
      staffMinutes: 20, staffActivity: 'Person-centered assessment + care plan', reachedPatient: true,
    },
    { id: 'e18', dayOffset: 35, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable. Daily weights on track.', heatherMinutes: 7, reachedPatient: true },
    {
      id: 'e19', dayOffset: 37, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — prior authorization for sacubitril/valsartan',
      detail: 'Worked the prior authorization with the pharmacy and the plan so the refill would not lapse.',
      staffMinutes: 25, staffActivity: 'Prior authorization',
    },
    { id: 'e20', dayOffset: 42, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable. Refill picked up.', heatherMinutes: 6.5, reachedPatient: true },
    {
      id: 'e21', dayOffset: 44, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — low-sodium meal program application',
      detail: 'Patient struggles to cook low-sodium meals alone. Application to the county home-delivered meal program submitted.',
      staffMinutes: 18, staffActivity: 'Community resource referral (food)',
    },
    { id: 'e22', dayOffset: 49, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable. Meals start next week.', heatherMinutes: 8, reachedPatient: true },
    {
      id: 'e23', dayOffset: 51, actor: 'navigator', kind: 'navigator_call',
      title: 'RN navigator — caregiver coaching and cardiology follow-up',
      detail: 'Coached the daughter on the weight-gain action plan; scheduled the 3-month cardiology follow-up.',
      staffMinutes: 15, staffActivity: 'Caregiver coaching + scheduling', reachedPatient: true,
    },
    { id: 'e24', dayOffset: 56, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable at 181.8 lb.', heatherMinutes: 7.5, reachedPatient: true },
    {
      id: 'e25', dayOffset: 58, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — month-end care plan review',
      detail: 'Reviewed the month of calls and weights; care plan updated.',
      staffMinutes: 12, staffActivity: 'Care plan review',
    },

    // ---- Navigation month 2 (day 61–91) ------------------------------------
    { id: 'e26', dayOffset: 63, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable.', heatherMinutes: 6, reachedPatient: true },
    {
      id: 'e27', dayOffset: 65, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — echocardiogram scheduling',
      detail: 'Scheduled the follow-up echocardiogram and arranged the ride.',
      staffMinutes: 15, staffActivity: 'Test scheduling + transportation',
    },
    { id: 'e28', dayOffset: 70, actor: 'heather', kind: 'heather_missed_call', title: 'Heather — no answer', detail: 'No answer; HIPAA-safe voicemail left. Retried next week.', reachedPatient: false },
    { id: 'e29', dayOffset: 77, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Was away visiting family. Stable; missed four weights.', heatherMinutes: 9, reachedPatient: true },
    {
      id: 'e30', dayOffset: 79, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — refill synchronization',
      detail: 'Aligned all five refills to one pickup date with the pharmacy.',
      staffMinutes: 18, staffActivity: 'Refill synchronization',
    },
    { id: 'e31', dayOffset: 84, actor: 'heather', kind: 'heather_call', title: 'Heather — weekly check-in', detail: 'Stable at 181.5 lb.', heatherMinutes: 9.5, reachedPatient: true },
    {
      id: 'e32', dayOffset: 86, actor: 'navigator', kind: 'navigator_task',
      title: 'RN navigator — care plan review',
      detail: 'Care plan reviewed ahead of the cardiology follow-up.',
      staffMinutes: 12, staffActivity: 'Care plan review',
    },
  ],
  weightDayOffsets: [
    ...range(1, 29, [6, 13, 20, 27]),
    ...range(30, 60, [33, 34, 40, 47, 54]),
    ...range(61, 91, [66, 67, 68, 69, 70, 71, 72, 73, 80]),
  ],
};

export const BILLING_ARCHETYPES: Record<string, BillingArchetype> = {
  [HF_DISCHARGE_NAVIGATION.id]: HF_DISCHARGE_NAVIGATION,
};
