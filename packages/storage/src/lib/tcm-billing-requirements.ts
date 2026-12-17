/**
 * TCM shadow-billing requirement catalog + 30-day episode evaluator.
 *
 * Sibling of `ccm-requirements.ts` (same requirement / attestation model, same
 * design rules): deterministic, SHADOW only, never fabricates. It answers the
 * question `tcm-documentation.ts` explicitly leaves open — "is this discharge
 * episode eligible for CPT 99495 / 99496?" — from recorded facts, and surfaces
 * everything it cannot verify as an attestation for a human biller.
 *
 * Two rules worth knowing before editing:
 *   - 99495 and 99496 are MUTUALLY EXCLUSIVE. Exactly one is selected per
 *     episode (by face-to-face timing); only the selected code carries dollars.
 *   - A contact made by Heather (an AI agent) is never auto-counted as the
 *     CMS "interactive contact by the practitioner or clinical staff". It is
 *     `needs_attestation` unless a staff or practitioner contact also landed
 *     inside the window.
 */

import { addBusinessDays, toDateKey } from './business-days';
import type { CptReadiness, RequirementResult, RequirementStatus } from './ccm-requirements';

export type TcmCptCode = '99495' | '99496';

export type TcmContactActor = 'clinical_staff' | 'practitioner' | 'heather_ai';

export interface TcmContactAttempt {
  /** Local calendar date, `YYYY-MM-DD`. */
  date: string;
  actor: TcmContactActor;
  /** True when a two-way exchange with the patient or caregiver happened. */
  reached: boolean;
}

export type TcmDischargeSetting =
  | 'inpatient_acute'
  | 'inpatient_psychiatric'
  | 'long_term_care_hospital'
  | 'skilled_nursing_facility'
  | 'inpatient_rehab'
  | 'observation'
  | 'partial_hospitalization'
  | 'emergency_department';

export interface TcmEpisodeInputs {
  /** Local calendar date of discharge, `YYYY-MM-DD`. Day 0 of the 30-day period. */
  dischargeDate: string;
  dischargeSetting: TcmDischargeSetting | null;
  /** Discharged to home / domiciliary / rest home / assisted living. Null = not recorded. */
  dischargedToCommunity: boolean | null;
  contacts: TcmContactAttempt[];
  faceToFaceVisit: {
    date: string;
    /** `patient_reported` visits are never auto-met — MedComm did not see the visit. */
    source: 'care_team_confirmed' | 'patient_reported';
  } | null;
  medicationReconciliation: {
    date: string;
    /** Heather's med walk produces a DRAFT list; only the care team completes a reconciliation. */
    completedBy: 'care_team' | 'heather_draft';
  } | null;
  excludeFederalHolidays?: boolean;
}

export interface TcmCodeEvaluation {
  cpt: TcmCptCode;
  program: 'tcm';
  descriptor: string;
  readiness: CptReadiness;
  units: number;
  requirements: RequirementResult[];
  estShadowDollars: number;
}

export interface TcmEpisodeEvaluation {
  inputs: TcmEpisodeInputs;
  /** 30-day service period: discharge date through discharge + 29 days. */
  periodStart: string;
  periodEnd: string;
  contactDeadline: string;
  visitDeadlineHighComplexity: string;
  visitDeadlineModerateComplexity: string;
  selectedCode: TcmCptCode | null;
  cpts: TcmCodeEvaluation[];
  readyCptCodes: TcmCptCode[];
  estShadowDollarsTotal: number;
  warnings: string[];
  catalogVersion: string;
}

export const TCM_CATALOG_VERSION = 'tcm-shadow-v0.1';

/** Shadow $ estimates only — approximate national non-facility amounts, intentionally round. NOT a fee schedule. */
export const TCM_SHADOW_RATE_ESTIMATES: Record<TcmCptCode, number> = {
  '99495': 200,
  '99496': 270,
};

export const TCM_DESCRIPTORS: Record<TcmCptCode, string> = {
  '99495':
    'TCM, at least moderate-complexity medical decision making, face-to-face visit within 14 days of discharge',
  '99496':
    'TCM, high-complexity medical decision making, face-to-face visit within 7 days of discharge',
};

const TCM_PERIOD_DAYS = 30;
const CONTACT_WINDOW_BUSINESS_DAYS = 2;
const VISIT_DAYS_HIGH = 7;
const VISIT_DAYS_MODERATE = 14;
const UNSUCCESSFUL_ATTEMPTS_REQUIRED = 2;

