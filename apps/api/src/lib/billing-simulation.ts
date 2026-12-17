/**
 * Billing simulation engine — discharge → TCM window → monthly navigation.
 *
 * Takes a fictional archetype (`billing-simulation-archetypes.ts`), resolves
 * its timeline to calendar dates, and runs the REAL shadow-billing catalogs
 * over it:
 *   - TCM 99495/99496      packages/storage/src/lib/tcm-billing-requirements.ts
 *   - CCM/RPM              packages/storage/src/lib/ccm-requirements.ts (unchanged)
 *   - PIN G0023/G0024      packages/storage/src/lib/pin-requirements.ts
 * then allocates a non-overlapping claim pathway and builds the documents a
 * care team would paste into the chart.
 *
 * Pure and deterministic: no database, no LLM, no clock, no randomness. The
 * same archetype + discharge date renders byte-identical output, which is what
 * a billing document has to do (same reasoning as `tcm-documentation.ts` and
 * `ccm-billing.ts`).
 *
 * Minute pools — the one invariant to preserve when editing:
 *   Heather (AI) call minutes  → CCM/RPM only, exactly as production feeds them.
 *   Navigator (staff) minutes  → inside the TCM window they support TCM (which
 *                                is not billed by time); after it they feed PIN.
 *   No minute is ever counted in two places.
 */

import {
  buildMonthlyBillingNote,
  CCM_RPM_CATALOG_VERSION,
  evaluateBillingMonth,
  type BillingMonthEvaluation,
  type CptReadiness,
  type RequirementResult,
} from '../../../../packages/storage/src/lib/ccm-requirements';
import {
  evaluatePinMonth,
  PIN_CATALOG_VERSION,
  type PinMonthEvaluation,
} from '../../../../packages/storage/src/lib/pin-requirements';
import {
  addDaysToKey,
  evaluateTcmEpisode,
  parseDateKey,
  TCM_CATALOG_VERSION,
  type TcmContactAttempt,
  type TcmEpisodeEvaluation,
} from '../../../../packages/storage/src/lib/tcm-billing-requirements';
import {
  BILLING_ARCHETYPES,
  type ArchetypeEvent,
  type BillingArchetype,
} from './billing-simulation-archetypes';

export const BILLING_SIMULATION_VERSION = 'billing-simulation-v0.1';

export type SimulationPhase = 'transition' | 'navigation';
export type ClaimFamily = 'tcm' | 'ccm' | 'rpm' | 'pin';

export interface ResolvedEvent extends ArchetypeEvent {
  /** Local calendar date, `YYYY-MM-DD`. */
  date: string;
  phase: SimulationPhase;
}

export interface ClaimLine {
  code: string;
  family: ClaimFamily;
  descriptor: string;
  readiness: CptReadiness;
  units: number;
  /** What the catalog says this line is worth in isolation. */
  estShadowDollars: number;
  /** True when the line is part of the non-overlapping claim pathway. */
  inPathway: boolean;
  /** Dollars counted toward the pathway total (0 when excluded). */
  pathwayDollars: number;
  /** Why a supported line is left out of the pathway. Null otherwise. */
  exclusionReason: string | null;
  requirements: RequirementResult[];
}

export interface SimulationPeriod {
  id: string;
  kind: 'tcm_episode' | 'calendar_month';
  label: string;
  sublabel: string;
  start: string;
  end: string;
  heatherMinutes: number;
  heatherContacts: number;
  /** Navigator minutes documented in the period. */
  staffMinutes: number;
  /** Navigator minutes that feed PIN (post-TCM-window only). */
  staffMinutesForPin: number;
  weightReadingDays: number;
  claimLines: ClaimLine[];
  pathwayDollars: number;
  warnings: string[];
}

export interface GeneratedDocument {
  id: string;
  kind:
    | 'transition_intake'
    | 'tcm_contact_note'
    | 'medication_reconciliation'
    | 'tcm_summary'
    | 'pin_consent'
    | 'pin_month_note'
    | 'ccm_month_note';
  title: string;
  /** Date the document would be written, `YYYY-MM-DD`. */
  date: string;
  periodId: string;
  /** Codes this document supports. */
  supportsCodes: string[];
  /** Timeline event ids the document was assembled from. */
  sourceEventIds: string[];
  body: string;
}

