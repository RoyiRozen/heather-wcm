/**
 * CCM / RPM shadow-billing requirement catalog + monthly evaluator.
 *
 * Origin: Brock <> Royi call (Jul 1, 2026) — "CCM/RPM codes are widely unused
 * because documentation is too burdensome; if AI handles the documentation the
 * economics flip." This module encodes the CMS requirements for the chronic
 * care management (CCM) and remote physiologic monitoring (RPM) code families
 * as DATA, mirroring the TCM approach in `tcm.ts`, and evaluates a patient's
 * calendar month against them.
 *
 * Design rules (same philosophy as the TCM + weight-log paths):
 *   - Deterministic. No LLM anywhere in the compliance path. The monthly note
 *     is assembled from recorded facts only.
 *   - SHADOW mode. Output is a DRAFT accounting of what *would* be claimable,
 *     never a claim. Requirements we cannot verify from our own data are
 *     surfaced as explicit attestations for a human biller — never assumed met.
 *   - Never fabricate clinical values: evidence strings quote recorded data or
 *     say what is missing.
 *
 * v1 (post-pilot): reconcile thresholds against Brock's CCM billing-
 * requirements doc + RAG over CMS guidance for requirement provenance;
 * per-locality fee schedules; denial-pattern feedback.
 */

export type BillingCptCode = '99490' | '99439' | '99453' | '99454' | '99457' | '99458';

export type BillingProgram = 'ccm' | 'rpm';

export type RequirementStatus = 'met' | 'not_met' | 'needs_attestation';

export type CptReadiness = 'ready' | 'ready_pending_attestation' | 'not_ready' | 'not_applicable';

export interface RequirementResult {
  key: string;
  label: string;
  status: RequirementStatus;
  /** Recorded-data evidence, or what is missing. Never fabricated. */
  evidence: string;
}

export interface CptEvaluation {
  cpt: BillingCptCode;
  program: BillingProgram;
  descriptor: string;
  readiness: CptReadiness;
  /** How many units of this code the month supports (99439/99458 can be >1). */
  units: number;
  requirements: RequirementResult[];
  /** Estimated shadow value for the supported units (0 when not ready). */
  estShadowDollars: number;
}

export interface BillingMonthInputs {
  /** Calendar month being evaluated, `YYYY-MM`. */
  month: string;
  /** Sum of completed voice-call minutes in the month (from call_records.duration). */
  interactiveMinutes: number;
  /** Count of completed interactive voice contacts in the month. */
  interactiveContacts: number;
  /** Distinct SMS threads touched in the month (touches, NOT minutes — we do not estimate SMS time). */
  smsTouches: number;
  /** Distinct calendar days in the month with at least one recorded weight reading. */
  weightReadingDays: number;
  /** Whether the patient's FIRST-EVER weight reading falls inside this month (RPM setup proxy). */
  firstReadingInMonth: boolean;
  /** `YYYY-MM` of the first-ever weight reading, when one exists. */
  firstReadingMonth: string | null;
  /** A care-management protocol (care plan proxy) was active at any point in the month. */
  carePlanActiveInMonth: boolean;
}

export interface BillingMonthEvaluation {
  month: string;
  inputs: BillingMonthInputs;
  cpts: CptEvaluation[];
  readyCptCodes: BillingCptCode[];
  /** Sum of estShadowDollars across ready + ready_pending_attestation codes. */
  estShadowDollarsTotal: number;
  /** Hard warnings the biller must read (e.g. CCM/RPM minute double-counting). */
  warnings: string[];
  catalogVersion: string;
}

export const CCM_RPM_CATALOG_VERSION = 'ccm-rpm-shadow-v0.1';

/**
 * Shadow $ estimates only — approximate CMS national non-facility amounts,
 * intentionally round. NOT a fee schedule. Override per locality/org before
 * using for anything beyond shadow accounting.
 */
export const SHADOW_RATE_ESTIMATES: Record<BillingCptCode, number> = {
  '99490': 60,
  '99439': 45,
  '99453': 19,
  '99454': 43,
  '99457': 47,
  '99458': 38,
};

export const CPT_DESCRIPTORS: Record<BillingCptCode, string> = {
  '99490': 'CCM services, first 20 minutes of clinical staff time per calendar month',
  '99439': 'CCM services, each additional 20 minutes per calendar month',
  '99453': 'RPM initial set-up and patient education on equipment (once per episode)',
  '99454': 'RPM device supply with daily recordings/alerts, each 30 days',
  '99457': 'RPM treatment management, first 20 minutes interactive communication per month',
  '99458': 'RPM treatment management, each additional 20 minutes per month',
};

