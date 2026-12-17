/**
 * Question budgets. Walks every path of a family's table (every answer to
 * every question asked, under every allowed value of the data-driven row
 * outcomes, in every lane, setting, channel and identity state) and returns
 * the longest number of questions before a decision. The loader refuses a
 * configuration whose longest path does not fit its budget, so the budget
 * fallback (C25, C26) is only ever reached by re-asks and partial answers,
 * never by the table itself.
 *
 * Pure.
 */
import { condFeatures, evalCond, F, T } from './conditions';
import { decideSymptomCheck, effectiveInputs, minuteRepresentatives, questionsForChannel } from './decide';
import type {
  AnswerValue,
  CompiledFamily,
  DecideContext,
  IdentityState,
  SymptomChannel,
  SymptomCheckConfig,
  SymptomFamily,
  SymptomSetting,
  Tier,
} from './types';
import { SYMPTOM_FAMILIES } from './types';

export interface WalkSpec {
  family: SymptomFamily;
  context: DecideContext;
  features: Record<string, boolean>;
  outcomeOverrides?: Record<string, Tier>;
}

export interface WalkResult {
  /** Most questions asked on any path before a decision. */
  maxQuestions: number;
  /** Paths walked to a decision. */
  leaves: number;
  /** The answers along the longest path (for the error message). */
  longest: string[];
}

const NEVER = 1_000;

function domain(config: SymptomCheckConfig, family: CompiledFamily, varId: string): AnswerValue[] {
  const v = family.vars[varId];
  return v.kind === 'minutes' ? minuteRepresentatives(config, family) : v.values;
}

/** Walk every path. The budget is not applied while walking (that is what is being measured). */
export function walkPaths(config: SymptomCheckConfig, spec: WalkSpec): WalkResult {
  const family = config.families[spec.family];
  let leaves = 0;
  const memo = new Map<string, { depth: number; path: string[] }>();

  const walk = (answers: Record<string, AnswerValue>, asked: Set<string>, depth: number): { depth: number; path: string[] } => {
    const key = `${JSON.stringify(Object.entries(answers).sort())}|${[...asked].sort().join(',')}`;
    const seen = memo.get(key);
    if (seen) return { depth: depth + seen.depth, path: seen.path };
    const decision = decideSymptomCheck({
      config,
      family: spec.family,
      context: spec.context,
      features: spec.features,
      answers,
      asked,
      questionsAsked: 0,
      outcomeOverrides: spec.outcomeOverrides,
    });
    let best = { depth: 0, path: [] as string[] };
    if (decision.kind === 'ask') {
      if (depth > 40) return { depth: NEVER, path: ['loop'] };
      const q = family.questions[decision.question];
      const unknown = q.fills.filter((v) => answers[v] === undefined);
      const combos: Array<Record<string, AnswerValue>> = [{}];
      for (const v of unknown) {
        const next: Array<Record<string, AnswerValue>> = [];
        for (const c of combos) for (const value of domain(config, family, v)) next.push({ ...c, [v]: value });
        combos.splice(0, combos.length, ...next);
      }
      const nextAsked = new Set(asked).add(q.id);
      for (const combo of combos) {
        const sub = walk({ ...answers, ...combo }, nextAsked, depth + 1);
        const rel = sub.depth - depth;
        if (rel > best.depth) {
          best = { depth: rel, path: [`${q.id}=${Object.values(combo).join('/')}`, ...sub.path] };
        }
      }
    } else {
      leaves += 1;
    }
    memo.set(key, best);
    return { depth: depth + best.depth, path: best.path };
  };

  const result = walk({}, new Set(), 0);
  return { maxQuestions: result.depth, leaves, longest: result.path };
}

/** Every combination of the allowed outcomes of the rows that can apply in this context. */
function outcomeCombos(family: CompiledFamily, rowsInPlay: Set<string>): Array<Record<string, Tier>> {
  let combos: Array<Record<string, Tier>> = [{}];
  for (const group of family.groups) {
    for (const row of group.rows) {
      if (!rowsInPlay.has(row.id) || row.allowedOutcomes.length < 2) continue;
      const next: Array<Record<string, Tier>> = [];
      for (const c of combos) for (const t of row.allowedOutcomes) next.push({ ...c, [row.id]: t });
      combos = next;
    }
  }
  return combos;
}

/**
 * Features that can lengthen a path. Left out (held false): features read
 * only by RED screen rows (they can only end a check), and features read only
 * in greenOnlyWhen of rows whose allowed outcomes include yellow (the outcome
 * combinations already cover the demoted outcome).
 */
function pathFeatures(family: CompiledFamily): string[] {
  const out = new Set<string>();
  for (const group of family.groups) {
    condFeatures(group.appliesWhen, out);
    for (const row of group.rows) {
      if (row.screen) continue;
      condFeatures(row.when, out);
      if (!row.allowedOutcomes.includes('yellow')) condFeatures(row.greenOnlyWhen, out);
    }
  }
  for (const o of family.orders) condFeatures(o.when, out);
  return [...out].sort();
}

