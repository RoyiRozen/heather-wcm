/**
 * The condition language of clinical/symptom_checks.v1.json, evaluated in
 * three-valued (Kleene) logic: an answer the patient has not given is UNKNOWN,
 * never "no". `all` is false as soon as one part is false; `any` is true as
 * soon as one part is true; otherwise unknown parts make the whole unknown.
 *
 * Minutes: `gt` / `lte` compare against a named threshold (or a number). An
 * "unsure" duration counts as long: it satisfies `gt` and never `lte`, so an
 * unsure answer can never reach a YELLOW that needs a brief episode.
 *
 * Pure.
 */
import type { AnswerValue, Cond, ContextKey } from './types';

export const F = 0;
export const U = 1;
export const T = 2;
export type Tri = 0 | 1 | 2;

export interface CondEnv {
  /** Known answers only (unknown variables are absent). */
  answers: Readonly<Record<string, AnswerValue>>;
  features: Readonly<Record<string, boolean>>;
  context: Readonly<Record<ContextKey, string>>;
  thresholds: Readonly<Record<string, number>>;
}

const CONTEXT_KEYS: readonly ContextKey[] = ['lane', 'setting', 'channel', 'identity'];

function threshold(env: CondEnv, ref: string | number): number {
  if (typeof ref === 'number') return ref;
  const value = env.thresholds[ref];
  if (typeof value !== 'number') throw new Error(`symptom_checks: unknown threshold ${ref}`);
  return value;
}

export function evalCond(cond: Cond, env: CondEnv): Tri {
  if ('all' in cond) {
    let result: Tri = T;
    for (const part of cond.all) {
      const v = evalCond(part, env);
      if (v === F) return F;
      if (v === U) result = U;
    }
    return result;
  }
  if ('any' in cond) {
    let result: Tri = F;
    for (const part of cond.any) {
      const v = evalCond(part, env);
      if (v === T) return T;
      if (v === U) result = U;
    }
    return result;
  }
  if ('not' in cond) {
    const v = evalCond(cond.not, env);
    return v === U ? U : v === T ? F : T;
  }
  if ('answer' in cond) {
    const value = env.answers[cond.answer];
    if (value === undefined) return U;
    return cond.in.includes(String(value)) ? T : F;
  }
  if ('minutes' in cond) {
    const value = env.answers[cond.minutes];
    if (value === undefined) return U;
    const unsure = value === 'unsure';
    if (cond.gt !== undefined) {
      if (unsure) return T;
      return Number(value) > threshold(env, cond.gt) ? T : F;
    }
    if (cond.lte !== undefined) {
      if (unsure) return F;
      return Number(value) <= threshold(env, cond.lte) ? T : F;
    }
    return U;
  }
  if ('feature' in cond) return env.features[cond.feature] === true ? T : F;
  if ('context' in cond) return cond.in.includes(env.context[cond.context]) ? T : F;
  throw new Error(`symptom_checks: unknown condition ${JSON.stringify(cond)}`);
}

/** Every answer variable a condition reads. */
export function condVars(cond: Cond | undefined, out = new Set<string>()): Set<string> {
  if (!cond) return out;
  if ('all' in cond) cond.all.forEach((c) => condVars(c, out));
  else if ('any' in cond) cond.any.forEach((c) => condVars(c, out));
  else if ('not' in cond) condVars(cond.not, out);
  else if ('answer' in cond) out.add(cond.answer);
  else if ('minutes' in cond) out.add(cond.minutes);
  return out;
}

/** Every feature a condition reads. */
export function condFeatures(cond: Cond | undefined, out = new Set<string>()): Set<string> {
  if (!cond) return out;
  if ('all' in cond) cond.all.forEach((c) => condFeatures(c, out));
  else if ('any' in cond) cond.any.forEach((c) => condFeatures(c, out));
  else if ('not' in cond) condFeatures(cond.not, out);
  else if ('feature' in cond) out.add(cond.feature);
  return out;
}

export interface CondScope {
  /** var id → enum domain, or null for a minutes variable. */
  vars: Record<string, string[] | null>;
  features: ReadonlySet<string>;
  thresholds: Readonly<Record<string, number>>;
}

