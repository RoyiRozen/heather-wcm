/**
 * The symptom check decision: a pure function of (family, lane, setting,
 * channel, identity, words features, answers, questions asked) that returns
 * RED, YELLOW, GREEN, the next question, or "verify identity first".
 *
 * Rows (clinical/symptom_checks.v1.json) are evaluated top-down in
 * three-valued logic; the first row that holds decides. While answers are
 * missing, several rows may still be the first match. The check decides as
 * soon as every row that could still be the first match has the same outcome
 * (recording each, for example "C8|C9"), checked exactly over the remaining
 * unknowns when there are few enough of them. Otherwise it asks the first
 * question in the order whose answer could change the outcome; questions no
 * answer to which could change it are skipped. If no row can match, chest is
 * RED and the other families are YELLOW (the data's defaultOutcome).
 *
 * Before identity is verified only the danger screen runs (floor and screen
 * rows); then "verify identity first". With identity refused the family's
 * identityRefusedContext applies (chest: today's chest rules, C14). GREEN is
 * never given unless identity is verified.
 *
 * Pure: no DB, no clock, no network.
 */
import { condVars, evalCond, F, T, type CondEnv, type Tri } from './conditions';
import { affirmedIn } from './text';
import type {
  AnswerValue,
  Answers,
  Bilingual,
  CompiledFamily,
  CompiledQuestion,
  CompiledRow,
  DecideContext,
  Decision,
  SymptomChannel,
  SymptomCheckConfig,
  SymptomFamily,
  Tier,
} from './types';
import { TIER_RANK } from './types';

export interface DecideInput {
  config: SymptomCheckConfig;
  family: SymptomFamily;
  context: DecideContext;
  /** Caller features (floorSign, nonChestRed, lowRiskCohort, ...) plus word features. */
  features: Readonly<Record<string, boolean>>;
  answers: Answers;
  /** Question ids this check has asked (any channel). */
  asked: ReadonlySet<string>;
  /** Questions asked so far, re-asks not counted. */
  questionsAsked: number;
  /** The matched floor sign's own why line (rows whose why is '@floor'). */
  floorWhy?: Bilingual | null;
  /** Row id → outcome, replacing the data value (tests and the budget walk). */
  outcomeOverrides?: Readonly<Record<string, Tier>>;
}

/** Above this many combinations of unknown answers the exact check is skipped (it then asks). */
export const ENUMERATION_CAP = 2000;

type Env = CondEnv;

interface Candidate {
  row: CompiledRow | null;
  tri: Tri;
  tier: Tier;
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

/** The family's context after the identity-refused override. */
export function effectiveInputs(
  family: CompiledFamily,
  context: DecideContext,
  features: Readonly<Record<string, boolean>>
): { context: DecideContext; features: Record<string, boolean> } {
  if (context.identity !== 'refused' || !family.identityRefusedContext) return { context, features: { ...features } };
  const o = family.identityRefusedContext;
  return {
    context: { ...context, lane: o.lane ?? context.lane, setting: o.setting ?? context.setting },
    features: { ...features, ...(o.features ?? {}) },
  };
}

/**
 * Answers the decision may use: known variables with valid values; a value in
 * countsOnlyIfAsked counts only when the check asked a question that fills it.
 */
export function usableAnswers(
  family: CompiledFamily,
  answers: Answers,
  asked: ReadonlySet<string>
): Record<string, AnswerValue> {
  const out: Record<string, AnswerValue> = {};
  for (const [id, value] of Object.entries(answers)) {
    const v = family.vars[id];
    if (!v || value === undefined || value === null) continue;
    if (v.kind === 'minutes') {
      if (value === 'unsure') out[id] = 'unsure';
      else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[id] = value;
      continue;
    }
    const s = String(value);
    if (!v.values.includes(s)) continue;
    if (v.countsOnlyIfAsked.includes(s) && !(family.askedVia[id] ?? []).some((q) => asked.has(q))) continue;
    out[id] = s;
  }
  return out;
}

/** Answers the patient's own words already give ("right now" → now yes; "pressure" → pressureType yes). */
export function prefillFromWords(family: CompiledFamily, words: string): Record<string, AnswerValue> {
  const out: Record<string, AnswerValue> = {};
  for (const [varId, byValue] of Object.entries(family.prefill)) {
    for (const [value, patterns] of Object.entries(byValue)) {
      if (affirmedIn(words, patterns)) {
        out[varId] = value;
        break;
      }
    }
  }
  return out;
}

/** Word-sourced features ("feels like an emergency", "the pain I went in for is gone"). */
export function wordFeatures(family: CompiledFamily, words: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [name, f] of Object.entries(family.features)) {
    if (f.source !== 'words') continue;
    const any = f.patterns.length ? affirmedIn(words, f.patterns) : true;
    const all = f.allOf.every((list) => affirmedIn(words, list));
    out[name] = (f.patterns.length > 0 || f.allOf.length > 0) && any && all;
  }
  return out;
}

