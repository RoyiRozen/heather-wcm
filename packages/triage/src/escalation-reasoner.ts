/**
 * Compound-signal escalation reasoner (CTP #3 Block 4.1, 2026-09-01).
 *
 * The finding this exists for, from Jeanette's Aug 21 call: Heather flagged the
 * held Entresto alone. What she actually had in front of her was a held GDMT
 * AND three days of new fatigue AND no weight on file — three facts that are
 * unremarkable apart and a decompensation picture together. Kay named the gap:
 * "it's that gap between picking up on what we've discovered and actually
 * doing something about it."
 *
 * Three design commitments, each of which is a safety property:
 *
 * 1. RULES ARE DATA, and the DSL is typed. A rule is a row in
 *    clinical/escalation_correlation_rules.json with facts, operators, and
 *    windows — not a sentence a model interprets. That makes every decision
 *    auditable after the fact and reproducible from the same inputs.
 *
 * 2. NO MODEL IN THE TIER DECISION. This pass is deterministic; conviction is
 *    1.0 because a rule either matched or it did not. Dr. Jawad on the risk:
 *    "there's an unlimited amount of ways that you merge different symptoms" —
 *    which is exactly why the merging is enumerated by clinicians rather than
 *    inferred at runtime.
 *
 * 3. THE REVIEW GATE, again. An unreviewed rule never fires. Same posture as
 *    the medication guardrails, for the same reason.
 *
 * Pure evaluation — the caller supplies facts and performs the actions.
 */

export type CorrelationAction =
  | 'escalate_one_tier'
  | 'watch_recheck_next_morning'
  | `set_tier:${'orange' | 'red'}`;

export type ConditionOperator = 'eq' | 'in' | 'gte' | 'lte';

export interface RuleCondition {
  fact: string;
  op: ConditionOperator;
  value: unknown;
  /** Only facts observed within this many hours count. Omitted = this call. */
  window_hours?: number;
}

export interface CorrelationRule {
  id: string;
  version: number;
  when: RuleCondition[];
  then: CorrelationAction;
  rationale_template: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

export interface CorrelationRuleFile {
  version: number;
  note?: string;
  rules: CorrelationRule[];
}

/**
 * One observed fact. `observedAt` is what makes `window_hours` meaningful: a
 * missed diuretic three days ago is a different clinical picture from one this
 * morning, and the rules say so explicitly.
 */
export interface CallFact {
  fact: string;
  value: unknown;
  observedAt?: Date | string;
}

const VALID_ACTIONS = new Set<string>([
  'escalate_one_tier',
  'watch_recheck_next_morning',
  'set_tier:orange',
  'set_tier:red',
]);

const VALID_OPERATORS = new Set<string>(['eq', 'in', 'gte', 'lte']);

class RuleSchemaError extends Error {
  constructor(ruleId: string, detail: string) {
    super(`escalation_correlation_rules "${ruleId}": ${detail}`);
    this.name = 'RuleSchemaError';
  }
}

/**
 * Validate the whole rules file. Throws on the first problem, naming the rule.
 *
 * A malformed rule must fail at BOOT, not at 2am on a live call — this is the
 * "a rule with a bad DSL fails at boot" requirement from the plan.
 */
export function parseCorrelationRules(raw: unknown): CorrelationRuleFile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('escalation_correlation_rules: file must be a JSON object');
  }
  const file = raw as { version?: unknown; note?: unknown; rules?: unknown };
  if (!Array.isArray(file.rules)) {
    throw new Error('escalation_correlation_rules: "rules" must be an array');
  }

  const rules: CorrelationRule[] = (file.rules as unknown[]).map((rawRule, index) => {
    const rule = (rawRule ?? {}) as Record<string, unknown>;
    const id = typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : `#${index}`;

    if (typeof rule.then !== 'string' || !VALID_ACTIONS.has(rule.then)) {
      throw new RuleSchemaError(
        id,
        `"then" must be one of ${[...VALID_ACTIONS].join(' | ')} (got ${String(rule.then)})`
      );
    }
    if (!Array.isArray(rule.when) || rule.when.length === 0) {
      throw new RuleSchemaError(id, '"when" must be a non-empty array of conditions');
    }

    const when: RuleCondition[] = (rule.when as unknown[]).map((rawCondition, ci) => {
      const condition = (rawCondition ?? {}) as Record<string, unknown>;
      if (typeof condition.fact !== 'string' || !condition.fact.trim()) {
        throw new RuleSchemaError(id, `condition ${ci}: "fact" must be a non-empty string`);
      }
      if (typeof condition.op !== 'string' || !VALID_OPERATORS.has(condition.op)) {
        throw new RuleSchemaError(
          id,
          `condition ${ci}: "op" must be one of ${[...VALID_OPERATORS].join(' | ')}`
        );
      }
      if (condition.op === 'in' && !Array.isArray(condition.value)) {
        throw new RuleSchemaError(id, `condition ${ci}: "in" requires an array value`);
      }
      if (
        condition.window_hours !== undefined &&
        (typeof condition.window_hours !== 'number' || condition.window_hours <= 0)
      ) {
        throw new RuleSchemaError(id, `condition ${ci}: "window_hours" must be a positive number`);
      }
      return {
        fact: condition.fact.trim(),
        op: condition.op as ConditionOperator,
        value: condition.value,
        window_hours: condition.window_hours as number | undefined,
      };
    });

    return {
      id,
      version: typeof rule.version === 'number' ? rule.version : 1,
      when,
      then: rule.then as CorrelationAction,
      rationale_template:
        typeof rule.rationale_template === 'string' ? rule.rationale_template : '',
      reviewed_by:
        typeof rule.reviewed_by === 'string' && rule.reviewed_by.trim()
          ? rule.reviewed_by.trim()
          : null,
      reviewed_at:
        typeof rule.reviewed_at === 'string' && rule.reviewed_at.trim()
          ? rule.reviewed_at.trim()
          : null,
    };
  });

  return { version: typeof file.version === 'number' ? file.version : 1, note: file.note as string, rules };
}