const CCM_MINUTES_FIRST_TIER = 20;
const CCM_MINUTES_ADDL_TIER = 20;
const CCM_ADDL_MAX_UNITS = 2; // CMS caps 99439 at 2 units/month
const RPM_MINUTES_FIRST_TIER = 20;
const RPM_MINUTES_ADDL_TIER = 20;
const RPM_READING_DAYS_REQUIRED = 16;

function minutesEvidence(minutes: number, contacts: number, smsTouches: number): string {
  const sms = smsTouches > 0 ? `; ${smsTouches} SMS thread(s) touched (not counted as minutes)` : '';
  return `${minutes.toFixed(1)} recorded interactive minutes across ${contacts} completed call(s)${sms}`;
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
  if (requirements.some((r) => r.status === 'needs_attestation')) {
    return 'ready_pending_attestation';
  }
  return 'ready';
}

function shadowDollars(cpt: BillingCptCode, readiness: CptReadiness, units: number): number {
  if (units <= 0) return 0;
  if (readiness !== 'ready' && readiness !== 'ready_pending_attestation') return 0;
  return SHADOW_RATE_ESTIMATES[cpt] * units;
}

function evaluate99490(inputs: BillingMonthInputs): CptEvaluation {
  const requirements: RequirementResult[] = [
    requirement(
      'ccm_minutes_20',
      `>= ${CCM_MINUTES_FIRST_TIER} minutes of care-management time in the calendar month`,
      inputs.interactiveMinutes >= CCM_MINUTES_FIRST_TIER ? 'met' : 'not_met',
      minutesEvidence(inputs.interactiveMinutes, inputs.interactiveContacts, inputs.smsTouches)
    ),
    requirement(
      'ccm_care_plan',
      'Comprehensive care plan established, implemented, revised, or monitored',
      inputs.carePlanActiveInMonth ? 'met' : 'not_met',
      inputs.carePlanActiveInMonth
        ? 'Active follow-up protocol (care-plan proxy) on file during the month'
        : 'No active follow-up protocol found during the month'
    ),
    requirement(
      'ccm_two_chronic',
      'Two or more chronic conditions expected to last >= 12 months (or until death)',
      'needs_attestation',
      'Confirm from the problem list — not auto-verified from MedComm data'
    ),
    requirement(
      'ccm_24_7_access',
      '24/7 access to care team + designated care team member',
      'needs_attestation',
      'Organizational requirement — confirm coverage arrangement'
    ),
    requirement(
      'ccm_consent',
      'Patient consent for CCM (and cost-sharing discussion) documented',
      'needs_attestation',
      'Confirm CCM consent is documented in the chart'
    ),
  ];

  const readiness = readinessFrom(requirements);
  const units = readiness === 'not_ready' ? 0 : 1;
  return {
    cpt: '99490',
    program: 'ccm',
    descriptor: CPT_DESCRIPTORS['99490'],
    readiness,
    units,
    requirements,
    estShadowDollars: shadowDollars('99490', readiness, units),
  };
}

function evaluate99439(inputs: BillingMonthInputs, base: CptEvaluation): CptEvaluation {
  const minutesBeyondFirstTier = inputs.interactiveMinutes - CCM_MINUTES_FIRST_TIER;
  const rawUnits = Math.floor(minutesBeyondFirstTier / CCM_MINUTES_ADDL_TIER);
  const units = Math.max(0, Math.min(CCM_ADDL_MAX_UNITS, rawUnits));

  const requirements: RequirementResult[] = [
    requirement(
      'ccm_addl_minutes',
      `Each additional ${CCM_MINUTES_ADDL_TIER} minutes beyond the first ${CCM_MINUTES_FIRST_TIER} (max ${CCM_ADDL_MAX_UNITS} units)`,
      units > 0 ? 'met' : 'not_met',
      `${inputs.interactiveMinutes.toFixed(1)} total minutes -> ${units} additional unit(s) supported`
    ),
    requirement(
      'ccm_addl_base_ready',
      '99490 (first 20 minutes) qualifies this month',
      base.readiness === 'not_ready' ? 'not_met' : 'met',
      base.readiness === 'not_ready' ? '99490 is not ready this month' : '99490 qualifies'
    ),
  ];

  // Inherit the base code's attestations — 99439 rides on 99490.
  if (base.readiness === 'ready_pending_attestation' && units > 0) {
    requirements.push(
      requirement(
        'ccm_addl_attestations',
        'Attestations listed under 99490 also apply',
        'needs_attestation',
        'See 99490 attestation items'
      )
    );
  }

  const readiness: CptReadiness = units > 0 ? readinessFrom(requirements) : 'not_ready';
  return {
    cpt: '99439',
    program: 'ccm',
    descriptor: CPT_DESCRIPTORS['99439'],
    readiness,
    units: readiness === 'not_ready' ? 0 : units,
    requirements,
    estShadowDollars: shadowDollars('99439', readiness, readiness === 'not_ready' ? 0 : units),
  };
}

