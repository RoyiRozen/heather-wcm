/**
 * The wound first-contact decision tree (FEATURE_WOUND_CARE_PROTOCOL): its
 * type and a pure validator.
 *
 * The tree is clinical content from the 2026-09-27 wound follow-up design call
 * and lives as data in `clinical/wound_first_contact_tree.v1.json`, with
 * `reviewedBy: null` until a clinician signs it. This module only describes and
 * checks the shape; reading the file and the review gate live in
 * `apps/api/src/lib/wound-care/tree.ts`, and the decision itself in
 * `wound-check-decision.ts`. No I/O, no clock.
 */

export type WoundTreeQuestionKey =
  | 'meds_taken'
  | 'new_or_worse_redness'
  | 'new_or_worse_swelling'
  | 'new_or_worse_pain'
  | 'fever'
  | 'pus_or_bad_smell';

export interface WoundTreeQuestion {
  key: WoundTreeQuestionKey;
  order: number;
  ask: string;
  askOnlyIf?: string;
  answers: string[];
}

export interface WoundTreeRules {
  unsureCountsAsYes: boolean;
  feverThresholdF: number;
  positiveWindowHours: [number, number];
  recheckAfterPositiveDays: number;
  unresolvedAfterHours: number;
  negativeNextCallDays: number;
  antibioticNotStartedNextCallDays: number;
  maxTreeScheduledCalls: number;
}

export interface WoundTree {
  key: 'wound_first_contact_tree';
  version: string;
  status: 'draft_for_clinical_review' | 'approved';
  source: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  questions: WoundTreeQuestion[];
  rules: WoundTreeRules;
  outcomes: {
    see_physician_48_72h: { say: string; careTeam: string };
    unresolved_after_48h: { say: string; careTeam: string };
    continue_and_call_in_7_days: { say: string; sayWhenLastCall: string };
  };
  lines: { visitLineInWindow: string; visitLineNone: string; pusLine: string };
  /** Stamped by the loader when an unsigned tree was allowed through. */
  draft?: true;
}

const REQUIRED_QUESTIONS: WoundTreeQuestionKey[] = [
  'meds_taken',
  'new_or_worse_redness',
  'new_or_worse_swelling',
  'new_or_worse_pain',
  'fever',
  'pus_or_bad_smell',
];

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isPositiveNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

export type WoundTreeValidation = { ok: true; tree: WoundTree } | { ok: false; errors: string[] };

/** Validate the whole file and return every problem found. Never throws. */
export function validateWoundTree(raw: unknown): WoundTreeValidation {
  const errors: string[] = [];
  if (!isDict(raw)) return { ok: false, errors: ['tree: file must be a JSON object'] };

  if (raw.key !== 'wound_first_contact_tree') errors.push('tree.key: must be "wound_first_contact_tree"');
  if (!isText(raw.version)) errors.push('tree.version: must be a non-empty string');
  if (raw.status !== 'draft_for_clinical_review' && raw.status !== 'approved') {
    errors.push('tree.status: must be "draft_for_clinical_review" or "approved"');
  }
  if (!('reviewedBy' in raw)) errors.push('tree.reviewedBy: key must be present (null means unsigned draft)');

  const questions = Array.isArray(raw.questions) ? raw.questions : null;
  if (!questions) {
    errors.push('tree.questions: must be an array');
  } else {
    const keys = new Set<string>();
    questions.forEach((q, i) => {
      if (!isDict(q) || !isText(q.key) || !isText(q.ask) || typeof q.order !== 'number') {
        errors.push(`tree.questions[${i}]: needs key, order and ask`);
        return;
      }
      keys.add(q.key);
    });
    for (const key of REQUIRED_QUESTIONS) {
      if (!keys.has(key)) errors.push(`tree.questions: missing "${key}"`);
    }
  }

  const rules = isDict(raw.rules) ? raw.rules : null;
  if (!rules) {
    errors.push('tree.rules: must be an object');
  } else {
    if (typeof rules.unsureCountsAsYes !== 'boolean') errors.push('tree.rules.unsureCountsAsYes: must be a boolean');
    for (const field of [
      'feverThresholdF',
      'recheckAfterPositiveDays',
      'unresolvedAfterHours',
      'negativeNextCallDays',
      'antibioticNotStartedNextCallDays',
      'maxTreeScheduledCalls',
    ]) {
      if (!isPositiveNumber(rules[field])) errors.push(`tree.rules.${field}: must be a positive number`);
    }
    const window = rules.positiveWindowHours;
    if (!Array.isArray(window) || window.length !== 2 || !window.every(isPositiveNumber) || window[0] > window[1]) {
      errors.push('tree.rules.positiveWindowHours: must be [low, high] hours');
    }
  }

  const outcomes = isDict(raw.outcomes) ? raw.outcomes : null;
  const need = (path: string, value: unknown) => {
    if (!isText(value)) errors.push(`tree.${path}: must be a non-empty string`);
  };
  if (!outcomes) {
    errors.push('tree.outcomes: must be an object');
  } else {
    const positive = isDict(outcomes.see_physician_48_72h) ? outcomes.see_physician_48_72h : {};
    const unresolved = isDict(outcomes.unresolved_after_48h) ? outcomes.unresolved_after_48h : {};
    const negative = isDict(outcomes.continue_and_call_in_7_days) ? outcomes.continue_and_call_in_7_days : {};
    need('outcomes.see_physician_48_72h.say', positive.say);
    need('outcomes.see_physician_48_72h.careTeam', positive.careTeam);
    need('outcomes.unresolved_after_48h.say', unresolved.say);
    need('outcomes.unresolved_after_48h.careTeam', unresolved.careTeam);
    need('outcomes.continue_and_call_in_7_days.say', negative.say);
    need('outcomes.continue_and_call_in_7_days.sayWhenLastCall', negative.sayWhenLastCall);
  }

  const lines = isDict(raw.lines) ? raw.lines : {};
  need('lines.visitLineInWindow', lines.visitLineInWindow);
  need('lines.visitLineNone', lines.visitLineNone);
  need('lines.pusLine', lines.pusLine);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, tree: raw as unknown as WoundTree };
}

/** The question text for a key, exactly as the tree words it. */
export function woundTreeQuestionText(tree: WoundTree, key: WoundTreeQuestionKey): string {
  return tree.questions.find((q) => q.key === key)?.ask ?? '';
}
