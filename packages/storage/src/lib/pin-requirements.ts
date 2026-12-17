/**
 * Principal Illness Navigation (PIN) shadow-billing catalog + monthly evaluator.
 *
 * HCPCS G0023 (60 minutes per calendar month) and G0024 (each additional 30
 * minutes), introduced in the CY2024 Physician Fee Schedule. Sibling of
 * `ccm-requirements.ts` and `tcm-billing-requirements.ts`: deterministic,
 * SHADOW only, anything we cannot verify is an attestation.
 *
 * The rule that matters most here: PIN time is AUXILIARY-PERSONNEL time.
 * Minutes Heather (an AI agent) spends on the phone are reported for context
 * and NEVER added to the threshold. The CCM/RPM catalog consumes those minutes;
 * this one consumes documented navigator minutes only, so the two pools cannot
 * double-count.
 */

import type { CptReadiness, RequirementResult, RequirementStatus } from './ccm-requirements';

export type PinHcpcsCode = 'G0023' | 'G0024';

export interface PinMonthInputs {
  /** Calendar month being evaluated, `YYYY-MM`. */
  month: string;
  /** Documented auxiliary-personnel (navigator) minutes in the month. */
  staffMinutes: number;
  /** Count of documented navigator activities behind `staffMinutes`. */
  staffActivities: number;
  /** Heather call minutes in the month — context only, never counted. */
  heatherMinutes: number;
  initiatingVisit: { date: string; type: 'tcm' | 'evaluation_management' | 'annual_wellness' } | null;
  seriousCondition: { label: string; icd10: string | null } | null;
  consent: { date: string; mode: 'verbal' | 'written' } | null;
}

export interface PinCodeEvaluation {
  /** Named `cpt` for shape-compatibility with the CCM/RPM/TCM evaluations; the value is an HCPCS G-code. */
  cpt: PinHcpcsCode;
  program: 'pin';
  descriptor: string;
  readiness: CptReadiness;
  units: number;
  requirements: RequirementResult[];
  estShadowDollars: number;
}

export interface PinMonthEvaluation {
  month: string;
  inputs: PinMonthInputs;
  cpts: PinCodeEvaluation[];
  readyCptCodes: PinHcpcsCode[];
  estShadowDollarsTotal: number;
  /** Minutes still needed to reach the G0023 threshold (0 when reached). */
  minutesShortOfBase: number;
  warnings: string[];
  catalogVersion: string;
}

export const PIN_CATALOG_VERSION = 'pin-shadow-v0.1';

/** Shadow $ estimates only — approximate national non-facility amounts, intentionally round. NOT a fee schedule. */
export const PIN_SHADOW_RATE_ESTIMATES: Record<PinHcpcsCode, number> = {
  G0023: 77,
  G0024: 48,
};

export const PIN_DESCRIPTORS: Record<PinHcpcsCode, string> = {
  G0023:
    'Principal illness navigation by certified or trained auxiliary personnel under practitioner direction, 60 minutes per calendar month',
  G0024: 'Principal illness navigation, each additional 30 minutes per calendar month',
};

const PIN_BASE_MINUTES = 60;
const PIN_ADDL_MINUTES = 30;

const INITIATING_VISIT_LABEL: Record<NonNullable<PinMonthInputs['initiatingVisit']>['type'], string> = {
  tcm: 'TCM face-to-face visit',
  evaluation_management: 'E/M visit',
  annual_wellness: 'annual wellness visit',
};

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

/** Last calendar day of a `YYYY-MM` month, as `YYYY-MM-DD`. */
function monthEndKey(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  return `${month}-${String(lastDay).padStart(2, '0')}`;
}

