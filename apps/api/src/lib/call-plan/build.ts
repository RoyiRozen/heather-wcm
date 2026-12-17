/**
 * Papers-first call plan (WS-D, FEATURE_ED_CALL_PLAN): the builder (PLAN 6.4.3).
 *
 * One reasoning-model call through an injectable chat port (the real one,
 * `realCallPlanChat` in ports.ts, uses the same OpenAI client and model registry
 * as the enrollment scan; feature `ed_call_plan`, model from CALL_PLAN_MODEL),
 * JSON out, then ALWAYS the pure validator. Never throws: a model failure, a
 * timeout, unparseable output or nothing usable returns null, and the caller
 * keeps today's keyed module.
 *
 * Nothing here reads the database, the clock (the caller passes `now`) or the
 * environment, and nothing logs PHI: the optional `log` gets fixed event names,
 * counts, codes and the model name only.
 */
import { createHash } from 'node:crypto';
import { validateCallPlan } from '../../../../../packages/triage/src/call-plan/validate';
import {
  CALL_PLAN_VERSION,
  type CallPlan,
  type CallPlanCondition,
} from '../../../../../packages/triage/src/call-plan/types';
import type { CallPlanPapers, CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';
import type { EdKbConditionId } from '../ed-knowledge/types';
import { detectCallPlanCondition } from './detect-condition';
import { CALL_PLAN_PROMPT_VERSION, CALL_PLAN_SYSTEM_PROMPT, buildCallPlanUserMessage } from './prompt';

export const CALL_PLAN_TIMEOUT_MS_DEFAULT = 90_000;
export const CALL_PLAN_MAX_TOKENS = 8000;

export interface CallPlanChatRequest {
  feature: 'ed_call_plan';
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  maxTokens: number;
  jsonObject: true;
  timeoutMs: number;
}

/** The model port. Tests pass recorded outputs; never a real call in tests. */
export type CallPlanChatPort = (request: CallPlanChatRequest) => Promise<{ text: string; model: string }>;

export type CallPlanLogFields = Record<string, string | number | boolean>;

export interface BuildCallPlanInput {
  papers: CallPlanPapers;
  references: CallPlanReferenceIndex;
  /** The site's enabled knowledge-bank conditions (`resolveEdKnowledgeSite(org).enabled`). */
  enabledKb?: readonly EdKbConditionId[];
  /** The patient's own phone number(s): never a referral number. */
  patientPhones?: readonly string[];
  now: Date;
  timeoutMs?: number;
  /**
   * The condition to use instead of reading it from the papers (the RA's override,
   * `caseContext.callPlanCondition`). Omitted = the deterministic detector decides.
   */
  condition?: CallPlanCondition | null;
  /** The hash to store on the plan (the runner's caseContext hash). Omitted = computeCallPlanInputsHash. */
  inputsHash?: string;
}

export interface BuildCallPlanDeps {
  chat: CallPlanChatPort;
  /** Ids, counts and codes only. */
  log?: (event: string, fields: CallPlanLogFields) => void;
}

export interface BuildCallPlanResult {
  plan: CallPlan;
  /** Provenance violations the validator found and dropped (the shadow report's number). */
  violations: number;
  droppedPaths: string[];
  detected: CallPlanCondition | null;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])])
    );
  }
  return value;
}

/**
 * sha256 of everything the plan is built from: the page text, the RA-confirmed
 * text, the checked parse, the paper facts, the reference versions and the
 * prompt version. A different hash means the stored plan is stale (6.4.1).
 */
export function computeCallPlanInputsHash(input: Pick<BuildCallPlanInput, 'papers' | 'references' | 'enabledKb'>): string {
  const canonical = sortKeys({
    v: CALL_PLAN_VERSION,
    prompt: CALL_PLAN_PROMPT_VERSION,
    pages: input.papers.pageTexts,
    confirmed: input.papers.confirmedText ?? [],
    parsed: input.papers.parsed ?? null,
    paperFacts: input.papers.paperFacts ?? null,
    language: input.papers.language ?? 'en',
    enabledKb: [...(input.enabledKb ?? [])].sort(),
    references: input.references.versions,
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The model's JSON, tolerating a code fence or text around one object. null when there is none. */
export function parseCallPlanJson(text: string): unknown {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  for (const candidate of [trimmed, trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1)]) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // try the next shape
    }
  }
  return null;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('call_plan_timeout'), { code: 'call_plan_timeout' })), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function startedMedicines(papers: CallPlanPapers): string[] {
  const parsed = papers.parsed;
  const fromParse = parsed?.medicationsToStart?.length ? parsed.medicationsToStart : (parsed?.medications ?? []);
  const fromFacts = (papers.paperFacts?.medications ?? [])
    .filter((m) => m.action === 'start')
    .map((m) => [m.name, m.strength, m.instructions].filter(Boolean).join(' '));
  return [...fromParse, ...fromFacts].filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
}

/** Read the condition, ask the model once, validate. null on any failure. */
export async function buildCallPlan(input: BuildCallPlanInput, deps: BuildCallPlanDeps): Promise<BuildCallPlanResult | null> {
  const log = deps.log ?? (() => undefined);
  try {
    const detected =
      input.condition !== undefined
        ? input.condition
        : detectCallPlanCondition({
            pageTexts: [...input.papers.pageTexts, ...(input.papers.confirmedText ?? [])],
            diagnoses: input.papers.parsed?.diagnoses,
            medicinesStarted: startedMedicines(input.papers),
            enabledKb: input.enabledKb,
          });
    const inputsHash = input.inputsHash ?? computeCallPlanInputsHash(input);
    let reply: { text: string; model: string };
    try {
      reply = await withTimeout(
        deps.chat({
          feature: 'ed_call_plan',
          messages: [
            { role: 'system', content: CALL_PLAN_SYSTEM_PROMPT },
            { role: 'user', content: buildCallPlanUserMessage({ papers: input.papers, detected, references: input.references }) },
          ],
          maxTokens: CALL_PLAN_MAX_TOKENS,
          jsonObject: true,
          timeoutMs: input.timeoutMs ?? CALL_PLAN_TIMEOUT_MS_DEFAULT,
        }),
        input.timeoutMs ?? CALL_PLAN_TIMEOUT_MS_DEFAULT
      );
    } catch (error) {
      const code = (error as { code?: unknown })?.code === 'call_plan_timeout' ? 'timeout' : 'model_error';
      log('call_plan.failed', { reason: code });
      return null;
    }
    const candidate = parseCallPlanJson(reply.text);
    if (!candidate) {
      log('call_plan.failed', { reason: 'unparseable', model: reply.model });
      return null;
    }
    const validation = validateCallPlan({
      candidate,
      papers: input.papers,
      references: input.references,
      detected,
      patientPhones: input.patientPhones,
      meta: { inputsHash, builtAt: input.now.toISOString(), model: reply.model },
    });
    if (!validation.plan) {
      log('call_plan.failed', { reason: 'nothing_usable', model: reply.model });
      return null;
    }
    const plan = validation.plan;
    log('call_plan.built', {
      model: reply.model,
      violations: validation.violations,
      dropped: Object.values(plan.dropped).reduce((a, b) => a + b, 0),
      medicines: plan.medicines.length,
      keySigns: plan.warningSigns.er.key.length,
      generic: plan.condition.whereToGoConditionId === null,
      needsRaReview: plan.needsRaReview,
    });
    return { plan, violations: validation.violations, droppedPaths: validation.droppedPaths, detected };
  } catch {
    // The validator never throws by design; this is the last line so a call still connects.
    log('call_plan.failed', { reason: 'internal' });
    return null;
  }
}