const CONTEXT_VALUES: Record<ContextKey, readonly string[]> = {
  lane: ['ed', 'non_ed'],
  setting: ['at_home', 'in_ed'],
  channel: ['voice', 'sms', 'web'],
  identity: ['verified', 'pending', 'refused'],
};

/** Validate a condition from the data file; throws with the path of the first problem. */
export function validateCond(raw: unknown, scope: CondScope, path: string): Cond {
  const c = raw as Record<string, unknown>;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`symptom_checks: ${path} is not a condition`);
  const keys = Object.keys(c);
  const list = (key: string): unknown[] => {
    const value = c[key];
    if (!Array.isArray(value)) throw new Error(`symptom_checks: ${path}.${key} must be a list`);
    return value;
  };
  if (keys.length === 1 && keys[0] === 'all') {
    return { all: list('all').map((p, i) => validateCond(p, scope, `${path}.all[${i}]`)) };
  }
  if (keys.length === 1 && keys[0] === 'any') {
    const parts = list('any');
    if (!parts.length) throw new Error(`symptom_checks: ${path}.any is empty`);
    return { any: parts.map((p, i) => validateCond(p, scope, `${path}.any[${i}]`)) };
  }
  if (keys.length === 1 && keys[0] === 'not') return { not: validateCond(c.not, scope, `${path}.not`) };
  if ('answer' in c) {
    const id = String(c.answer);
    const domain = scope.vars[id];
    if (domain === undefined) throw new Error(`symptom_checks: ${path} reads unknown answer ${id}`);
    if (domain === null) throw new Error(`symptom_checks: ${path} reads minutes ${id} with "answer"`);
    const values = list('in').map(String);
    for (const v of values) {
      if (!domain.includes(v)) throw new Error(`symptom_checks: ${path} ${id} has no value ${v}`);
    }
    return { answer: id, in: values };
  }
  if ('minutes' in c) {
    const id = String(c.minutes);
    if (scope.vars[id] !== null) throw new Error(`symptom_checks: ${path} minutes ${id} is not a minutes variable`);
    const ref = c.gt !== undefined ? c.gt : c.lte;
    if (ref === undefined || (c.gt !== undefined && c.lte !== undefined)) {
      throw new Error(`symptom_checks: ${path} needs exactly one of gt / lte`);
    }
    if (typeof ref === 'string' && typeof scope.thresholds[ref] !== 'number') {
      throw new Error(`symptom_checks: ${path} unknown threshold ${ref}`);
    }
    if (typeof ref !== 'string' && typeof ref !== 'number') throw new Error(`symptom_checks: ${path} bad threshold`);
    return c.gt !== undefined ? { minutes: id, gt: ref } : { minutes: id, lte: ref };
  }
  if ('feature' in c) {
    const name = String(c.feature);
    if (!scope.features.has(name)) throw new Error(`symptom_checks: ${path} reads undeclared feature ${name}`);
    return { feature: name };
  }
  if ('context' in c) {
    const key = String(c.context) as ContextKey;
    if (!CONTEXT_KEYS.includes(key)) throw new Error(`symptom_checks: ${path} unknown context ${key}`);
    const values = list('in').map(String);
    for (const v of values) {
      if (!CONTEXT_VALUES[key].includes(v)) throw new Error(`symptom_checks: ${path} context ${key} has no value ${v}`);
    }
    return { context: key, in: values };
  }
  throw new Error(`symptom_checks: ${path} has unknown keys ${keys.join(', ')}`);
}

/** Plain-English rendering for the review document. */
export function describeCond(cond: Cond): string {
  if ('all' in cond) return cond.all.length ? cond.all.map(describeCond).join(' AND ') : 'always';
  if ('any' in cond) return `(${cond.any.map(describeCond).join(' OR ')})`;
  if ('not' in cond) return `NOT ${describeCond(cond.not)}`;
  if ('answer' in cond) return `${cond.answer} is ${cond.in.join(' or ')}`;
  if ('minutes' in cond) {
    return cond.gt !== undefined ? `${cond.minutes} > ${cond.gt} (or unsure)` : `${cond.minutes} <= ${cond.lte}`;
  }
  if ('feature' in cond) return `[${cond.feature}]`;
  return `${cond.context} is ${cond.in.join(' or ')}`;
}