function evaluateG0023(inputs: PinMonthInputs): PinCodeEvaluation {
  const monthEnd = monthEndKey(inputs.month);
  const short = Math.max(0, PIN_BASE_MINUTES - inputs.staffMinutes);

  const visit = inputs.initiatingVisit;
  const visitInTime = Boolean(visit && visit.date <= monthEnd);
  const consent = inputs.consent;
  const consentInTime = Boolean(consent && consent.date <= monthEnd);

  const requirements: RequirementResult[] = [
    requirement(
      'pin_minutes_60',
      `>= ${PIN_BASE_MINUTES} minutes of auxiliary-personnel navigation time in the calendar month`,
      short === 0 ? 'met' : 'not_met',
      `${inputs.staffMinutes} documented navigator minute(s) across ${inputs.staffActivities} activit${inputs.staffActivities === 1 ? 'y' : 'ies'}` +
        (short > 0 ? ` — ${short} more needed` : '') +
        `. Heather's ${inputs.heatherMinutes.toFixed(1)} call minute(s) are NOT counted.`
    ),
    requirement(
      'pin_initiating_visit',
      'Initiating visit by the billing practitioner before navigation begins',
      !visit || !visitInTime ? 'not_met' : 'needs_attestation',
      !visit
        ? 'No initiating visit recorded'
        : !visitInTime
          ? `Initiating visit dated ${visit.date} is after this service month`
          : `${INITIATING_VISIT_LABEL[visit.type]} on ${visit.date} is an eligible visit type — confirm the note identifies the serious condition and the need for navigation`
    ),
    requirement(
      'pin_serious_condition',
      'One serious, high-risk condition expected to last >= 3 months',
      inputs.seriousCondition ? 'met' : 'not_met',
      inputs.seriousCondition
        ? `${inputs.seriousCondition.label}${inputs.seriousCondition.icd10 ? ` (${inputs.seriousCondition.icd10})` : ''} on the discharge summary`
        : 'No qualifying condition recorded'
    ),
    requirement(
      'pin_consent',
      'Patient consent (verbal or written, including cost-sharing) documented',
      consentInTime ? 'met' : 'not_met',
      !consent
        ? 'No PIN consent recorded'
        : !consentInTime
          ? `Consent dated ${consent.date} is after this service month`
          : `${consent.mode === 'verbal' ? 'Verbal' : 'Written'} consent documented on ${consent.date}`
    ),
    requirement(
      'pin_personnel',
      'Navigator is certified or trained for PIN and works under general supervision of the billing practitioner',
      'needs_attestation',
      'Organizational requirement — confirm training records and supervision arrangement'
    ),
    requirement(
      'pin_no_conflict',
      'No conflicting service this month (another practitioner billing PIN for the same condition; home health plan of care)',
      'needs_attestation',
      'Confirm before submission — not visible in MedComm data'
    ),
  ];

  const readiness = readinessFrom(requirements);
  const units = readiness === 'not_ready' ? 0 : 1;
  return {
    cpt: 'G0023',
    program: 'pin',
    descriptor: PIN_DESCRIPTORS.G0023,
    readiness,
    units,
    requirements,
    estShadowDollars: units * PIN_SHADOW_RATE_ESTIMATES.G0023,
  };
}

function evaluateG0024(inputs: PinMonthInputs, base: PinCodeEvaluation): PinCodeEvaluation {
  const rawUnits = Math.max(0, Math.floor((inputs.staffMinutes - PIN_BASE_MINUTES) / PIN_ADDL_MINUTES));

  const requirements: RequirementResult[] = [
    requirement(
      'pin_addl_minutes',
      `Each additional ${PIN_ADDL_MINUTES} minutes beyond the first ${PIN_BASE_MINUTES}`,
      rawUnits > 0 ? 'met' : 'not_met',
      `${inputs.staffMinutes} navigator minute(s) -> ${rawUnits} additional unit(s) supported`
    ),
    requirement(
      'pin_addl_base_ready',
      'G0023 (first 60 minutes) qualifies this month',
      base.readiness === 'not_ready' ? 'not_met' : 'met',
      base.readiness === 'not_ready' ? 'G0023 is not ready this month' : 'G0023 qualifies'
    ),
  ];
  if (base.readiness === 'ready_pending_attestation' && rawUnits > 0) {
    requirements.push(
      requirement('pin_addl_attestations', 'Attestations listed under G0023 also apply', 'needs_attestation', 'See G0023 attestation items')
    );
  }

  const readiness: CptReadiness = rawUnits > 0 ? readinessFrom(requirements) : 'not_ready';
  const units = readiness === 'not_ready' ? 0 : rawUnits;
  return {
    cpt: 'G0024',
    program: 'pin',
    descriptor: PIN_DESCRIPTORS.G0024,
    readiness,
    units,
    requirements,
    estShadowDollars: units * PIN_SHADOW_RATE_ESTIMATES.G0024,
  };
}

/**
 * Evaluate one patient-month against the PIN catalog.
 * Pure function: everything it needs arrives in `inputs`.
 */
export function evaluatePinMonth(inputs: PinMonthInputs): PinMonthEvaluation {
  const base = evaluateG0023(inputs);
  const addl = evaluateG0024(inputs, base);
  const cpts = [base, addl];
  const claimable = cpts.filter((c) => c.units > 0);

  const warnings: string[] = [];
  if (claimable.length > 0) {
    warnings.push(
      'PIN may be billed alongside care-management codes only when the same time and effort is not counted twice. ' +
        'This summary counts navigator minutes here and nowhere else.'
    );
  }

  return {
    month: inputs.month,
    inputs,
    cpts,
    readyCptCodes: claimable.map((c) => c.cpt),
    estShadowDollarsTotal: claimable.reduce((sum, c) => sum + c.estShadowDollars, 0),
    minutesShortOfBase: Math.max(0, PIN_BASE_MINUTES - inputs.staffMinutes),
    warnings,
    catalogVersion: PIN_CATALOG_VERSION,
  };
}
