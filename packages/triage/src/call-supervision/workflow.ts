/**
 * Live call supervision: the enablement gate and the (deliberately tiny)
 * registry. Pure.
 *
 * validateWorkflowForEnablement refuses a definition unless every
 * documentation field is filled in; a non-synthetic workflow must also carry a
 * reviewed urgency policy (reviewer and date). Every fixed line Heather may say
 * must pass the disclosure guard of the persona that voices the call
 * (clinic-call-prompts.ts) and carry no em or en dash.
 *
 * The registry holds exactly one workflow, the synthetic demo. A coordinator
 * request resolves to NO workflow: real third-party calls are not supervised
 * until a reviewed definition is supplied (docs/call-supervision/ENABLEMENT.md).
 */
import {
  CLINIC_CALL_FORBIDDEN_PATTERNS,
  THIRD_PARTY_CALL_FORBIDDEN_PATTERNS,
  isThirdPartyCallKind,
} from '../clinic-call-prompts';
import { QUESTION_WAIT_MAX_SECONDS, QUESTION_WAIT_MIN_SECONDS } from './settings';
import { SYNTHETIC_RECORDS_REQUEST_WORKFLOW } from './synthetic-workflow';
import type { SupervisedWorkflowDefinition, WorkItemType } from './types';

export type WorkflowValidation = { ok: true } | { ok: false; problems: string[] };

const DASHES = /[–—]/;
const KEY = /^[a-z][a-z0-9_]{1,46}$/;

export function forbiddenPatternsFor(callKind: string): readonly RegExp[] {
  return isThirdPartyCallKind(callKind) ? THIRD_PARTY_CALL_FORBIDDEN_PATTERNS : CLINIC_CALL_FORBIDDEN_PATTERNS;
}

/** Every sentence Heather may be told to say on a supervised call of this workflow. */
export function spokenLines(def: SupervisedWorkflowDefinition): string[] {
  return [
    def.lines.hold,
    def.lines.stillChecking,
    def.lines.fallback,
    ...def.questions.flatMap((q) => q.options.map((o) => o.relay)),
  ];
}

function filled(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0 && value.every((item) => typeof item === 'string' && item.trim().length > 0);
  return false;
}

export function validateWorkflowForEnablement(def: SupervisedWorkflowDefinition): WorkflowValidation {
  const problems: string[] = [];
  const doc = def.documentation;
  const required: Array<[string, unknown]> = [
    ['trigger', doc?.trigger],
    ['requiredData', doc?.requiredData],
    ['permittedActions', doc?.permittedActions],
    ['permittedDisclosures', doc?.permittedDisclosures],
    ['responsibleOwner', doc?.responsibleOwner],
    ['coverage', doc?.coverage],
    ['completionEvidence', doc?.completionEvidence],
    ['acknowledgement', doc?.acknowledgement],
    ['failureHandling', doc?.failureHandling],
  ];
  for (const [field, value] of required) if (!filled(value)) problems.push(`documentation.${field} is missing`);
  if (doc?.urgencyPolicy?.level !== 'routine') problems.push('documentation.urgencyPolicy.level must be routine (other levels need a reviewed paging policy)');
  if (!def.synthetic) {
    if (!filled(doc?.urgencyPolicy?.reviewedBy ?? '') || !filled(doc?.urgencyPolicy?.reviewedAt ?? '')) {
      problems.push('documentation.urgencyPolicy must be reviewed (reviewedBy and reviewedAt) before a real workflow is enabled');
    }
  } else if (!/synthetic/i.test(def.label)) {
    problems.push('a synthetic workflow must say so in its label');
  }
  if (!KEY.test(def.key)) problems.push('key must be a lowercase identifier');
  if (!filled(def.version)) problems.push('version is missing');
  if (
    !Number.isFinite(def.wait.defaultWaitSeconds) ||
    def.wait.defaultWaitSeconds < QUESTION_WAIT_MIN_SECONDS ||
    def.wait.defaultWaitSeconds > QUESTION_WAIT_MAX_SECONDS
  ) {
    problems.push(`wait.defaultWaitSeconds must be within ${QUESTION_WAIT_MIN_SECONDS} to ${QUESTION_WAIT_MAX_SECONDS}`);
  }
  if (!Number.isInteger(def.wait.maxQuestionsPerCall) || def.wait.maxQuestionsPerCall < 1 || def.wait.maxQuestionsPerCall > 5) {
    problems.push('wait.maxQuestionsPerCall must be 1 to 5');
  }
  if (def.questions.length === 0) problems.push('at least one question is required');
  const types = new Set<string>();
  for (const question of def.questions) {
    if (!KEY.test(question.type)) problems.push(`question type ${question.type} must be a lowercase identifier`);
    if (types.has(question.type)) problems.push(`question type ${question.type} is duplicated`);
    types.add(question.type);
    if (!filled(question.label) || !filled(question.promptForCareManager) || !filled(question.whenToAsk)) {
      problems.push(`question ${question.type} needs a label, a care-manager prompt and when-to-ask wording`);
    }
    if (question.options.length < 2) problems.push(`question ${question.type} needs at least two options`);
    const keys = new Set<string>();
    for (const option of question.options) {
      if (!KEY.test(option.key)) problems.push(`option ${option.key} must be a lowercase identifier`);
      if (keys.has(option.key)) problems.push(`option ${option.key} is duplicated in ${question.type}`);
      keys.add(option.key);
      if (!filled(option.label) || !filled(option.relay)) problems.push(`option ${option.key} needs a label and a relay sentence`);
    }
  }
  const patterns = forbiddenPatternsFor(def.callKind);
  const staffText = [def.label, ...def.questions.flatMap((q) => [q.promptForCareManager])];
  // Everything that reaches the live call's model: spoken lines, and the catalog
  // words the instructions, the tool schema and the notices are built from.
  const modelText = [
    ...spokenLines(def),
    ...def.questions.flatMap((q) => [q.type.replace(/_/g, ' '), q.whenToAsk, q.label, ...q.options.map((o) => o.label)]),
  ];
  for (const line of modelText) {
    if (patterns.some((pattern) => pattern.test(line))) problems.push(`text reaching the call fails the ${def.callKind} disclosure guard: ${line}`);
  }
  for (const line of [...modelText, ...staffText]) {
    if (DASHES.test(line)) problems.push(`line has an em or en dash: ${line}`);
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/** Every workflow the code knows. Only the synthetic demo; adding one needs review. */
export const SUPERVISED_WORKFLOWS: readonly SupervisedWorkflowDefinition[] = [SYNTHETIC_RECORDS_REQUEST_WORKFLOW];

/** A workflow by key, only when it passes the enablement gate. */
export function supervisedWorkflowByKey(key: string): SupervisedWorkflowDefinition | null {
  const def = SUPERVISED_WORKFLOWS.find((candidate) => candidate.key === key) ?? null;
  if (!def) return null;
  return validateWorkflowForEnablement(def).ok ? def : null;
}

/**
 * The workflow a work item runs under, or null (not supervised). A
 * coordinator request is null on purpose: no reviewed real workflow exists.
 */
export function workflowForWorkItem(type: WorkItemType | string): SupervisedWorkflowDefinition | null {
  if (type === 'synthetic') return supervisedWorkflowByKey(SYNTHETIC_RECORDS_REQUEST_WORKFLOW.key);
  return null;
}