function evaluate99453(inputs: BillingMonthInputs): CptEvaluation {
  if (!inputs.firstReadingInMonth) {
    const evidence = inputs.firstReadingMonth
      ? `First recorded reading was in ${inputs.firstReadingMonth} — set-up month has passed`
      : 'No weight readings recorded yet — set-up has not occurred';
    return {
      cpt: '99453',
      program: 'rpm',
      descriptor: CPT_DESCRIPTORS['99453'],
      readiness: 'not_applicable',
      units: 0,
      requirements: [
        requirement('rpm_setup_month', 'Initial set-up + patient education (billable once, in the set-up month)', 'not_met', evidence),
      ],
      estShadowDollars: 0,
    };
  }

  const requirements: RequirementResult[] = [
    requirement(
      'rpm_setup_month',
      'Initial set-up + patient education occurred this month',
      'met',
      `First-ever recorded weight reading falls in ${inputs.month}`
    ),
    requirement(
      'rpm_device_medical',
      'Monitoring uses a medical device as defined by the FDA (shadow proxy: voice-reported weights)',
      'needs_attestation',
      'MedComm weights are voice-reported through Heather — confirm device pathway before billing'
    ),
    requirement(
      'rpm_order',
      'RPM ordered by physician or qualified health care professional',
      'needs_attestation',
      'Confirm RPM order on file'
    ),
  ];

  const readiness = readinessFrom(requirements);
  return {
    cpt: '99453',
    program: 'rpm',
    descriptor: CPT_DESCRIPTORS['99453'],
    readiness,
    units: 1,
    requirements,
    estShadowDollars: shadowDollars('99453', readiness, 1),
  };
}

function evaluate99454(inputs: BillingMonthInputs): CptEvaluation {
  const requirements: RequirementResult[] = [
    requirement(
      'rpm_16_days',
      `Readings recorded on >= ${RPM_READING_DAYS_REQUIRED} distinct days in the 30-day period`,
      inputs.weightReadingDays >= RPM_READING_DAYS_REQUIRED ? 'met' : 'not_met',
      `${inputs.weightReadingDays} distinct day(s) with a recorded weight this month`
    ),
    requirement(
      'rpm_device_supply',
      'Device supplied with daily recording/alert capability (shadow proxy: voice-reported weights)',
      'needs_attestation',
      'MedComm weights are voice-reported through Heather — confirm device pathway before billing'
    ),
  ];

  const readiness = readinessFrom(requirements);
  const units = readiness === 'not_ready' ? 0 : 1;
  return {
    cpt: '99454',
    program: 'rpm',
    descriptor: CPT_DESCRIPTORS['99454'],
    readiness,
    units,
    requirements,
    estShadowDollars: shadowDollars('99454', readiness, units),
  };
}

function evaluate99457(inputs: BillingMonthInputs): CptEvaluation {
  const requirements: RequirementResult[] = [
    requirement(
      'rpm_minutes_20',
      `>= ${RPM_MINUTES_FIRST_TIER} minutes of interactive communication in the calendar month`,
      inputs.interactiveMinutes >= RPM_MINUTES_FIRST_TIER ? 'met' : 'not_met',
      minutesEvidence(inputs.interactiveMinutes, inputs.interactiveContacts, inputs.smsTouches)
    ),
    requirement(
      'rpm_live_contact',
      'At least one real-time interactive contact with the patient this month',
      inputs.interactiveContacts >= 1 ? 'met' : 'not_met',
      `${inputs.interactiveContacts} completed interactive call(s) this month`
    ),
    requirement(
      'rpm_order',
      'RPM ordered by physician or qualified health care professional',
      'needs_attestation',
      'Confirm RPM order on file'
    ),
  ];

  const readiness = readinessFrom(requirements);
  const units = readiness === 'not_ready' ? 0 : 1;
  return {
    cpt: '99457',
    program: 'rpm',
    descriptor: CPT_DESCRIPTORS['99457'],
    readiness,
    units,
    requirements,
    estShadowDollars: shadowDollars('99457', readiness, units),
  };
}