/** THE REVIEW GATE. Only clinician-signed rules may run. */
export function reviewedRules(file: CorrelationRuleFile): CorrelationRule[] {
  return file.rules.filter((rule) => Boolean(rule.reviewed_by));
}

function withinWindow(fact: CallFact, windowHours: number | undefined, now: Date): boolean {
  if (windowHours === undefined) return true;
  if (!fact.observedAt) return true; // facts from THIS call carry no timestamp
  const observed = new Date(fact.observedAt);
  if (Number.isNaN(observed.getTime())) return true;
  return now.getTime() - observed.getTime() <= windowHours * 60 * 60 * 1000;
}

function conditionMatchesFact(condition: RuleCondition, fact: CallFact): boolean {
  switch (condition.op) {
    case 'eq':
      return fact.value === condition.value;
    case 'in':
      return Array.isArray(condition.value) && condition.value.includes(fact.value as never);
    case 'gte':
      return typeof fact.value === 'number' && fact.value >= (condition.value as number);
    case 'lte':
      return typeof fact.value === 'number' && fact.value <= (condition.value as number);
    default:
      return false;
  }
}

/**
 * Does every condition hold?
 *
 * Note the "every condition needs its OWN matching fact" semantics: the GI
 * bleed + instability rule lists `symptom_reported` twice with different value
 * sets, and both must be satisfied by DIFFERENT observed symptoms. Matching
 * them against the same fact would make "blood in stool" alone look unstable.
 */
export function ruleMatches(rule: CorrelationRule, facts: CallFact[], now: Date): boolean {
  const consumed = new Set<number>();
  return rule.when.every((condition) => {
    const index = facts.findIndex(
      (fact, i) =>
        !consumed.has(i) &&
        fact.fact === condition.fact &&
        withinWindow(fact, condition.window_hours, now) &&
        conditionMatchesFact(condition, fact)
    );
    if (index === -1) return false;
    consumed.add(index);
    return true;
  });
}

export interface ReasonerDecision {
  ruleId: string;
  ruleVersion: number;
  action: CorrelationAction;
  rationale: string;
  /** 1.0 always: a rule matched or it did not. No model, no probability. */
  conviction: 1;
  /** The facts that satisfied the rule, for the audit trail. */
  inputs: CallFact[];
}

/** Fill {fact} placeholders in the rationale from the matched facts. */
function renderRationale(template: string, facts: CallFact[]): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => {
    const fact = facts.find((f) => f.fact === key);
    return fact ? String(fact.value) : whole;
  });
}

/**
 * Evaluate every reviewed rule against this call's facts.
 *
 * Returns ALL matches rather than the first: the care team should see that two
 * rules fired, and the caller decides precedence (a set_tier:red outranks an
 * escalate_one_tier).
 */
export function evaluateCorrelationRules(
  file: CorrelationRuleFile,
  facts: CallFact[],
  options: { now?: Date } = {}
): ReasonerDecision[] {
  const now = options.now ?? new Date();
  return reviewedRules(file)
    .filter((rule) => ruleMatches(rule, facts, now))
    .map((rule) => ({
      ruleId: rule.id,
      ruleVersion: rule.version,
      action: rule.then,
      rationale: renderRationale(rule.rationale_template, facts),
      conviction: 1 as const,
      inputs: facts.filter((fact) => rule.when.some((condition) => condition.fact === fact.fact)),
    }));
}

/** Tier ladder for `escalate_one_tier`. Orange sits between urgent and red. */
export const TIER_LADDER = ['none', 'yellow', 'orange', 'red'] as const;
export type ReasonerTier = (typeof TIER_LADDER)[number];

export function escalateOneTier(current: ReasonerTier): ReasonerTier {
  const index = TIER_LADDER.indexOf(current);
  if (index === -1) return current;
  return TIER_LADDER[Math.min(index + 1, TIER_LADDER.length - 1)];
}

/**
 * The single tier this call should land on, given the current tier and every
 * decision. Highest wins — two rules never cancel out.
 */
export function resolveFinalTier(
  currentTier: ReasonerTier,
  decisions: ReasonerDecision[]
): { tier: ReasonerTier; changed: boolean } {
  let tier = currentTier;
  for (const decision of decisions) {
    if (decision.action === 'escalate_one_tier') {
      const next = escalateOneTier(tier);
      if (TIER_LADDER.indexOf(next) > TIER_LADDER.indexOf(tier)) tier = next;
    } else if (decision.action.startsWith('set_tier:')) {
      const target = decision.action.slice('set_tier:'.length) as ReasonerTier;
      if (TIER_LADDER.indexOf(target) > TIER_LADDER.indexOf(tier)) tier = target;
    }
  }
  return { tier, changed: tier !== currentTier };
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** FEATURE_ESCALATION_REASONER. OFF (default) = the pass never runs. */
export function isEscalationReasonerEnabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.FEATURE_ESCALATION_REASONER || '').trim().toLowerCase()
  );
}
