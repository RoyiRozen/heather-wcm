/**
 * The wound check decision (FEATURE_WOUND_CARE_PROTOCOL): the design-call tree
 * as a pure function.
 *
 * Heather records the patient's answers with `record_wound_check`; this
 * function returns the outcome; the runner (`apps/api/src/lib/wound-care/
 * check-runner.ts`) pages and schedules. The model never picks "48 to 72
 * hours" or "7 days" and never skips the fever question when the tree needs it.
 *
 * Order (from the 2026-09-27 design call): medicines, then new or worse
 * redness / swelling / pain against the discharge baseline, then fever only
 * when all three are no. Any yes: be seen by the named wound doctor within 48
 * to 72 hours. All no: keep taking the medicines, call again in 7 days.
 *
 * Pure: no DB, no clock (the caller passes `now`), no model. Every rule that
 * fires appends to `basis`, in order.
 */
import type { WoundTree } from './wound-first-contact-tree';

export type YesNoUnsure = 'yes' | 'no' | 'unsure';
export type WoundCallPurpose = 'ed_wound_first_call' | 'ed_wound_recheck_call' | 'ed_wound_day7_call';

export const WOUND_CALL_PURPOSES: readonly WoundCallPurpose[] = [
  'ed_wound_first_call',
  'ed_wound_recheck_call',
  'ed_wound_day7_call',
];

export function isWoundCallPurpose(value: unknown): value is WoundCallPurpose {
  return typeof value === 'string' && (WOUND_CALL_PURPOSES as readonly string[]).includes(value);
}

export interface WoundCheckAnswers {
  medsTaken: 'yes' | 'some' | 'no';
  /** Only when a NEW antibiotic is on the discharge list. */
  antibioticStarted?: boolean;
  newOrWorseRedness: YesNoUnsure;
  newOrWorseSwelling: YesNoUnsure;
  newOrWorsePain: YesNoUnsure;
  /** Required only when all three above are 'no'. */
  fever?: YesNoUnsure;
  temperatureF?: number | null;
  pusOrBadSmell?: YesNoUnsure;
  /** A pathway CALL 911 row key, when one was reported. */
  emergencySignKey?: string | null;
}

export interface WoundCheckContext {
  purpose: WoundCallPurpose;
  now: Date;
  /** From the running touchpoint's definitionSnapshot; null on a first call. */
  firstPositiveAt?: string | null;
  /** How many tree-scheduled calls this protocol already has. */
  treeScheduledCalls: number;
}

export type WoundCheckOutcome = 'see_physician_48_72h' | 'unresolved_after_48h' | 'continue_and_call_in_7_days';

export type WoundCheckDecision =
  | { outcome: 'incomplete'; missing: Array<'fever' | 'pus_or_bad_smell'>; basis: string[] }
  | { outcome: 'emergency_911'; basis: string[] }
  | {
      outcome: WoundCheckOutcome;
      /** e.g. ['new or worse redness', 'fever'] */
      findings: string[];
      pus: boolean;
      medsGap: 'none' | 'missed_doses' | 'antibiotic_not_started';
      escalation: { promptType: 'wound-red-flag' | 'wound-unresolved'; level: 'urgent' } | null;
      nextCall: { purpose: WoundCallPurpose; afterDays: number } | null;
      /** Cap reached: one care-team item instead of a call. */
      handoff: boolean;
      /** Hours since the first positive check, when this is an unresolved re-check. */
      hoursSinceFirstPositive: number | null;
      /** Every rule that fired, in order. */
      basis: string[];
    };

const HOUR_MS = 60 * 60 * 1000;