function evaluate99458(inputs: BillingMonthInputs, base: CptEvaluation): CptEvaluation {
  const minutesBeyondFirstTier = inputs.interactiveMinutes - RPM_MINUTES_FIRST_TIER;
  const units = Math.max(0, Math.floor(minutesBeyondFirstTier / RPM_MINUTES_ADDL_TIER));

  const requirements: RequirementResult[] = [
    requirement(
      'rpm_addl_minutes',
      `Each additional ${RPM_MINUTES_ADDL_TIER} minutes beyond the first ${RPM_MINUTES_FIRST_TIER}`,
      units > 0 ? 'met' : 'not_met',
      `${inputs.interactiveMinutes.toFixed(1)} total minutes -> ${units} additional unit(s) supported`
    ),
    requirement(
      'rpm_addl_base_ready',
      '99457 (first 20 minutes) qualifies this month',
      base.readiness === 'not_ready' ? 'not_met' : 'met',
      base.readiness === 'not_ready' ? '99457 is not ready this month' : '99457 qualifies'
    ),
  ];

  if (base.readiness === 'ready_pending_attestation' && units > 0) {
    requirements.push(
      requirement(
        'rpm_addl_attestations',
        'Attestations listed under 99457 also apply',
        'needs_attestation',
        'See 99457 attestation items'
      )
    );
  }

  const readiness: CptReadiness = units > 0 ? readinessFrom(requirements) : 'not_ready';
  return {
    cpt: '99458',
    program: 'rpm',
    descriptor: CPT_DESCRIPTORS['99458'],
    readiness,
    units: readiness === 'not_ready' ? 0 : units,
    requirements,
    estShadowDollars: shadowDollars('99458', readiness, readiness === 'not_ready' ? 0 : units),
  };
}

/**
 * Evaluate one patient-month against the CCM + RPM catalog.
 * Pure function: everything it needs arrives in `inputs`.
 */
export function evaluateBillingMonth(inputs: BillingMonthInputs): BillingMonthEvaluation {
  const ccmBase = evaluate99490(inputs);
  const ccmAddl = evaluate99439(inputs, ccmBase);
  const rpmSetup = evaluate99453(inputs);
  const rpmSupply = evaluate99454(inputs);
  const rpmBase = evaluate99457(inputs);
  const rpmAddl = evaluate99458(inputs, rpmBase);

  const cpts = [ccmBase, ccmAddl, rpmSetup, rpmSupply, rpmBase, rpmAddl];

  const warnings: string[] = [];
  const ccmCounts = ccmBase.readiness !== 'not_ready';
  const rpmCounts = rpmBase.readiness !== 'not_ready';
  if (ccmCounts && rpmCounts) {
    warnings.push(
      'CCM (99490/99439) and RPM (99457/99458) minutes must NOT double-count the same staff time. ' +
        'This shadow summary evaluates both families against the full recorded-minutes pool — ' +
        'allocate minutes to ONE family per month before any real submission.'
    );
  }
  if (inputs.smsTouches > 0) {
    warnings.push(
      `${inputs.smsTouches} SMS thread(s) occurred this month but contribute 0 minutes — ` +
        'SMS time is not estimated to avoid fabricating durations.'
    );
  }

  const claimable = cpts.filter(
    (c) => c.readiness === 'ready' || c.readiness === 'ready_pending_attestation'
  );

  return {
    month: inputs.month,
    inputs,
    cpts,
    readyCptCodes: claimable.map((c) => c.cpt),
    estShadowDollarsTotal: claimable.reduce((sum, c) => sum + c.estShadowDollars, 0),
    warnings,
    catalogVersion: CCM_RPM_CATALOG_VERSION,
  };
}

// ---------------------------------------------------------------------------
// Monthly billing note (Epic-pasteable, deterministic)
// ---------------------------------------------------------------------------

export interface BillingNotePatientInfo {
  name: string;
  /** Recorded values only; pass null and the note prints "Not recorded". */
  dateOfBirth: string | null;
  mrn: string | null;
}