export interface BillingSimulationResult {
  simulation: true;
  version: string;
  archetype: Pick<
    BillingArchetype,
    | 'id'
    | 'label'
    | 'patient'
    | 'admission'
    | 'principalCondition'
    | 'chronicConditions'
    | 'dischargeMedications'
    | 'patientReportedDiscrepancy'
    | 'baselineWeightLbs'
  >;
  dischargeDate: string;
  asOfDate: string;
  tcmWindow: {
    start: string;
    end: string;
    contactDeadline: string;
    visitDeadlineHighComplexity: string;
    visitDeadlineModerateComplexity: string;
    selectedCode: string | null;
  };
  timeline: ResolvedEvent[];
  periods: SimulationPeriod[];
  documents: GeneratedDocument[];
  summary: {
    pathwayDollars: number;
    pathwayCodes: Array<{ code: string; family: ClaimFamily; units: number; dollars: number }>;
    heatherMinutes: number;
    heatherCalls: number;
    staffMinutes: number;
    escalations: number;
    documentsGenerated: number;
    openAttestations: number;
    gaps: string[];
  };
  caveats: string[];
  catalogVersions: { simulation: string; tcm: string; ccmRpm: string; pin: string };
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const RPM_EXCLUSION_REASON =
  'Evaluated for reference only. Weights are voice-reported through Heather, which does not meet the RPM medical-device requirement today.';

// ---------------------------------------------------------------------------
// Date helpers (date-only keys; see tcm-billing-requirements.ts)
// ---------------------------------------------------------------------------

function monthOf(dateKey: string): string {
  return dateKey.slice(0, 7);
}

function addMonths(month: string, count: number): string {
  const [year, monthNumber] = month.split('-').map(Number);
  const zeroBased = year * 12 + (monthNumber - 1) + count;
  return `${Math.floor(zeroBased / 12)}-${String((zeroBased % 12) + 1).padStart(2, '0')}`;
}

function monthStartKey(month: string): string {
  return `${month}-01`;
}

function monthEndKey(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);
  return `${month}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, '0')}`;
}

function monthLabel(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);
  return `${MONTH_NAMES[monthNumber - 1]} ${year}`;
}