/** The danger screen answered "no" (every screen variable no). */
export function screenCleared(family: CompiledFamily, answers: Readonly<Record<string, AnswerValue>>): boolean {
  return family.screenVars.every((v) => answers[v] === 'no');
}

// ─── Rows ────────────────────────────────────────────────────────────────────

function envOf(config: SymptomCheckConfig, context: DecideContext, features: Record<string, boolean>, answers: Record<string, AnswerValue>): Env {
  return {
    answers,
    features,
    context: { lane: context.lane, setting: context.setting, channel: context.channel, identity: context.identity },
    thresholds: config.thresholds,
  };
}

function activeRows(family: CompiledFamily, env: Env, screenOnly: boolean): CompiledRow[] {
  const rows: CompiledRow[] = [];
  for (const group of family.groups) {
    if (evalCond(group.appliesWhen, env) !== T) continue;
    for (const row of group.rows) if (!screenOnly || row.screen) rows.push(row);
  }
  return rows;
}

function rowTier(row: CompiledRow, env: Env, identity: DecideContext['identity'], overrides?: Readonly<Record<string, Tier>>): Tier {
  let tier = overrides?.[row.id] ?? row.outcome;
  if (tier === 'green' && row.greenOnlyWhen && evalCond(row.greenOnlyWhen, env) !== T) tier = 'yellow';
  if (tier === 'green' && identity !== 'verified') tier = 'yellow';
  return tier;
}

function candidatesOf(
  family: CompiledFamily,
  rows: CompiledRow[],
  env: Env,
  identity: DecideContext['identity'],
  overrides?: Readonly<Record<string, Tier>>
): { list: Candidate[]; certain: Candidate | null } {
  const list: Candidate[] = [];
  for (const row of rows) {
    const tri = evalCond(row.when, env);
    if (tri === F) continue;
    const c = { row, tri, tier: rowTier(row, env, identity, overrides) };
    list.push(c);
    if (tri === T) return { list, certain: c };
  }
  const fallback = identity === 'verified' || family.defaultOutcome !== 'green' ? family.defaultOutcome : 'yellow';
  list.push({ row: null, tri: T, tier: fallback });
  return { list, certain: null };
}

/** The first row that holds for a complete assignment (or the default). */
function firstMatch(
  family: CompiledFamily,
  rows: CompiledRow[],
  env: Env,
  identity: DecideContext['identity'],
  overrides?: Readonly<Record<string, Tier>>
): { row: CompiledRow | null; tier: Tier } {
  for (const row of rows) {
    if (evalCond(row.when, env) === T) return { row, tier: rowTier(row, env, identity, overrides) };
  }
  const fallback = identity === 'verified' || family.defaultOutcome !== 'green' ? family.defaultOutcome : 'yellow';
  return { row: null, tier: fallback };
}

/** Representative minutes: one value inside each interval the thresholds cut, plus "unsure". */
export function minuteRepresentatives(config: SymptomCheckConfig, family: CompiledFamily): AnswerValue[] {
  const cuts = new Set<number>();
  const visit = (c: unknown) => {
    const cond = c as Record<string, unknown>;
    if (!cond || typeof cond !== 'object') return;
    if ('minutes' in cond) {
      const ref = (cond.gt ?? cond.lte) as string | number;
      cuts.add(typeof ref === 'number' ? ref : config.thresholds[ref]);
    }
    for (const key of ['all', 'any']) if (Array.isArray(cond[key])) (cond[key] as unknown[]).forEach(visit);
    if ('not' in cond) visit(cond.not);
  };
  family.groups.forEach((g) => g.rows.forEach((r) => visit(r.when)));
  const sorted = [...cuts].sort((a, b) => a - b);
  const reps: AnswerValue[] = [...sorted];
  if (sorted.length) reps.push(sorted[sorted.length - 1] + 1);
  else reps.push(1);
  reps.push('unsure');
  return reps;
}

function domainOf(config: SymptomCheckConfig, family: CompiledFamily, varId: string): AnswerValue[] {
  const v = family.vars[varId];
  if (!v) return [];
  return v.kind === 'minutes' ? minuteRepresentatives(config, family) : v.values;
}

