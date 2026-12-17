/**
 * Papers-first call plan (WS-D, 6.4.5): what the RA sees of a plan on the
 * enrollment review step. Pure. Only what Heather will say: the condition in
 * the papers' words, the medicines started or recommended today with their
 * kind, the key warning signs and the one action, and the follow-up lines. No
 * provenance internals, no reference ids.
 */
import type { CallPlan } from '../../../../../packages/triage/src/call-plan/types';
import { NAVIGATOR_LINE, clinicReferralLine, pcpFollowUpLineFor } from '../../../../../packages/triage/src/call-plan/lines';
import { conditionNamedOnPapers } from '../../../../../packages/triage/src/call-plan/words';

export interface CallPlanPreviewView {
  condition: { label: string; named: boolean; quote: string | null };
  medicines: Array<{ name: string; otherNames: string[]; kind: 'required' | 'as_needed'; howToTake: string | null }>;
  keySigns: string[];
  otherSignCount: number;
  action: string;
  followUpLines: string[];
  needsRaReview: boolean;
  /** Counts only. */
  droppedCount: number;
}


export function callPlanPreviewView(plan: CallPlan): CallPlanPreviewView {
  const followUpLines: string[] = [];
  for (const a of plan.followUp.appointments) {
    const details = [a.with, a.date, a.time, a.place, a.phone].filter(Boolean).join(', ');
    if (details) followUpLines.push(`Visit on the papers: ${details}.`);
  }
  if (plan.followUp.pcp.when) followUpLines.push(`Primary care: ${plan.followUp.pcp.when}.`);
  const pcpLine = pcpFollowUpLineFor(plan, 'en');
  if (pcpLine) followUpLines.push(pcpLine);
  if (plan.followUp.referrals.some((r) => r.kind === 'patient_navigator')) followUpLines.push(NAVIGATOR_LINE.en);
  for (const r of plan.followUp.referrals.filter((x) => x.kind === 'clinic')) {
    followUpLines.push(clinicReferralLine(r.specialty ?? 'the clinic', r.phone, 'en'));
  }
  const named = conditionNamedOnPapers(plan.condition);
  return {
    condition: { label: named ? plan.condition.label : 'Not named on the papers', named, quote: named ? (plan.condition.quote ?? null) : null },
    medicines: plan.medicines.map((m) => ({ name: m.name, otherNames: [...m.otherNames], kind: m.kind, howToTake: m.howToTake ?? null })),
    keySigns: plan.warningSigns.er.key.map((s) => s.text),
    otherSignCount: plan.warningSigns.er.other.length,
    action: plan.warningSigns.er.action.en,
    followUpLines,
    needsRaReview: plan.needsRaReview,
    droppedCount: Object.values(plan.dropped).reduce((a, b) => a + b, 0),
  };
}