export interface BudgetCase {
  spec: WalkSpec;
  result: WalkResult;
  budget: number;
}

export interface BudgetContext {
  family: CompiledFamily;
  context: DecideContext;
  features: Record<string, boolean>;
  /** Outcome combinations of the rows that can apply here (deduplicated). */
  overrideCombos: Array<Record<string, Tier>>;
  env: { answers: Record<string, AnswerValue>; features: Record<string, boolean>; context: Record<'lane' | 'setting' | 'channel' | 'identity', string>; thresholds: Record<string, number> };
}

/** Every lane, setting, channel, identity and path-feature combination a family can run in. */
export function budgetContexts(config: SymptomCheckConfig, family: CompiledFamily): BudgetContext[] {
  const out: BudgetContext[] = [];
  const features = pathFeatures(family);
  const featureCombos: Array<Record<string, boolean>> = [];
  for (let mask = 0; mask < 1 << features.length; mask += 1) {
    featureCombos.push(Object.fromEntries(features.map((f, i) => [f, (mask & (1 << i)) !== 0])));
  }
  for (const lane of family.lanes) {
    const settings: SymptomSetting[] = lane === 'ed' ? ['at_home', 'in_ed'] : ['at_home'];
    for (const setting of settings) {
      for (const channel of ['voice', 'sms', 'web'] as SymptomChannel[]) {
        if (setting === 'in_ed' && channel === 'sms') continue;
        const identities: IdentityState[] = channel === 'sms' ? ['verified'] : ['verified', 'pending', 'refused'];
        for (const identity of identities) {
          const context: DecideContext = { lane, setting, channel, identity };
          const seen = new Set<string>();
          for (const feats of identity === 'pending' ? [{}] : featureCombos) {
            // Before identity only the RED screen runs; refused applies its own context.
            const eff = effectiveInputs(family, context, feats);
            const env = {
              answers: {},
              features: eff.features,
              context: { lane: eff.context.lane, setting: eff.context.setting, channel, identity },
              thresholds: config.thresholds,
            };
            const key = JSON.stringify([eff.context, eff.features]);
            if (seen.has(key)) continue;
            seen.add(key);
            const inPlay = new Set<string>();
            if (identity !== 'pending') {
              for (const g of family.groups) {
                if (evalCond(g.appliesWhen, env) === T) g.rows.forEach((r) => inPlay.add(r.id));
              }
            }
            out.push({ family, context, features: feats, overrideCombos: outcomeCombos(family, inPlay), env });
          }
        }
      }
    }
  }
  return out;
}

/**
 * A cheap upper bound on the questions any path can ask: each question is
 * asked at most once (it is asked only while one of its answers is unknown,
 * and asking it fills them), and only questions of the orders that can be
 * active here are ever asked. Re-asks are not counted (they never count
 * against the budget).
 */
export function staticQuestionBound(bc: BudgetContext): number {
  const { family, context, env } = bc;
  const questions = new Set<string>();
  for (const order of family.orders) {
    const tri = order.when ? evalCond(order.when, env) : T;
    if (tri === F) continue;
    for (const id of questionsForChannel(family, order.questions, context.channel)) {
      if (context.identity !== 'pending' || family.questions[id].screen) questions.add(id);
    }
    if (tri === T) break;
  }
  return questions.size;
}

/** Every walk of every path (the exhaustive proof the tests run). */
export function budgetCases(config: SymptomCheckConfig, only?: SymptomFamily): BudgetCase[] {
  const out: BudgetCase[] = [];
  for (const id of SYMPTOM_FAMILIES) {
    if (only && id !== only) continue;
    for (const bc of budgetContexts(config, config.families[id])) {
      for (const overrides of bc.overrideCombos) {
        const spec: WalkSpec = { family: id, context: bc.context, features: bc.features, outcomeOverrides: overrides };
        out.push({ spec, result: walkPaths(config, spec), budget: bc.family.budget[bc.context.channel] });
      }
    }
  }
  return out;
}

/**
 * Throws when a table cannot decide within its budget. The static bound
 * settles every context of the shipped files in milliseconds; a context whose
 * bound exceeds the budget is walked exhaustively (every path, every allowed
 * outcome) before the file is refused.
 */
export function validateBudgets(config: SymptomCheckConfig): void {
  for (const id of SYMPTOM_FAMILIES) {
    const family = config.families[id];
    for (const bc of budgetContexts(config, family)) {
      const budget = family.budget[bc.context.channel];
      if (staticQuestionBound(bc) <= budget) continue;
      for (const overrides of bc.overrideCombos) {
        const result = walkPaths(config, { family: id, context: bc.context, features: bc.features, outcomeOverrides: overrides });
        if (result.maxQuestions > budget) {
          const c = bc.context;
          throw new Error(
            `symptom_checks: ${id} ${c.lane}/${c.setting}/${c.channel}/${c.identity} needs ${result.maxQuestions} questions, ` +
              `budget ${budget} (${result.longest.join(' > ')})`
          );
        }
      }
    }
  }
}
