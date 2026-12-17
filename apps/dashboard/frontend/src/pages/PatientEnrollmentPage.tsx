/**
 * Patient Enrollment Page — "Smart Intake"
 *
 * Critical care-manager workflow: get a discharged patient into MedComm fast.
 * Document-first design: drag & drop, paste (text or screenshot), or browse a
 * discharge summary; the server OCRs/parses it and pre-fills the form. The
 * care manager reviews highlighted auto-filled fields and submits.
 *
 * Same API contract as before: previewDischargeSummary → createPatient →
 * uploadDischargeSummary. All original form fields preserved.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  assignProtocolToPatient,
  getEdTransitionsStatus,
  getProtocolTemplates,
  getWoundCareStatus,
  type AdherenceLevel,
  type CreatePatientPayload,
  type DischargePatientMatch,
  type DepressionSeverity,
  type DischargeSummarySuggestions,
  type FinancialStrainLevel,
  type HfType,
  type NyhaClass,
  type PatientDiseasePhase,
  type PatientRiskScore,
} from '../api';
import { features } from '../config/features';
import {
  buildEdProtocolVariants,
  buildWoundCaseContext,
  edGateError,
  INITIAL_WOUND_DETAILS,
  isWoundCareVariant,
  woundSummaryLabel,
  type WoundDetailsForm,
} from '../lib/ed-enrollment-variants';
import {
  autoPickFor,
  callPlanConditionOverride,
  readConditionFromPapers,
} from '../lib/ed-condition-check';
import { getCallPlanEnrollmentStatus, previewCallPlan } from '../api/call-plan';
import { CallPlanReviewCard, type CallPlanPreviewState } from '../components/call-plan/CallPlanReviewCard';
import { splitFreeTextList, splitMedicationEntries } from '../lib/medication-display';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CalendarCheck,
  Check,
  ChevronDown,
  ClipboardCheck,
  ClipboardList,
  ClipboardPaste,
  FileText,
  HeartPulse,
  PencilLine,
  Sparkles,
  Upload,
  UserRound,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { PageHeader, PageShell } from '../components/command-center/primitives';
import '../lib/command-center/tokens.css';
// Enrollment scan (ENROLLMENT_SCAN): the nurse photographs the discharge papers.
// Everything it adds to this page is behind `scanEnabled` (PLAN section 3.16).
import { Camera, Eye } from 'lucide-react';
import {
  getEnrollmentScanStatus,
  type ScanPhone,
  type ScanResult,
  type ScanSource,
} from '../api/enrollment-scans';
// ED pilot (WS-C): the WCM ED study participant checkbox.
import { getStudyAssessmentStatus } from '../api/study-assessment';
import { StudyParticipantCheckbox } from '../components/enrollment/StudyParticipantCheckbox';
import { studyCheckboxApplies, studyParticipantDefault, withStudyMarker } from '../lib/ed-study';
import { US_PHONE_HINT, US_PHONE_PLACEHOLDER, checkUsPhone } from '../lib/us-phone';
import { useEnrollmentScan } from '../lib/enrollment-scan/useEnrollmentScan';
import { ENROLLMENT_SCAN_COPY as SCAN_COPY } from '../lib/enrollment-scan/copy';
import {
  applyScanResultToForm,
  editedSectionsSince,
  formAfterScanFillGone,
  mergeEditedSections,
  preexistingSections,
  scanFillGoneWithoutScan,
  scanSectionValues,
  shouldWithhold,
  staleCopyOnEdit,
  typedNameForExtract,
  visibleHints,
  type ScanSectionValues,
} from '../lib/enrollment-scan/form-merge';
import type { ChipTone, TrayPage } from '../lib/enrollment-scan/types';
import { proceedReadBlock } from '../lib/enrollment-scan/scan-model';
import CameraCapture from '../components/enrollment-scan/CameraCapture';
import ScanTray from '../components/enrollment-scan/ScanTray';
import PagePreviewModal from '../components/enrollment-scan/PagePreviewModal';
import ScanResultSummary from '../components/enrollment-scan/ScanResultSummary';
import MissingFieldsBox from '../components/enrollment-scan/MissingFieldsBox';
import { missingHeatherFields, type HeatherFieldKey } from '../lib/missing-heather-fields';

/**
 * Default journey every newly enrolled patient is auto-assigned to.
 *
 * Was `ed_discharge_3day`, whose every row is deactivated — findPresets()
 * filters on isActive, so the lookup returned nothing and enrolment finished
 * with no protocol at all: a patient with no calls, no texts, and nothing
 * scheduled. Points at the CTP journey, which is active and seeded.
 */
const DEFAULT_ENROLLMENT_PRESET_KEY = 'hf_postdischarge_standard';

/**
 * Doc 11 PR-6 (dark behind VITE_HF_TIER_ENROLLMENT): risk score → HF cascade
 * tier mapping used when the coordinator leaves the journey on "Auto".
 * Clinician-overridable via the Care Journey selector next to the risk score.
 */
const HF_TIER_PRESET_BY_RISK: Record<PatientRiskScore, string> = {
  red: 'hf_postdischarge_high',
  yellow: 'hf_postdischarge_standard',
  green: 'hf_postdischarge_low',
};
const HF_TIER_DEFAULT_PRESET_KEY = 'hf_postdischarge_standard';
const JOURNEY_CHOICES: Array<{ value: string; label: string }> = [
  { value: 'auto', label: 'Auto: match to risk score (recommended)' },
  { value: 'hf_postdischarge_high', label: 'HF Cascade: High tier (intensified, day 0–42)' },
  { value: 'hf_postdischarge_standard', label: 'HF Cascade: Standard tier (day 0–42)' },
  { value: 'hf_postdischarge_low', label: 'HF Cascade: Low tier (day 0–30)' },
  // ED pilot lanes. `ed_discharge_3day` is deliberately NOT listed: its rows are
  // deactivated in the DB, so offering it would assign nothing.
  { value: 'ed_teachback_7day', label: 'ED Teach-Back + 7-Day Follow-Up' },
  { value: 'ed_followup_7day', label: 'ED 7-Day Follow-Up (no teach-back session)' },
  { value: 'ed_teachback_only', label: 'ED Teach-Back Only (no follow-up)' },
];

/**
 * The three ED pilot study diagnoses.
 *
 * Keys MUST match ED_DIAGNOSIS_KEYS in apps/api/src/lib/ed-diagnosis-modules.ts
 * — the server validates against that list with isEdDiagnosisKey and rejects
 * anything else, and the key selects the clinical module used on the call.
 * Labels are the EN module labels.
 */
const ED_DIAGNOSIS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'abdominal_pain_normal_workup', label: 'Abdominal pain (normal workup)' },
  { value: 'chest_pain_normal_workup', label: 'Chest pain (normal workup)' },
  { value: 'infection_antibiotics', label: 'Infection (on antibiotics)' },
];

/** A feature visibility probe; false until it answers, and on any error. */
function useEnabledProbe(probe: () => Promise<{ enabled?: boolean }>): boolean {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    probe()
      .then((res) => {
        if (!cancelled) setEnabled(Boolean(res.enabled));
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [probe]);

  return enabled;
}

function useEdTransitionsEnabled(): boolean {
  return useEnabledProbe(getEdTransitionsStatus);
}

function useWoundCareEnabled(): boolean {
  return useEnabledProbe(getWoundCareStatus);
}

/* Enrollment scan helpers (only reached while the scan feature is on). */

/** The accept list for the file input while photos are on. */
const SCAN_ACCEPT = 'image/*,.pdf,application/pdf,.txt,text/plain';
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.heic', '.heif', '.gif'];
const EMPTY_SCAN_SECTIONS: ScanSectionValues = {
  followUpAppointments: '',
  medicationsInput: '',
  warningSymptoms: '',
  allergies: '',
  diagnosis: '',
};

function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  const name = file.name.toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/** Whether a media query matches; false when it cannot be asked. */
function mediaMatches(query: string): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** The status dot tone for a page in the camera's recent strip (same rules as the tray's chips). */
function trayPageTone(page: TrayPage): ChipTone {
  if (page.localError) return 'bad';
  if (page.stage === 'preparing' || page.stage === 'queued' || page.stage === 'uploading' || page.stage === 'reading') {
    return 'busy';
  }
  const view = page.view;
  if (view?.status === 'reading') return 'busy';
  if (!view || page.stage === 'failed' || view.errorCode) return 'bad';
  if (view.quality === 'good') return view.issues.includes('handwriting') ? 'watch' : 'good';
  if (view.quality === 'retake') return 'watch';
  return 'bad';
}

/**
 * Which protocol tiles a user may see, by their department (migration 0076).
 * 'ed' staffs the ED pilot, 'ctp' the Community Tele-Paramedicine Program; NULL is unscoped (every
 * legacy user) and platform roles are cross-department, so both see everything.
 * The same rule is enforced server-side — this is not a cosmetic filter.
 */
function protocolIdsForDepartment(department?: string | null): Set<string> | null {
  if (department === 'ed') return new Set(['edp']);
  if (department === 'ctp') return new Set(['ctp']);
  return null; // unscoped: no filtering
}

/**
 * The signed-in user's department, read from the cached auth blob (the same
 * localStorage['user'] pattern SubNavBar and HeatherPromptPage use — there is no
 * auth context in this app).
 *
 * Platform roles (admin/developer) are cross-department by the same rule the
 * server applies for orgs, so they always see every protocol.
 */
function departmentFromStorage(): string | null {
  try {
    const stored = localStorage.getItem('user');
    if (!stored) return null;
    const parsed = JSON.parse(stored) as { department?: string | null; role?: string };
    if (parsed.role === 'admin' || parsed.role === 'developer') return null;
    return parsed.department ?? null;
  } catch {
    return null;
  }
}

/**
 * Patient Protocol Selector (sits beside the upload card on step 1).
 *
 * A row with a `presetKey` is live: selecting it overrides the Care Journey
 * logic in handleSubmit and enrolls the patient on that preset. A row without
 * one is inert — it can be selected but changes nothing, so unlinked rows are
 * labelled as such rather than silently assigning nothing.
 *
 * `presetKey` must name a preset that is ACTIVE in the database
 * (`protocolTemplateRepository.findPresets()` filters on isActive). A key that
 * points at a deactivated template resolves to no assignment at all — which is
 * exactly how `ed_discharge_3day` became a dead default after it was retired.
 * Verify with scripts/seed-protocol-presets.ts before adding a key here.
 */

const PATIENT_PROTOCOLS: Array<{
  id: string;
  code: string;
  name: string;
  note: string;
  presetKey?: string;
}> = [
  {
    id: 'ctp',
    code: 'CTP',
    name: 'Community Tele-Paramedicine Program',
    note: 'HF Post-Discharge Cascade: Standard tier',
    presetKey: 'hf_postdischarge_standard',
  },
  {
    id: 'edp',
    code: 'EDP',
    name: 'Emergency Department Protocol',
    // The concrete preset comes from the variant radio (ED_PROTOCOL_VARIANTS),
    // so this tile intentionally carries no presetKey of its own.
    note: 'ED pilot: teach-back and/or 7-day follow-up',
  },
];

/* ------------------------------------------------------------------ */
/* Brand tokens (MedComm guidelines)                                   */
/* ------------------------------------------------------------------ */

const B = {
  ink: '#111111',
  gray: '#4b5563',
  border: '#e5e7eb',
  elevated: '#EAF6FF',
  sky: '#A7CFF2',
  skyDeep: '#4E7BA6',
  coral: '#F27F68',
  coralDeep: '#D2553F',
  coralTint: '#FBE7E0',
  peach: '#FBBAAA',
  rose: '#D99B96',
  lavender: '#BBBAD9',
  sage: '#4E8C73',
  sageTint: '#E5F0EA',
  sand: '#B57A43',
  sandTint: '#F8EADB',
};

/** One calm icon chip per rubric section (the wizard stepper owns the numbering). */
const SECTION_ICONS: LucideIcon[] = [HeartPulse, CalendarCheck, ClipboardList, Users, FileText];

/* ------------------------------------------------------------------ */
/* Form model (unchanged)                                              */
/* ------------------------------------------------------------------ */

type FormState = {
  firstName: string;
  lastName: string;
  phone: string;
  mrn: string;
  language: 'en' | 'es';
  dob: string;
  sex: '' | 'male' | 'female' | 'other';
  admissionDate: string;
  dischargeDate: string;
  diseasePhase: PatientDiseasePhase;
  baselineWeightLbs: string;
  baselineWeightAsOf: string;
  /**
   * Explicit deferral of the baseline weight (MED-17). The form used to send the
   * server's `baselineWeightPending` bypass automatically whenever the weight was
   * blank, so the 422 could never fire and a patient could be enrolled without a
   * baseline silently. Deferring is now a deliberate choice the coordinator makes.
   */
  baselineWeightDeferred: boolean;
  riskScore: '' | PatientRiskScore;
  /** 'auto' = map from riskScore (PR-6); otherwise an explicit presetKey. */
  journeyPreset: string;
  diagnosis: string;
  hfType: HfType;
  nyhaClass: NyhaClass;
  lvefPercent: string;
  comorbidities: string;
  allergies: string;
  numberHospitalizations2yr: string;
  numberEdVisits2yr: string;
  symptomBurden: string;
  medicationsInput: string;
  followUpAppointments: string;
  warningSymptoms: string;
  careTeamContact: string;
  pharmacy: string;
  preferredContact: string;
  stageOfChange: string;
  medicationAdherence: AdherenceLevel;
  mainAdherenceBarrier: string;
  weightMonitoringFrequency: string;
  weightMonitoringBarrier: string;
  fluidAdherence: AdherenceLevel;
  fluidTargetMl: string;
  sodiumTargetMg: string;
  dietAdherence: AdherenceLevel;
  dietBarrier: string;
  financialStrain: FinancialStrainLevel;
  transportationAccess: string;
  socialSupport: string;
  healthLiteracy: string;
  depressionSeverity: DepressionSeverity;
  briefNarrative: string;
  dischargeInstructions: string;
  socialContext: string;
  familyInfo: string;
  caseManagerNotes: string;
  keyConcerns: string;
};

const INITIAL_FORM: FormState = {
  firstName: '',
  lastName: '',
  phone: '',
  mrn: '',
  language: 'en',
  dob: '',
  sex: '',
  admissionDate: '',
  dischargeDate: '',
  diseasePhase: 'post-acute-followup',
  baselineWeightLbs: '',
  baselineWeightAsOf: '',
  baselineWeightDeferred: false,
  riskScore: '',
  journeyPreset: 'auto',
  diagnosis: '',
  hfType: 'unknown',
  nyhaClass: 'unknown',
  lvefPercent: '',
  comorbidities: '',
  allergies: '',
  numberHospitalizations2yr: '',
  numberEdVisits2yr: '',
  symptomBurden: '',
  medicationsInput: '',
  followUpAppointments: '',
  warningSymptoms: '',
  careTeamContact: '',
  pharmacy: '',
  preferredContact: 'Voice',
  stageOfChange: 'Post-discharge',
  medicationAdherence: 'unknown',
  mainAdherenceBarrier: '',
  weightMonitoringFrequency: '',
  weightMonitoringBarrier: '',
  fluidAdherence: 'unknown',
  fluidTargetMl: '',
  sodiumTargetMg: '',
  dietAdherence: 'unknown',
  dietBarrier: '',
  financialStrain: 'unknown',
  transportationAccess: '',
  socialSupport: '',
  healthLiteracy: '',
  depressionSeverity: 'unknown',
  briefNarrative: '',
  dischargeInstructions: '',
  socialContext: '',
  familyInfo: '',
  caseManagerNotes: '',
  keyConcerns: '',
};

const diseasePhaseOptions: Array<{ value: PatientDiseasePhase; label: string }> = [
  { value: 'post-acute-followup', label: 'Post-acute follow-up' },
  { value: 'active-disease', label: 'Active disease' },
  { value: 'preventive-wellness', label: 'Preventive wellness' },
  { value: 'unknown', label: 'Unknown' },
];

const riskScoreOptions: Array<{ value: PatientRiskScore; label: string }> = [
  { value: 'red', label: 'Red' },
  { value: 'yellow', label: 'Yellow' },
  { value: 'green', label: 'Green' },
];

const hfTypeOptions: Array<{ value: HfType; label: string }> = [
  { value: 'hfrEF', label: 'HFrEF' },
  { value: 'hfpef', label: 'HFpEF' },
  { value: 'hfmrEF', label: 'HFmrEF' },
  { value: 'unknown', label: 'Unknown' },
];

const nyhaOptions: Array<{ value: NyhaClass; label: string }> = [
  { value: 'I', label: 'Class I' },
  { value: 'II', label: 'Class II' },
  { value: 'III', label: 'Class III' },
  { value: 'IV', label: 'Class IV' },
  { value: 'unknown', label: 'Unknown' },
];

const adherenceOptions: Array<{ value: AdherenceLevel; label: string }> = [
  { value: 'compliant', label: 'Compliant' },
  { value: 'sometimes_compliant', label: 'Sometimes compliant' },
  { value: 'non_compliant', label: 'Non-compliant' },
  { value: 'unknown', label: 'Unknown' },
];

const financialStrainOptions: Array<{ value: FinancialStrainLevel; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'mild', label: 'Mild' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'severe', label: 'Severe' },
  { value: 'unknown', label: 'Unknown' },
];

const depressionOptions: Array<{ value: DepressionSeverity; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'mild', label: 'Mild' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'severe', label: 'Severe' },
  { value: 'unknown', label: 'Unknown' },
];

const sexOptions: Array<{ value: FormState['sex']; label: string }> = [
  { value: '', label: 'Not set' },
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
  { value: 'other', label: 'Other' },
];

const preferredContactOptions = ['Voice', 'SMS', 'Either', 'Caregiver'];
const stageOfChangeOptions = ['Precontemplation', 'Contemplation', 'Preparation', 'Action', 'Maintenance', 'Post-discharge'];
const monitoringFrequencyOptions = ['Daily', 'Several times per week', 'Weekly', 'Rarely', 'Never'];
const symptomBurdenOptions = ['Low', 'Moderate', 'High', 'Severe'];
const transportationOptions = ['Own vehicle', 'Family/caregiver', 'Public transit', 'Rideshare', 'Limited access'];
const socialSupportOptions = ['Strong', 'Moderate', 'Limited', 'Isolated'];
const literacyOptions = ['High', 'Moderate', 'Limited'];