interface Enumeration {
  vars: string[];
  domains: AnswerValue[][];
  /** Tier per completion, indexed in mixed radix (vars[0] is the lowest digit). */
  tiers: Uint8Array;
  /** First-match row per completion (null = the default). */
  rows: Array<CompiledRow | null>;
}

const TIER_CODE: Record<Tier, number> = { green: 0, yellow: 1, red: 2 };
const CODE_TIER: Tier[] = ['green', 'yellow', 'red'];

/**
 * Every completion of the unknown answers the candidate rows read, with the
 * outcome of each. Only candidate rows are evaluated: a row that is already
 * false stays false however the unknowns are answered.
 */
function enumerate(
  config: SymptomCheckConfig,
  family: CompiledFamily,
  candidateRows: CompiledRow[],
  base: Env,
  identity: DecideContext['identity'],
  vars: string[],
  overrides?: Readonly<Record<string, Tier>>
): Enumeration | null {
  const domains = vars.map((v) => domainOf(config, family, v));
  let size = 1;
  for (const d of domains) {
    size *= Math.max(1, d.length);
    if (size > ENUMERATION_CAP) return null;
  }
  const tiers = new Uint8Array(size);
  const rows: Array<CompiledRow | null> = new Array(size);
  const answers: Record<string, AnswerValue> = { ...base.answers };
  const env: Env = { ...base, answers };
  const digits = new Array(vars.length).fill(0);
  for (let index = 0; index < size; index += 1) {
    let rest = index;
    for (let i = 0; i < vars.length; i += 1) {
      const radix = domains[i].length;
      digits[i] = rest % radix;
      rest = Math.floor(rest / radix);
      answers[vars[i]] = domains[i][digits[i]];
    }
    const m = firstMatch(family, candidateRows, env, identity, overrides);
    tiers[index] = TIER_CODE[m.tier];
    rows[index] = m.row;
  }
  return { vars, domains, tiers, rows };
}

/** Variables some answer to which changes the outcome (exact, over the completions). */
function relevantVars(e: Enumeration): Set<string> {
  const out = new Set<string>();
  let stride = 1;
  e.vars.forEach((varId, i) => {
    const radix = e.domains[i].length;
    const block = stride * radix;
    // Compare each completion with the one that differs only in this digit (digit 0).
    for (let index = 0; index < e.tiers.length && !out.has(varId); index += 1) {
      const digit = Math.floor(index / stride) % radix;
      if (digit === 0) continue;
      const partner = index - digit * stride;
      if (e.tiers[index] !== e.tiers[partner]) out.add(varId);
    }
    stride = block;
  });
  return out;
}

// ─── Questions ───────────────────────────────────────────────────────────────

/** The question ids for this channel: sms merges applied, text-only questions only by text. */
export function questionsForChannel(family: CompiledFamily, order: readonly string[], channel: SymptomChannel): string[] {
  const usable = order.filter((id) => {
    const q = family.questions[id];
    return q && (!q.channels || q.channels.includes(channel));
  });
  if (channel !== 'sms') return usable;
  const out: string[] = [];
  for (const id of usable) {
    const merge = family.smsMerges.find((m) => m.replace.includes(id));
    if (!merge) {
      out.push(id);
      continue;
    }
    if (!out.includes(merge.with)) out.push(merge.with);
  }
  return out;
}

function orderFor(family: CompiledFamily, env: Env): string[] {
  for (const o of family.orders) {
    if (!o.when || evalCond(o.when, env) === T) return o.questions;
  }
  return [];
}

function askOf(q: CompiledQuestion): Decision {
  return { kind: 'ask', question: q.id, fills: q.fills, text: q.text };
}

// ─── Why lines ───────────────────────────────────────────────────────────────

function whyOf(
  config: SymptomCheckConfig,
  family: CompiledFamily,
  row: CompiledRow | null,
  tier: Tier,
  floorWhy: Bilingual | null | undefined
): Bilingual {
  const key = row ? row.why[tier] ?? row.why[row.outcome] ?? family.defaultWhy : family.defaultWhy;
  if (key === '@floor') return floorWhy ?? config.whys[family.defaultWhy];
  return config.whys[key] ?? config.whys[family.defaultWhy];
}