const QUALIFYING_SETTINGS: ReadonlySet<TcmDischargeSetting> = new Set<TcmDischargeSetting>([
  'inpatient_acute',
  'inpatient_psychiatric',
  'long_term_care_hospital',
  'skilled_nursing_facility',
  'inpatient_rehab',
  'observation',
  'partial_hospitalization',
]);

const SETTING_LABEL: Record<TcmDischargeSetting, string> = {
  inpatient_acute: 'inpatient acute care hospital',
  inpatient_psychiatric: 'inpatient psychiatric hospital',
  long_term_care_hospital: 'long-term care hospital',
  skilled_nursing_facility: 'skilled nursing facility',
  inpatient_rehab: 'inpatient rehabilitation facility',
  observation: 'hospital outpatient observation',
  partial_hospitalization: 'partial hospitalization',
  emergency_department: 'emergency department (treat and release)',
};

// ---------------------------------------------------------------------------
// Date-only helpers. Everything is a local calendar date; noon anchoring keeps
// DST shifts from ever moving a date across midnight.
// ---------------------------------------------------------------------------

export function parseDateKey(key: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) throw new Error(`Invalid date (expected YYYY-MM-DD): ${key}`);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
}

export function addDaysToKey(key: string, days: number): string {
  const date = parseDateKey(key);
  date.setDate(date.getDate() + days);
  return toDateKey(date);
}

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). */
export function daysBetweenKeys(from: string, to: string): number {
  const ms = parseDateKey(to).getTime() - parseDateKey(from).getTime();
  return Math.round(ms / 86_400_000);
}

function requirement(
  key: string,
  label: string,
  status: RequirementStatus,
  evidence: string
): RequirementResult {
  return { key, label, status, evidence };
}

function readinessFrom(requirements: RequirementResult[]): CptReadiness {
  if (requirements.some((r) => r.status === 'not_met')) return 'not_ready';
  if (requirements.some((r) => r.status === 'needs_attestation')) return 'ready_pending_attestation';
  return 'ready';
}

function actorLabel(actor: TcmContactActor): string {
  if (actor === 'heather_ai') return 'Heather (AI agent)';
  if (actor === 'practitioner') return 'the practitioner';
  return 'clinical staff';
}

function evaluateSetting(inputs: TcmEpisodeInputs): RequirementResult {
  const label = 'Discharge from a TCM-qualifying facility stay';
  if (!inputs.dischargeSetting) {
    return requirement('tcm_setting', label, 'needs_attestation', 'Discharge setting not recorded — confirm from the discharge summary');
  }
  const qualifies = QUALIFYING_SETTINGS.has(inputs.dischargeSetting);
  return requirement(
    'tcm_setting',
    label,
    qualifies ? 'met' : 'not_met',
    qualifies
      ? `Discharged from ${SETTING_LABEL[inputs.dischargeSetting]} on ${inputs.dischargeDate}`
      : `Discharge was from ${SETTING_LABEL[inputs.dischargeSetting]} — not a TCM-qualifying stay`
  );
}

function evaluateCommunity(inputs: TcmEpisodeInputs): RequirementResult {
  const label = 'Discharged to a community setting (home, domiciliary, rest home, assisted living)';
  if (inputs.dischargedToCommunity === null) {
    return requirement('tcm_community', label, 'needs_attestation', 'Discharge disposition not recorded — confirm from the discharge summary');
  }
  return requirement(
    'tcm_community',
    label,
    inputs.dischargedToCommunity ? 'met' : 'not_met',
    inputs.dischargedToCommunity
      ? 'Discharge disposition recorded as a community setting'
      : 'Discharge disposition is not a community setting'
  );
}

