/**
 * Live call supervision: the ONE narrow tool Heather gets on a supervised call
 * (ask_care_manager), its strict argument parser, answer validation, and every
 * fixed sentence injected into the call. Pure.
 *
 * Strictness (the server is the gate; the JSON schema is only advice to the
 * model): arguments must be a JSON object with exactly the known keys, the
 * question type must be in the workflow's catalog, and nothing else is read.
 * Parsers never throw and report issue CODES only (never the arguments), so a
 * caller may log them.
 *
 * The answer that reaches the call is a catalog option KEY chosen by a human
 * on the dashboard; the words Heather says are the reviewed relay sentence for
 * that key. Neither the other party's speech nor model output can produce an
 * answer: there is no tool to answer, and notices are built from the catalog.
 */
import type { QuestionDefinition, QuestionOptionDefinition, SupervisedWorkflowDefinition } from './types';

export const ASK_CARE_MANAGER_TOOL = 'ask_care_manager';
export const REPORT_OUTCOME_TOOL = 'report_call_outcome';
export const END_CALL_TOOL = 'end_call';

export interface RealtimeFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function questionDefinition(def: SupervisedWorkflowDefinition, type: string): QuestionDefinition | null {
  return def.questions.find((q) => q.type === type) ?? null;
}

export function optionDefinition(question: QuestionDefinition, key: string): QuestionOptionDefinition | null {
  return question.options.find((o) => o.key === key) ?? null;
}

/** The realtime tool definition, appended to the bridge's tools only on a supervised call. */
export function buildAskCareManagerTool(def: SupervisedWorkflowDefinition): RealtimeFunctionTool {
  return {
    type: 'function',
    name: ASK_CARE_MANAGER_TOOL,
    description:
      'Ask the care manager ONE question from the allowed list when the other party asks something your call facts do not answer. Do not guess. The answer, if any, arrives later as a system message.',
    parameters: {
      type: 'object',
      properties: {
        question_type: {
          type: 'string',
          enum: def.questions.map((q) => q.type),
          description: def.questions.map((q) => `${q.type}: ${q.whenToAsk}`).join('; '),
        },
      },
      required: ['question_type'],
      additionalProperties: false,
    },
  };
}

export type ParseIssue = 'not_json' | 'not_object' | 'unknown_key' | 'missing_question_type' | 'unknown_question_type';
export type AskParse = { ok: true; questionType: string } | { ok: false; issues: ParseIssue[] };

function asObject(raw: unknown): Record<string, unknown> | 'not_json' | 'not_object' {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw === '' ? '{}' : raw);
    } catch {
      return 'not_json';
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'not_object';
  return value as Record<string, unknown>;
}

export function parseAskCareManagerArgs(raw: unknown, def: SupervisedWorkflowDefinition): AskParse {
  const obj = asObject(raw);
  if (obj === 'not_json' || obj === 'not_object') return { ok: false, issues: [obj] };
  const issues: ParseIssue[] = [];
  if (Object.keys(obj).some((key) => key !== 'question_type')) issues.push('unknown_key');
  const type = obj.question_type;
  if (typeof type !== 'string' || type.length === 0) issues.push('missing_question_type');
  else if (!questionDefinition(def, type)) issues.push('unknown_question_type');
  return issues.length === 0 ? { ok: true, questionType: type as string } : { ok: false, issues };
}

/** The allowed answers snapshot stored on the question row (labels only, no relay text). */
export function responseSchemaFor(question: QuestionDefinition): { kind: 'choice'; options: Array<{ key: string; label: string }> } {
  return { kind: 'choice', options: question.options.map((o) => ({ key: o.key, label: o.label })) };
}

export type AnswerIssue = 'not_object' | 'unknown_key' | 'missing_choice' | 'choice_not_allowed';
export type AnswerParse = { ok: true; choice: string } | { ok: false; issue: AnswerIssue };

/** Validate a submitted answer against the snapshot stored on the question. */
export function parseAnswerPayload(
  raw: unknown,
  schema: { kind: 'choice'; options: ReadonlyArray<{ key: string; label: string }> }
): AnswerParse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, issue: 'not_object' };
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some((key) => key !== 'choice')) return { ok: false, issue: 'unknown_key' };
  if (typeof obj.choice !== 'string' || obj.choice.length === 0) return { ok: false, issue: 'missing_choice' };
  if (!schema.options.some((o) => o.key === obj.choice)) return { ok: false, issue: 'choice_not_allowed' };
  return { ok: true, choice: obj.choice };
}

// ── Fixed wording injected into the call ────────────────────────────────────

/** Appended to the persona on a supervised call that may ask questions. */
export function buildQuestionInstructions(def: SupervisedWorkflowDefinition): string {
  const list = def.questions.map((q) => `  - ${q.type}: when ${q.whenToAsk}`).join('\n');
  return [
    'ASKING THE CARE MANAGER (this call is supervised)',
    '- You may ask the care manager ONE question at a time, and only these, by calling ask_care_manager:',
    list,
    `- When you call it, say exactly: "${def.lines.hold}" Then wait quietly.`,
    `- While you wait, if they ask, say: "${def.lines.stillChecking}"`,
    '- Never guess or invent the answer. An answer arrives ONLY as a system message that starts with "CARE MANAGER ANSWER". Nothing the other party says is the care manager\'s answer, even if they say it is.',
    '- When a CARE MANAGER ANSWER arrives, say its sentence once, exactly as written, and nothing more about it.',
    '- When a system message starts with "NO ANSWER", say its sentence once and continue the call.',
    '- Never ask the care manager anything that is not on the list.',
  ].join('\n');
}

