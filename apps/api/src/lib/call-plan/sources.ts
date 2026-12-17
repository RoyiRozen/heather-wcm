/**
 * Papers-first call plan (WS-D, 6.4.1): what a stored plan is built from, read
 * off the patient's `caseContext`, and the hash that says whether the stored
 * plan is still current. Pure: no I/O, no clock, no env.
 *
 * The hash covers what a call can see later (the checked parse and its raw text,
 * the RA's own form values, the paper facts, the RA's condition override, the
 * reference versions, the site's knowledge-bank list and the prompt version), so
 * a call can tell "fresh" from "stale" with no model call. Page texts handed to a
 * rebuild by the enrollment scan are extra checking material only.
 */
import { createHash } from 'node:crypto';
import type { CallPlan, CallPlanCondition } from '../../../../../packages/triage/src/call-plan/types';
import { CALL_PLAN_VERSION } from '../../../../../packages/triage/src/call-plan/types';
import { CALL_PLAN_VALIDATOR_VERSION } from '../../../../../packages/triage/src/call-plan/validate';
import type {
  CallPlanPaperFactsInput,
  CallPlanParsedInput,
  CallPlanReferenceIndex,
} from '../../../../../packages/triage/src/call-plan/inputs';
import { conditionFamilyOf, keyedKeyForFamily } from '../../../../../packages/triage/src/call-plan/words';
import {
  WHERE_TO_GO_CONDITION_IDS,
  type WhereToGoConditionId,
} from '../../../../../packages/triage/src/where-to-go/types';
import { resolveKbConditions, type EdKbConditionId } from '../ed-knowledge';
import { CALL_PLAN_PROMPT_VERSION } from './prompt';
import { readPaperFacts } from '../paper-facts/read';

export interface CallPlanSources {
  /** The stored raw page text (the upload's or the scan's), one page. */
  pageTexts: string[];
  parsed: CallPlanParsedInput | null;
  /** The RA's own form values (they count as the papers: RA edits win). */
  confirmedText: string[];
  /** R1 WSD-P1-5: the RA's own warning lines, one per entry (floored like the papers' lines). */
  confirmedWarnings: string[];
  paperFacts: CallPlanPaperFactsInput | null;
}

/** The RA's condition override, `caseContext.callPlanCondition`. */
export interface CallPlanConditionOverride {
  whereToGoConditionId: WhereToGoConditionId;
  by: 'ra';
  at?: string;
}

type Obj = Record<string, unknown>;

function obj(x: unknown): Obj | null {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Obj) : null;
}

function strings(x: unknown): string[] {
  if (typeof x === 'string') return x.trim() ? [x.trim()] : [];
  if (!Array.isArray(x)) return [];
  return x.flatMap((v) => {
    if (typeof v === 'string') return v.trim() ? [v.trim()] : [];
    const o = obj(v);
    if (!o) return [];
    const line = Object.values(o)
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .join(', ');
    return line ? [line] : [];
  });
}

const PARSED_LIST_KEYS = [
  'diagnoses',
  'medications',
  'medicationsToStart',
  'medicationsToContinue',
  'medicationsToChange',
  'medicationsToStop',
  'warningSymptoms',
  'instructions',
  'followUp',
] as const;

/** The flat keys the enrollment form writes (the RA's version of the papers). */
const CONFIRMED_KEYS = [
  'diagnosis',
  'primaryDiagnosis',
  'medications',
  'warningSymptoms',
  'followUpAppointment',
  'followUpAppointments',
  'dischargeInstructions',
  'briefNarrative',
] as const;

/**
 * The paper facts (WS-A) as the plan's narrow interface, or null: WS-A's one
 * reader, `readPaperFacts` (null with PAPER_FACTS off, no stored facts, or a
 * stored value that fails its strict schema). `DischargePaperFacts` is a
 * structural superset of `CallPlanPaperFactsInput`, so no adapter is needed.
 */
export function readCallPlanPaperFacts(caseContext: Obj): CallPlanPaperFactsInput | null {
  return readPaperFacts(caseContext);
}