function evaluateContact(inputs: TcmEpisodeInputs, contactDeadline: string): RequirementResult {
  const label = `Interactive contact within ${CONTACT_WINDOW_BUSINESS_DAYS} business days of discharge, by the practitioner or clinical staff`;
  const inWindow = inputs.contacts
    .filter((c) => c.date > inputs.dischargeDate && c.date <= contactDeadline)
    .sort((a, b) => a.date.localeCompare(b.date));

  const staffReached = inWindow.find((c) => c.reached && c.actor !== 'heather_ai');
  const heatherReached = inWindow.find((c) => c.reached && c.actor === 'heather_ai');

  if (staffReached) {
    const also = heatherReached ? ` Heather also reached the patient on ${heatherReached.date}.` : '';
    return requirement(
      'tcm_contact',
      label,
      'met',
      `Two-way contact by ${actorLabel(staffReached.actor)} on ${staffReached.date} (deadline ${contactDeadline}).${also}`
    );
  }

  if (heatherReached) {
    return requirement(
      'tcm_contact',
      label,
      'needs_attestation',
      `Heather (AI agent) reached the patient on ${heatherReached.date}, inside the window (deadline ${contactDeadline}). ` +
        'CMS names the practitioner or clinical staff — confirm your compliance position before counting an AI-made contact.'
    );
  }

  const staffAttempts = inWindow.filter((c) => !c.reached && c.actor !== 'heather_ai');
  if (staffAttempts.length >= UNSUCCESSFUL_ATTEMPTS_REQUIRED) {
    return requirement(
      'tcm_contact',
      label,
      'met',
      `${staffAttempts.length} separate documented staff attempts inside the window (${staffAttempts.map((c) => c.date).join(', ')}) — ` +
        'CMS permits TCM when two or more timely attempts are documented and all other criteria are met.'
    );
  }

  const anyAttempts = inWindow.filter((c) => !c.reached);
  if (anyAttempts.length >= UNSUCCESSFUL_ATTEMPTS_REQUIRED) {
    return requirement(
      'tcm_contact',
      label,
      'needs_attestation',
      `${anyAttempts.length} documented unsuccessful attempts inside the window, but not all by staff — confirm whether AI-made attempts count.`
    );
  }

  return requirement(
    'tcm_contact',
    label,
    'not_met',
    `No qualifying contact recorded between ${inputs.dischargeDate} and the ${contactDeadline} deadline`
  );
}

function evaluateVisit(inputs: TcmEpisodeInputs, maxDays: number, deadline: string): RequirementResult {
  const label = `Face-to-face visit within ${maxDays} calendar days of discharge`;
  const visit = inputs.faceToFaceVisit;
  if (!visit) {
    return requirement(`tcm_visit_${maxDays}`, label, 'not_met', `No face-to-face visit recorded (deadline ${deadline})`);
  }
  const day = daysBetweenKeys(inputs.dischargeDate, visit.date);
  if (day < 0 || day > maxDays) {
    return requirement(`tcm_visit_${maxDays}`, label, 'not_met', `Visit on ${visit.date} is day ${day} — outside the ${maxDays}-day window (deadline ${deadline})`);
  }
  if (visit.source === 'patient_reported') {
    return requirement(`tcm_visit_${maxDays}`, label, 'needs_attestation', `Patient reports a visit on ${visit.date} (day ${day}) — confirm attendance in the chart`);
  }
  return requirement(`tcm_visit_${maxDays}`, label, 'met', `Care team confirmed the visit on ${visit.date} (day ${day}; deadline ${deadline})`);
}

function evaluateMedRec(inputs: TcmEpisodeInputs): RequirementResult {
  const label = 'Medication reconciliation on or before the date of the face-to-face visit';
  const medRec = inputs.medicationReconciliation;
  const visit = inputs.faceToFaceVisit;
  if (!medRec) {
    return requirement('tcm_med_rec', label, 'not_met', 'No medication reconciliation recorded');
  }
  if (visit && medRec.date > visit.date) {
    return requirement('tcm_med_rec', label, 'not_met', `Reconciliation dated ${medRec.date} is after the visit on ${visit.date}`);
  }
  if (medRec.completedBy === 'heather_draft') {
    return requirement(
      'tcm_med_rec',
      label,
      'needs_attestation',
      `Heather's medication review on ${medRec.date} produced a draft list only — a clinician must complete the reconciliation`
    );
  }
  return requirement('tcm_med_rec', label, 'met', `Care team completed the reconciliation on ${medRec.date}${visit ? ` (visit ${visit.date})` : ''}`);
}

function sharedAttestations(complexity: 'high' | 'moderate'): RequirementResult[] {
  return [
    requirement(
      `tcm_mdm_${complexity}`,
      complexity === 'high'
        ? 'Medical decision making of high complexity during the service period'
        : 'Medical decision making of at least moderate complexity during the service period',
      'needs_attestation',
      'Practitioner determination — never inferred from MedComm data'
    ),
    requirement(
      'tcm_single_biller',
      'Only one practitioner reports TCM for this discharge, once in the 30-day period',
      'needs_attestation',
      'Confirm no other practitioner is billing TCM for this discharge'
    ),
  ];
}