function longDate(dateKey: string): string {
  const date = parseDateKey(dateKey);
  return `${MONTH_NAMES[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

function sum(values: number[]): number {
  return Math.round(values.reduce((total, value) => total + value, 0) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Claim lines
// ---------------------------------------------------------------------------

interface CatalogLine {
  cpt: string;
  program: string;
  descriptor: string;
  readiness: CptReadiness;
  units: number;
  requirements: RequirementResult[];
  estShadowDollars: number;
}

function toClaimLine(line: CatalogLine): ClaimLine {
  const family = line.program as ClaimFamily;
  const supported = line.units > 0 && (line.readiness === 'ready' || line.readiness === 'ready_pending_attestation');
  const excluded = supported && family === 'rpm';
  const inPathway = supported && !excluded;
  return {
    code: line.cpt,
    family,
    descriptor: line.descriptor,
    readiness: line.readiness,
    units: line.units,
    estShadowDollars: line.estShadowDollars,
    inPathway,
    pathwayDollars: inPathway ? line.estShadowDollars : 0,
    exclusionReason: excluded ? RPM_EXCLUSION_REASON : null,
    requirements: line.requirements,
  };
}

// ---------------------------------------------------------------------------
// Documents (deterministic plain text, formatted to paste into a chart note)
// ---------------------------------------------------------------------------

function statusBox(status: RequirementResult['status']): string {
  if (status === 'met') return '[x]';
  if (status === 'needs_attestation') return '[?]';
  return '[ ]';
}

function documentHeader(archetype: BillingArchetype, title: string): string[] {
  return [
    `SIMULATION — fictional archetype ${archetype.patient.displayName}, MRN ${archetype.patient.mrn}. Not a real patient.`,
    'SHADOW DRAFT — not a claim. Clinician and biller review required.',
    '',
    title.toUpperCase(),
    '',
  ];
}

function requirementLines(requirements: RequirementResult[]): string[] {
  return requirements.flatMap((req) => [`  ${statusBox(req.status)} ${req.label}`, `      ${req.evidence}`]);
}

function buildTransitionIntake(
  archetype: BillingArchetype,
  tcm: TcmEpisodeEvaluation,
  timeline: ResolvedEvent[]
): string {
  const lines = documentHeader(archetype, 'Transition of care intake');
  const { patient, admission } = archetype;
  lines.push(`Patient: ${patient.displayName}   Age: ${patient.age}   Sex: ${patient.sex}`);
  lines.push(`MRN: ${patient.mrn}   Payer: ${patient.payer}   Language: ${patient.language}`);
  lines.push(`Living situation: ${patient.livingSituation}`);
  lines.push('');
  lines.push('ADMISSION');
  lines.push(`- Reason: ${admission.reason}`);
  lines.push(`- Length of stay: ${admission.lengthOfStayNights} nights`);
  lines.push(`- Discharged: ${longDate(tcm.periodStart)} — ${admission.disposition}`);
  lines.push('');
  lines.push('CONDITIONS (from the discharge summary)');
  lines.push(`- Principal: ${archetype.principalCondition.label} (${archetype.principalCondition.icd10})`);
  for (const condition of archetype.chronicConditions) {
    lines.push(`- ${condition.label} (${condition.icd10})`);
  }
  lines.push('');
  lines.push(`DISCHARGE MEDICATIONS (${archetype.dischargeMedications.length} lines read)`);
  for (const med of archetype.dischargeMedications) {
    lines.push(`- ${med.name} ${med.dose} [${med.status.toUpperCase()}]${med.note ? ` — ${med.note}` : ''}`);
  }
  lines.push('');
  lines.push('TCM CLOCK');
  lines.push(`- Interactive contact due by: ${longDate(tcm.contactDeadline)} (2 business days)`);
  lines.push(`- Face-to-face visit for 99496 by: ${longDate(tcm.visitDeadlineHighComplexity)} (7 days)`);
  lines.push(`- Face-to-face visit for 99495 by: ${longDate(tcm.visitDeadlineModerateComplexity)} (14 days)`);
  lines.push(`- 30-day service period ends: ${longDate(tcm.periodEnd)}`);
  lines.push('');
  lines.push('HEATHER CALLS SCHEDULED IN THE WINDOW');
  for (const event of timeline.filter((e) => e.phase === 'transition' && e.kind === 'heather_call')) {
    lines.push(`- ${longDate(event.date)} (day ${event.dayOffset})`);
  }
  return lines.join('\n');
}

function buildTcmContactNote(
  archetype: BillingArchetype,
  tcm: TcmEpisodeEvaluation,
  heatherCall: ResolvedEvent | undefined,
  staffContact: ResolvedEvent | undefined
): string {
  const lines = documentHeader(archetype, 'TCM interactive contact note');
  lines.push(`Patient: ${archetype.patient.displayName}   MRN: ${archetype.patient.mrn}`);
  lines.push(`Discharge date: ${longDate(tcm.periodStart)}   Contact deadline: ${longDate(tcm.contactDeadline)}`);
  lines.push('');
  if (heatherCall) {
    lines.push(`HEATHER (AI AGENT) CALL — ${longDate(heatherCall.date)}, ${heatherCall.heatherMinutes ?? 0} min`);
    lines.push(`- ${heatherCall.detail}`);
    if (heatherCall.escalation) {
      lines.push(`- Alert raised to the care team (${heatherCall.escalation.level}): ${heatherCall.escalation.reason}`);
    }
    lines.push('');
  }
  if (staffContact) {
    lines.push(`CLINICAL STAFF CONTACT — ${longDate(staffContact.date)}, ${staffContact.staffMinutes ?? 0} min documented`);
    lines.push(`- ${staffContact.detail}`);
    lines.push(`- Finding: ${archetype.patientReportedDiscrepancy.finding}.`);
    lines.push(`- Risk: ${archetype.patientReportedDiscrepancy.risk}.`);
    lines.push(`- Action: ${archetype.patientReportedDiscrepancy.resolution}.`);
    lines.push('');
  }
  const contactRequirement = tcm.cpts[0]?.requirements.find((r) => r.key === 'tcm_contact');
  if (contactRequirement) {
    lines.push('TCM CONTACT REQUIREMENT');
    lines.push(...requirementLines([contactRequirement]));
  }
  return lines.join('\n');
}

function buildMedicationReconciliation(archetype: BillingArchetype, medRec: ResolvedEvent, visitDate: string | null): string {
  const lines = documentHeader(archetype, 'Medication reconciliation worksheet');
  lines.push(`Patient: ${archetype.patient.displayName}   MRN: ${archetype.patient.mrn}`);
  lines.push(`Completed by the care team: ${longDate(medRec.date)}${visitDate ? `   Face-to-face visit: ${longDate(visitDate)}` : ''}`);
  lines.push('Source: discharge medication list vs. what the patient told Heather she is taking.');
  lines.push('');
  lines.push('DISCHARGE LIST');
  for (const med of archetype.dischargeMedications) {
    lines.push(`- ${med.name} ${med.dose} [${med.status.toUpperCase()}]${med.note ? ` — ${med.note}` : ''}`);
  }
  lines.push('');
  lines.push('DISCREPANCY FOUND');
  lines.push(`- ${archetype.patientReportedDiscrepancy.medication}: ${archetype.patientReportedDiscrepancy.finding}.`);
  lines.push(`- Risk: ${archetype.patientReportedDiscrepancy.risk}.`);
  lines.push(`- Resolution: ${archetype.patientReportedDiscrepancy.resolution}.`);
  lines.push('');
  lines.push('Heather\'s medication walk-through supplies the draft only. The reconciliation is complete when a clinician signs it.');
  return lines.join('\n');
}

function buildTcmSummary(
  archetype: BillingArchetype,
  tcm: TcmEpisodeEvaluation,
  windowEvents: ResolvedEvent[]
): string {
  const lines = documentHeader(archetype, 'TCM 30-day service summary');
  lines.push(`Patient: ${archetype.patient.displayName}   MRN: ${archetype.patient.mrn}`);
  lines.push(`Service period: ${longDate(tcm.periodStart)} – ${longDate(tcm.periodEnd)}`);
  lines.push('');
  for (const code of tcm.cpts) {
    const label =
      code.readiness === 'not_applicable'
        ? 'NOT SELECTED'
        : code.readiness === 'ready'
          ? 'READY'
          : code.readiness === 'ready_pending_attestation'
            ? 'READY — PENDING ATTESTATION'
            : 'NOT READY';
    const dollars = code.estShadowDollars > 0 ? ` — est. $${code.estShadowDollars.toFixed(2)} (shadow)` : '';
    lines.push(`CPT ${code.cpt} — ${label}${dollars}`);
    lines.push(`  ${code.descriptor}`);
    lines.push(...requirementLines(code.requirements));
    lines.push('');
  }
  lines.push('NON-FACE-TO-FACE SERVICES BY CLINICAL STAFF (TCM is not billed by time; listed as supporting documentation)');
  const staffEvents = windowEvents.filter((e) => (e.staffMinutes ?? 0) > 0);
  for (const event of staffEvents) {
    lines.push(`- ${longDate(event.date)}: ${event.staffActivity ?? event.title} — ${event.staffMinutes} min`);
  }
  lines.push(`  Total: ${sum(staffEvents.map((e) => e.staffMinutes ?? 0))} min. None of this time is reused for navigation (PIN) billing.`);
  lines.push('');
  lines.push('ALERTS RAISED BY HEATHER IN THE PERIOD');
  const alerts = windowEvents.filter((e) => e.escalation);
  if (alerts.length === 0) lines.push('- None');
  for (const event of alerts) {
    lines.push(`- ${longDate(event.date)} (${event.escalation?.level}): ${event.escalation?.reason}`);
  }
  if (tcm.warnings.length > 0) {
    lines.push('');
    lines.push('BILLER WARNINGS');
    for (const warning of tcm.warnings) lines.push(`! ${warning}`);
  }
  lines.push('');
  lines.push(`Catalog ${tcm.catalogVersion}.`);
  return lines.join('\n');
}

function buildPinConsent(
  archetype: BillingArchetype,
  consent: ResolvedEvent,
  visit: ResolvedEvent | undefined
): string {
  const lines = documentHeader(archetype, 'Principal illness navigation — consent and initiation record');
  lines.push(`Patient: ${archetype.patient.displayName}   MRN: ${archetype.patient.mrn}`);
  lines.push('');
  lines.push('SERIOUS HIGH-RISK CONDITION');
  lines.push(`- ${archetype.principalCondition.label} (${archetype.principalCondition.icd10}); expected to last more than 3 months.`);
  lines.push(`- Recent hospitalization: ${archetype.admission.reason}, ${archetype.admission.lengthOfStayNights} nights.`);
  lines.push('');
  lines.push('INITIATING VISIT');
  lines.push(
    visit
      ? `- ${longDate(visit.date)}: ${visit.title}. ${visit.detail}`
      : '- Not recorded. Navigation cannot be billed until the billing practitioner completes an initiating visit.'
  );
  lines.push('');
  lines.push('CONSENT');
  lines.push(`- ${longDate(consent.date)}: ${consent.detail}`);
  lines.push('- Mode: verbal, documented by the RN navigator.');
  lines.push('');
  lines.push('[?] Practitioner to confirm the initiating-visit note names the condition and the need for navigation.');
  return lines.join('\n');
}

function buildPinMonthNote(
  archetype: BillingArchetype,
  evaluation: PinMonthEvaluation,
  staffEvents: ResolvedEvent[]
): string {
  const lines = documentHeader(archetype, `Principal illness navigation — monthly note, ${monthLabel(evaluation.month)}`);
  lines.push(`Patient: ${archetype.patient.displayName}   MRN: ${archetype.patient.mrn}`);
  lines.push(`Service month: ${evaluation.month}`);
  lines.push('');
  lines.push('NAVIGATOR TIME LOG (auxiliary personnel; Heather call minutes are excluded)');
  if (staffEvents.length === 0) lines.push('- No navigator time documented this month');
  for (const event of staffEvents) {
    lines.push(`- ${longDate(event.date)}: ${event.staffActivity ?? event.title} — ${event.staffMinutes} min`);
    lines.push(`    ${event.detail}`);
  }
  lines.push(`  Total: ${evaluation.inputs.staffMinutes} min across ${evaluation.inputs.staffActivities} activities.`);
  lines.push('');
  for (const code of evaluation.cpts) {
    const label =
      code.readiness === 'ready'
        ? 'READY'
        : code.readiness === 'ready_pending_attestation'
          ? 'READY — PENDING ATTESTATION'
          : 'NOT READY';
    const units = code.units > 1 ? ` x${code.units}` : '';
    const dollars = code.estShadowDollars > 0 ? ` — est. $${code.estShadowDollars.toFixed(2)} (shadow)` : '';
    lines.push(`HCPCS ${code.cpt}${units} — ${label}${dollars}`);
    lines.push(`  ${code.descriptor}`);
    lines.push(...requirementLines(code.requirements));
    lines.push('');
  }
  if (evaluation.minutesShortOfBase > 0) {
    lines.push(`GAP: ${evaluation.minutesShortOfBase} more navigator minute(s) were needed to reach the 60-minute threshold.`);
    lines.push('');
  }
  for (const warning of evaluation.warnings) lines.push(`! ${warning}`);
  lines.push(`Catalog ${evaluation.catalogVersion}.`);
  return lines.join('\n');
}

function buildCcmMonthNote(
  archetype: BillingArchetype,
  evaluation: BillingMonthEvaluation,
  counts: { calls: number; weightLogs: number }
): string {
  const header = documentHeader(archetype, `CCM / RPM monthly summary, ${monthLabel(evaluation.month)}`);
  // The body is the PRODUCTION note builder, unchanged — the simulation shows
  // exactly what a real patient-month would render.
  const body = buildMonthlyBillingNote({
    patient: { name: archetype.patient.displayName, dateOfBirth: null, mrn: archetype.patient.mrn },
    evaluation,
    sources: { callRecords: counts.calls, transcripts: counts.calls, weightLogs: counts.weightLogs },
    generatedAt: parseDateKey(monthEndKey(evaluation.month)),
  });
  const pathwayNote = [
    'Pathway note: the RPM lines and the total below come from the production catalog and are shown for reference.',
    "The simulation's claim pathway counts the CCM lines only.",
    '',
  ];
  return [...header, ...pathwayNote, body].join('\n');
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export function listBillingArchetypes(): Array<{ id: string; label: string }> {
  return Object.values(BILLING_ARCHETYPES).map(({ id, label }) => ({ id, label }));
}

export function runBillingSimulation(
  archetypeId: string,
  options: { dischargeDate?: string } = {}
): BillingSimulationResult | null {
  const archetype = BILLING_ARCHETYPES[archetypeId];
  if (!archetype) return null;
  return simulateArchetype(archetype, options.dischargeDate ?? archetype.defaultDischargeDate);
}

export function simulateArchetype(archetype: BillingArchetype, dischargeDate: string): BillingSimulationResult {
  parseDateKey(dischargeDate); // validates the format

  const firstMonth = monthOf(dischargeDate);
  const months = Array.from({ length: archetype.monthsToSimulate }, (_, index) => addMonths(firstMonth, index));
  const asOfDate = monthEndKey(months[months.length - 1]);
  const tcmPeriodEnd = addDaysToKey(dischargeDate, 29);

  const timeline: ResolvedEvent[] = archetype.events
    .map((event) => {
      const date = addDaysToKey(dischargeDate, event.dayOffset);
      const phase: SimulationPhase = date <= tcmPeriodEnd ? 'transition' : 'navigation';
      return { ...event, date, phase };
    })
    .filter((event) => event.date <= asOfDate)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  const weightDates = archetype.weightDayOffsets
    .map((offset) => addDaysToKey(dischargeDate, offset))
    .filter((date) => date <= asOfDate);
  const firstReadingMonth = weightDates.length > 0 ? monthOf([...weightDates].sort()[0]) : null;

  // ---- TCM episode --------------------------------------------------------
  const visitEvent = timeline.find((e) => e.kind === 'face_to_face_visit');
  const medRecEvent = timeline.find((e) => e.kind === 'medication_reconciliation');
  const consentEvent = timeline.find((e) => e.kind === 'pin_consent');

  const contacts: TcmContactAttempt[] = timeline
    .filter((e) => e.kind === 'heather_call' || e.kind === 'heather_missed_call' || e.kind === 'navigator_call')
    .map((e) => ({
      date: e.date,
      actor: e.actor === 'heather' ? ('heather_ai' as const) : ('clinical_staff' as const),
      reached: e.reachedPatient === true,
    }));

  const tcm = evaluateTcmEpisode({
    dischargeDate,
    dischargeSetting: archetype.admission.setting,
    dischargedToCommunity: archetype.admission.dischargedToCommunity,
    contacts,
    faceToFaceVisit: visitEvent ? { date: visitEvent.date, source: 'care_team_confirmed' } : null,
    medicationReconciliation: medRecEvent ? { date: medRecEvent.date, completedBy: 'care_team' } : null,
  });

  const windowEvents = timeline.filter((e) => e.phase === 'transition');
  const tcmLines = tcm.cpts.map(toClaimLine);
  const tcmPeriod: SimulationPeriod = {
    id: 'tcm',
    kind: 'tcm_episode',
    label: 'Transition',
    sublabel: `TCM 30-day window · ${longDate(tcm.periodStart)} – ${longDate(tcm.periodEnd)}`,
    start: tcm.periodStart,
    end: tcm.periodEnd,
    heatherMinutes: sum(windowEvents.map((e) => e.heatherMinutes ?? 0)),
    heatherContacts: windowEvents.filter((e) => e.kind === 'heather_call' && e.reachedPatient).length,
    staffMinutes: sum(windowEvents.map((e) => e.staffMinutes ?? 0)),
    staffMinutesForPin: 0,
    weightReadingDays: weightDates.filter((d) => d <= tcmPeriodEnd).length,
    claimLines: tcmLines,
    pathwayDollars: sum(tcmLines.map((l) => l.pathwayDollars)),
    warnings: tcm.warnings,
  };

  // ---- Calendar months ----------------------------------------------------
  const periods: SimulationPeriod[] = [tcmPeriod];
  const documents: GeneratedDocument[] = [];
  const gaps: string[] = [];
  let navigationMonthIndex = 0;

  for (const month of months) {
    const start = monthStartKey(month);
    const end = monthEndKey(month);
    const inMonth = timeline.filter((e) => e.date >= start && e.date <= end);
    const heatherCalls = inMonth.filter((e) => e.kind === 'heather_call' && e.reachedPatient);
    const monthWeights = weightDates.filter((d) => d >= start && d <= end);
    const heatherMinutes = sum(heatherCalls.map((e) => e.heatherMinutes ?? 0));

    const ccm = evaluateBillingMonth({
      month,
      interactiveMinutes: heatherMinutes,
      interactiveContacts: heatherCalls.length,
      smsTouches: inMonth.filter((e) => e.smsTouch).length,
      weightReadingDays: new Set(monthWeights).size,
      firstReadingInMonth: firstReadingMonth === month,
      firstReadingMonth,
      carePlanActiveInMonth: end >= dischargeDate,
    });

    const claimLines = ccm.cpts.map(toClaimLine);
    // The production evaluator warns that CCM and RPM share one minute pool.
    // The pathway already resolves that by excluding RPM, so the warning is
    // moot here. If the production wording changes this filter simply stops
    // matching and the warning reappears — a harmless failure mode.
    const warnings = ccm.warnings.filter((w) => !w.startsWith('CCM (99490/99439) and RPM'));
    if (start <= tcmPeriodEnd && claimLines.some((l) => l.family === 'ccm' && l.inPathway)) {
      warnings.push(
        'This month overlaps the TCM window. CCM may be reported in the same month as TCM, but the same effort cannot support both.'
      );
    }

    // PIN applies once the TCM window has closed; only post-window navigator
    // minutes count, so TCM-period effort is never reused.
    const pinStaffEvents = inMonth.filter((e) => (e.staffMinutes ?? 0) > 0 && e.date > tcmPeriodEnd);
    const pinApplies = end > tcmPeriodEnd;
    let pin: PinMonthEvaluation | null = null;
    if (pinApplies) {
      navigationMonthIndex += 1;
      pin = evaluatePinMonth({
        month,
        staffMinutes: sum(pinStaffEvents.map((e) => e.staffMinutes ?? 0)),
        staffActivities: pinStaffEvents.length,
        heatherMinutes,
        initiatingVisit: visitEvent ? { date: visitEvent.date, type: 'tcm' } : null,
        seriousCondition: archetype.principalCondition,
        consent: consentEvent ? { date: consentEvent.date, mode: 'verbal' } : null,
      });
      claimLines.unshift(...pin.cpts.map(toClaimLine));
      warnings.push(...pin.warnings);
      if (pin.minutesShortOfBase > 0) {
        gaps.push(
          `${monthLabel(month)}: G0023 not ready — ${pin.minutesShortOfBase} more navigator minutes needed ` +
            `(${pin.inputs.staffMinutes} of 60 documented).`
        );
      }
    }

    periods.push({
      id: month,
      kind: 'calendar_month',
      label: monthLabel(month),
      sublabel: pinApplies ? `Navigation month ${navigationMonthIndex}` : 'Transition month · care management alongside TCM',
      start,
      end,
      heatherMinutes,
      heatherContacts: heatherCalls.length,
      staffMinutes: sum(inMonth.map((e) => e.staffMinutes ?? 0)),
      staffMinutesForPin: pin?.inputs.staffMinutes ?? 0,
      weightReadingDays: new Set(monthWeights).size,
      claimLines,
      pathwayDollars: sum(claimLines.map((l) => l.pathwayDollars)),
      warnings,
    });

    if (pin) {
      documents.push({
        id: `pin_month_note_${month}`,
        kind: 'pin_month_note',
        title: `Navigation monthly note — ${monthLabel(month)}`,
        date: end,
        periodId: month,
        supportsCodes: ['G0023', 'G0024'],
        sourceEventIds: pinStaffEvents.map((e) => e.id),
        body: buildPinMonthNote(archetype, pin, pinStaffEvents),
      });
    }
    documents.push({
      id: `ccm_month_note_${month}`,
      kind: 'ccm_month_note',
      title: `CCM / RPM monthly summary — ${monthLabel(month)}`,
      date: end,
      periodId: month,
      supportsCodes: ['99490', '99439'],
      sourceEventIds: heatherCalls.map((e) => e.id),
      body: buildCcmMonthNote(archetype, ccm, { calls: heatherCalls.length, weightLogs: monthWeights.length }),
    });
  }

  // ---- Episode documents --------------------------------------------------
  const firstHeatherCall = windowEvents.find((e) => e.kind === 'heather_call' && e.reachedPatient);
  const firstStaffContact = windowEvents.find(
    (e) => e.kind === 'navigator_call' && e.reachedPatient && e.date <= tcm.contactDeadline
  );

  documents.push({
    id: 'transition_intake',
    kind: 'transition_intake',
    title: 'Transition of care intake',
    date: dischargeDate,
    periodId: 'tcm',
    supportsCodes: ['99495', '99496'],
    sourceEventIds: timeline.filter((e) => e.kind === 'discharge' || e.kind === 'enrollment').map((e) => e.id),
    body: buildTransitionIntake(archetype, tcm, timeline),
  });
  if (firstHeatherCall || firstStaffContact) {
    documents.push({
      id: 'tcm_contact_note',
      kind: 'tcm_contact_note',
      title: 'TCM interactive contact note',
      date: (firstStaffContact ?? firstHeatherCall)!.date,
      periodId: 'tcm',
      supportsCodes: ['99495', '99496'],
      sourceEventIds: [firstHeatherCall?.id, firstStaffContact?.id].filter((id): id is string => Boolean(id)),
      body: buildTcmContactNote(archetype, tcm, firstHeatherCall, firstStaffContact),
    });
  }
  if (medRecEvent) {
    documents.push({
      id: 'medication_reconciliation',
      kind: 'medication_reconciliation',
      title: 'Medication reconciliation worksheet',
      date: medRecEvent.date,
      periodId: 'tcm',
      supportsCodes: ['99495', '99496'],
      sourceEventIds: [firstHeatherCall?.id, medRecEvent.id].filter((id): id is string => Boolean(id)),
      body: buildMedicationReconciliation(archetype, medRecEvent, visitEvent?.date ?? null),
    });
  }
  if (consentEvent) {
    documents.push({
      id: 'pin_consent',
      kind: 'pin_consent',
      title: 'Navigation consent and initiation record',
      date: consentEvent.date,
      periodId: 'tcm',
      supportsCodes: ['G0023', 'G0024'],
      sourceEventIds: [visitEvent?.id, consentEvent.id].filter((id): id is string => Boolean(id)),
      body: buildPinConsent(archetype, consentEvent, visitEvent),
    });
  }
  documents.push({
    id: 'tcm_summary',
    kind: 'tcm_summary',
    title: 'TCM 30-day service summary',
    date: tcm.periodEnd,
    periodId: 'tcm',
    supportsCodes: ['99495', '99496'],
    sourceEventIds: windowEvents.map((e) => e.id),
    body: buildTcmSummary(archetype, tcm, windowEvents),
  });

  documents.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  // ---- Summary ------------------------------------------------------------
  const pathwayLines = periods.flatMap((p) => p.claimLines.filter((l) => l.inPathway));
  const byCode = new Map<string, { code: string; family: ClaimFamily; units: number; dollars: number }>();
  for (const line of pathwayLines) {
    const entry = byCode.get(line.code) ?? { code: line.code, family: line.family, units: 0, dollars: 0 };
    entry.units += line.units;
    entry.dollars += line.pathwayDollars;
    byCode.set(line.code, entry);
  }

  const caveats = [
    'This is a simulation of a fictional patient. No real chart, call or claim is behind any figure on this page.',
    "Care-management (CCM) lines count Heather's call minutes, as the production shadow-billing catalog does. Whether minutes conducted by an AI agent qualify as clinical staff time is an open compliance question. Nothing here should be submitted until it is answered.",
    'Navigation (PIN) lines count documented navigator minutes only. Navigator minutes inside the 30-day TCM window support TCM and are never reused.',
    'Remote monitoring (RPM) codes are evaluated but left out of the pathway: voice-reported weights do not meet the RPM device requirement today.',
    'Dollar figures are round national estimates for shadow accounting, not a fee schedule.',
  ];

  return {
    simulation: true,
    version: BILLING_SIMULATION_VERSION,
    archetype: {
      id: archetype.id,
      label: archetype.label,
      patient: archetype.patient,
      admission: archetype.admission,
      principalCondition: archetype.principalCondition,
      chronicConditions: archetype.chronicConditions,
      dischargeMedications: archetype.dischargeMedications,
      patientReportedDiscrepancy: archetype.patientReportedDiscrepancy,
      baselineWeightLbs: archetype.baselineWeightLbs,
    },
    dischargeDate,
    asOfDate,
    tcmWindow: {
      start: tcm.periodStart,
      end: tcm.periodEnd,
      contactDeadline: tcm.contactDeadline,
      visitDeadlineHighComplexity: tcm.visitDeadlineHighComplexity,
      visitDeadlineModerateComplexity: tcm.visitDeadlineModerateComplexity,
      selectedCode: tcm.selectedCode,
    },
    timeline,
    periods,
    documents,
    summary: {
      pathwayDollars: sum(pathwayLines.map((l) => l.pathwayDollars)),
      pathwayCodes: [...byCode.values()],
      heatherMinutes: sum(timeline.map((e) => e.heatherMinutes ?? 0)),
      heatherCalls: timeline.filter((e) => e.kind === 'heather_call' && e.reachedPatient).length,
      staffMinutes: sum(timeline.map((e) => e.staffMinutes ?? 0)),
      escalations: timeline.filter((e) => e.escalation).length,
      documentsGenerated: documents.length,
      openAttestations: pathwayLines.reduce(
        (count, line) => count + line.requirements.filter((r) => r.status === 'needs_attestation').length,
        0
      ),
      gaps,
    },
    caveats,
    catalogVersions: {
      simulation: BILLING_SIMULATION_VERSION,
      tcm: TCM_CATALOG_VERSION,
      ccmRpm: CCM_RPM_CATALOG_VERSION,
      pin: PIN_CATALOG_VERSION,
    },
  };
}