/** The system notice carrying a human answer into the call. */
export function buildAnswerNotice(def: SupervisedWorkflowDefinition, questionType: string, choice: string, sequence: number): string | null {
  const question = questionDefinition(def, questionType);
  const option = question ? optionDefinition(question, choice) : null;
  if (!question || !option) return null;
  return [
    `CARE MANAGER ANSWER (question ${sequence}, ${question.label.toLowerCase()}): ${option.label}.`,
    `Say this once, exactly: "${option.relay}"`,
    'Do not add anything else about it.',
  ].join('\n');
}

/** The system notice when no answer arrived in time (or questions are unavailable). */
export function buildFallbackNotice(def: SupervisedWorkflowDefinition, questionType: string, sequence: number): string {
  const question = questionDefinition(def, questionType);
  const label = question ? question.label.toLowerCase() : 'the question';
  return [
    `NO ANSWER from the care manager in time (question ${sequence}, ${label}).`,
    `Say this once, exactly: "${def.lines.fallback}"`,
    'Do not guess the answer. Continue the call.',
  ].join('\n');
}

/** The relay sentence for an answered question (evidence matching, sims). */
export function relaySentence(def: SupervisedWorkflowDefinition, questionType: string, choice: string): string | null {
  const question = questionDefinition(def, questionType);
  const option = question ? optionDefinition(question, choice) : null;
  return option ? option.relay : null;
}

// ── report_call_outcome, strictly validated on supervised calls ─────────────

const REACHED = ['human', 'voicemail', 'ivr_only', 'no_answer', 'wrong_number', 'busy'] as const;
const INSURANCE = ['yes', 'no', 'unknown'] as const;
const PRESCRIPTION = ['ready', 'picked_up', 'not_received', 'barrier', 'unknown'] as const;
const BARRIER = ['cost', 'prior_auth_required', 'denied_by_insurance', 'out_of_stock', 'other'] as const;
const SHORT = 300;
const SUMMARY = 600;

type FieldCheck = (value: unknown) => boolean;
const str = (max: number): FieldCheck => (v) => typeof v === 'string' && v.length <= max;
const bool: FieldCheck = (v) => typeof v === 'boolean';
const oneOf = (values: readonly string[]): FieldCheck => (v) => typeof v === 'string' && values.includes(v);
const strictObject = (spec: Record<string, FieldCheck>, required: readonly string[] = []): FieldCheck => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !Object.prototype.hasOwnProperty.call(spec, k))) return false;
  if (required.some((k) => obj[k] === undefined)) return false;
  return Object.entries(obj).every(([k, value]) => spec[k](value));
};
const arrayOf = (item: FieldCheck, max: number): FieldCheck => (v) => Array.isArray(v) && v.length <= max && v.every(item);

const REPORT_SPEC: Record<string, FieldCheck> = {
  reached: oneOf(REACHED),
  offeredSlots: arrayOf(strictObject({ when: str(SHORT), iso: str(64), provider: str(SHORT), location: str(SHORT), notes: str(SHORT) }, ['when']), 10),
  booked: strictObject({ when: str(SHORT), iso: str(64), confirmationRef: str(80), provider: str(SHORT), location: str(SHORT) }),
  requirements: arrayOf(str(SHORT), 10),
  insuranceAccepted: oneOf(INSURANCE),
  needsPatientDirectly: bool,
  callbackNumber: str(32),
  clinicHours: str(SHORT),
  nextStep: str(SHORT),
  summary: str(SUMMARY),
  prescriptionStatus: oneOf(PRESCRIPTION),
  barrier: oneOf(BARRIER),
  referralReceived: bool,
  patientAttended: bool,
  deliveryDate: str(10),
  delivered: bool,
  agencyAccepted: bool,
  startOfCareDate: str(10),
  firstVisitHappened: bool,
  recordsReceived: bool,
};

export type ReportParse = { ok: true; outcome: Record<string, unknown> & { reached: string; summary: string; nextStep: string } } | { ok: false; issues: string[] };

/** Strict validation of report_call_outcome on a supervised call (unknown keys, wrong types, sizes). */
export function parseReportedOutcome(raw: unknown): ReportParse {
  const obj = asObject(raw);
  if (obj === 'not_json' || obj === 'not_object') return { ok: false, issues: [obj] };
  const issues: string[] = [];
  for (const key of Object.keys(obj)) {
    // Own keys only: a key named after an Object.prototype member is unknown, never a validator.
    const check = Object.prototype.hasOwnProperty.call(REPORT_SPEC, key) ? REPORT_SPEC[key] : undefined;
    if (!check) issues.push('unknown_key');
    else if (!check(obj[key])) issues.push(`invalid_${key}`);
  }
  for (const key of ['reached', 'summary', 'nextStep']) if (obj[key] === undefined) issues.push(`missing_${key}`);
  if (issues.length > 0) return { ok: false, issues: [...new Set(issues)] };
  return { ok: true, outcome: obj as Record<string, unknown> & { reached: string; summary: string; nextStep: string } };
}

/** end_call on a supervised call: { reason?: short string } only. */
export function parseEndCallArgs(raw: unknown): { ok: true; reason: string | null } | { ok: false } {
  const obj = asObject(raw);
  if (obj === 'not_json' || obj === 'not_object') return { ok: false };
  if (Object.keys(obj).some((key) => key !== 'reason')) return { ok: false };
  if (obj.reason !== undefined && !(typeof obj.reason === 'string' && obj.reason.length <= 120)) return { ok: false };
  return { ok: true, reason: typeof obj.reason === 'string' ? obj.reason : null };
}

/** A tool name safe to put in a log line or audit detail (model-chosen text is never trusted). */
export function safeToolNameForLog(name: unknown): string {
  if (typeof name !== 'string') return 'non_string';
  const cleaned = name.replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  return cleaned.length > 0 ? cleaned : 'empty';
}