function buildCode(
  cpt: TcmCptCode,
  requirements: RequirementResult[],
  selected: boolean
): TcmCodeEvaluation {
  const readiness = readinessFrom(requirements);
  const claimable = selected && readiness !== 'not_ready';
  return {
    cpt,
    program: 'tcm',
    descriptor: TCM_DESCRIPTORS[cpt],
    readiness,
    units: claimable ? 1 : 0,
    requirements,
    estShadowDollars: claimable ? TCM_SHADOW_RATE_ESTIMATES[cpt] : 0,
  };
}

/**
 * Evaluate one discharge episode against the TCM catalog.
 * Pure function: everything it needs arrives in `inputs`.
 */
export function evaluateTcmEpisode(inputs: TcmEpisodeInputs): TcmEpisodeEvaluation {
  const excludeFederalHolidays = inputs.excludeFederalHolidays ?? true;
  const contactDeadline = toDateKey(
    addBusinessDays(parseDateKey(inputs.dischargeDate), CONTACT_WINDOW_BUSINESS_DAYS, { excludeFederalHolidays })
  );
  const visitDeadlineHigh = addDaysToKey(inputs.dischargeDate, VISIT_DAYS_HIGH);
  const visitDeadlineModerate = addDaysToKey(inputs.dischargeDate, VISIT_DAYS_MODERATE);

  const base = [evaluateSetting(inputs), evaluateCommunity(inputs), evaluateContact(inputs, contactDeadline)];
  const medRec = evaluateMedRec(inputs);
  const visitHigh = evaluateVisit(inputs, VISIT_DAYS_HIGH, visitDeadlineHigh);
  const visitModerate = evaluateVisit(inputs, VISIT_DAYS_MODERATE, visitDeadlineModerate);

  // Selection is by visit timing only: MDM is a practitioner attestation, so
  // the evaluator can never tell high from moderate on its own.
  const selectedCode: TcmCptCode | null =
    visitHigh.status !== 'not_met' ? '99496' : visitModerate.status !== 'not_met' ? '99495' : null;

  const high = buildCode('99496', [...base, visitHigh, medRec, ...sharedAttestations('high')], selectedCode === '99496');

  let moderate: TcmCodeEvaluation;
  if (selectedCode === '99496') {
    moderate = {
      cpt: '99495',
      program: 'tcm',
      descriptor: TCM_DESCRIPTORS['99495'],
      readiness: 'not_applicable',
      units: 0,
      requirements: [
        requirement(
          'tcm_mutually_exclusive',
          'Mutually exclusive with 99496 — one TCM code per discharge',
          'not_met',
          'Report 99495 INSTEAD of 99496 if the practitioner documents moderate rather than high complexity'
        ),
      ],
      estShadowDollars: 0,
    };
  } else {
    moderate = buildCode('99495', [...base, visitModerate, medRec, ...sharedAttestations('moderate')], selectedCode === '99495');
  }

  const cpts = [high, moderate];
  const warnings: string[] = [];
  if (selectedCode === '99496') {
    warnings.push(
      `99496 is selected because the visit fell within ${VISIT_DAYS_HIGH} days. If medical decision making is moderate, ` +
        `report 99495 (est. $${TCM_SHADOW_RATE_ESTIMATES['99495']}) instead — never both.`
    );
  }
  if (inputs.dischargeSetting === 'emergency_department') {
    warnings.push('Emergency-department treat-and-release discharges do not start a TCM period.');
  }

  const claimable = cpts.filter((c) => c.units > 0);
  return {
    inputs,
    periodStart: inputs.dischargeDate,
    periodEnd: addDaysToKey(inputs.dischargeDate, TCM_PERIOD_DAYS - 1),
    contactDeadline,
    visitDeadlineHighComplexity: visitDeadlineHigh,
    visitDeadlineModerateComplexity: visitDeadlineModerate,
    selectedCode: claimable.length > 0 ? selectedCode : null,
    cpts,
    readyCptCodes: claimable.map((c) => c.cpt),
    estShadowDollarsTotal: claimable.reduce((sum, c) => sum + c.estShadowDollars, 0),
    warnings,
    catalogVersion: TCM_CATALOG_VERSION,
  };
}
