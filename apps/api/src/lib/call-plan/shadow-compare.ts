/**
 * Papers-first call plan (WS-D): the shadow comparison core (PLAN 6.4.7), for the
 * week-of-Oct-26 go or no-go. Pure: the CLI (scripts/ed-pilot-call-plan/compare.ts)
 * loads the cases and the model outputs and prints what this returns.
 *
 * Per case: what condition the papers name (and whether the RA's pick agrees),
 * the provenance violations the validator found and dropped, the violations left
 * after validation (re-validating the validated plan: must be 0), the gaps it
 * filled, and the plan against today's keyed module for the pick. Counts and
 * fixed codes only: a report row never carries page text.
 */
import { getEdDiagnosisModule, type EdDiagnosisKey } from '../ed-diagnosis-modules';
import { validateCallPlan } from '../../../../../packages/triage/src/call-plan/validate';
import type { CallPlan, CallPlanCondition, CallPlanGap } from '../../../../../packages/triage/src/call-plan/types';
import type { CallPlanPapers, CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';
import {
  conditionFamilyOf,
  keyedKeyForFamily,
  namesAntibiotic,
  type CallPlanConditionFamily,
} from '../../../../../packages/triage/src/call-plan/words';
import type { WhereToGoConditionId } from '../../../../../packages/triage/src/where-to-go/types';
import type { EdKbConditionId } from '../ed-knowledge/types';
import { detectCallPlanCondition } from './detect-condition';
import { callPlanToEdModule } from './to-module';

export interface ShadowCase {
  id: string;
  title: string;
  enrolledAs: EdDiagnosisKey;
  papers: CallPlanPapers;
  patientPhone?: string;
}

export interface ShadowCaseResult {
  id: string;
  title: string;
  enrolledAs: EdDiagnosisKey;
  detected: {
    family: CallPlanConditionFamily;
    rowId: WhereToGoConditionId | null;
    source: CallPlanCondition['source'] | 'none';
  };
  /** The RA's pick names the same family the papers do (false = the switch-off warning shows). */
  pickMatchesPapers: boolean;
  violationsFound: number;
  /** Re-validating the validated plan. Must be 0. */
  violationsAfter: number;
  dropped: CallPlan['dropped'];
  droppedPaths: string[];
  gaps: CallPlanGap[];
  plan: {
    requiredMedicines: number;
    asNeededMedicines: number;
    keySigns: number;
    otherSigns: number;
    officeEntries: number;
    doctorEntries: number;
    topics: string[];
    referrals: string[];
    needsRaReview: boolean;
    mentionsAntibiotic: boolean;
  } | null;
  keyedModule: { emergent: number; urgent: number; teachBackItems: number; mentionsAntibiotic: boolean };
  planModule: { emergent: number; urgent: number; teachBackItems: number } | null;
  /** Today's keyed module talks about antibiotics while the papers start none (F5); the plan does not. */
  wrongContentAvoided: boolean;
}

function startedMedicines(papers: CallPlanPapers): string[] {
  const p = papers.parsed;
  return [...(p?.medicationsToStart?.length ? p.medicationsToStart : (p?.medications ?? []))].filter(
    (m): m is string => typeof m === 'string'
  );
}

function planMentionsAntibiotic(plan: CallPlan): boolean {
  const { homeMedicinesNote: _ignored, ...rest } = plan;
  return namesAntibiotic(JSON.stringify(rest));
}

function papersStartAntibiotic(papers: CallPlanPapers): boolean {
  return startedMedicines(papers).some(namesAntibiotic);
}

export function runShadowCase(input: {
  shadowCase: ShadowCase;
  /** The model's output (recorded, or from the one paid live run). */
  candidate: unknown;
  references: CallPlanReferenceIndex;
  enabledKb?: readonly EdKbConditionId[];
  model: string;
  builtAt: string;
}): ShadowCaseResult {
  const c = input.shadowCase;
  const detected = detectCallPlanCondition({
    pageTexts: [...c.papers.pageTexts, ...(c.papers.confirmedText ?? [])],
    diagnoses: c.papers.parsed?.diagnoses,
    medicinesStarted: startedMedicines(c.papers),
    enabledKb: input.enabledKb,
  });
  const meta = { inputsHash: `shadow:${c.id}`, builtAt: input.builtAt, model: input.model };
  const base = { papers: c.papers, references: input.references, detected, patientPhones: c.patientPhone ? [c.patientPhone] : [], meta };
  const first = validateCallPlan({ ...base, candidate: input.candidate });
  const again = first.plan ? validateCallPlan({ ...base, candidate: JSON.parse(JSON.stringify(first.plan)) }) : null;
  const family = conditionFamilyOf(detected?.whereToGoConditionId ?? null);
  const keyed = getEdDiagnosisModule(c.enrolledAs);
  const keyedText = JSON.stringify(keyed);
  const module = first.plan ? callPlanToEdModule(first.plan, { references: input.references }) : null;
  const plan = first.plan;
  const keyedMentionsAntibiotic = namesAntibiotic(keyedText);
  return {
    id: c.id,
    title: c.title,
    enrolledAs: c.enrolledAs,
    detected: { family, rowId: detected?.whereToGoConditionId ?? null, source: detected?.source ?? 'none' },
    pickMatchesPapers: keyedKeyForFamily(family) === c.enrolledAs,
    violationsFound: first.violations,
    violationsAfter: again ? again.violations : 0,
    dropped: plan?.dropped ?? { medicine: 0, dose: 0, appointment: 0, phone: 0, sign: 0, keyPoint: 0, condition: 0, visit: 0 },
    droppedPaths: first.droppedPaths,
    gaps: plan?.gaps ?? [],
    plan: plan
      ? {
          requiredMedicines: plan.medicines.filter((m) => m.kind === 'required').length,
          asNeededMedicines: plan.medicines.filter((m) => m.kind === 'as_needed').length,
          keySigns: plan.warningSigns.er.key.length,
          otherSigns: plan.warningSigns.er.other.length,
          officeEntries: plan.warningSigns.edFollowUpOffice.length,
          doctorEntries: plan.warningSigns.regularDoctor.length,
          topics: plan.teachBack.topics.map((t) => t.topic),
          referrals: plan.followUp.referrals.map((r) => r.kind),
          needsRaReview: plan.needsRaReview,
          mentionsAntibiotic: planMentionsAntibiotic(plan),
        }
      : null,
    keyedModule: {
      emergent: keyed.redFlags.emergent.length,
      urgent: keyed.redFlags.urgent.length,
      teachBackItems: keyed.teachBackItems.length,
      mentionsAntibiotic: keyedMentionsAntibiotic,
    },
    planModule: module
      ? { emergent: module.redFlags.emergent.length, urgent: module.redFlags.urgent.length, teachBackItems: module.teachBackItems.length }
      : null,
    wrongContentAvoided:
      keyedMentionsAntibiotic && !papersStartAntibiotic(c.papers) && Boolean(plan) && !planMentionsAntibiotic(plan!),
  };
}

function countDropped(d: CallPlan['dropped']): string {
  const parts = (Object.entries(d) as Array<[string, number]>).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
  return parts.length > 0 ? parts.join(', ') : 'none';
}

/** Plain-text report for the Oct 26 decision. Counts and codes only. */
export function renderShadowReport(
  results: readonly ShadowCaseResult[],
  info: { mode: 'recorded' | 'live'; table: string; model: string }
): string {
  const lines: string[] = [];
  lines.push('Papers-first call plan: shadow comparison (SYNTHETIC TEST RECORDS - NOT REAL PATIENTS)');
  lines.push(`Mode: ${info.mode} outputs. Model: ${info.model}. Where-to-go table: ${info.table}.`);
  lines.push('');
  lines.push('| Case | RA pick | Papers read as | Source | Pick agrees | Violations dropped | Left after validation | Gaps filled | Needs RA review |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const gaps = r.gaps.filter((g) => g.filledFrom !== 'none').map((g) => `${g.what} (${g.filledFrom})`).join('; ') || 'none';
    lines.push(
      `| ${r.id} | ${r.enrolledAs} | ${r.detected.rowId ?? 'generic'} | ${r.detected.source} | ${r.pickMatchesPapers ? 'yes' : 'NO'} | ${r.violationsFound} | ${r.violationsAfter} | ${gaps} | ${r.plan?.needsRaReview ? 'yes' : 'no'} |`
    );
  }
  lines.push('');
  lines.push('Plan against the keyed module for the RA pick:');
  lines.push('');
  lines.push('| Case | Medicines (required / as needed) | ER key / other | Office / doctor | Teach-back topics | Referrals | Keyed module 911 / urgent / items | Plan module 911 / urgent / items | Antibiotic talk avoided |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const p = r.plan;
    lines.push(
      `| ${r.id} | ${p ? `${p.requiredMedicines} / ${p.asNeededMedicines}` : '-'} | ${p ? `${p.keySigns} / ${p.otherSigns}` : '-'} | ${p ? `${p.officeEntries} / ${p.doctorEntries}` : '-'} | ${p ? p.topics.length : 0} | ${p?.referrals.join(', ') || 'none'} | ${r.keyedModule.emergent} / ${r.keyedModule.urgent} / ${r.keyedModule.teachBackItems} | ${r.planModule ? `${r.planModule.emergent} / ${r.planModule.urgent} / ${r.planModule.teachBackItems}` : 'none'} | ${r.wrongContentAvoided ? 'yes' : '-'} |`
    );
  }
  lines.push('');
  lines.push('Dropped by kind:');
  for (const r of results) lines.push(`- ${r.id}: ${countDropped(r.dropped)}`);
  const total = results.reduce((a, r) => a + r.violationsFound, 0);
  const left = results.reduce((a, r) => a + r.violationsAfter, 0);
  const mismatches = results.filter((r) => !r.pickMatchesPapers).length;
  lines.push('');
  lines.push(
    `Totals: ${results.length} cases, ${total} provenance violations found and dropped, ${left} left after validation (must be 0), ${mismatches} RA picks that disagree with the papers.`
  );
  return lines.join('\n');
}