const ACCEPTED_EXTENSIONS = ['.pdf', '.txt', '.png', '.jpg', '.jpeg', '.webp'];

/* ------------------------------------------------------------------ */
/* Helpers (unchanged logic)                                           */
/* ------------------------------------------------------------------ */

/**
 * Commas inside brackets never split an entry: "Ibuprofen (Advil, Motrin) as
 * directed" used to be stored as two medications, "Ibuprofen (Advil" and
 * "Motrin) as directed …".
 */
function splitList(value: string): string[] {
  return splitFreeTextList(value);
}

/** Today's date on this device as YYYY-MM-DD (the ED enrollment day is the discharge date). */
function localTodayYmd(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function computeAgeFromDob(dob: string): number | undefined {
  if (!dob) return undefined;

  const parsed = new Date(dob);
  if (Number.isNaN(parsed.getTime())) return undefined;

  const now = new Date();
  let age = now.getFullYear() - parsed.getFullYear();
  const monthDiff = now.getMonth() - parsed.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < parsed.getDate())) {
    age -= 1;
  }

  if (age < 0 || age > 120) return undefined;
  return age;
}

function parseOptionalInt(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function pruneEmpty<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => {
      if (entry === undefined || entry === null || entry === '') return false;
      if (Array.isArray(entry) && entry.length === 0) return false;
      return true;
    }),
  ) as Partial<T>;
}

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

function normalizeSuggestedNumber(value?: string): string {
  if (!value) return '';
  const normalized = value.replace(/[^0-9.]/g, '').trim();
  return normalized;
}

/** LVEF often arrives as a range ("EF 15-20%") — preserve the dash. */
function normalizeLvef(value?: string): string {
  if (!value) return '';
  return value.replace(/[^0-9.\-–]/g, '').trim();
}

function optionalIfInitial<T extends string>(value: T, initial: T): T | undefined {
  return value === initial ? undefined : value;
}

/**
 * Build the medication textarea text from the discharge suggestion, annotating
 * START / STOP changes so the care manager — and the saved patient record —
 * keep the "what changed" detail from the discharge summary. Medications that
 * are only in the flat list (i.e. CONTINUE) are appended plain.
 */
function composeMedicationsText(caseContext: NonNullable<DischargeSummarySuggestions['caseContext']>): string {
  const start = (caseContext.medicationsToStart ?? []).map((m) => `${m} — START`);
  const stop = (caseContext.medicationsToStop ?? []).map((m) => `${m} — STOP`);
  const changed = new Set(
    [...(caseContext.medicationsToStart ?? []), ...(caseContext.medicationsToStop ?? [])].map((m) =>
      m.toLowerCase(),
    ),
  );
  const others = (caseContext.medications ?? []).filter((m) => !changed.has(m.toLowerCase()));
  return [...start, ...stop, ...others].join('\n');
}

function mergeAutofillIntoForm(form: FormState, suggestions: DischargeSummarySuggestions): FormState {
  const patient = suggestions.patient ?? {};
  const caseContext = suggestions.caseContext ?? {};
  const hfProfile = suggestions.hfProfile ?? {};

  return {
    ...form,
    firstName: isBlank(form.firstName) ? (patient.firstName ?? caseContext.firstName ?? form.firstName) : form.firstName,
    lastName: isBlank(form.lastName) ? (patient.lastName ?? caseContext.lastName ?? form.lastName) : form.lastName,
    mrn: isBlank(form.mrn) ? (patient.mrn ?? form.mrn) : form.mrn,
    language: form.language === INITIAL_FORM.language && patient.language ? patient.language : form.language,
    dischargeDate: isBlank(form.dischargeDate) ? (patient.dischargeDate ?? form.dischargeDate) : form.dischargeDate,
    diseasePhase:
      form.diseasePhase === INITIAL_FORM.diseasePhase && patient.diseasePhase
        ? patient.diseasePhase
        : form.diseasePhase,
    baselineWeightLbs:
      isBlank(form.baselineWeightLbs)
        ? (normalizeSuggestedNumber(patient.baselineWeightLbs) || form.baselineWeightLbs)
        : form.baselineWeightLbs,
    // 4.2: bind Weight Measured On to the summary's discharge date, so a
    // document-sourced weight carries the day it was actually true.
    baselineWeightAsOf:
      isBlank(form.baselineWeightAsOf)
        ? ((patient.baselineWeightAsOf ?? patient.dischargeDate ?? '').slice(0, 10) || form.baselineWeightAsOf)
        : form.baselineWeightAsOf,
    fluidTargetMl:
      isBlank(form.fluidTargetMl) && hfProfile.fluidTargetMl != null
        ? String(hfProfile.fluidTargetMl)
        : form.fluidTargetMl,
    sodiumTargetMg:
      isBlank(form.sodiumTargetMg) && hfProfile.sodiumTargetMg != null
        ? String(hfProfile.sodiumTargetMg)
        : form.sodiumTargetMg,
    diagnosis:
      isBlank(form.diagnosis)
        ? (patient.diagnosis ?? caseContext.diagnosis ?? form.diagnosis)
        : form.diagnosis,
    hfType:
      form.hfType === INITIAL_FORM.hfType && hfProfile.hfType
        ? hfProfile.hfType
        : form.hfType,
    nyhaClass:
      form.nyhaClass === INITIAL_FORM.nyhaClass && hfProfile.nyhaClass
        ? hfProfile.nyhaClass
        : form.nyhaClass,
    lvefPercent:
      isBlank(form.lvefPercent)
        ? (normalizeLvef(hfProfile.lvefPercent ?? caseContext.ejectionFraction) || form.lvefPercent)
        : form.lvefPercent,
    comorbidities:
      isBlank(form.comorbidities)
        ? (hfProfile.comorbidities ?? patient.diagnosis ?? form.comorbidities)
        : form.comorbidities,
    allergies:
      isBlank(form.allergies) && Array.isArray(caseContext.allergies) && caseContext.allergies.length > 0
        ? caseContext.allergies.join('\n')
        : form.allergies,
    medicationsInput:
      isBlank(form.medicationsInput)
        ? (composeMedicationsText(caseContext) || form.medicationsInput)
        : form.medicationsInput,
    followUpAppointments:
      isBlank(form.followUpAppointments) && Array.isArray(caseContext.followUp) && caseContext.followUp.length > 0
        ? caseContext.followUp.join('\n')
        : form.followUpAppointments,
    warningSymptoms:
      isBlank(form.warningSymptoms) && Array.isArray(caseContext.warningSymptoms) && caseContext.warningSymptoms.length > 0
        ? caseContext.warningSymptoms.join('\n')
        : form.warningSymptoms,
    careTeamContact:
      isBlank(form.careTeamContact)
        ? ([caseContext.attending, caseContext.hospital].filter(Boolean).join(', ') || form.careTeamContact)
        : form.careTeamContact,
    stageOfChange:
      form.stageOfChange === INITIAL_FORM.stageOfChange && hfProfile.stageOfChange
        ? hfProfile.stageOfChange
        : form.stageOfChange,
    briefNarrative:
      isBlank(form.briefNarrative)
        ? (hfProfile.briefNarrative ?? caseContext.briefNarrative ?? caseContext.backgroundInfo ?? form.briefNarrative)
        : form.briefNarrative,
    dischargeInstructions:
      isBlank(form.dischargeInstructions)
        ? (hfProfile.dischargeInstructions ?? caseContext.dischargeInstructions ?? form.dischargeInstructions)
        : form.dischargeInstructions,
  };
}

function diffFormKeys(before: FormState, after: FormState): Array<keyof FormState> {
  return (Object.keys(after) as Array<keyof FormState>).filter((key) => before[key] !== after[key]);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isAcceptedFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return ACCEPTED_EXTENSIONS.some((ext) => name.endsWith(ext)) || file.type.startsWith('image/') || file.type === 'application/pdf' || file.type.startsWith('text/');
}

/* ------------------------------------------------------------------ */
/* Small UI primitives                                                 */
/* ------------------------------------------------------------------ */

const inputClass =
  'w-full min-h-[44px] rounded-xl border border-[var(--cc-line-strong)] bg-white px-3.5 py-2.5 text-[15px] leading-snug text-[var(--cc-slate)] placeholder:text-[#8a929c] transition-shadow focus:border-[var(--cc-sky-deep)] focus:outline-none focus:ring-2 focus:ring-[var(--cc-sky)]';
/** Helper / hint line under a field. 13px is the floor for anything a clinician must read. */
const hintClass = 'mt-1.5 text-[13px] leading-snug';
/** Icon chip used in every section-card header. */
const sectionChipClass = 'flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl';
const sectionChipStyle: React.CSSProperties = { background: 'var(--cc-sky-bg)', color: B.skyDeep };
const sectionCardClass = 'cc-card overflow-hidden';

function AutoFilledPill({ sourcePages }: { sourcePages?: number[] }) {
  return (
    <span
      className="ml-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 align-middle text-xs font-semibold"
      style={{ background: 'var(--cc-sky-bg)', color: B.skyDeep }}
    >
      <Sparkles size={12} aria-hidden="true" />
      {sourcePages && sourcePages.length > 0 ? SCAN_COPY.field.autoFilledFrom(sourcePages) : 'Auto-filled'}
    </span>
  );
}

type FieldLabelProps = {
  label: string;
  autoFilled?: boolean;
  required?: boolean;
  /** Enrollment scan: the pages this auto-filled value came from. */
  sourcePages?: number[];
};

function FieldLabel({ label, autoFilled, required, sourcePages }: FieldLabelProps) {
  return (
    <label className="mb-1.5 block text-sm font-medium" style={{ color: 'var(--cc-slate)' }}>
      {label}
      {required && (
        <span className="ml-1 font-semibold" style={{ color: B.coralDeep }} title="Required">
          *
        </span>
      )}
      {autoFilled && <AutoFilledPill sourcePages={sourcePages} />}
    </label>
  );
}

function autoFillRing(active: boolean): React.CSSProperties | undefined {
  // Calm highlight: Sky hairline + pale Sky fill. The "Auto-filled" pill carries the meaning.
  return active ? { boxShadow: `0 0 0 1px ${B.sky}`, borderColor: B.sky, background: '#F4F9FE' } : undefined;
}

function MatchScorePill({ score }: { score: number }) {
  const pct = Math.round(score * 100);
  const palette = pct >= 75 ? { fg: '#3d7560', bg: B.sageTint } : pct >= 45 ? { fg: '#8a5a2c', bg: B.sandTint } : { fg: B.gray, bg: '#EEF1F4' };
  return (
    <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ color: palette.fg, background: palette.bg }}>
      {pct}% match
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Intake mode                                                         */
/* ------------------------------------------------------------------ */

type IntakeMode = 'auto' | 'manual';

const INTAKE_MODES: Array<{ value: IntakeMode; label: string; hint: string }> = [
  { value: 'auto', label: 'Automatic', hint: 'Read the discharge summary and pre-fill the form' },
  { value: 'manual', label: 'Manual', hint: 'Enter every field by hand' },
];

/**
 * Two-position switch for how the record gets filled. Rendered as a sliding
 * segmented control rather than a bare on/off switch so both destinations are
 * legible — "off" would not say what it turns off.
 */