export interface BillingNoteSourceCounts {
  callRecords: number;
  transcripts: number;
  weightLogs: number;
}

const READINESS_LABEL: Record<CptReadiness, string> = {
  ready: 'READY',
  ready_pending_attestation: 'READY — PENDING ATTESTATION',
  not_ready: 'NOT READY',
  not_applicable: 'N/A THIS MONTH',
};

function statusBox(status: RequirementStatus): string {
  if (status === 'met') return '[x]';
  if (status === 'needs_attestation') return '[?]';
  return '[ ]';
}

/**
 * Deterministic plain-text monthly summary, formatted to paste into an Epic
 * note. No LLM: a billing document must render identically for identical
 * inputs (same reasoning as `tcm-documentation.ts`).
 */
export function buildMonthlyBillingNote(params: {
  patient: BillingNotePatientInfo;
  evaluation: BillingMonthEvaluation;
  sources: BillingNoteSourceCounts;
  generatedAt: Date;
}): string {
  const { patient, evaluation, sources, generatedAt } = params;
  const lines: string[] = [];

  lines.push('SHADOW BILLING SUMMARY — DRAFT. Not a claim. Biller review required.');
  lines.push('Generated by MedComm care-management documentation (deterministic).');
  lines.push('');
  lines.push(`Patient: ${patient.name}`);
  lines.push(`DOB: ${patient.dateOfBirth ?? 'Not recorded'}   MRN: ${patient.mrn ?? 'Not recorded'}`);
  lines.push(`Service month: ${evaluation.month}`);
  lines.push('');
  lines.push('MONTH ACTIVITY (recorded data only)');
  lines.push(
    `- Interactive time: ${evaluation.inputs.interactiveMinutes.toFixed(1)} minutes across ` +
      `${evaluation.inputs.interactiveContacts} completed call(s)`
  );
  lines.push(`- SMS threads touched: ${evaluation.inputs.smsTouches} (0 minutes counted)`);
  lines.push(`- Days with a recorded weight: ${evaluation.inputs.weightReadingDays}`);
  lines.push(
    `- Care plan (follow-up protocol) active this month: ${evaluation.inputs.carePlanActiveInMonth ? 'Yes' : 'No'}`
  );
  lines.push('');

  for (const cpt of evaluation.cpts) {
    const units = cpt.units > 1 ? ` x${cpt.units}` : '';
    const dollars =
      cpt.estShadowDollars > 0 ? ` — est. $${cpt.estShadowDollars.toFixed(2)} (shadow)` : '';
    lines.push(`CPT ${cpt.cpt}${units} — ${READINESS_LABEL[cpt.readiness]}${dollars}`);
    lines.push(`  ${cpt.descriptor}`);
    for (const req of cpt.requirements) {
      lines.push(`  ${statusBox(req.status)} ${req.label}`);
      lines.push(`      ${req.evidence}`);
    }
    lines.push('');
  }

  lines.push(
    `ESTIMATED SHADOW TOTAL: $${evaluation.estShadowDollarsTotal.toFixed(2)} ` +
      `(codes: ${evaluation.readyCptCodes.length > 0 ? evaluation.readyCptCodes.join(', ') : 'none'})`
  );
  lines.push('');

  if (evaluation.warnings.length > 0) {
    lines.push('BILLER WARNINGS');
    for (const warning of evaluation.warnings) {
      lines.push(`! ${warning}`);
    }
    lines.push('');
  }

  const attestations = evaluation.cpts
    .flatMap((c) => c.requirements.filter((r) => r.status === 'needs_attestation').map((r) => ({ cpt: c.cpt, r })))
    .filter(({ cpt }) => evaluation.cpts.find((c) => c.cpt === cpt)?.readiness !== 'not_ready');
  if (attestations.length > 0) {
    lines.push('ATTESTATIONS REQUIRED BEFORE SUBMISSION');
    for (const { cpt, r } of attestations) {
      lines.push(`[?] (${cpt}) ${r.label}`);
    }
    lines.push('');
  }

  lines.push(
    `Sources: ${sources.callRecords} call record(s), ${sources.transcripts} transcript(s), ` +
      `${sources.weightLogs} weight log(s). Catalog ${evaluation.catalogVersion}. ` +
      `Generated ${generatedAt.toISOString()}.`
  );

  return lines.join('\n');
}