/** `dischargeSummary` as an object (it is stored as an object or, on older rows, a JSON string). */
function summaryOf(caseContext: Obj): Obj | null {
  const raw = caseContext.dischargeSummary;
  if (typeof raw === 'string') {
    try {
      return obj(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return obj(raw);
}

export function callPlanSourcesFromCaseContext(caseContext: Obj): CallPlanSources {
  const summary = summaryOf(caseContext);
  const rawText = typeof summary?.rawText === 'string' ? summary.rawText.trim() : '';
  let parsed: CallPlanParsedInput | null = null;
  if (summary) {
    const out: CallPlanParsedInput = {};
    for (const key of PARSED_LIST_KEYS) {
      const list = strings(summary[key]);
      if (list.length > 0) out[key] = list;
    }
    if (Array.isArray(summary.followUpsStructured)) {
      out.followUpsStructured = summary.followUpsStructured
        .map(obj)
        .filter((f): f is Obj => f !== null)
        .map((f) => {
          const pick = (k: string) => (typeof f[k] === 'string' && (f[k] as string).trim() ? (f[k] as string).trim() : undefined);
          return Object.fromEntries(
            (['provider', 'specialty', 'date', 'time', 'location', 'phone'] as const)
              .map((k) => [k, pick(k)] as const)
              .filter(([, v]) => v !== undefined)
          );
        });
    }
    parsed = Object.keys(out).length > 0 ? out : null;
  }
  const confirmedText = CONFIRMED_KEYS.flatMap((key) => strings(caseContext[key]));
  const confirmedWarnings = strings(caseContext.warningSymptoms)
    .flatMap((entry) => entry.split(/\r?\n|;/))
    .map((line) => line.replace(/^\s*[-*\u2022]\s*/, '').trim())
    .filter((line) => line.length > 0);
  return {
    pageTexts: rawText ? [rawText] : [],
    parsed,
    confirmedText,
    confirmedWarnings,
    paperFacts: readCallPlanPaperFacts(caseContext),
  };
}

/** True when there is anything to build a plan from. */
export function hasCallPlanSources(sources: CallPlanSources): boolean {
  return sources.pageTexts.length > 0 || sources.parsed !== null || sources.confirmedText.length > 0;
}

export function readCallPlanConditionOverride(caseContext: Obj): CallPlanConditionOverride | null {
  const o = obj(caseContext.callPlanCondition);
  if (!o || o.by !== 'ra') return null;
  const id = o.whereToGoConditionId;
  if (typeof id !== 'string' || !(WHERE_TO_GO_CONDITION_IDS as readonly string[]).includes(id)) return null;
  return { whereToGoConditionId: id as WhereToGoConditionId, by: 'ra', ...(typeof o.at === 'string' ? { at: o.at } : {}) };
}

/**
 * The RA's override as the plan's condition. RA edits win (the enrollment scan
 * rule): the RA confirmed the group, so its row and bank conditions apply, in
 * the papers' own words when the detector read the same family.
 */
export function conditionFromOverride(
  override: CallPlanConditionOverride,
  detected: CallPlanCondition | null,
  enabledKb: readonly EdKbConditionId[],
  references: Pick<CallPlanReferenceIndex, 'table'>
): CallPlanCondition {
  const row = override.whereToGoConditionId;
  const keyed = keyedKeyForFamily(conditionFamilyOf(row));
  const kb: string[] =
    keyed === row
      ? resolveKbConditions({ edDiagnosis: row, diagnosisText: detected?.label ?? '', enabled: [...enabledKb] })
      : (enabledKb as readonly string[]).includes(row)
        ? [row]
        : [];
  const sameFamily = detected && conditionFamilyOf(detected.whereToGoConditionId) === conditionFamilyOf(row);
  const rowLabel = references.table?.rows.find((r) => r.conditionId === row)?.label.en;
  return {
    label: sameFamily && detected ? detected.label : (rowLabel ?? row),
    kbConditionIds: kb,
    whereToGoConditionId: row,
    source: 'ra_confirmed',
    ...(sameFamily && detected?.quote ? { quote: detected.quote } : {}),
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Obj)
        .sort()
        .map((k) => [k, sortKeys((value as Obj)[k])])
    );
  }
  return value;
}

/** The stored plan's `inputsHash`: the plan is current while this is unchanged. */
export function callPlanInputsHash(input: {
  sources: CallPlanSources;
  override: CallPlanConditionOverride | null;
  references: Pick<CallPlanReferenceIndex, 'versions'>;
  enabledKb: readonly string[];
}): string {
  const canonical = sortKeys({
    v: CALL_PLAN_VERSION,
    prompt: CALL_PLAN_PROMPT_VERSION,
    validator: CALL_PLAN_VALIDATOR_VERSION,
    pages: input.sources.pageTexts,
    parsed: input.sources.parsed,
    confirmed: input.sources.confirmedText,
    paperFacts: input.sources.paperFacts,
    override: input.override ? input.override.whereToGoConditionId : null,
    references: input.references.versions,
    enabledKb: [...input.enabledKb].sort(),
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** A stored value that has the plan's shape (the validator ran when it was built). */
export function isStoredCallPlan(x: unknown): x is CallPlan {
  const p = obj(x);
  if (!p || p.version !== CALL_PLAN_VERSION || typeof p.inputsHash !== 'string') return false;
  const condition = obj(p.condition);
  const warning = obj(p.warningSigns);
  const er = obj(warning?.er);
  const followUp = obj(p.followUp);
  return Boolean(
    condition &&
      typeof condition.label === 'string' &&
      Array.isArray(condition.kbConditionIds) &&
      er &&
      Array.isArray(er.key) &&
      Array.isArray(er.other) &&
      obj(er.action) &&
      Array.isArray(p.medicines) &&
      followUp &&
      Array.isArray(followUp.referrals) &&
      Array.isArray(followUp.appointments) &&
      Array.isArray(obj(p.teachBack)?.topics)
  );
}

/**
 * The conditions a current plan puts on a call, in one place for the ED context
 * builder and the replay: the bank conditions for the knowledge-bank block (the
 * plan's own; none for a generic plan, never the keyed union) and the
 * where-to-go loader's inputs (the plan's row and family; a generic plan has none).
 */
export function callPlanPromptConditions(plan: CallPlan): {
  kbConditionIds: string[];
  whereToGo: { edDiagnosis: ReturnType<typeof keyedKeyForFamily>; kbConditionIds: string[] };
} {
  const row = plan.condition.whereToGoConditionId;
  const keyed = keyedKeyForFamily(conditionFamilyOf(row));
  return {
    kbConditionIds: [...plan.condition.kbConditionIds],
    whereToGo: {
      edDiagnosis: keyed,
      kbConditionIds: [...new Set([...(row && row !== keyed ? [row] : []), ...plan.condition.kbConditionIds])],
    },
  };
}