function IntakeModeToggle({ value, onChange }: { value: IntakeMode; onChange: (mode: IntakeMode) => void }) {
  const active = INTAKE_MODES.find((mode) => mode.value === value) ?? INTAKE_MODES[0];

  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between md:gap-8">
      <div className="min-w-0">
        <h2 className="text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
          How do you want to fill this record?
        </h2>
        <p className="mt-1 text-sm" style={{ color: B.gray }}>
          {active.hint}
        </p>
      </div>
      <div
        role="radiogroup"
        aria-label="Intake mode"
        className="relative flex w-full flex-shrink-0 rounded-xl p-1 md:w-[320px]"
        style={{ background: '#EEF1F4' }}
      >
        {/* Sliding thumb — the switch affordance. */}
        <span
          aria-hidden="true"
          className="absolute inset-y-1 left-1 w-[calc(50%-0.25rem)] rounded-[9px] bg-white transition-transform duration-200"
          style={{
            transform: value === 'auto' ? 'translateX(0)' : 'translateX(100%)',
            boxShadow: 'var(--cc-shadow-sm)',
          }}
        />
        {INTAKE_MODES.map((mode) => {
          const selected = value === mode.value;
          return (
            <button
              key={mode.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(mode.value)}
              className="relative z-10 flex min-h-[40px] flex-1 items-center justify-center gap-2 rounded-[9px] px-4 text-sm font-semibold transition-colors"
              style={{ color: selected ? 'var(--cc-slate)' : B.gray }}
            >
              {mode.value === 'auto' ? <Sparkles size={15} aria-hidden="true" /> : <PencilLine size={15} aria-hidden="true" />}
              {mode.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Collapsible rubric section                                          */
/* ------------------------------------------------------------------ */

type CollapsibleSectionProps = {
  index: number;
  title: string;
  description: string;
  filledCount: number;
  totalCount: number;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
};

function CollapsibleSection({ index, title, description, filledCount, totalCount, open, onToggle, children }: CollapsibleSectionProps) {
  const Icon = SECTION_ICONS[index % SECTION_ICONS.length];

  return (
    <section className={sectionCardClass}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-4 p-6 text-left transition-colors hover:bg-[rgba(167,207,242,0.08)]"
      >
        <span className={sectionChipClass} style={sectionChipStyle}>
          <Icon size={19} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
            {title}
          </span>
          <span className="mt-0.5 block text-sm" style={{ color: B.gray }}>
            {description}
          </span>
        </span>
        <span
          className="hidden flex-shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums sm:inline-block"
          style={
            filledCount > 0
              ? { background: B.sageTint, color: '#3d7560' }
              : { background: '#EEF1F4', color: B.gray }
          }
        >
          {filledCount}/{totalCount} filled
        </span>
        <ChevronDown
          size={18}
          aria-hidden="true"
          color={B.gray}
          className={`flex-shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div className="border-t px-6 pb-6 pt-5" style={{ borderColor: 'var(--cc-line)' }}>
          {children}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Wizard stepper                                                      */
/* ------------------------------------------------------------------ */

/**
 * ED Express — the two-step wizard the ED research assistant sees.
 *
 * The five-step CTP wizard collects HF metrics (NYHA, EF, weights, fluid/sodium
 * targets, self-management rubric) that the ED protocol never uses and the RA
 * cannot answer from an ED chart. The RA is standing in the department with a
 * patient waiting to go home, so ED enrollment collapses to essentials + review.
 * The CTP path is untouched.
 */
const ED_WIZARD_STEPS: Array<{ title: string; subtitle: string }> = [
  {
    title: 'Who is the patient?',
    subtitle: 'Name, phone, language, diagnosis, and the discharge paperwork.',
  },
  {
    title: 'Review & enroll',
    subtitle: 'Confirm what Heather will work from, then start the teach-back.',
  },
];

const WIZARD_STEPS: Array<{ title: string; subtitle: string }> = [
  {
    title: 'Who is the patient?',
    subtitle: 'Core record used for routing, scheduling, and risk views. Only phone is required.',
  },
  {
    title: 'How severe is the heart failure?',
    subtitle: 'HF metrics used for risk, triage, and care planning.',
  },
  {
    title: 'Follow-up & self-management',
    subtitle: 'Appointments, care team, and the patient’s self-care rubric.',
  },
  {
    title: 'Psychosocial context',
    subtitle: 'Support system, barriers, and social drivers of health.',
  },
  {
    title: 'Narrative & instructions',
    subtitle: 'Free-text context the AI and dashboard summaries use immediately.',
  },
];

/**
 * ED Express step 2 — what Heather will actually work from.
 *
 * Deliberately shows the discharge facts rather than a generic "you're all set":
 * the whole protocol answers only from this patient's documentation, so a
 * missing warning list or follow-up is worth seeing BEFORE the patient goes
 * home, while the RA can still fix it. Never fabricates — anything absent reads
 * "Not recorded", matching the dashboard's rule.
 */
function EdReviewCard({
  firstName,
  lastName,
  phone,
  language,
  diagnosisLabel,
  diagnosisHeading = 'Diagnosis',
  diagnosisEmptyLabel = 'Not selected',
  diagnosisEmptyMissing = true,
  protocolLabel,
  firstCallLabel,
  hasDischargeSummary,
  warningSymptoms,
  followUps,
  medications,
  editable = false,
  onChangeFact,
}: {
  firstName: string;
  lastName: string;
  phone: string;
  language: 'en' | 'es';
  diagnosisLabel: string | null;
  /** "Wound" on the wound care lane, where the wound details stand in. */
  diagnosisHeading?: string;
  /** What to show when there is no label. On the ED infer lane the RA picks
   *  nothing, so "Not selected" is wrong — it's what Heather read from the papers. */
  diagnosisEmptyLabel?: string;
  /** Whether an empty diagnosis reads as a problem (coral). Off on the infer lane,
   *  where Heather reads it from the papers on the call. */
  diagnosisEmptyMissing?: boolean;
  protocolLabel: string;
  /** Shown only when the lane has a fixed first call. */
  firstCallLabel?: string;
  hasDischargeSummary: boolean;
  warningSymptoms: string;
  followUps: string;
  medications: string;
  /**
   * Enrollment scan, photo path only: the three facts become editable, and the
   * nurse's version is what attach leaves for Heather (PLAN section 3.16 step 15).
   */
  editable?: boolean;
  onChangeFact?: (field: 'followUpAppointments' | 'medicationsInput' | 'warningSymptoms', value: string) => void;
}) {
  const name = `${firstName.trim()} ${lastName.trim()}`.trim();
  const rows: Array<{ label: string; value: string; missing?: boolean }> = [
    { label: 'Patient', value: name || 'Not recorded', missing: !name },
    { label: 'Phone', value: phone.trim() || 'Not recorded', missing: !phone.trim() },
    { label: 'Language', value: language === 'es' ? 'Spanish' : 'English' },
    {
      label: diagnosisHeading,
      value: diagnosisLabel ?? diagnosisEmptyLabel,
      missing: diagnosisLabel ? false : diagnosisEmptyMissing,
    },
    { label: 'Protocol', value: protocolLabel },
    ...(firstCallLabel ? [{ label: 'First call', value: firstCallLabel }] : []),
    {
      label: 'Discharge paperwork',
      value: hasDischargeSummary ? 'Attached' : 'Not attached',
      missing: !hasDischargeSummary,
    },
  ];

  const facts: Array<{ label: string; value: string }> = [
    { label: 'Follow-up', value: followUps.trim() },
    { label: 'Medications', value: medications.trim() },
    { label: 'Return precautions', value: warningSymptoms.trim() },
  ];
  const editableFacts: Array<{
    label: string;
    field: 'followUpAppointments' | 'medicationsInput' | 'warningSymptoms';
    value: string;
  }> = [
    { label: 'Follow-up', field: 'followUpAppointments', value: followUps },
    { label: 'Medications', field: 'medicationsInput', value: medications },
    { label: 'Return precautions', field: 'warningSymptoms', value: warningSymptoms },
  ];

  return (
    <section className={sectionCardClass}>
      {/* Same header row as the Core Record card; the stepper above already
          carries the "Review & enroll" title, so this one names the content. */}
      <div className="flex items-center gap-4 border-b p-6" style={{ borderColor: 'var(--cc-line)' }}>
        <span className={sectionChipClass} style={sectionChipStyle}>
          <ClipboardCheck size={19} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h3 className="text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
            Enrollment summary
          </h3>
          <p className="mt-0.5 max-w-[72ch] text-sm" style={{ color: B.gray }}>
            Heather answers only from this patient&apos;s documentation. Anything marked
            &ldquo;Not recorded&rdquo; is something she will say she doesn&apos;t have.
          </p>
        </div>
      </div>
      <div className="px-6 pb-6 pt-5">
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map((row) => (
            <div key={row.label} className="flex min-w-0 flex-col gap-1">
              <dt className="cc-eyebrow">{row.label}</dt>
              <dd
                className="break-words text-[15px] font-medium"
                style={{ color: row.missing ? B.coralDeep : 'var(--cc-slate)' }}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>

        <div className="mt-6 border-t pt-5" style={{ borderColor: 'var(--cc-line)' }}>
          <p className="cc-eyebrow mb-3">What Heather will walk through</p>
          {editable ? (
            <div className="space-y-3">
              {editableFacts.map((fact) => (
                <div key={fact.field} className="flex flex-col gap-1 text-[15px] sm:flex-row sm:gap-3">
                  <label
                    htmlFor={`ed-review-${fact.field}`}
                    className="flex-shrink-0 pt-2.5 sm:w-[160px]"
                    style={{ color: B.gray }}
                  >
                    {fact.label}
                  </label>
                  <textarea
                    id={`ed-review-${fact.field}`}
                    value={fact.value}
                    onChange={(event) => onChangeFact?.(fact.field, event.target.value)}
                    rows={3}
                    className={inputClass}
                  />
                </div>
              ))}
            </div>
          ) : (
          <div className="space-y-2.5">
            {facts.map((fact) => (
              <div key={fact.label} className="flex flex-col gap-0.5 text-[15px] sm:flex-row sm:gap-3">
                <span className="flex-shrink-0 sm:w-[160px]" style={{ color: B.gray }}>
                  {fact.label}
                </span>
                <span className="min-w-0 whitespace-pre-line break-words" style={{ color: fact.value ? 'var(--cc-slate)' : B.coralDeep }}>
                  {fact.value || 'Not recorded'}
                </span>
              </div>
            ))}
          </div>
          )}
          <p className="mt-4 text-[13px] leading-snug" style={{ color: B.gray }}>
            {editable
              ? SCAN_COPY.edReview.editable
              : 'Uploading the discharge summary on the previous step fills these in automatically.'}
          </p>
        </div>
      </div>
    </section>
  );
}

function WizardStepper({
  step,
  onSelect,
  steps = WIZARD_STEPS,
}: {
  step: number;
  onSelect: (step: number) => void;
  steps?: Array<{ title: string; subtitle: string }>;
}) {
  const meta = steps[step - 1] ?? steps[steps.length - 1];
  const totalSteps = steps.length;

  return (
    <div className={sectionCardClass}>
      <div className="p-6">
        <div className="flex items-center justify-between gap-3">
          {steps.map((_, i) => {
            const n = i + 1;
            const done = n < step;
            const active = n === step;
            return (
              <Fragment key={n}>
                <button
                  type="button"
                  onClick={() => onSelect(n)}
                  aria-label={`Go to step ${n}`}
                  aria-current={active ? 'step' : undefined}
                  className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full text-sm font-semibold tabular-nums transition-all"
                  style={{
                    background: active ? B.coralDeep : done ? B.coralTint : '#EEF1F4',
                    color: active ? '#ffffff' : done ? B.coralDeep : B.gray,
                    boxShadow: active ? `0 0 0 4px ${B.coralTint}` : 'none',
                  }}
                >
                  {done ? <Check size={16} strokeWidth={3} aria-hidden="true" /> : n}
                </button>
                {i < totalSteps - 1 && (
                  <span
                    className="h-0.5 flex-1 rounded-full"
                    style={{ background: n < step ? B.coral : 'var(--cc-line)' }}
                  />
                )}
              </Fragment>
            );
          })}
        </div>
        <div className="mt-5">
          <p className="cc-eyebrow" style={{ color: B.coralDeep }}>
            Step {step} of {totalSteps}
          </p>
          <h2 className="mt-1.5 text-[22px] font-semibold leading-tight" style={{ color: 'var(--cc-slate)', letterSpacing: '-0.01em' }}>
            {meta.title}
          </h2>
          <p className="mt-1 text-[15px]" style={{ color: B.gray }}>
            {meta.subtitle}
          </p>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

type ScanMeta = {
  sourceLabel: string;
  fieldsFilled: number;
  matches: number;
  /** Server-side extraction problems (OCR unavailable, AI auth failure, …). */
  warnings: string[];
};

/**
 * A post-create failure that holds the page. Without `scan` it is today's
 * discharge-summary upload failure; with it, the enrollment scan's attach
 * failed (PLAN section 3.16 step 16) and the banner offers Try again.
 */
type UploadFailure = {
  patientId: string;
  message: string;
  scan?: {
    kind: 'failed' | 'expired';
    firstCheckInAt: string | null;
    confirmSamePatient: boolean;
    edited: ReturnType<typeof editedSectionsSince>;
    /** Bumped on each failed Try again, so the banner visibly re-renders. */
    attempt?: number;
  };
};

/** Photos and a file never coexist: the inline confirm before one replaces the other. */
type PendingReplace =
  | { kind: 'file'; count: number; run: () => void }
  | { kind: 'photos'; fileName: string; run: () => void };


export default function PatientEnrollmentPage() {
  const edTransitionsEnabled = useEdTransitionsEnabled();
  const woundCareEnabled = useWoundCareEnabled();
  // Enrollment scan: false until the status probe answers, and on any error.
  const scanEnabled = useEnabledProbe(getEnrollmentScanStatus);
  const scan = useEnrollmentScan({ enabled: scanEnabled, maxPages: 10 });
  const [form, setForm] = useState<FormState>(INITIAL_FORM);
  // The phone format message waits until the RA leaves the field (or submits).
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [matchedPatients, setMatchedPatients] = useState<DischargePatientMatch[]>([]);
  const [loading, setLoading] = useState(false);
  const [extractingDischarge, setExtractingDischarge] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanMeta, setScanMeta] = useState<ScanMeta | null>(null);
  // "Needs your input": the fields Heather needs that the papers left blank,
  // taken once when the papers are read (upload and photo scan separately).
  const [uploadMissing, setUploadMissing] = useState<HeatherFieldKey[]>([]);
  const [scanMissing, setScanMissing] = useState<HeatherFieldKey[]>([]);
  const [autoFilledKeys, setAutoFilledKeys] = useState<Set<keyof FormState>>(new Set());
  const [dragActive, setDragActive] = useState(false);
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  /**
   * G1 — the ONE progress line the ED tile's two-click enrollment shows while
   * the three server steps run ("Creating patient… Reading discharge summary…
   * Starting the pathway…"). Null when nothing is in flight; the action bar
   * renders it instead of the field counter.
   */
  const [enrollStep, setEnrollStep] = useState<string | null>(null);
  /**
   * G1 — a discharge-summary upload that failed AFTER the patient was created.
   * The patient is NOT lost: this carries their id so the banner can offer a
   * retry on their profile rather than reporting a failed enrollment.
   */
  const [uploadFailure, setUploadFailure] = useState<UploadFailure | null>(
    null,
  );
  /**
   * The same value, readable synchronously inside `handleSubmit` — a state
   * setter's result is not visible to the rest of the async function that set
   * it, and the navigation decision below happens in that same function.
   */
  const uploadFailureRef = useRef<UploadFailure | null>(null);
  const [weightUnit, setWeightUnit] = useState<'lbs' | 'kg'>('lbs');
  // CTP is preselected: it is the default journey, and showing it selected
  // means the gate states what the patient will get rather than requiring a
  // click to reveal it. Still changeable, and still clearable.
  // Department gate. Read once at mount and refreshed on 'auth-changed', which
  // App.tsx fires after it revalidates /me — otherwise a first paint could use a
  // stale cached department and offer the wrong protocols.
  const [department, setDepartment] = useState<string | null>(() => departmentFromStorage());
  useEffect(() => {
    const sync = () => setDepartment(departmentFromStorage());
    window.addEventListener('auth-changed', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('auth-changed', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  // An 'ed' user's only tile is EDP, so default the selection to it rather than
  // to a CTP tile they cannot see.
  // Nov 6, 2026: every enrollment is ED by default (the CTP tile is hidden).
  const [selectedProtocol, setSelectedProtocol] = useState('edp');
  // Fixed lane: the protocol-variant chooser was removed, so every ED enrollment
  // runs Teach-Back + 7-Day. (Wound care is enrolled from its own flow.)
  const [edPresetKey] = useState(buildEdProtocolVariants(false)[0].value);
  const [edDiagnosis, setEdDiagnosis] = useState('');
  const [woundDetails] = useState<WoundDetailsForm>(INITIAL_WOUND_DETAILS);

  /** True when the RA is enrolling on the ED pilot lane (drives ED Express). */
  const isEdEnrollment = selectedProtocol === 'edp';
  /** The ED wound care lane: wound details instead of a study diagnosis. */
  const isWoundCareEnrollment = isEdEnrollment && isWoundCareVariant(edPresetKey);
  // ED pilot (WS-C): "WCM ED study participant", only while ED_STUDY_ASSESSMENT
  // is on and on an ED study enrollment; checked by default for a WCM ED user.
  const studyAssessmentEnabled = useEnabledProbe(getStudyAssessmentStatus);
  const [studyParticipant, setStudyParticipant] = useState(() => studyParticipantDefault(departmentFromStorage()));
  const studyApplies = studyCheckboxApplies({ enabled: studyAssessmentEnabled, isEdEnrollment, isWoundCareEnrollment });
  /** ED Express collapses the 5-step HF wizard to essentials + review. */
  const activeWizardSteps = isEdEnrollment ? ED_WIZARD_STEPS : WIZARD_STEPS;
  const activeTotalSteps = activeWizardSteps.length;
  // The intake gate stands in front of the wizard: pick a fill mode and a
  // protocol, then Proceed. The form fields do not exist until it is passed.
  const [gatePassed, setGatePassed] = useState(false);
  const [intakeMode, setIntakeMode] = useState<IntakeMode>('auto');
  const [step, setStep] = useState(1);

  // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): the papers-first call plan. False
  // until the probe answers, and on any error; off = the picker, the warning
  // and the review step exactly as before.
  const callPlanOn = useEnabledProbe(getCallPlanEnrollmentStatus);
  const callPlanApplies = callPlanOn && isEdEnrollment && !isWoundCareEnrollment;
  // The enrollment UI infers the discharge diagnosis for EVERY ED enrollment
  // (no picker), independent of the backend call-plan flag. The backend preview /
  // override still ride callPlanApplies (they talk to the gated server route).
  const edInferUi = isEdEnrollment && !isWoundCareEnrollment;
  const [edPickChangedByRa, setEdPickChangedByRa] = useState(false);
  const edAutoPickRef = useRef<string | null>(null);
  const edPapersRead = useMemo(
    () =>
      edInferUi
        ? readConditionFromPapers({
            diagnosis: form.diagnosis,
            narrative: [form.dischargeInstructions, form.briefNarrative].join('\n'),
            medicines: form.medicationsInput,
          })
        : null,
    [edInferUi, form.diagnosis, form.dischargeInstructions, form.briefNarrative, form.medicationsInput],
  );
  // Pre-select the study group the papers name from the discharge.
  useEffect(() => {
    if (!edInferUi || edPickChangedByRa) return;
    const auto = autoPickFor(edPapersRead);
    if (auto) {
      edAutoPickRef.current = auto;
      setEdDiagnosis(auto);
    } else if (edAutoPickRef.current) {
      const previous = edAutoPickRef.current;
      edAutoPickRef.current = null;
      setEdDiagnosis((current) => (current === previous ? '' : current));
    }
  }, [edInferUi, edPickChangedByRa, edPapersRead]);
  const pickEdDiagnosisByRa = (key: string) => {
    setEdDiagnosis(key);
    if (edInferUi) setEdPickChangedByRa(true);
  };

  // The review step shows the plan Heather would build from the form's text: read
  // once on arriving at the step, again only when the RA asks after an edit.
  const callPlanPreviewBody = useMemo(
    () => ({
      diagnosis: form.diagnosis,
      narrative: [form.dischargeInstructions, form.briefNarrative].join('\n'),
      medicines: form.medicationsInput,
      warningSymptoms: form.warningSymptoms,
      followUps: form.followUpAppointments,
      patientPhone: form.phone,
    }),
    [
      form.diagnosis,
      form.dischargeInstructions,
      form.briefNarrative,
      form.medicationsInput,
      form.warningSymptoms,
      form.followUpAppointments,
      form.phone,
    ],
  );
  const callPlanPreviewKey = JSON.stringify(callPlanPreviewBody);
  const [callPlanPreview, setCallPlanPreview] = useState<CallPlanPreviewState>({ status: 'idle' });
  const [callPlanPreviewKeyUsed, setCallPlanPreviewKeyUsed] = useState<string | null>(null);
  const callPlanPreviewSeq = useRef(0);
  const runCallPlanPreview = useCallback(() => {
    callPlanPreviewSeq.current += 1;
    const seq = callPlanPreviewSeq.current;
    setCallPlanPreviewKeyUsed(callPlanPreviewKey);
    setCallPlanPreview({ status: 'loading' });
    previewCallPlan(callPlanPreviewBody)
      .then((res) => {
        if (seq !== callPlanPreviewSeq.current) return;
        setCallPlanPreview(res.plan ? { status: 'ready', plan: res.plan } : { status: 'failed' });
      })
      .catch(() => {
        if (seq === callPlanPreviewSeq.current) setCallPlanPreview({ status: 'failed' });
      });
  }, [callPlanPreviewBody, callPlanPreviewKey]);
  const onCallPlanReviewStep = callPlanApplies && step === 2;
  const wasOnCallPlanReviewStep = useRef(false);
  useEffect(() => {
    const arriving = onCallPlanReviewStep && !wasOnCallPlanReviewStep.current;
    wasOnCallPlanReviewStep.current = onCallPlanReviewStep;
    if (arriving && callPlanPreviewKeyUsed !== callPlanPreviewKey) runCallPlanPreview();
  }, [onCallPlanReviewStep, callPlanPreviewKey, callPlanPreviewKeyUsed, runCallPlanPreview]);
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    clinical: true,
    followUp: true,
    selfManagement: true,
    psychosocial: true,
    narrative: true,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);

  /* ------------------ enrollment scan (scanEnabled only) ------------------ */
  const phoneCameraInputRef = useRef<HTMLInputElement | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  /** True after the in-page camera failed and the nurse chose the phone's camera app. */
  const [phoneCameraMode, setPhoneCameraMode] = useState(false);
  const [previewStart, setPreviewStart] = useState<{ localId: string | null } | null>(null);
  /** "Use this file instead of the N photos?" / "Use the photos instead of NAME?" */
  const [pendingReplace, setPendingReplace] = useState<PendingReplace | null>(null);
  /** Field to source pages, for "Auto-filled from page N". */
  const [pagesByField, setPagesByField] = useState<Partial<Record<keyof FormState, number[]>>>({});
  /** The five editable sections right after the merge, to tell attach what the nurse changed. */
  const [scanValues, setScanValues] = useState<ScanSectionValues | null>(null);
  const [scanFilledCount, setScanFilledCount] = useState(0);
  /** The result version the nurse confirmed as one patient ("They're all the same patient"). */
  const [confirmedVersion, setConfirmedVersion] = useState<number | null>(null);
  /** The number taken from the papers with Use this number, until the field is edited. */
  const [phoneFromPapers, setPhoneFromPapers] = useState<{ page: number; value: string } | null>(null);
  /** The number taken from the papers, readable inside effects (the scan-gone reset). */
  const phoneFromPapersRef = useRef(phoneFromPapers);
  phoneFromPapersRef.current = phoneFromPapers;
  /**
   * Sections that held the nurse's own value when a read was merged (the merge
   * leaves them alone, so `editedSectionsSince` cannot see them). Sticky until
   * the scan goes away; ORed into `edited` at attach.
   */
  const [preexistingEdits, setPreexistingEdits] = useState<ReturnType<typeof preexistingSections>>({});
  /** Try again on the attach-failed banner is running. */
  const [retryingAttach, setRetryingAttach] = useState(false);
  const mergedVersionRef = useRef(0);
  const autoFilledKeysRef = useRef(autoFilledKeys);
  autoFilledKeysRef.current = autoFilledKeys;
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const fileRef = useRef(file);
  fileRef.current = file;
  const hadScanRef = useRef(false);
  const [touchDevice] = useState(() => mediaMatches('(pointer: coarse)'));
  const [finePointer] = useState(() => mediaMatches('(pointer: fine)'));
  const confirmedSamePatient = scan.result !== null && confirmedVersion === scan.resultVersion;
  const scanWithheld = scanEnabled && scan.result ? shouldWithhold(scan.result, confirmedSamePatient) : false;

  // Full-size page and 16px fields on phones while the feature is on (globals.css).
  useEffect(() => {
    if (!scanEnabled) return;
    const root = document.documentElement;
    root.classList.add('enrollment-page');
    return () => root.classList.remove('enrollment-page');
  }, [scanEnabled]);

  // Merge each new extraction result into the form once (PLAN 3.16 step 9),
  // unless the papers may be from more than one patient and nobody confirmed.
  useEffect(() => {
    if (!scanEnabled) return;
    // Manual means the nurse types everything, and once the form is open a late
    // read never writes into it: nothing from the photos is merged then.
    if (intakeMode === 'manual' || gatePassed) return;
    const result = scan.result;
    if (!result || scan.resultVersion === mergedVersionRef.current) return;
    if (shouldWithhold(result, confirmedVersion === scan.resultVersion)) return;
    mergedVersionRef.current = scan.resultVersion;
    setForm((current) => {
      const merged = applyScanResultToForm(current, result, {
        autoFilledKeys: autoFilledKeysRef.current,
        initial: INITIAL_FORM,
        merge: mergeAutofillIntoForm,
      });
      // Set the related state from values computed here, as runDischargeScan
      // does: the updater runs during render, after this effect returns.
      // A section the nurse had already filled in herself counts as edited.
      const ownBefore = preexistingSections(scanSectionValues(current), merged.filledKeys, autoFilledKeysRef.current);
      setPreexistingEdits((sticky) => mergeEditedSections(sticky, ownBefore));
      setAutoFilledKeys(new Set(merged.filledKeys));
      setPagesByField(merged.pagesByField);
      setScanValues(scanSectionValues(merged.form));
      setScanFilledCount(merged.filledKeys.length);
      setScanMissing(missingHeatherFields(merged.form));
      return merged.form;
    });
  }, [scanEnabled, scan.result, scan.resultVersion, confirmedVersion, intakeMode, gatePassed]);

  // The scan is gone (Start over, declined restore, enrolled): drop its provenance.
  useEffect(() => {
    if (!scanEnabled) return;
    if (scan.hasScan) {
      hadScanRef.current = true;
      return;
    }
    const hadScan = hadScanRef.current;
    hadScanRef.current = false;
    mergedVersionRef.current = 0;
    setConfirmedVersion(null);
    setPagesByField({});
    setScanValues(null);
    setScanFilledCount(0);
    setPreexistingEdits({});
    // The values the scan filled in go with it, as Use the file does. Only
    // fields still auto-filled are reset, so nothing the nurse typed is
    // cleared; a staged file owns its own auto-filled fields.
    // The phone goes back to blank too while it still holds the number taken
    // from the papers.
    if (hadScan && !fileRef.current) {
      const keys = autoFilledKeysRef.current;
      const fromPapers = phoneFromPapersRef.current;
      if (keys.size > 0 || fromPapers) {
        setForm((current) => formAfterScanFillGone(current, keys, INITIAL_FORM, fromPapers));
        setAutoFilledKeys(new Set());
      }
      setPhoneFromPapers(null);
    }
  }, [scanEnabled, scan.hasScan]);

  // Every page removed after a read: the result is gone but the scan is not, so
  // the reset above does not run. The read's values (and the phone from the
  // papers) come out of the form the same way.
  const hadScanResultRef = useRef(false);
  useEffect(() => {
    if (!scanEnabled) return;
    const hadResult = hadScanResultRef.current;
    hadScanResultRef.current = scan.result !== null;
    if (!scanFillGoneWithoutScan({ hadResult }, { hasResult: scan.result !== null, activeCount: scan.activeCount })) return;
    if (fileRef.current) return; // a staged file owns its own auto-filled fields
    const keys = autoFilledKeysRef.current;
    const fromPapers = phoneFromPapersRef.current;
    if (keys.size > 0 || fromPapers) {
      setForm((current) => formAfterScanFillGone(current, keys, INITIAL_FORM, fromPapers));
      setAutoFilledKeys(new Set());
    }
    setPhoneFromPapers(null);
    setPagesByField({});
    setScanValues(null);
    setScanFilledCount(0);
  }, [scanEnabled, scan.result, scan.activeCount]);

  // Leaving the page after the patient was created but the papers were not
  // saved: discard the scan so it is never offered on the next enrollment.
  useEffect(() => {
    if (!scanEnabled) return;
    const discardUnattached = (opts?: { keepalive?: boolean }) => {
      if (uploadFailureRef.current?.scan) void scanRef.current.startOver(opts);
    };
    // A page kept in the back-forward cache (persisted) comes back as it was: nothing to discard.
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      discardUnattached({ keepalive: true });
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      discardUnattached();
    };
  }, [scanEnabled]);

  const updateField = <K extends keyof FormState>(field: K, value: FormState[K]) => {
    // Enrollment scan: editing the follow-ups or the diagnosis after a read
    // clears the scan's own copies of them that are still auto-filled, so the
    // old copy is not sent at enrollment. Always empty with the feature off.
    // A diagnosis edit clears the narrative and comorbidities; a follow-up edit
    // clears the narrative and drops only the "Follow-up: " lines from the
    // instructions (as the server does at attach).
    const applyStaleCopy = scanEnabled && scanValues !== null && !file;
    const staleKeys: Array<keyof FormState> = applyStaleCopy
      ? staleCopyOnEdit({ ...form, [field]: value }, field, autoFilledKeysRef.current, INITIAL_FORM).noLongerAuto
      : [];
    setForm((current) => {
      const next = {
        ...current,
        [field]: value,
      };
      return applyStaleCopy ? staleCopyOnEdit(next, field, autoFilledKeysRef.current, INITIAL_FORM).form : next;
    });
    // Once the care manager edits a field it is no longer "auto-filled".
    setAutoFilledKeys((current) => {
      if (!current.has(field) && !staleKeys.some((key) => current.has(key))) return current;
      const next = new Set(current);
      next.delete(field);
      staleKeys.forEach((key) => next.delete(key));
      return next;
    });
  };

  const isAuto = (key: keyof FormState) => autoFilledKeys.has(key);

  /* ------------------------- intake pipeline ------------------------- */

  const runDischargeScan = useCallback(async (nextFile: File, sourceLabel: string) => {
    setFile(nextFile);
    setScanMeta(null);
    setExtractingDischarge(true);
    setError(null);
    setPasteHint(null);

    try {
      const preview = await api.previewDischargeSummary(nextFile);
      setForm((current) => {
        const next = mergeAutofillIntoForm(current, preview.suggestions);
        const changed = diffFormKeys(current, next);
        if (changed.length > 0) {
          setAutoFilledKeys((keys) => {
            const merged = new Set(keys);
            changed.forEach((key) => merged.add(key));
            return merged;
          });
        }
        // Set the scan summary from the freshly computed diff. Reading a variable
        // mutated inside this updater from the outer scope is unreliable — the
        // updater runs during render, after the surrounding code completes.
        setScanMeta({
          sourceLabel,
          fieldsFilled: changed.length,
          matches: (preview.matches || []).length,
          warnings: preview.extraction?.warnings ?? [],
        });
        setUploadMissing(missingHeatherFields(next));
        return next;
      });
      setMatchedPatients(preview.matches || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to scan discharge summary');
    } finally {
      setExtractingDischarge(false);
    }
  }, []);

  const handleIncomingFile = useCallback(
    (nextFile: File | null, sourceLabel?: string) => {
      if (!nextFile) {
        setFile(null);
        setMatchedPatients([]);
        setScanMeta(null);
        return;
      }
      if (!isAcceptedFile(nextFile)) {
        setError(`Unsupported file type. Use ${ACCEPTED_EXTENSIONS.join(', ')}.`);
        return;
      }
      void runDischargeScan(nextFile, sourceLabel ?? nextFile.name);
    },
    [runDischargeScan],
  );

  const handlePastedText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (trimmed.length < 40) {
        setPasteHint('Pasted text was too short to scan. Paste the full discharge note.');
        return;
      }
      const pastedFile = new File([trimmed], 'pasted-discharge-note.txt', { type: 'text/plain' });
      void runDischargeScan(pastedFile, 'Pasted text');
    },
    [runDischargeScan],
  );

  /* ----------------- enrollment scan intake (scanEnabled) ------------------ */

  /** Clear every auto-filled field back to its initial value (photos and a file never mix). */
  const clearAutoFilledFields = () => {
    const keys = autoFilledKeysRef.current;
    const fromPapers = phoneFromPapersRef.current;
    setForm((current) => formAfterScanFillGone(current, keys, INITIAL_FORM, fromPapers));
    setAutoFilledKeys(new Set());
    setPagesByField({});
    setScanValues(null);
    setScanFilledCount(0);
    setPhoneFromPapers(null);
  };

  /** Pages in the tray, or an earlier scan waiting to be restored. */
  const scanPageCount = scan.activeCount > 0 ? scan.activeCount : (scan.restoreOffer?.pageCount ?? 0);

  const addScanImages = (images: File[], source: ScanSource) => {
    setPasteHint(null);
    setError(null);
    void scan.addImages(images, source);
  };

  /** Images: to the tray, after a confirm when a file is staged. */
  const handleIncomingImages = (images: File[], source: ScanSource) => {
    if (images.length === 0) return;
    if (file) {
      setPendingReplace({
        kind: 'photos',
        fileName: scanMeta?.sourceLabel ?? file.name,
        run: () => {
          handleIncomingFile(null);
          clearAutoFilledFields();
          addScanImages(images, source);
        },
      });
      return;
    }
    addScanImages(images, source);
  };

  /** A PDF or text file: today's flow, after a confirm when the tray has pages. */
  const handleIncomingDocument = (doc: File, label?: string) => {
    if (scanPageCount > 0 || scan.hasScan) {
      setPendingReplace({
        kind: 'file',
        count: scanPageCount,
        run: () => {
          void (async () => {
            await scan.startOver();
            clearAutoFilledFields();
            handleIncomingFile(doc, label);
          })();
        },
      });
      return;
    }
    handleIncomingFile(doc, label);
  };

  /** Pasted or dropped text: today's flow, after the same confirm. */
  const handleIncomingText = (text: string) => {
    if (scanPageCount > 0 || scan.hasScan) {
      setPendingReplace({
        kind: 'file',
        count: scanPageCount,
        run: () => {
          void (async () => {
            await scan.startOver();
            clearAutoFilledFields();
            handlePastedText(text);
          })();
        },
      });
      return;
    }
    handlePastedText(text);
  };

  /** Only images: the tray. One PDF or text file: today's flow. A mix: refused. */
  const routeIncomingFiles = (files: File[], source: ScanSource, label?: string) => {
    if (files.length === 0) return;
    const images = files.filter(isImageFile);
    const docs = files.filter((candidate) => !isImageFile(candidate));
    if (docs.length === 0) {
      handleIncomingImages(images, source);
      return;
    }
    if (images.length === 0 && docs.length === 1) {
      handleIncomingDocument(docs[0], label);
      return;
    }
    setPasteHint(SCAN_COPY.intake.mixedDrop);
  };

  /** Take photos: the in-page camera (or the phone's camera app after the camera failed). */
  const openScanCamera = () => {
    const open = () => {
      if (phoneCameraMode) phoneCameraInputRef.current?.click();
      else setCameraOpen(true);
    };
    if (file) {
      setPendingReplace({
        kind: 'photos',
        fileName: scanMeta?.sourceLabel ?? file.name,
        run: () => {
          handleIncomingFile(null);
          clearAutoFilledFields();
          open();
        },
      });
      return;
    }
    open();
  };

  const readScanPages = () => {
    // The hook keeps the typed name sent with the read (scan.typedAtRead) for the mismatch line.
    void scan.read(typedNameForExtract(form, autoFilledKeys));
  };

  const applyScanPhone = (phone: ScanPhone) => {
    updateField('phone', phone.e164);
    setPhoneFromPapers({ page: phone.page, value: phone.e164 });
  };

  /** The phone-camera input; its `cancel` event (no photo taken) drops a pending retake. */
  const setPhoneCameraInput = useCallback((node: HTMLInputElement | null) => {
    phoneCameraInputRef.current = node;
    if (!node) return;
    const onCancel = () => scanRef.current.cancelRetake();
    node.addEventListener('cancel', onCancel);
    return () => {
      node.removeEventListener('cancel', onCancel);
      if (phoneCameraInputRef.current === node) phoneCameraInputRef.current = null;
    };
  }, []);

  /** The main file input; with the scan on, its `cancel` event (nothing chosen) drops a pending retake. */
  const setMainFileInput = useCallback((node: HTMLInputElement | null) => {
    fileInputRef.current = node;
    if (!node) return;
    const onCancel = () => {
      if (scanRef.current.enabled) scanRef.current.cancelRetake();
    };
    node.addEventListener('cancel', onCancel);
    return () => {
      node.removeEventListener('cancel', onCancel);
      if (fileInputRef.current === node) fileInputRef.current = null;
    };
  }, []);

  /** The latest scan intake handlers, for the window drop and paste listeners. */
  const scanIntakeRef = useRef({ routeIncomingFiles, handleIncomingText });
  scanIntakeRef.current = { routeIncomingFiles, handleIncomingText };

  /* Window-level drag & drop: drop a discharge summary anywhere on the page.
     Only on the gate in Automatic mode — that is the only place the scan can
     land, and dropping a file in Manual mode would contradict the choice. */
  const acceptsDroppedDocument = !gatePassed && intakeMode === 'auto';

  useEffect(() => {
    if (!acceptsDroppedDocument) return;
    const onDragEnter = (event: DragEvent) => {
      if (!event.dataTransfer) return;
      const types = Array.from(event.dataTransfer.types);
      if (!types.includes('Files') && !types.includes('text/plain')) return;
      dragDepth.current += 1;
      setDragActive(true);
    };
    const onDragOver = (event: DragEvent) => {
      event.preventDefault();
    };
    const onDragLeave = () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragActive(false);
    };
    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      if (!event.dataTransfer) return;

      if (scanEnabled) {
        // Every dropped file, not only the first: photos go to the tray.
        const droppedFiles = Array.from(event.dataTransfer.files ?? []);
        if (droppedFiles.length > 0) {
          scanIntakeRef.current.routeIncomingFiles(droppedFiles, 'upload');
          return;
        }
        const droppedText = event.dataTransfer.getData('text/plain');
        if (droppedText) scanIntakeRef.current.handleIncomingText(droppedText);
        return;
      }

      const dropped = event.dataTransfer.files?.[0];
      if (dropped) {
        handleIncomingFile(dropped, dropped.name);
        return;
      }
      const text = event.dataTransfer.getData('text/plain');
      if (text) handlePastedText(text);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [acceptsDroppedDocument, handleIncomingFile, handlePastedText, scanEnabled]);

  /* Page-level paste: screenshots and copied notes, without focusing a field. */
  useEffect(() => {
    if (!acceptsDroppedDocument) return;
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return; // normal paste into a form field
      }
      if (scanEnabled) {
        const clipboardFiles = Array.from(event.clipboardData?.files ?? []).map((pasted) =>
          pasted.name ? pasted : new File([pasted], 'pasted-screenshot.png', { type: pasted.type || 'image/png' }),
        );
        if (clipboardFiles.length > 0) {
          event.preventDefault();
          scanIntakeRef.current.routeIncomingFiles(clipboardFiles, 'paste', 'Pasted screenshot');
          return;
        }
        const pastedText = event.clipboardData?.getData('text/plain');
        if (pastedText) {
          event.preventDefault();
          scanIntakeRef.current.handleIncomingText(pastedText);
        }
        return;
      }
      const clipboardFile = event.clipboardData?.files?.[0];
      if (clipboardFile) {
        event.preventDefault();
        const named = clipboardFile.name
          ? clipboardFile
          : new File([clipboardFile], 'pasted-screenshot.png', { type: clipboardFile.type || 'image/png' });
        handleIncomingFile(named, 'Pasted screenshot');
        return;
      }
      const text = event.clipboardData?.getData('text/plain');
      if (text) {
        event.preventDefault();
        handlePastedText(text);
      }
    };

    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [acceptsDroppedDocument, handleIncomingFile, handlePastedText, scanEnabled]);

  const pasteFromClipboardButton = async () => {
    setPasteHint(null);
    try {
      if (navigator.clipboard && 'read' in navigator.clipboard) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((type) => type.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            if (scanEnabled) {
              handleIncomingImages([new File([blob], 'pasted-screenshot.png', { type: imageType })], 'paste');
              return;
            }
            handleIncomingFile(new File([blob], 'pasted-screenshot.png', { type: imageType }), 'Pasted screenshot');
            return;
          }
        }
      }
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        if (scanEnabled) {
          handleIncomingText(text);
          return;
        }
        handlePastedText(text);
        return;
      }
      setPasteHint('Clipboard is empty. Copy the discharge note or screenshot first.');
    } catch {
      setPasteHint('Browser blocked clipboard access. Press ⌘V / Ctrl+V on this page instead.');
    }
  };

  /* ----------------------------- submit ------------------------------ */

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    // G1: one progress line for the whole enrollment, cleared in `finally`.
    uploadFailureRef.current = null;
    setUploadFailure(null);
    setEnrollStep('Creating patient…');

    try {
      // Enrollment scan: an earlier scan the nurse never restored is discarded
      // now, so it cannot be offered on the next patient's enrollment.
      // Not awaited: the stored id is cleared at once and the hook retries the
      // discard in the background, so it never holds up the enrollment.
      if (scanEnabled && scan.restoreOffer) void scan.declineRestore();

      const medications = splitMedicationEntries(form.medicationsInput);
      const keyConcerns = splitList(form.keyConcerns);
      const allergies = splitList(form.allergies);
      const followUps = form.followUpAppointments
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const warningSymptoms = splitList(form.warningSymptoms);

      // Nov 6, 2026: the ED Core Record keeps only name, phone and language; the
      // enrollment day is the discharge date (the RA enrolls in the department).
      // Values the scan may have filled into the hidden fields are not sent.
      const edCoreOnly = isEdEnrollment;
      const coreDob = edCoreOnly ? '' : form.dob;
      const coreDischargeDate = edCoreOnly ? localTodayYmd() : form.dischargeDate;
      const caseContext = pruneEmpty({
        firstName: form.firstName.trim() || undefined,
        lastName: form.lastName.trim() || undefined,
        dob: coreDob || undefined,
        age: computeAgeFromDob(coreDob),
        gender: edCoreOnly ? undefined : form.sex || undefined,
        admissionDate: edCoreOnly ? undefined : form.admissionDate || undefined,
        diagnosis: form.diagnosis.trim() || undefined,
        diseasePhase: edCoreOnly ? undefined : form.diseasePhase || undefined,
        ejectionFraction: form.lvefPercent ? `${form.lvefPercent.trim()}%` : undefined,
        medications: medications.length > 0 ? medications : undefined,
        allergies: allergies.length > 0 ? allergies : undefined,
        warningSymptoms: warningSymptoms.length > 0 ? warningSymptoms : undefined,
        followUpAppointment:
          followUps.length === 0 ? undefined : followUps.length === 1 ? followUps[0] : followUps,
        careTeam: form.careTeamContact.trim() || undefined,
        pharmacy: form.pharmacy.trim() || undefined,
        keyConcerns: keyConcerns.length > 0 ? keyConcerns : undefined,
        backgroundInfo: form.briefNarrative.trim() || undefined,
        socialContext: form.socialContext.trim() || undefined,
        familyInfo: form.familyInfo.trim() || undefined,
        caseManagerNotes: form.caseManagerNotes.trim() || undefined,
        briefNarrative: form.briefNarrative.trim() || undefined,
        dischargeInstructions: form.dischargeInstructions.trim() || undefined,
        symptomBurden: form.symptomBurden.trim() || undefined,
      });
      const woundCaseContext = isWoundCareEnrollment ? buildWoundCaseContext(woundDetails) : undefined;
      const caseContextWithStudy = withStudyMarker(
        woundCaseContext ? { ...caseContext, wound: woundCaseContext } : caseContext,
        { applies: studyApplies, checked: studyParticipant }
      );
      // Call plan switch on: the RA's change away from the group the papers name
      // is her override (RA edits win); the plan follows it.
      const callPlanCondition = callPlanApplies
        ? callPlanConditionOverride({ read: edPapersRead, pick: edDiagnosis, changedByRa: edPickChangedByRa })
        : null;
      const caseContextWithWound = callPlanCondition
        ? { ...caseContextWithStudy, callPlanCondition }
        : caseContextWithStudy;

      const hfProfile = pruneEmpty({
        age: computeAgeFromDob(coreDob),
        primaryLanguage: form.language === 'es' ? 'Spanish' : 'English',
        hfType: optionalIfInitial(form.hfType, INITIAL_FORM.hfType),
        nyhaClass: optionalIfInitial(form.nyhaClass, INITIAL_FORM.nyhaClass),
        lvefPercent: form.lvefPercent.trim() || undefined,
        comorbidities: form.comorbidities.trim() || undefined,
        financialStrain: optionalIfInitial(form.financialStrain, INITIAL_FORM.financialStrain),
        transportationAccess: form.transportationAccess.trim() || undefined,
        socialSupport: form.socialSupport.trim() || undefined,
        healthLiteracy: form.healthLiteracy.trim() || undefined,
        numberHospitalizations2yr: parseOptionalInt(form.numberHospitalizations2yr),
        numberEdVisits2yr: parseOptionalInt(form.numberEdVisits2yr),
        stageOfChange: optionalIfInitial(form.stageOfChange, INITIAL_FORM.stageOfChange),
        preferredContact: optionalIfInitial(form.preferredContact, INITIAL_FORM.preferredContact),
        medicationAdherence: optionalIfInitial(form.medicationAdherence, INITIAL_FORM.medicationAdherence),
        mainAdherenceBarrier: form.mainAdherenceBarrier.trim() || undefined,
        weightMonitoringFrequency: form.weightMonitoringFrequency.trim() || undefined,
        weightMonitoringBarrier: form.weightMonitoringBarrier.trim() || undefined,
        fluidAdherence: optionalIfInitial(form.fluidAdherence, INITIAL_FORM.fluidAdherence),
        dietAdherence: optionalIfInitial(form.dietAdherence, INITIAL_FORM.dietAdherence),
        dietBarrier: form.dietBarrier.trim() || undefined,
        fluidTargetMl: parseOptionalInt(form.fluidTargetMl),
        sodiumTargetMg: parseOptionalInt(form.sodiumTargetMg),
        symptomBurden: form.symptomBurden.trim() || undefined,
        depressionSeverity: optionalIfInitial(form.depressionSeverity, INITIAL_FORM.depressionSeverity),
        briefNarrative: form.briefNarrative.trim() || undefined,
        dischargeInstructions: form.dischargeInstructions.trim() || undefined,
      });

      const payload: CreatePatientPayload = {
        firstName: form.firstName.trim() || undefined,
        lastName: form.lastName.trim() || undefined,
        phone: form.phone.trim(),
        mrn: edCoreOnly ? undefined : form.mrn.trim() || undefined,
        language: form.language,
        diseasePhase: form.diseasePhase,
        dischargeDate: coreDischargeDate || undefined,
        baselineWeightLbs: form.baselineWeightLbs
          ? Math.round(
              Number.parseFloat(form.baselineWeightLbs) * (weightUnit === 'kg' ? 2.20462 : 1) * 10,
            ) / 10
          : undefined,
        baselineWeightAsOf: form.baselineWeightAsOf || undefined,
        // Only send the server's MED-17 bypass when the coordinator has ticked
        // the deferral box. Sending it automatically for any blank weight made
        // the 422 unreachable and let patients enrol without a baseline.
        baselineWeightPending: form.baselineWeightDeferred ? true : undefined,
        riskScore: form.riskScore || undefined,
        diagnosis: form.diagnosis.trim() || undefined,
        dob: coreDob || undefined,
        caseContext: Object.keys(caseContextWithWound).length > 0 ? caseContextWithWound : undefined,
        hfProfile: Object.keys(hfProfile).length > 0 ? hfProfile : undefined,
        // Protocol lane, stated explicitly rather than left to the column
        // default. conditionRoute decides which clinical protocol the patient's
        // CALLS run: 'general' routes to the ED protocol once the ED flag is on,
        // 'hf' stays on CTP. Leaving it unset would let a CTP patient inherit
        // the 'general' default and flip to ED prompts the day that flag lands.
        conditionRoute: isEdEnrollment ? 'general' : 'hf',
        // Wound care never carries a study diagnosis: it would select its own
        // module, and the assignment guard refuses the pair.
        edDiagnosis: isEdEnrollment && !isWoundCareEnrollment && edDiagnosis ? edDiagnosis : undefined,
        // This page assigns the chosen preset itself, just below. Without this
        // the server would ALSO assign the org default and the patient would end
        // up on two active protocols.
        skipDefaultJourney: true,
      };

      const { patient, defaultJourney } = await api.createPatient(payload);

      // Discharge upload + auto-journey assignment are best-effort: a patient who
      // has already been created must survive their failure (the coordinator can
      // re-upload / assign manually from the profile). We therefore scope them in
      // their own try/catch rather than letting the outer catch report a
      // misleading "Failed to enroll patient" after a successful create.
      let firstCheckInAt: string | null = defaultJourney?.assigned
        ? (defaultJourney.firstScheduledAt ?? null)
        : null;

      // The upload gets its OWN scope. It used to share one try with the
      // assignment below, so a document that failed to store — bad OCR, a
      // timeout, blob storage down — skipped the assignment entirely and left
      // the patient with no protocol: no calls, no texts, and no error on
      // screen. The two are unrelated and must fail independently.
      if (file) {
        setEnrollStep('Reading discharge summary…');
        try {
          await api.uploadDischargeSummary(patient.id, file);
        } catch (uploadErr) {
          console.error('Discharge summary upload failed', uploadErr);
          // G1: the patient EXISTS. Say so, name the document as the thing that
          // failed, and hand over a link to retry the upload on their profile —
          // never a "failed to enroll" that makes the coordinator re-create them.
          const failure = {
            patientId: patient.id,
            message:
              uploadErr instanceof Error ? uploadErr.message : 'Discharge summary upload failed',
          };
          uploadFailureRef.current = failure;
          setUploadFailure(failure);
        }
      }

      // Enrollment scan, photo path: save what was read to the new patient's
      // record (one chart update on the server, no second read) in place of the
      // upload above. `edited` names the sections the nurse changed after the
      // read, so her version is what Heather uses (PLAN 3.16 step 16).
      // Manual mode means the nurse typed it: nothing from the photos is saved.
      let scanAttached = false;
      const scanAttachAttempted = !file && scanEnabled && intakeMode !== 'manual' && Boolean(scan.result);
      if (scanAttachAttempted) {
        setEnrollStep(SCAN_COPY.enroll.saving);
        const attachOpts = {
          confirmSamePatient: confirmedSamePatient,
          // Edited since the merge, or already hers when the read was merged.
          edited: mergeEditedSections(
            editedSectionsSince(scanValues ?? EMPTY_SCAN_SECTIONS, form),
            preexistingEdits,
          ),
        };
        let outcome: Awaited<ReturnType<typeof scan.attach>>;
        try {
          outcome = await scan.attach(patient.id, attachOpts);
        } catch {
          outcome = { ok: false, reason: 'failed' };
        }
        if (outcome.ok) {
          scanAttached = true;
        } else {
          console.warn('Enrollment scan attach failed', outcome.reason);
          const expired = outcome.reason === 'expired';
          const failure: UploadFailure = {
            patientId: patient.id,
            message: expired ? SCAN_COPY.enroll.attachExpired : SCAN_COPY.enroll.attachFailed,
            scan: {
              kind: expired ? 'expired' : 'failed',
              firstCheckInAt: null,
              ...attachOpts,
            },
          };
          uploadFailureRef.current = failure;
          setUploadFailure(failure);
        }
      } else if (scanEnabled) {
        // The patient exists and nothing was attached: never keep this scan
        // around for the next enrollment (discard it when there is one).
        if (scan.hasScan) void scan.startOver();
        else scan.clearAfterEnroll();
      }

      setEnrollStep('Starting the pathway…');
      try {
        // An explicit Patient Protocol Selector choice outranks everything else:
        // it is the most direct statement of intent on the page. Rows without a
        // presetKey fall through untouched rather than assigning nothing.
        // The EDP tile carries no presetKey of its own — the RA picks the lane
        // (teach-back vs follow-up-only) on the variant radio.
        const protocolSelectorPresetKey = isEdEnrollment
          ? edPresetKey
          : PATIENT_PROTOCOLS.find((protocol) => protocol.id === selectedProtocol)?.presetKey;

        // The server assigns the org's default journey at create (WCM → ED
        // 3-day). Only fall back to the client-side assignment when it didn't
        // (orgless/legacy patients), or when the coordinator explicitly chose a
        // journey — by picking a protocol on the gate, or via the
        // tier-enrollment flag. A gate selection has to count as explicit, or
        // the server default would silently outrank the protocol just chosen.
        const wantsExplicitJourney =
          Boolean(protocolSelectorPresetKey) ||
          (features.hfTierEnrollment && form.journeyPreset !== 'auto');
        if (!defaultJourney?.assigned || wantsExplicitJourney) {
          // Doc 11 PR-6 (dark behind VITE_HF_TIER_ENROLLMENT): map risk score to
          // an HF cascade tier unless the coordinator explicitly chose a journey.
          // With the flag off, behavior is unchanged: the ED 3-day preset.
          const desiredPresetKey =
            protocolSelectorPresetKey ??
            (features.hfTierEnrollment
            ? form.journeyPreset !== 'auto'
              ? form.journeyPreset
              : (form.riskScore && HF_TIER_PRESET_BY_RISK[form.riskScore]) ||
                HF_TIER_DEFAULT_PRESET_KEY
            : DEFAULT_ENROLLMENT_PRESET_KEY);

          const alreadyAssignedDesired =
            defaultJourney?.assigned && defaultJourney.presetKey === desiredPresetKey;
          const { presets } = await getProtocolTemplates();
          const enrollmentPreset =
            presets.find((p) => p.presetKey === desiredPresetKey) ||
            presets.find((p) => p.presetKey === DEFAULT_ENROLLMENT_PRESET_KEY);
          if (enrollmentPreset && !alreadyAssignedDesired) {
            const result = await assignProtocolToPatient(patient.id, {
              templateId: enrollmentPreset.id,
              language: form.language,
              executeImmediately: false, // schedule only; the scheduler sends Day 0
            });
            const nextTp = result?.scheduledTouchpoints?.find((tp) => tp.status === 'pending');
            firstCheckInAt = nextTp?.scheduledAt ?? null;
          } else if (!enrollmentPreset) {
            // The preset is not seeded, or every row carrying its key has been
            // deactivated (findPresets filters on isActive). Don't block
            // enrollment — but this leaves the patient with no journey.
            console.warn(
              `Auto-enroll skipped: preset "${desiredPresetKey}" not found or inactive. Run scripts/seed-protocol-presets.ts.`,
            );
          }
        }
      } catch (assignErr) {
        // Logged, and reported on the profile: the banner reads the patient's
        // real assignment, so an unassigned patient is flagged there rather
        // than silently confirmed as enrolled.
        console.error('Protocol assignment failed', assignErr);
      }

      // G1: a failed summary upload holds the page so the coordinator reads
      // what happened and can retry from the patient's own profile. The
      // patient and their pathway are already in place — only the document is
      // missing — so this is a banner with a link, never a lost enrollment.
      if (uploadFailureRef.current) {
        // Enrollment scan: Try again on the banner navigates like a success, so
        // it needs the first check-in the assignment above found.
        const held = uploadFailureRef.current;
        if (held.scan) {
          const withCheckIn: UploadFailure = { ...held, scan: { ...held.scan, firstCheckInAt } };
          uploadFailureRef.current = withCheckIn;
          setUploadFailure(withCheckIn);
        }
        return;
      }
      if (scanAttached) scan.clearAfterEnroll();

      // Enrollment ends here — land on the clinician profile. The banner names
      // the protocol actually assigned, and warns when there is none.
      const params = new URLSearchParams({ enrolled: '1' });
      if (firstCheckInAt) params.set('checkin', firstCheckInAt);
      window.history.pushState({}, '', `/clinician-dashboard/patient/${patient.id}?${params.toString()}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enroll patient');
    } finally {
      setLoading(false);
      setEnrollStep(null);
    }
  };

  /* -------------------------- derived state -------------------------- */

  const sectionFieldKeys = useMemo(
    () => ({
      clinical: [
        'diagnosis',
        'hfType',
        'nyhaClass',
        'lvefPercent',
        'numberHospitalizations2yr',
        'numberEdVisits2yr',
        'symptomBurden',
        'comorbidities',
        'allergies',
        'medicationsInput',
      ] as Array<keyof FormState>,
      followUp: [
        'followUpAppointments',
        'warningSymptoms',
        'careTeamContact',
        'pharmacy',
      ] as Array<keyof FormState>,
      selfManagement: [
        'preferredContact',
        'stageOfChange',
        'medicationAdherence',
        'weightMonitoringFrequency',
        'fluidAdherence',
        'dietAdherence',
        'mainAdherenceBarrier',
        'weightMonitoringBarrier',
        'dietBarrier',
      ] as Array<keyof FormState>,
      psychosocial: [
        'financialStrain',
        'transportationAccess',
        'socialSupport',
        'healthLiteracy',
        'depressionSeverity',
      ] as Array<keyof FormState>,
      narrative: [
        'briefNarrative',
        'dischargeInstructions',
        'socialContext',
        'familyInfo',
        'caseManagerNotes',
        'keyConcerns',
      ] as Array<keyof FormState>,
    }),
    [],
  );

  const countFilled = (keys: Array<keyof FormState>) =>
    keys.filter((key) => form[key] !== INITIAL_FORM[key] && String(form[key]).trim() !== '').length;

  const totalFilled = (Object.keys(form) as Array<keyof FormState>).filter(
    (key) => form[key] !== INITIAL_FORM[key] && String(form[key]).trim() !== '',
  ).length;

  const phoneMissing = isBlank(form.phone);
  // Nov 6, 2026: any common US format; a typed number that is not one shows why.
  const phoneCheck = phoneMissing ? null : checkUsPhone(form.phone);
  const phoneInvalid = phoneCheck !== null && !phoneCheck.ok;

  /* Enrollment scan, derived for the gate (all null or unchanged with the feature off). */
  const scanResult: ScanResult | null = scanEnabled ? scan.result : null;
  const scanHints = scanResult
    ? visibleHints(scanResult, {
        visibleProtocolIds: protocolIdsForDepartment(department),
        selectedProtocol,
        isEdEnrollment,
        isWoundCare: isWoundCareEnrollment,
        edDiagnosis,
      })
    : null;
  /**
   * The name-mismatch line (the summary has no typed name to show). The typed
   * name is the one sent with the read behind this result, by Read pages or by
   * the auto-read after Done; it goes with the result (Start over, scan gone).
   */
  const scanTypedAtRead = scanEnabled ? scan.typedAtRead : null;
  const scanTypedMismatch =
    scanResult &&
    !scanWithheld &&
    scanTypedAtRead &&
    scanResult.identity.nameOnPapers &&
    scanResult.notices.some((notice) => notice.code === 'typed_name_mismatch')
      ? SCAN_COPY.result.typedMismatch(scanResult.identity.nameOnPapers, scanTypedAtRead)
      : null;
  const scanExtracting = scanEnabled && scan.busy === 'extracting';
  /** Possible existing patients: the scan's (org-scoped) matches when the photos are the source. */
  const shownMatches: DischargePatientMatch[] =
    scanResult && !file ? (scanWithheld ? [] : scanResult.matches) : matchedPatients;

  /** Enrollment scan: Try again on the attach-failed banner; a success navigates like a normal one. */
  const retryScanAttach = async () => {
    const held = uploadFailureRef.current;
    if (!held?.scan || held.scan.kind !== 'failed' || retryingAttach) return;
    let outcome: Awaited<ReturnType<typeof scan.attach>>;
    setRetryingAttach(true);
    try {
      outcome = await scan.attach(held.patientId, {
        confirmSamePatient: held.scan.confirmSamePatient,
        edited: held.scan.edited,
      });
    } catch {
      outcome = { ok: false, reason: 'failed' };
    } finally {
      setRetryingAttach(false);
    }
    if (outcome.ok) {
      scan.clearAfterEnroll();
      uploadFailureRef.current = null;
      setUploadFailure(null);
      const params = new URLSearchParams({ enrolled: '1' });
      if (held.scan.firstCheckInAt) params.set('checkin', held.scan.firstCheckInAt);
      window.history.pushState({}, '', `/clinician-dashboard/patient/${held.patientId}?${params.toString()}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
      return;
    }
    if (outcome.reason === 'expired') {
      const expired: UploadFailure = {
        ...held,
        message: SCAN_COPY.enroll.attachExpired,
        scan: { ...held.scan, kind: 'expired' },
      };
      uploadFailureRef.current = expired;
      setUploadFailure(expired);
      return;
    }
    // Failed again: the same banner, re-rendered so the change is visible.
    const again: UploadFailure = {
      ...held,
      scan: { ...held.scan, attempt: (held.scan.attempt ?? 0) + 1 },
    };
    uploadFailureRef.current = again;
    setUploadFailure(again);
  };

  /** Open patient profile from the attach-failed banner: discard the scan first. */
  const openProfileAfterScanFailure = async (patientId: string) => {
    uploadFailureRef.current = null;
    setUploadFailure(null);
    // Not awaited: the stored id is cleared at once and the discard retries in the background.
    void scan.startOver();
    window.history.pushState({}, '', `/clinician-dashboard/patient/${patientId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const proceedFromGate = () => {
    // A protocol is mandatory: enrolling without one leaves the patient with no
    // scheduled journey, which is invisible until someone notices no calls.
    if (!selectedProtocol) {
      setError('Select a patient protocol to continue.');
      return;
    }
    // The ED diagnosis (or, on the wound care lane, the wound details) is
    // required before the form opens: see edGateError.
    const edError = isEdEnrollment
      ? edGateError(edPresetKey, edDiagnosis, woundDetails, edInferUi)
      : null;
    if (edError) {
      setError(edError);
      return;
    }
    // Enrollment scan: the photos have to be read, and read as one patient,
    // before the form opens (PLAN 3.16 step 13).
    // Manual means the nurse types everything: the photos are not checked.
    if (scanEnabled && intakeMode !== 'manual') {
      if (scan.busy !== 'idle') {
        setError(SCAN_COPY.proceed.stillReading);
        return;
      }
      if (scan.activeCount > 0 && !scan.result) {
        // Read pages is disabled when no page can be read: do not point at it.
        // The same words the tray shows for the same state.
        const block = proceedReadBlock(scan);
        setError(
          block === 'expired'
            ? SCAN_COPY.tray.expired
            : block === 'read_failed'
              ? SCAN_COPY.tray.readFailed
              : block === 'no_readable_pages'
                ? SCAN_COPY.tray.noReadablePages
                : SCAN_COPY.proceed.readFirst,
        );
        return;
      }
      if (scanWithheld) {
        setError(SCAN_COPY.proceed.mixedPapers);
        return;
      }
    }
    setError(null);
    setGatePassed(true);
    setStep(1);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  /**
   * The fill-mode switch. Manual with a scan (or a restore offer) present
   * discards it: the hook resets, and the scan-gone effect clears the fields
   * still auto-filled from it (and the phone from the papers).
   */
  const changeIntakeMode = (mode: IntakeMode) => {
    setIntakeMode(mode);
    if (scanEnabled && mode === 'manual' && (scan.hasScan || scan.restoreOffer)) {
      void scan.startOver();
    }
  };

  // Back from step 1 reopens the gate. Without this the upload surface and the
  // protocol selector would be unreachable once the form is open.
  const returnToGate = () => {
    setGatePassed(false);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const goToStep = (next: number) => {
    setStep(Math.min(activeTotalSteps, Math.max(1, next)));
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  // Advance through the wizard on Next / Enter; only submit on the final step.
  const handleFormSubmit = (e: React.FormEvent) => {
    if (step < activeTotalSteps) {
      e.preventDefault();
      goToStep(step + 1);
      return;
    }
    if (phoneMissing) {
      e.preventDefault();
      setError('Phone is required to enroll a patient.');
      goToStep(1);
      return;
    }
    if (phoneInvalid && phoneCheck && !phoneCheck.ok) {
      e.preventDefault();
      setPhoneTouched(true);
      setError(phoneCheck.message);
      goToStep(1);
      return;
    }
    void handleSubmit(e);
  };

  const toggleSection = (key: string) =>
    setOpenSections((current) => ({ ...current, [key]: !current[key] }));

  /* ------------------------------ render ------------------------------ */

  return (
    <div>
      {/* Full-page drop overlay */}
      {dragActive && (
        <div
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: 'rgba(167,207,242,0.25)', backdropFilter: 'blur(2px)' }}
        >
          <div
            className="rounded-[20px] border-2 border-dashed px-12 py-10 text-center"
            style={{ borderColor: B.skyDeep, background: 'rgba(255,255,255,0.96)', boxShadow: 'var(--cc-shadow-lg)' }}
          >
            <p className="text-lg font-semibold" style={{ color: 'var(--cc-slate)' }}>
              Drop the discharge summary
            </p>
            <p className="mt-1 text-sm" style={{ color: B.gray }}>
              PDF, photo, scan, or selected text. We&apos;ll read it and pre-fill the form.
            </p>
          </div>
        </div>
      )}

      <PageShell narrow centered>
        <PageHeader
          eyebrow="Care Team · Enrollment"
          title="Enroll a patient"
          sub={
            !gatePassed
              ? 'Choose how to fill the record, then proceed. Only phone is required.'
              : intakeMode === 'auto'
                ? 'Review the highlighted auto-filled fields before you enroll. Only phone is required.'
                : 'Fill the record by hand. Only phone is required.'
          }
        />

        {/* ---------------- Intake gate ----------------
            Stands in front of the wizard: the fill-mode switch over the
            document intake, full width. Every enrollment is ED (the protocol
            and the diagnosis Heather reads are not chosen here). Proceed
            opens the form. Rendered outside <form> so Enter cannot skip it. */}
        {!gatePassed && (
        <section className={sectionCardClass}>
              <div className="flex flex-col gap-5 p-4 sm:p-6 lg:p-8">
                <IntakeModeToggle value={intakeMode} onChange={changeIntakeMode} />

                {intakeMode === 'auto' ? (
            <div>
              <div
                role="button"
                tabIndex={0}
                aria-label="Upload discharge summary"
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className="flex min-h-[264px] cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors hover:bg-[rgba(167,207,242,0.16)]"
                style={{
                  borderColor: extractingDischarge ? B.skyDeep : B.sky,
                  background: extractingDischarge ? 'var(--cc-sky-bg)' : 'rgba(167,207,242,0.08)',
                }}
              >
                <input
                  ref={setMainFileInput}
                  id="discharge-file-input"
                  type="file"
                  accept={scanEnabled ? SCAN_ACCEPT : ACCEPTED_EXTENSIONS.join(',')}
                  multiple={scanEnabled}
                  className="hidden"
                  onChange={(event) => {
                    if (scanEnabled) {
                      const chosen = Array.from(event.target.files ?? []);
                      event.target.value = '';
                      // Nothing chosen: a pending retake does not wait for the next file.
                      if (chosen.length === 0) {
                        scan.cancelRetake();
                        return;
                      }
                      routeIncomingFiles(chosen, 'upload');
                      return;
                    }
                    const selected = event.target.files?.[0] || null;
                    event.target.value = '';
                    handleIncomingFile(selected);
                  }}
                />

                {extractingDischarge ? (
                  <div className="flex flex-col items-center gap-3">
                    <div
                      className="h-8 w-8 animate-spin rounded-full"
                      style={{ border: `3px solid ${B.sky}`, borderTopColor: B.skyDeep }}
                    />
                    <p className="text-sm font-semibold" style={{ color: B.skyDeep }}>
                      Reading document (OCR &amp; field extraction)…
                    </p>
                  </div>
                ) : scanEnabled ? (
                  <>
                    <div
                      className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl"
                      style={{ background: B.coralTint, color: B.coralDeep }}
                    >
                      <Camera size={22} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <p className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>
                      {SCAN_COPY.intake.title}
                    </p>
                    <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed" style={{ color: B.gray }}>
                      {SCAN_COPY.intake.body}
                    </p>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openScanCamera();
                        }}
                        onKeyDown={(event) => event.stopPropagation()}
                        className={touchDevice ? 'cc-btn cc-btn--primary min-h-[44px]' : 'cc-btn min-h-[44px]'}
                      >
                        <Camera size={16} aria-hidden="true" />
                        {SCAN_COPY.intake.takePhotos}
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        onKeyDown={(event) => event.stopPropagation()}
                        className="cc-btn min-h-[44px]"
                      >
                        <Upload size={16} aria-hidden="true" />
                        {SCAN_COPY.intake.upload}
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void pasteFromClipboardButton();
                        }}
                        onKeyDown={(event) => event.stopPropagation()}
                        className="cc-btn min-h-[44px]"
                      >
                        <ClipboardPaste size={16} aria-hidden="true" />
                        {SCAN_COPY.intake.paste}
                      </button>
                    </div>
                    {finePointer && (
                      <p className="mx-auto mt-4 max-w-md text-[13px] leading-snug" style={{ color: B.gray }}>
                        {SCAN_COPY.intake.dropHint}
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <div
                      className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl"
                      style={{ background: B.coralTint, color: B.coralDeep }}
                    >
                      <FileText size={22} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <p className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>
                      Drop the discharge summary anywhere on this page
                    </p>
                    <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed" style={{ color: B.gray }}>
                      PDF, photo, or scan. Text is extracted automatically (OCR). You can also paste
                      (<kbd className="rounded-md border border-gray-300 bg-white px-1.5 py-0.5 text-xs font-medium">⌘V</kbd>) the note or a
                      screenshot directly.
                    </p>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                      <span className="cc-btn min-h-[40px]">
                        <Upload size={16} aria-hidden="true" />
                        Browse files
                      </span>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void pasteFromClipboardButton();
                        }}
                        className="cc-btn min-h-[40px]"
                      >
                        <ClipboardPaste size={16} aria-hidden="true" />
                        Paste from clipboard
                      </button>
                    </div>
                  </>
                )}
              </div>

              {pasteHint && (
                <p className="cc-banner cc-banner--warn mt-3" role="status">
                  {pasteHint}
                </p>
              )}

              {/* Enrollment scan: everything it adds sits OUTSIDE the drop zone
                  above, so a click, a portal event or Enter here never opens the
                  file picker (PLAN 3.16 step 3). */}
              {scanEnabled && (
                <>
                  <input
                    ref={setPhoneCameraInput}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={(event) => {
                      const shot = Array.from(event.target.files ?? []).slice(0, 1);
                      event.target.value = '';
                      // No photo came back: a pending retake does not wait for the next one.
                      if (shot.length === 0) {
                        scan.cancelRetake();
                        return;
                      }
                      handleIncomingImages(shot, 'camera');
                    }}
                  />

                  {pendingReplace && (
                    <div
                      className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
                      style={{ borderColor: 'var(--cc-line-strong)', background: B.sandTint }}
                      role="status"
                      aria-live="polite"
                    >
                      <p className="min-w-0 flex-1 text-sm font-medium" style={{ color: 'var(--cc-slate)' }}>
                        {pendingReplace.kind === 'file'
                          ? SCAN_COPY.intake.replaceWithFile(pendingReplace.count)
                          : SCAN_COPY.intake.replaceWithPhotos(pendingReplace.fileName)}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="cc-btn cc-btn--sm min-h-[44px]"
                          onClick={() => {
                            const action = pendingReplace;
                            setPendingReplace(null);
                            action.run();
                          }}
                        >
                          {pendingReplace.kind === 'file' ? SCAN_COPY.intake.useFile : SCAN_COPY.intake.usePhotos}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn--sm min-h-[44px]"
                          onClick={() => setPendingReplace(null)}
                        >
                          {pendingReplace.kind === 'file' ? SCAN_COPY.intake.keepPhotos : SCAN_COPY.intake.keepFile}
                        </button>
                      </div>
                    </div>
                  )}

                  {(scan.hasScan || scan.restoreOffer) && (
                    <div className="mt-4">
                      <ScanTray
                        scan={scan}
                        onTakePhotos={openScanCamera}
                        onUpload={() => fileInputRef.current?.click()}
                        onView={(localId) => setPreviewStart({ localId })}
                        onRead={readScanPages}
                        phoneCameraMode={phoneCameraMode}
                      />
                    </div>
                  )}

                  {scan.result && (
                    <ScanResultSummary
                      result={scan.result}
                      filledCount={scanFilledCount}
                      withheld={scanWithheld}
                      onConfirmSamePatient={() => {
                        setConfirmedVersion(scan.resultVersion);
                        setError(null);
                      }}
                      phoneUsed={isBlank(form.phone) ? null : form.phone.trim()}
                      onUsePhone={applyScanPhone}
                      protocolHint={
                        scanHints?.protocol
                          ? {
                              id: scanHints.protocol,
                              name:
                                PATIENT_PROTOCOLS.find((protocol) => protocol.id === scanHints.protocol)?.name ??
                                scanHints.protocol,
                            }
                          : null
                      }
                      onUseProtocol={(id) => {
                        setSelectedProtocol(id);
                        setError(null);
                      }}
                      edDiagnosisHint={
                        scanHints?.edDiagnosis
                          ? {
                              key: scanHints.edDiagnosis,
                              label:
                                ED_DIAGNOSIS_OPTIONS.find((option) => option.value === scanHints.edDiagnosis)?.label ??
                                scanHints.edDiagnosis,
                            }
                          : null
                      }
                      onUseEdDiagnosis={(key) => {
                        pickEdDiagnosisByRa(key);
                        setError(null);
                      }}
                      onViewPapers={() => setPreviewStart({ localId: scan.pages[0]?.localId ?? null })}
                    />
                  )}
                  {scan.result && !scanWithheld && (
                    <MissingFieldsBox
                      fieldKeys={scanMissing}
                      values={form}
                      onChange={(key, value) => updateField(key, value)}
                    />
                  )}

                  {scanTypedMismatch && (
                    <p className="mt-2 text-[13px] leading-snug" style={{ color: '#8a5a2c' }} role="status">
                      {scanTypedMismatch}
                    </p>
                  )}
                </>
              )}

              {/* Staged source + scan result */}
              {file && !extractingDischarge && (
                <div
                  className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
                  style={{ borderColor: '#cce3f7', background: 'var(--cc-sky-bg)' }}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span
                      className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full text-white"
                      style={{ background: scanMeta && scanMeta.fieldsFilled === 0 && scanMeta.warnings.length > 0 ? B.sand : B.sage }}
                    >
                      {scanMeta && scanMeta.fieldsFilled === 0 && scanMeta.warnings.length > 0 ? (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path d="M12 8v5M12 16.5v.5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
                        </svg>
                      ) : (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path d="M20 6L9 17l-5-5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold" style={{ color: 'var(--cc-slate)' }}>
                        {scanMeta?.sourceLabel ?? file.name}
                        <span className="ml-2 font-normal" style={{ color: B.gray }}>
                          {formatBytes(file.size)}
                        </span>
                      </p>
                      {scanMeta && (
                        <p className="mt-0.5 text-[13px] leading-snug" style={{ color: B.gray }}>
                          {scanMeta.fieldsFilled > 0
                            ? `${scanMeta.fieldsFilled} field${scanMeta.fieldsFilled === 1 ? '' : 's'} auto-filled. Review the highlighted fields below.`
                            : scanMeta.warnings.length > 0
                              ? 'The document could not be read. No fields were auto-filled.'
                              : 'Scanned. No blank fields could be confidently filled.'}
                          {scanMeta.matches > 0 && ` ${scanMeta.matches} possible existing patient${scanMeta.matches === 1 ? '' : 's'} found.`}
                        </p>
                      )}
                      {scanMeta && scanMeta.warnings.length > 0 && (
                        <ul className="mt-1 space-y-0.5">
                          {scanMeta.warnings.map((warning) => (
                            <li key={warning} className="text-[13px] leading-snug" style={{ color: '#8a5a2c' }}>
                              {warning}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleIncomingFile(null)}
                    className="cc-btn cc-btn--sm"
                  >
                    Remove
                  </button>
                </div>
              )}

              {/* What Heather needs that the papers did not fill: the nurse types it here. */}
              {file && !extractingDischarge && scanMeta && (
                <MissingFieldsBox
                  fieldKeys={uploadMissing}
                  values={form}
                  onChange={(key, value) => updateField(key, value)}
                />
              )}

              {shownMatches.length > 0 && (
                <div className="mt-5">
                  <p className="text-[15px] font-semibold" style={{ color: 'var(--cc-slate)' }}>
                    Possible existing patients
                  </p>
                  <p className="mt-0.5 text-[13px]" style={{ color: B.gray }}>
                    Check these before enrolling to avoid a duplicate record.
                  </p>
                  <div
                    className="mt-3 divide-y overflow-hidden rounded-xl border bg-white"
                    style={{ borderColor: 'var(--cc-line-strong)' }}
                  >
                    {shownMatches.map((match) => (
                      <div
                        key={match.patientId}
                        className="p-4"
                        style={{ borderColor: 'var(--cc-line)' }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-[15px] font-medium" style={{ color: 'var(--cc-slate)' }}>
                              {[match.firstName, match.lastName].filter(Boolean).join(' ') || match.phone}
                            </p>
                            <p className="text-[13px]" style={{ color: B.gray }}>
                              {match.phone}
                              {match.mrn ? ` • MRN ${match.mrn}` : ''}
                              {match.diseasePhase ? ` • ${match.diseasePhase}` : ''}
                            </p>
                          </div>
                          <MatchScorePill score={match.score} />
                        </div>
                        {match.contextSummary && (
                          <p className="mt-2 text-sm" style={{ color: B.gray }}>
                            {match.contextSummary}
                          </p>
                        )}
                        <p className="mt-2 text-[13px]" style={{ color: B.gray }}>
                          {match.reasons.join(' • ')}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
                ) : (
                  <div
                    className="flex min-h-[264px] flex-1 flex-col items-center justify-center rounded-2xl border px-6 py-8 text-center"
                    style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-lavender-bg)' }}
                  >
                    <div
                      className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-white"
                      style={{ color: 'var(--cc-lavender-deep)' }}
                    >
                      <PencilLine size={22} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <p className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>
                      Manual entry
                    </p>
                    <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed" style={{ color: B.gray }}>
                      No document is read. You will fill every field yourself. Only phone is
                      required. Switch to Automatic if you have a discharge summary to hand.
                    </p>
                  </div>
                )}

                {studyApplies && (
                  <StudyParticipantCheckbox checked={studyParticipant} onChange={setStudyParticipant} />
                )}
              </div>

            {/* Proceed — bottom centre. The wizard action bar carries `error`
                elsewhere, but it is not rendered on the gate, so validation
                surfaces here instead. */}
            <div
              className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t px-6 py-4 lg:px-8"
              style={{ borderColor: 'var(--cc-line)', background: '#FAFBFC' }}
            >
              <div className="min-w-0 space-y-2">
                {error && (
                  <p role="alert" className="cc-banner cc-banner--error items-center !py-2">
                    <AlertCircle size={16} className="flex-shrink-0" aria-hidden="true" />
                    {error}
                  </p>
                )}
                <p className="text-sm" style={{ color: B.gray }}>
                  Opens the patient record. You can come back with Back on the first step.
                </p>
              </div>
              <button
                type="button"
                onClick={proceedFromGate}
                disabled={extractingDischarge || scanExtracting}
                className="cc-btn cc-btn--primary ml-auto min-h-[44px] !px-7"
              >
                {extractingDischarge || scanExtracting ? 'Scanning…' : 'Proceed'}
                {!extractingDischarge && !scanExtracting && <ArrowRight size={16} aria-hidden="true" />}
              </button>
            </div>
        </section>
        )}

        {gatePassed && (
        <form onSubmit={handleFormSubmit} className="space-y-6">
          {/* ---------------- Wizard stepper ---------------- */}
          <WizardStepper step={step} onSelect={goToStep} steps={activeWizardSteps} />
          {scanEnabled && scan.activeCount > 0 && (
            <div className="-mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => setPreviewStart({ localId: scan.pages[0]?.localId ?? null })}
                className="cc-btn cc-btn--sm min-h-[44px]"
              >
                <Eye size={15} aria-hidden="true" />
                {SCAN_COPY.result.viewPapers(scan.activeCount)}
              </button>
            </div>
          )}

          {/* ---------------- Step 1: Core record ---------------- */}
          {step === 1 && (
          <section className={sectionCardClass}>
            <div className="flex items-center gap-4 border-b p-6" style={{ borderColor: 'var(--cc-line)' }}>
              <span className={sectionChipClass} style={sectionChipStyle}>
                <UserRound size={19} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h3 className="text-[17px] font-semibold leading-snug" style={{ color: 'var(--cc-slate)' }}>
                  Core Record
                </h3>
                <p className="mt-0.5 text-sm" style={{ color: B.gray }}>
                  {isEdEnrollment
                    ? 'Name, phone and language. Only phone is required.'
                    : 'Used for routing, scheduling, and risk views. Only phone is required.'}
                </p>
              </div>
            </div>
            <div className="px-6 pb-6 pt-5">
              <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2 xl:grid-cols-3">
                <div>
                  <FieldLabel label="First Name" autoFilled={isAuto('firstName')} sourcePages={pagesByField.firstName} />
                  <input
                    type="text"
                    value={form.firstName}
                    onChange={(e) => updateField('firstName', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('firstName'))}
                  />
                </div>
                <div>
                  <FieldLabel label="Last Name" autoFilled={isAuto('lastName')} sourcePages={pagesByField.lastName} />
                  <input
                    type="text"
                    value={form.lastName}
                    onChange={(e) => updateField('lastName', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('lastName'))}
                  />
                </div>
                <div>
                  <FieldLabel label="Phone" required />
                  <input
                    type="tel"
                    value={form.phone}
                    onChange={(e) => updateField('phone', e.target.value)}
                    onBlur={() => setPhoneTouched(true)}
                    placeholder={US_PHONE_PLACEHOLDER}
                    className={inputClass}
                    style={
                      (phoneMissing && error) || (phoneInvalid && (phoneTouched || error))
                        ? { borderColor: B.coralDeep, boxShadow: `0 0 0 2px ${B.coralTint}` }
                        : undefined
                    }
                    aria-invalid={(phoneMissing && error) || (phoneInvalid && (phoneTouched || error)) ? true : undefined}
                    required
                  />
                  {phoneInvalid && (phoneTouched || error) && phoneCheck && !phoneCheck.ok ? (
                    <p className={`${hintClass} flex items-center gap-1.5 font-medium`} style={{ color: B.coralDeep }}>
                      <AlertCircle size={14} className="flex-shrink-0" aria-hidden="true" />
                      {phoneCheck.message}
                    </p>
                  ) : (
                    !(phoneMissing && error) && <p className={hintClass}>{US_PHONE_HINT}</p>
                  )}
                  {phoneMissing && error && (
                    <p className={`${hintClass} flex items-center gap-1.5 font-medium`} style={{ color: B.coralDeep }}>
                      <AlertCircle size={14} className="flex-shrink-0" aria-hidden="true" />
                      Phone is required.
                    </p>
                  )}
                  {scanEnabled && phoneFromPapers && form.phone === phoneFromPapers.value && (
                    <p className={hintClass} style={{ color: '#8a5a2c' }}>
                      {SCAN_COPY.result.phone.fieldHint(phoneFromPapers.page)}
                    </p>
                  )}
                </div>
                {/* ED keeps only name, phone and language (Nov 6, 2026). */}
                {!isEdEnrollment && (
                <div>
                  <FieldLabel label="MRN" autoFilled={isAuto('mrn')} sourcePages={pagesByField.mrn} />
                  <input
                    type="text"
                    value={form.mrn}
                    onChange={(e) => updateField('mrn', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('mrn'))}
                    placeholder="Optional medical record number"
                  />
                </div>
                )}
                <div>
                  <FieldLabel label="Language" autoFilled={isAuto('language')} sourcePages={pagesByField.language} />
                  <select
                    value={form.language}
                    onChange={(e) => updateField('language', e.target.value as FormState['language'])}
                    className={inputClass}
                    style={autoFillRing(isAuto('language'))}
                  >
                    <option value="en">English</option>
                    <option value="es">Spanish</option>
                  </select>
                </div>
                {!isEdEnrollment && (
                <>
                <div>
                  <FieldLabel label="Disease Phase" autoFilled={isAuto('diseasePhase')} sourcePages={pagesByField.diseasePhase} />
                  <select
                    value={form.diseasePhase}
                    onChange={(e) => updateField('diseasePhase', e.target.value as PatientDiseasePhase)}
                    className={inputClass}
                    style={autoFillRing(isAuto('diseasePhase'))}
                  >
                    {diseasePhaseOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <FieldLabel label="Date of Birth" autoFilled={isAuto('dob')} sourcePages={pagesByField.dob} />
                  <input
                    type="date"
                    value={form.dob}
                    onChange={(e) => updateField('dob', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('dob'))}
                  />
                </div>
                <div>
                  <FieldLabel label="Sex" autoFilled={isAuto('sex')} sourcePages={pagesByField.sex} />
                  <select
                    value={form.sex}
                    onChange={(e) => updateField('sex', e.target.value as FormState['sex'])}
                    className={inputClass}
                    style={autoFillRing(isAuto('sex'))}
                  >
                    {sexOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <FieldLabel label="Admission Date" autoFilled={isAuto('admissionDate')} sourcePages={pagesByField.admissionDate} />
                  <input
                    type="date"
                    value={form.admissionDate}
                    onChange={(e) => updateField('admissionDate', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('admissionDate'))}
                  />
                </div>
                <div>
                  <FieldLabel label="Discharge Date" autoFilled={isAuto('dischargeDate')} sourcePages={pagesByField.dischargeDate} />
                  <input
                    type="date"
                    value={form.dischargeDate}
                    onChange={(e) => updateField('dischargeDate', e.target.value)}
                    className={inputClass}
                    style={autoFillRing(isAuto('dischargeDate'))}
                  />
                </div>
                </>
                )}
                {/* Weight, risk score, and HF care-journey are CTP-only: the ED
                    protocol never weighs anyone and the server exempts ED-route
                    patients from the baseline-weight requirement. */}
                {!isEdEnrollment && (
                <>
                <div>
                  <FieldLabel label="Discharge Weight" autoFilled={isAuto('baselineWeightLbs')} sourcePages={pagesByField.baselineWeightLbs} />
                  <div className="flex gap-2">
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      value={form.baselineWeightLbs}
                      onChange={(e) => updateField('baselineWeightLbs', e.target.value)}
                      className={inputClass}
                      style={autoFillRing(isAuto('baselineWeightLbs'))}
                      placeholder={weightUnit === 'kg' ? 'e.g. 81' : 'e.g. 178.5'}
                    />
                    <div
                      className="flex flex-shrink-0 overflow-hidden rounded-xl border"
                      style={{ borderColor: 'var(--cc-line-strong)' }}
                      role="group"
                      aria-label="Weight unit"
                    >
                      {(['lbs', 'kg'] as const).map((unit) => (
                        <button
                          key={unit}
                          type="button"
                          onClick={() => setWeightUnit(unit)}
                          aria-pressed={weightUnit === unit}
                          className="min-w-[44px] px-3 text-[13px] font-semibold transition-colors"
                          style={
                            weightUnit === unit
                              ? { background: 'var(--cc-sky-bg)', color: B.skyDeep }
                              : { background: 'white', color: B.gray }
                          }
                        >
                          {unit}
                        </button>
                      ))}
                    </div>
                  </div>
                  {weightUnit === 'kg' && form.baselineWeightLbs && (
                    <p className={hintClass} style={{ color: B.gray }}>
                      Saved as {Math.round(Number.parseFloat(form.baselineWeightLbs) * 2.20462 * 10) / 10 || 'n/a'} lbs
                    </p>
                  )}
                  <p className={hintClass} style={{ color: B.gray }}>
                    Use the last charted weight and the date it was taken. Weight-gain alerts are
                    measured against this, so the date matters as much as the number.
                  </p>
                  {!form.baselineWeightLbs && (
                    <label
                      className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-[13px] leading-snug"
                      style={{ color: B.gray, borderColor: 'var(--cc-line)', background: '#FAFBFC' }}
                    >
                      <input
                        type="checkbox"
                        checked={form.baselineWeightDeferred}
                        onChange={(e) => updateField('baselineWeightDeferred', e.target.checked)}
                        className="mt-0.5 h-4 w-4 flex-shrink-0 accent-[#4E7BA6]"
                      />
                      <span>
                        The discharge weight is not available yet. Enrol without it. Weight-gain
                        alerts stay off for this patient until someone adds it.
                      </span>
                    </label>
                  )}
                </div>
                <div>
                  <FieldLabel label="Weight Measured On" />
                  <input
                    type="date"
                    value={form.baselineWeightAsOf}
                    onChange={(e) => updateField('baselineWeightAsOf', e.target.value)}
                    className={inputClass}
                  />
                  <p className={hintClass} style={{ color: B.gray }}>
                    When the weight above was actually measured. Without it, alerts fall back to the
                    discharge date, which can be days off.
                  </p>
                </div>
                <div>
                  <FieldLabel label="Risk Score" />
                  <select
                    value={form.riskScore}
                    onChange={(e) => updateField('riskScore', e.target.value as FormState['riskScore'])}
                    className={inputClass}
                  >
                    <option value="">Not set</option>
                    {riskScoreOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                {features.hfTierEnrollment && (
                  <div>
                    <FieldLabel label="Care Journey" />
                    <select
                      value={form.journeyPreset}
                      onChange={(e) => updateField('journeyPreset', e.target.value)}
                      className={inputClass}
                    >
                      {JOURNEY_CHOICES.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                    </select>
                    {form.journeyPreset === 'auto' && (
                      <p className={hintClass} style={{ color: B.gray }}>
                        {form.riskScore
                          ? `Will enroll on the ${
                              form.riskScore === 'red'
                                ? 'High'
                                : form.riskScore === 'green'
                                  ? 'Low'
                                  : 'Standard'
                            } HF cascade tier.`
                          : 'No risk score set. Will enroll on the Standard HF cascade tier.'}
                      </p>
                    )}
                  </div>
                )}
                </>
                )}
              </div>
            </div>
          </section>
          )}

          {/* ---------------- ED Express step 2: Review & enroll ---------------- */}
          {isEdEnrollment && step === 2 && (
            <EdReviewCard
              firstName={form.firstName}
              lastName={form.lastName}
              phone={form.phone}
              language={form.language}
              diagnosisLabel={
                isWoundCareEnrollment
                  ? woundSummaryLabel(woundDetails)
                  : edInferUi
                    ? (edPapersRead?.label ?? null)
                    : (ED_DIAGNOSIS_OPTIONS.find((d) => d.value === edDiagnosis)?.label ?? null)
              }
              diagnosisHeading={isWoundCareEnrollment ? 'Wound' : undefined}
              diagnosisEmptyLabel={edInferUi ? 'Heather reads it from the papers on the call' : undefined}
              diagnosisEmptyMissing={edInferUi ? false : undefined}
              protocolLabel={
                buildEdProtocolVariants(edTransitionsEnabled, woundCareEnabled).find(
                  (v) => v.value === edPresetKey,
                )?.label ?? ''
              }
              firstCallLabel={isWoundCareEnrollment ? 'Tomorrow at 10:00 AM' : undefined}
              hasDischargeSummary={Boolean(file) || Boolean(scanResult)}
              warningSymptoms={form.warningSymptoms}
              followUps={form.followUpAppointments}
              medications={form.medicationsInput}
              editable={Boolean(scanResult) && !file}
              onChangeFact={(field, value) => updateField(field, value)}
            />
          )}
          {onCallPlanReviewStep && (
            <CallPlanReviewCard
              state={callPlanPreview}
              stale={callPlanPreviewKeyUsed !== null && callPlanPreviewKeyUsed !== callPlanPreviewKey}
              onReadAgain={runCallPlanPreview}
            />
          )}

          {/* ---------------- Step 2: Clinical severity ---------------- */}
          {!isEdEnrollment && step === 2 && (
          <CollapsibleSection
            index={0}
            title="Clinical Severity Rubric"
            description="HF metrics used for risk, triage, and care planning."
            filledCount={countFilled(sectionFieldKeys.clinical)}
            totalCount={sectionFieldKeys.clinical.length}
            open={openSections.clinical}
            onToggle={() => toggleSection('clinical')}
          >
            <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2 xl:grid-cols-3">
              <div className="md:col-span-2 xl:col-span-3">
                <FieldLabel label="Diagnosis / Condition" autoFilled={isAuto('diagnosis')} sourcePages={pagesByField.diagnosis} />
                <textarea
                  value={form.diagnosis}
                  onChange={(e) => updateField('diagnosis', e.target.value)}
                  rows={2}
                  className={inputClass}
                  style={autoFillRing(isAuto('diagnosis'))}
                  placeholder="Primary diagnosis and major cardiac context"
                />
              </div>
              <div>
                <FieldLabel label="HF Type" autoFilled={isAuto('hfType')} sourcePages={pagesByField.hfType} />
                <select
                  value={form.hfType}
                  onChange={(e) => updateField('hfType', e.target.value as HfType)}
                  className={inputClass}
                  style={autoFillRing(isAuto('hfType'))}
                >
                  {hfTypeOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="NYHA Class" autoFilled={isAuto('nyhaClass')} sourcePages={pagesByField.nyhaClass} />
                <select
                  value={form.nyhaClass}
                  onChange={(e) => updateField('nyhaClass', e.target.value as NyhaClass)}
                  className={inputClass}
                  style={autoFillRing(isAuto('nyhaClass'))}
                >
                  {nyhaOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="LVEF (%)" autoFilled={isAuto('lvefPercent')} sourcePages={pagesByField.lvefPercent} />
                <input
                  type="text"
                  inputMode="decimal"
                  value={form.lvefPercent}
                  onChange={(e) => updateField('lvefPercent', e.target.value)}
                  className={inputClass}
                  style={autoFillRing(isAuto('lvefPercent'))}
                  placeholder="Single value or range, e.g. 15–20"
                />
              </div>
              <div>
                <FieldLabel label="Hospitalizations (2y)" />
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={form.numberHospitalizations2yr}
                  onChange={(e) => updateField('numberHospitalizations2yr', e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel label="ED Visits (2y)" />
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={form.numberEdVisits2yr}
                  onChange={(e) => updateField('numberEdVisits2yr', e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel label="Symptom Burden" />
                <select
                  value={form.symptomBurden}
                  onChange={(e) => updateField('symptomBurden', e.target.value)}
                  className={inputClass}
                >
                  <option value="">Select symptom burden</option>
                  {symptomBurdenOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2 xl:col-span-3">
                <FieldLabel label="Comorbidities" autoFilled={isAuto('comorbidities')} sourcePages={pagesByField.comorbidities} />
                <textarea
                  value={form.comorbidities}
                  onChange={(e) => updateField('comorbidities', e.target.value)}
                  rows={2}
                  className={inputClass}
                  style={autoFillRing(isAuto('comorbidities'))}
                  placeholder="Comma-separated major comorbidities"
                />
              </div>
              <div className="md:col-span-2 xl:col-span-3">
                <FieldLabel label="Allergies" autoFilled={isAuto('allergies')} sourcePages={pagesByField.allergies} />
                <textarea
                  value={form.allergies}
                  onChange={(e) => updateField('allergies', e.target.value)}
                  rows={2}
                  className={inputClass}
                  style={autoFillRing(isAuto('allergies'))}
                  placeholder="One per line, with reaction if listed, e.g. Penicillins (reaction: other)"
                />
              </div>
              <div className="md:col-span-2 xl:col-span-3">
                <FieldLabel label="Discharge Medications" autoFilled={isAuto('medicationsInput')} sourcePages={pagesByField.medicationsInput} />
                <textarea
                  value={form.medicationsInput}
                  onChange={(e) => updateField('medicationsInput', e.target.value)}
                  rows={4}
                  className={inputClass}
                  style={autoFillRing(isAuto('medicationsInput'))}
                  placeholder={
                    'One per line, with dose and any change, e.g.\neplerenone (Inspra) 25 mg daily — START\nfurosemide (Lasix) 40 mg twice daily — CHANGED\nspironolactone — STOPPED'
                  }
                />
              </div>
            </div>
          </CollapsibleSection>
          )}

          {/* ---------------- Step 3: Follow-up + Self-management ---------------- */}
          {!isEdEnrollment && step === 3 && (
          <>
          <CollapsibleSection
            index={1}
            title="Follow-Up & Care Team"
            description="Appointments, warning symptoms, and contacts from the discharge packet."
            filledCount={countFilled(sectionFieldKeys.followUp)}
            totalCount={sectionFieldKeys.followUp.length}
            open={openSections.followUp}
            onToggle={() => toggleSection('followUp')}
          >
            <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2">
              <div className="md:col-span-2">
                <FieldLabel label="Follow-Up Appointments & Referrals" autoFilled={isAuto('followUpAppointments')} sourcePages={pagesByField.followUpAppointments} />
                <textarea
                  value={form.followUpAppointments}
                  onChange={(e) => updateField('followUpAppointments', e.target.value)}
                  rows={3}
                  className={inputClass}
                  style={autoFillRing(isAuto('followUpAppointments'))}
                  placeholder={'One per line, e.g.\n8/19 10:00 AM, Dr. Parikh, Cardiology, Brooklyn\nReferral: Geriatric Medicine, 212-746-7000'}
                />
              </div>
              <div className="md:col-span-2">
                <FieldLabel label="Warning Symptoms to Watch For" autoFilled={isAuto('warningSymptoms')} sourcePages={pagesByField.warningSymptoms} />
                <textarea
                  value={form.warningSymptoms}
                  onChange={(e) => updateField('warningSymptoms', e.target.value)}
                  rows={2}
                  className={inputClass}
                  style={autoFillRing(isAuto('warningSymptoms'))}
                  placeholder="One per line or comma-separated, e.g. weight gain 2–3 lbs/day, chest pain, worsening shortness of breath"
                />
              </div>
              <div>
                <FieldLabel label="PCP / Care Team Contact" autoFilled={isAuto('careTeamContact')} sourcePages={pagesByField.careTeamContact} />
                <input
                  type="text"
                  value={form.careTeamContact}
                  onChange={(e) => updateField('careTeamContact', e.target.value)}
                  className={inputClass}
                  style={autoFillRing(isAuto('careTeamContact'))}
                  placeholder="e.g. Michael Raffinan, MD, 212-537-5039"
                />
              </div>
              <div>
                <FieldLabel label="Pharmacy" autoFilled={isAuto('pharmacy')} sourcePages={pagesByField.pharmacy} />
                <input
                  type="text"
                  value={form.pharmacy}
                  onChange={(e) => updateField('pharmacy', e.target.value)}
                  className={inputClass}
                  style={autoFillRing(isAuto('pharmacy'))}
                  placeholder="e.g. Prime Care Drugs, 2066 Flatbush Ave, 718-513-6644"
                />
              </div>
            </div>
          </CollapsibleSection>

          {/* ---------------- Self-management ---------------- */}
          <CollapsibleSection
            index={2}
            title="Self-Management Rubric"
            description="Adherence and behavior fields that shape coaching style."
            filledCount={countFilled(sectionFieldKeys.selfManagement)}
            totalCount={sectionFieldKeys.selfManagement.length}
            open={openSections.selfManagement}
            onToggle={() => toggleSection('selfManagement')}
          >
            <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2 xl:grid-cols-3">
              <div>
                <FieldLabel label="Preferred Contact" />
                <select
                  value={form.preferredContact}
                  onChange={(e) => updateField('preferredContact', e.target.value)}
                  className={inputClass}
                >
                  {preferredContactOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Stage of Change" autoFilled={isAuto('stageOfChange')} sourcePages={pagesByField.stageOfChange} />
                <select
                  value={form.stageOfChange}
                  onChange={(e) => updateField('stageOfChange', e.target.value)}
                  className={inputClass}
                  style={autoFillRing(isAuto('stageOfChange'))}
                >
                  {stageOfChangeOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Medication Adherence" />
                <select
                  value={form.medicationAdherence}
                  onChange={(e) => updateField('medicationAdherence', e.target.value as AdherenceLevel)}
                  className={inputClass}
                >
                  {adherenceOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Weight Monitoring Frequency" />
                <select
                  value={form.weightMonitoringFrequency}
                  onChange={(e) => updateField('weightMonitoringFrequency', e.target.value)}
                  className={inputClass}
                >
                  <option value="">Select frequency</option>
                  {monitoringFrequencyOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Fluid Adherence" />
                <select
                  value={form.fluidAdherence}
                  onChange={(e) => updateField('fluidAdherence', e.target.value as AdherenceLevel)}
                  className={inputClass}
                >
                  {adherenceOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Fluid Target (ml/day)" />
                <input
                  type="number"
                  min="0"
                  step="50"
                  value={form.fluidTargetMl}
                  onChange={(e) => updateField('fluidTargetMl', e.target.value)}
                  className={inputClass}
                  placeholder="e.g. 2000"
                />
                <p className={hintClass} style={{ color: B.gray }}>
                  {form.fluidTargetMl && Number.parseInt(form.fluidTargetMl, 10) > 0
                    ? `Heather says this as about ${Math.round((Number.parseInt(form.fluidTargetMl, 10) / 240) * 2) / 2} cups a day.`
                    : 'Enter it in ml as prescribed. Heather converts it to cups for the patient. Left blank, she will say she does not have their target.'}
                </p>
              </div>
              <div>
                <FieldLabel label="Sodium Target (mg/day)" />
                <input
                  type="number"
                  min="0"
                  step="100"
                  value={form.sodiumTargetMg}
                  onChange={(e) => updateField('sodiumTargetMg', e.target.value)}
                  className={inputClass}
                  placeholder="e.g. 2000"
                />
              </div>
              <div>
                <FieldLabel label="Diet Adherence" />
                <select
                  value={form.dietAdherence}
                  onChange={(e) => updateField('dietAdherence', e.target.value as AdherenceLevel)}
                  className={inputClass}
                >
                  {adherenceOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2 xl:col-span-3">
                <FieldLabel label="Main Adherence Barrier" />
                <textarea
                  value={form.mainAdherenceBarrier}
                  onChange={(e) => updateField('mainAdherenceBarrier', e.target.value)}
                  rows={2}
                  className={inputClass}
                  placeholder="Cost, forgetfulness, side effects, health literacy, transport, etc."
                />
              </div>
              <div>
                <FieldLabel label="Weight Monitoring Barrier" />
                <input
                  type="text"
                  value={form.weightMonitoringBarrier}
                  onChange={(e) => updateField('weightMonitoringBarrier', e.target.value)}
                  className={inputClass}
                />
              </div>
              <div className="md:col-span-2">
                <FieldLabel label="Diet Barrier" />
                <input
                  type="text"
                  value={form.dietBarrier}
                  onChange={(e) => updateField('dietBarrier', e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
          </CollapsibleSection>
          </>
          )}

          {/* ---------------- Step 4: Psychosocial ---------------- */}
          {!isEdEnrollment && step === 4 && (
          <CollapsibleSection
            index={3}
            title="Psychosocial Rubric"
            description="Social determinants and behavioral risk."
            filledCount={countFilled(sectionFieldKeys.psychosocial)}
            totalCount={sectionFieldKeys.psychosocial.length}
            open={openSections.psychosocial}
            onToggle={() => toggleSection('psychosocial')}
          >
            <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2 xl:grid-cols-3">
              <div>
                <FieldLabel label="Financial Strain" />
                <select
                  value={form.financialStrain}
                  onChange={(e) => updateField('financialStrain', e.target.value as FinancialStrainLevel)}
                  className={inputClass}
                >
                  {financialStrainOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Transportation Access" />
                <select
                  value={form.transportationAccess}
                  onChange={(e) => updateField('transportationAccess', e.target.value)}
                  className={inputClass}
                >
                  <option value="">Select access level</option>
                  {transportationOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Social Support" />
                <select
                  value={form.socialSupport}
                  onChange={(e) => updateField('socialSupport', e.target.value)}
                  className={inputClass}
                >
                  <option value="">Select support level</option>
                  {socialSupportOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Health Literacy" />
                <select
                  value={form.healthLiteracy}
                  onChange={(e) => updateField('healthLiteracy', e.target.value)}
                  className={inputClass}
                >
                  <option value="">Select literacy level</option>
                  {literacyOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <FieldLabel label="Depression Severity" />
                <select
                  value={form.depressionSeverity}
                  onChange={(e) => updateField('depressionSeverity', e.target.value as DepressionSeverity)}
                  className={inputClass}
                >
                  {depressionOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </CollapsibleSection>
          )}

          {/* ---------------- Step 5: Narrative ---------------- */}
          {!isEdEnrollment && step === 5 && (
          <CollapsibleSection
            index={4}
            title="Narrative Context"
            description="Human-readable context the AI and dashboard summaries use immediately."
            filledCount={countFilled(sectionFieldKeys.narrative)}
            totalCount={sectionFieldKeys.narrative.length}
            open={openSections.narrative}
            onToggle={() => toggleSection('narrative')}
          >
            <div className="grid grid-cols-1 gap-x-5 gap-y-5 md:grid-cols-2">
              <div className="md:col-span-2">
                <FieldLabel label="Brief Narrative" autoFilled={isAuto('briefNarrative')} sourcePages={pagesByField.briefNarrative} />
                <textarea
                  value={form.briefNarrative}
                  onChange={(e) => updateField('briefNarrative', e.target.value)}
                  rows={3}
                  className={inputClass}
                  style={autoFillRing(isAuto('briefNarrative'))}
                  placeholder="Short clinical summary of the patient and current episode"
                />
              </div>
              <div className="md:col-span-2">
                <FieldLabel label="Discharge Instructions" autoFilled={isAuto('dischargeInstructions')} sourcePages={pagesByField.dischargeInstructions} />
                <textarea
                  value={form.dischargeInstructions}
                  onChange={(e) => updateField('dischargeInstructions', e.target.value)}
                  rows={3}
                  className={inputClass}
                  style={autoFillRing(isAuto('dischargeInstructions'))}
                  placeholder="Medication, follow-up, or escalation instructions"
                />
              </div>
              <div>
                <FieldLabel label="Social Context" />
                <textarea
                  value={form.socialContext}
                  onChange={(e) => updateField('socialContext', e.target.value)}
                  rows={3}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel label="Family / Caregiver Context" />
                <textarea
                  value={form.familyInfo}
                  onChange={(e) => updateField('familyInfo', e.target.value)}
                  rows={3}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel label="Case Manager Notes" />
                <textarea
                  value={form.caseManagerNotes}
                  onChange={(e) => updateField('caseManagerNotes', e.target.value)}
                  rows={3}
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel label="Key Concerns" autoFilled={isAuto('keyConcerns')} sourcePages={pagesByField.keyConcerns} />
                <textarea
                  value={form.keyConcerns}
                  onChange={(e) => updateField('keyConcerns', e.target.value)}
                  rows={3}
                  className={inputClass}
                  style={autoFillRing(isAuto('keyConcerns'))}
                  placeholder="One per line or comma-separated"
                />
              </div>
            </div>
          </CollapsibleSection>
          )}

          {/* ---------------- Wizard action bar ---------------- */}
          <div
            className="fixed inset-x-0 bottom-0 z-40 border-t backdrop-blur"
            style={{
              borderColor: 'var(--cc-line)',
              background: 'rgba(255, 255, 255, 0.92)',
              boxShadow: '0 -8px 24px -16px rgba(31, 43, 55, 0.18)',
            }}
          >
            {/* Same frame as PageShell narrow centered: 1500 outer, a centred 1240 column. */}
            <div className="mx-auto max-w-[1500px] px-6 lg:px-10">
            {/* Phones (below sm): one column, the status centered over a Back + primary pair
                that spans the bar. From sm up: the row it always was. */}
            <div className="mx-auto flex max-w-[1240px] flex-col items-stretch gap-3 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-6 sm:gap-y-3">
              <div className="flex min-w-0 flex-wrap items-center justify-center gap-3 text-center text-sm sm:justify-start sm:text-left">
                {uploadFailure?.scan ? (
                  /* Enrollment scan: the patient exists; only saving the papers failed. */
                  <span
                    key={uploadFailure.scan.attempt ?? 0}
                    role="alert"
                    className="cc-banner cc-banner--warn flex-wrap items-center gap-2 !py-2"
                  >
                    <AlertCircle size={16} className="flex-shrink-0" aria-hidden="true" />
                    <span className="min-w-0">{uploadFailure.message}</span>
                    {uploadFailure.scan.kind === 'failed' && (
                      <button
                        type="button"
                        onClick={() => void retryScanAttach()}
                        disabled={retryingAttach || scan.busy === 'attaching'}
                        aria-busy={retryingAttach}
                        className="cc-btn cc-btn--sm min-h-[44px]"
                      >
                        {retryingAttach ? SCAN_COPY.enroll.saving : SCAN_COPY.enroll.tryAgain}
                      </button>
                    )}
                    <a
                      href={`/clinician-dashboard/patient/${uploadFailure.patientId}`}
                      onClick={(event) => {
                        event.preventDefault();
                        void openProfileAfterScanFailure(uploadFailure.patientId);
                      }}
                      className="cc-btn cc-btn--sm min-h-[44px]"
                    >
                      {SCAN_COPY.enroll.openProfile}
                    </a>
                  </span>
                ) : uploadFailure ? (
                  /* G1: the patient exists — only the document is missing. Say
                     that, and link to their profile to retry the upload. */
                  <span role="alert" className="cc-banner cc-banner--warn items-center !py-2">
                    <AlertCircle size={16} className="flex-shrink-0" aria-hidden="true" />
                    <span className="min-w-0">
                      Patient created and enrolled, but the discharge summary did not upload (
                      {uploadFailure.message}).{' '}
                      <a
                        href={`/clinician-dashboard/patient/${uploadFailure.patientId}`}
                        className="font-semibold underline underline-offset-2"
                        style={{ color: B.skyDeep }}
                      >
                        Open the patient record to retry the upload
                      </a>
                      .
                    </span>
                  </span>
                ) : enrollStep ? (
                  <span role="status" className="font-medium" style={{ color: B.skyDeep }}>
                    {enrollStep}
                  </span>
                ) : error ? (
                  <span role="alert" className="cc-banner cc-banner--error items-center !py-2">
                    <AlertCircle size={16} className="flex-shrink-0" aria-hidden="true" />
                    {error}
                  </span>
                ) : (
                  <>
                    <span className="font-medium tabular-nums" style={{ color: B.gray }}>
                      {totalFilled} field{totalFilled === 1 ? '' : 's'} filled
                    </span>
                    {autoFilledKeys.size > 0 && (
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums"
                        style={{ background: 'var(--cc-sky-bg)', color: B.skyDeep }}
                      >
                        <Sparkles size={12} aria-hidden="true" />
                        {autoFilledKeys.size} auto-filled
                      </span>
                    )}
                    {phoneMissing && (
                      <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: B.sandTint, color: '#8a5a2c' }}>
                        Phone required
                      </span>
                    )}
                  </>
                )}
              </div>
              <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 sm:flex sm:w-auto sm:items-center">
                <button
                  type="button"
                  onClick={() => (step === 1 ? returnToGate() : goToStep(step - 1))}
                  className="cc-btn min-h-[44px] !px-4 sm:!px-5"
                >
                  <ArrowLeft size={16} aria-hidden="true" />
                  Back
                </button>
                {/* Distinct keys: without them React reuses one DOM node for Next and
                    the submit button, flips its type to "submit" inside the click, and
                    the browser then submits the form — skipping the final step. */}
                {step < activeTotalSteps ? (
                  <button
                    key="wizard-next"
                    type="button"
                    onClick={() => goToStep(step + 1)}
                    className="cc-btn cc-btn--primary min-h-[44px] w-full justify-center !px-4 sm:w-auto sm:!px-7"
                  >
                    Next
                    <ArrowRight size={16} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    key="wizard-submit"
                    type="submit"
                    disabled={loading || extractingDischarge}
                    className="cc-btn cc-btn--primary min-h-[44px] w-full justify-center !px-4 sm:w-auto sm:!px-7"
                  >
                    {extractingDischarge ? (
                      'Scanning…'
                    ) : loading ? (
                      'Enrolling…'
                    ) : (
                      <>
                        {/* .cc-btn never wraps, and the long label needs about 220px, more than a phone has. */}
                        <span className="sm:hidden">Enroll patient</span>
                        <span className="hidden sm:inline">Complete patient enrollment</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
            </div>
          </div>
          {/* Clears the fixed action bar so the last field is never covered. */}
          <div aria-hidden="true" className="h-52 sm:h-16" />
        </form>
        )}

        {/* Enrollment scan overlays: both portal themselves to document.body. */}
        {scanEnabled && (
          <>
            <CameraCapture
              open={cameraOpen}
              activeCount={scan.activeCount}
              maxPages={scan.maxPages}
              recent={scan.pages.slice(-4).map((page) => ({
                localId: page.localId,
                thumbUrl: page.thumbUrl,
                number: page.number,
                tone: trayPageTone(page),
              }))}
              retakePageNumber={scan.pages.find((page) => page.localId === scan.retakeTarget)?.number ?? null}
              onCapture={(image) => scan.addCaptured(image, 'camera')}
              onDone={() => {
                setCameraOpen(false);
                scan.cancelRetake();
                scan.finishCapture(typedNameForExtract(form, autoFilledKeys));
              }}
              onClose={() => {
                setCameraOpen(false);
                scan.cancelRetake();
              }}
              onUsePhoneCameraApp={() => {
                setCameraOpen(false);
                setPhoneCameraMode(true);
                phoneCameraInputRef.current?.click();
              }}
              onUploadInstead={() => {
                setCameraOpen(false);
                // The picker may be cancelled: a pending retake does not wait for its photo.
                scan.cancelRetake();
                fileInputRef.current?.click();
              }}
            />
            <PagePreviewModal
              open={previewStart !== null}
              pages={scan.pages}
              startLocalId={previewStart?.localId ?? null}
              onClose={() => setPreviewStart(null)}
              onRetake={
                gatePassed
                  ? undefined
                  : (localId) => {
                      setPreviewStart(null);
                      scan.retake(localId);
                      openScanCamera();
                    }
              }
            />
          </>
        )}
      </PageShell>
    </div>
  );
}