function decided(
  config: SymptomCheckConfig,
  family: CompiledFamily,
  tier: Tier,
  rows: Array<CompiledRow | null>,
  certain: CompiledRow | null,
  via: 'row' | 'default' | 'budget' | 'undecidable',
  floorWhy: Bilingual | null | undefined,
  ruleOverride?: string
): Decision {
  const real = rows.filter((r): r is CompiledRow => r !== null && r !== undefined);
  const ruleList = [...new Set(real.map((r) => r.rule))];
  const rule = ruleOverride ?? (certain ? certain.rule : ruleList.length ? ruleList.join('|') : 'default');
  const whyRow = certain ?? real.find((r) => r.outcome === tier || r.why[tier]) ?? null;
  return {
    kind: 'decided',
    tier,
    rule,
    rules: ruleOverride ? [ruleOverride] : ruleList.length ? ruleList : ['default'],
    rowIds: [...new Set(real.map((r) => r.id))],
    why: via === 'budget' ? config.whys[ruleOverride ? budgetWhyKey(family, ruleOverride) : family.defaultWhy] ?? config.whys[family.defaultWhy] : whyOf(config, family, whyRow, tier, floorWhy),
    via,
  };
}

function budgetWhyKey(family: CompiledFamily, rule: string): string {
  for (const b of Object.values(family.onBudget)) if (b.rule === rule) return b.why;
  return family.defaultWhy;
}

// ─── The decision ────────────────────────────────────────────────────────────

export function decideSymptomCheck(input: DecideInput): Decision {
  const { config } = input;
  const family = config.families[input.family];
  const { context, features } = effectiveInputs(family, input.context, input.features);
  const answers = usableAnswers(family, input.answers, input.asked);
  const env = envOf(config, context, features, answers);

  // Before identity is verified: the floor and the danger screen only.
  if (context.identity === 'pending') {
    // Every screen row is RED, so any one that holds decides.
    for (const row of activeRows(family, env, true)) {
      if (evalCond(row.when, env) === T) return decided(config, family, 'red', [row], row, 'row', input.floorWhy);
    }
    const order = questionsForChannel(family, orderFor(family, env), context.channel);
    for (const id of order) {
      const q = family.questions[id];
      if (!q.screen) continue;
      if (q.fills.some((v) => answers[v] === undefined)) return askOf(q);
    }
    return { kind: 'await_identity' };
  }

  const rows = activeRows(family, env, false);
  const { list, certain } = candidatesOf(family, rows, env, context.identity, input.outcomeOverrides);
  const tiers = new Set(list.map((c) => c.tier));
  if (tiers.size === 1) {
    const tier = list[0].tier;
    const via = list.every((c) => !c.row) ? 'default' : 'row';
    return decided(config, family, tier, list.map((c) => c.row), certain?.row ?? null, via, input.floorWhy);
  }

  // Exact check over the unknown answers the remaining rows read.
  const candidateVars = new Set<string>();
  for (const c of list) {
    if (!c.row) continue;
    condVars(c.row.when, candidateVars);
    condVars(c.row.greenOnlyWhen, candidateVars);
  }
  const unknown = [...candidateVars].filter((v) => answers[v] === undefined && family.vars[v]);
  const candidateRows = list.map((c) => c.row).filter((r): r is CompiledRow => r !== null);
  const completions = enumerate(config, family, candidateRows, env, context.identity, unknown, input.outcomeOverrides);
  if (completions) {
    const first = completions.tiers[0];
    if (completions.tiers.every((t) => t === first)) {
      const matched = new Set(completions.rows);
      const ordered = list.map((c) => c.row).filter((r) => matched.has(r));
      return decided(config, family, CODE_TIER[first], ordered, null, 'row', input.floorWhy);
    }
  }

  // A check that will not finish ends by the data (phone C25 RED; text C26).
  const budget = family.budget[context.channel];
  if (input.questionsAsked >= budget) {
    const b = family.onBudget[context.channel];
    const tier = screenCleared(family, answers) ? b.outcome : b.outcomeWhenScreenNotCleared ?? b.outcome;
    return decided(config, family, tier, [], null, 'budget', input.floorWhy, b.rule);
  }

  const relevant = completions ? relevantVars(completions) : new Set(unknown);
  const order = questionsForChannel(family, orderFor(family, env), context.channel);
  for (const id of order) {
    const q = family.questions[id];
    if (q.fills.some((v) => answers[v] === undefined && relevant.has(v))) return askOf(q);
  }

  // Nothing left to ask can settle it: the most severe outcome still possible.
  const worst = [...tiers].sort((a, b) => TIER_RANK[b] - TIER_RANK[a])[0];
  return decided(
    config,
    family,
    worst,
    list.filter((c) => c.tier === worst).map((c) => c.row),
    null,
    'undecidable',
    input.floorWhy
  );
}