export function decideWoundCheck(
  tree: WoundTree,
  answers: WoundCheckAnswers,
  ctx: WoundCheckContext
): WoundCheckDecision {
  const { rules } = tree;
  const basis: string[] = [];
  const positive = (answer: YesNoUnsure | undefined): boolean =>
    answer === 'yes' || (answer === 'unsure' && rules.unsureCountsAsYes);

  // 1. The 911 floor sits above the tree.
  if (answers.emergencySignKey && answers.emergencySignKey.trim()) {
    basis.push(`emergency_sign:${answers.emergencySignKey.trim()}`);
    return { outcome: 'emergency_911', basis };
  }

  // 2. Question 2: new or worse redness, swelling, pain. Fever is not required.
  const findings: string[] = [];
  if (positive(answers.newOrWorseRedness)) findings.push('new or worse redness');
  if (positive(answers.newOrWorseSwelling)) findings.push('new or worse swelling');
  if (positive(answers.newOrWorsePain)) findings.push('new or worse pain');
  const q2Positive = findings.length > 0;
  if (q2Positive) {
    basis.push(`q2_positive:${findings.join(',')}`);
    if ([answers.newOrWorseRedness, answers.newOrWorseSwelling, answers.newOrWorsePain].includes('unsure')) {
      basis.push('unsure_counts_as_yes');
    }
  } else {
    basis.push('q2_negative');
    // 3. Question 3 is asked only when question 2 is all no.
    if (answers.fever === undefined && (answers.temperatureF === undefined || answers.temperatureF === null)) {
      basis.push('fever_missing');
      return { outcome: 'incomplete', missing: ['fever'], basis };
    }
    // 4. Question 3.
    const measuredFever =
      typeof answers.temperatureF === 'number' && answers.temperatureF >= rules.feverThresholdF;
    if (positive(answers.fever) || measuredFever) {
      findings.push('fever');
      basis.push(measuredFever ? `q3_positive:temperature>=${rules.feverThresholdF}` : 'q3_positive');
      if (answers.fever === 'unsure' && !measuredFever) basis.push('unsure_counts_as_yes');
    } else {
      basis.push('q3_negative');
    }
  }

  const isPositive = findings.length > 0;

  // 5. Pus is asked when a finding is positive. It never changes the outcome.
  if (isPositive && answers.pusOrBadSmell === undefined) {
    basis.push('pus_missing');
    return { outcome: 'incomplete', missing: ['pus_or_bad_smell'], basis };
  }
  const pus = isPositive && positive(answers.pusOrBadSmell);
  if (pus) basis.push('pus_reported');

  // 9. Medicines never change the outcome; they set medsGap.
  let medsGap: 'none' | 'missed_doses' | 'antibiotic_not_started' = 'none';
  if (answers.antibioticStarted === false) {
    medsGap = 'antibiotic_not_started';
  } else if (answers.medsTaken === 'some' || answers.medsTaken === 'no') {
    medsGap = 'missed_doses';
  }
  if (medsGap !== 'none') basis.push(`meds_gap:${medsGap}`);

  let outcome: WoundCheckOutcome;
  let escalation: { promptType: 'wound-red-flag' | 'wound-unresolved'; level: 'urgent' } | null = null;
  let nextCall: { purpose: WoundCallPurpose; afterDays: number } | null = null;
  let hoursSinceFirstPositive: number | null = null;

  if (isPositive) {
    const firstPositiveMs = ctx.firstPositiveAt ? new Date(ctx.firstPositiveAt).getTime() : NaN;
    const hours = Number.isFinite(firstPositiveMs) ? (ctx.now.getTime() - firstPositiveMs) / HOUR_MS : null;
    if (ctx.purpose === 'ed_wound_recheck_call' && hours !== null && hours >= rules.unresolvedAfterHours) {
      // 6. Still positive 48 hours or more after the first positive check.
      outcome = 'unresolved_after_48h';
      hoursSinceFirstPositive = Math.floor(hours);
      escalation = { promptType: 'wound-unresolved', level: 'urgent' };
      basis.push(`unresolved:${Math.floor(hours)}h>=${rules.unresolvedAfterHours}h`);
    } else {
      // 7. Positive: be seen by the named wound doctor within 48 to 72 hours.
      outcome = 'see_physician_48_72h';
      escalation = { promptType: 'wound-red-flag', level: 'urgent' };
      basis.push(`see_physician_within_${rules.positiveWindowHours[0]}_${rules.positiveWindowHours[1]}h`);
    }
    nextCall = { purpose: 'ed_wound_recheck_call', afterDays: rules.recheckAfterPositiveDays };
  } else {
    // 8. Negative: keep taking the medicines, call again in 7 days.
    outcome = 'continue_and_call_in_7_days';
    basis.push('all_clear');
    if (ctx.purpose === 'ed_wound_day7_call') {
      basis.push('day7_all_clear_closes');
    } else if (answers.antibioticStarted === false) {
      nextCall = { purpose: 'ed_wound_recheck_call', afterDays: rules.antibioticNotStartedNextCallDays };
      basis.push(`antibiotic_not_started_recheck_in_${rules.antibioticNotStartedNextCallDays}d`);
    } else {
      nextCall = { purpose: 'ed_wound_day7_call', afterDays: rules.negativeNextCallDays };
    }
  }

  // 10. The call cap: a person takes it from here.
  let handoff = false;
  if (nextCall && ctx.treeScheduledCalls >= rules.maxTreeScheduledCalls) {
    nextCall = null;
    handoff = true;
    basis.push(`call_cap_reached:${ctx.treeScheduledCalls}>=${rules.maxTreeScheduledCalls}`);
  }

  return { outcome, findings, pus, medsGap, escalation, nextCall, handoff, hoursSinceFirstPositive, basis };
}
