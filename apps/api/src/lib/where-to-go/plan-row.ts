/**
 * Where to go, fix round (D-P1): the papers-first call plan (WS-D,
 * FEATURE_ED_CALL_PLAN) as a where-to-go row, for a plan with no table row (a
 * generic plan, such as headache papers). The block then teaches the plan's own
 * warning signs and action, and the module's urgent rule and in-ED prefix swap
 * apply as for any other ED patient. A sign is 911 by the plan's own rule
 * (`is911` in call-plan/to-module.ts). Pure apart from the cached references.
 */
import type { CallPlan, CallPlanSign } from '../../../../../packages/triage/src/call-plan/types';
import type { CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';
import type { LocalizedText, WhereToGoPlanRow, WhereToGoPlanSign } from '../../../../../packages/triage/src/where-to-go/types';
import { loadCallPlanReferences } from '../call-plan/references-loader';
import { is911 } from '../call-plan/to-module';
import { loadWhereToGoConfig, textNamesUniversal911 } from '../../../../../packages/triage/src/where-to-go';

/** The table's own Spanish for a sign that came from the table; paper and bank text are English sources. */
function localizedSign(refs: CallPlanReferenceIndex, sign: CallPlanSign): LocalizedText {
  const p = sign.provenance;
  if (p.kind === 'where_to_go' && p.ref) {
    const entry = refs.tableEntries.get(p.ref);
    if (entry) return { en: sign.text, es: entry.text.es };
  }
  return { en: sign.text, es: sign.text };
}

/**
 * The plan's row, or null when the plan has a table row (the table row is used)
 * or no warning signs at all (the paper list or the generic action is used).
 */
export function whereToGoPlanRowFromCallPlan(
  plan: CallPlan,
  references: CallPlanReferenceIndex = loadCallPlanReferences()
): WhereToGoPlanRow | null {
  if (plan.condition.whereToGoConditionId) return null;
  const er = plan.warningSigns.er;
  if (er.key.length === 0 && er.other.length === 0) return null;
  const table = references.table ?? loadWhereToGoConfig();
  // F-01: a sign is 911 by the plan's own rule, or when any part of it names a
  // universal 911 sign (stroke, seizure, fainting, confusion...).
  const toSign = (prefix: string) => (sign: CallPlanSign, i: number): WhereToGoPlanSign => ({
    id: `${prefix}_${i + 1}`,
    text: localizedSign(references, sign),
    ...(is911(plan, sign, references) || textNamesUniversal911(table, sign.text) ? { call911: true } : {}),
  });
  return {
    origin: 'call_plan',
    label: { en: plan.condition.label, es: plan.condition.label },
    keySigns: er.key.map(toSign('plan_key')),
    otherSigns: er.other.map(toSign('plan_other')),
    action: er.action,
    actionIs911: er.actionIs911,
  };
}
