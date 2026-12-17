/**
 * Papers-first call plan (WS-D, FEATURE_ED_CALL_PLAN, PLAN 6.4.1): the one
 * side-effect runner. It builds and stores `caseContext.callPlan`, stores the
 * RA's condition override `caseContext.callPlanCondition`, and reads the stored
 * plan for a call.
 *
 * Rules:
 * - Gate order, every entry point: the flag (no I/O when off) -> the org in
 *   `edCallPlanOrgSlugs()` -> an ED patient. Never widened to WCM before O9.
 * - Never throws. Every write goes through `patientRepository.writeCallPlanCas`
 *   (compare-and-set on the whole caseContext string; ONE_WRITER_RULES), so a
 *   concurrent edit is never overwritten.
 * - Never a model call on the way to a call: a missing plan (never built) means
 *   the call keeps today's keyed module and a rebuild runs in the background. A
 *   stale or malformed stored plan is checked again, now, against the papers on
 *   the record (the validator, no model) and that plan is used while the rebuild
 *   runs (R3 F-13), so the keyed pick never comes back for a plan that read the
 *   papers differently.
 * - A rebuild is skipped when the stored plan's inputs hash still matches, runs
 *   once at a time per patient, and backs off after a failure.
 * - Logs carry ids, counts and fixed codes only (the papers are PHI).
 */
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from '../feature-flags';
import { edCallPlanOrgSlugs } from '../../../../../packages/triage/src/ed-pilot/settings';
import type { CallPlan } from '../../../../../packages/triage/src/call-plan/types';
import type { CallPlanReferenceIndex } from '../../../../../packages/triage/src/call-plan/inputs';
import { conditionFamilyOf, keyedKeyForFamily } from '../../../../../packages/triage/src/call-plan/words';
import type { WhereToGoConditionId } from '../../../../../packages/triage/src/where-to-go/types';
import { isEdDiagnosisKey, type EdDiagnosisModule } from '../ed-diagnosis-modules';
import { resolveEdKnowledgeSite, type EdKbConditionId } from '../ed-knowledge';
import { buildCallPlan, startedMedicines, type CallPlanChatPort, type CallPlanLogFields } from './build';
import { validateCallPlan } from '../../../../../packages/triage/src/call-plan/validate';
import { detectCallPlanCondition } from './detect-condition';
import { loadCallPlanReferences } from './references-loader';
import {
  callPlanInputsHash,
  callPlanSourcesFromCaseContext,
  conditionFromOverride,
  hasCallPlanSources,
  isStoredCallPlan,
  readCallPlanConditionOverride,
  type CallPlanConditionOverride,
} from './sources';
import { callPlanToEdModule } from './to-module';

export interface CallPlanPatient {
  id: string;
  phone?: string | null;
  organizationId?: string | null;
  edDiagnosis?: string | null;
  conditionRoute?: string | null;
  caseContext?: string | null;
}

export interface CallPlanRunnerDeps {
  findPatient(id: string): Promise<CallPlanPatient | null | undefined>;
  findOrgSlug(organizationId: string): Promise<string | null>;
  /** Compare-and-set on the whole caseContext string. */
  writeCaseContextCas(patientId: string, expected: string | null, next: string): Promise<boolean>;
  chat: CallPlanChatPort;
  references(): CallPlanReferenceIndex;
  enabledKb(orgSlug: string | null): EdKbConditionId[];
  isEdPatient(patient: CallPlanPatient): boolean;
  now(): Date;
  log(event: string, fields: CallPlanLogFields): void;
}

function defaultDeps(): CallPlanRunnerDeps {
  return {
    findPatient: async (id) => {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      const p = await patientRepository.findById(id);
      return p
        ? {
            id: p.id,
            phone: p.phone ?? null,
            organizationId: p.organizationId ?? null,
            edDiagnosis: p.edDiagnosis ?? null,
            conditionRoute: p.conditionRoute ?? null,
            caseContext: p.caseContext ?? null,
          }
        : null;
    },
    findOrgSlug: async (organizationId) => {
      const { organizationRepository } = await import('../../../../../packages/storage/src/repositories/organization-repository');
      const org = await organizationRepository.getById(organizationId).catch(() => null);
      return org?.slug ?? null;
    },
    writeCaseContextCas: async (patientId, expected, next) => {
      const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
      return patientRepository.writeCallPlanCas(patientId, expected, next);
    },
    chat: async (request) => {
      const { realCallPlanChat } = await import('./ports');
      return realCallPlanChat(request);
    },
    references: () => loadCallPlanReferences(),
    enabledKb: (orgSlug) => resolveEdKnowledgeSite(orgSlug).enabled,
    // The same rule as isEdPatientRecord (ed-discharge-context.ts), inlined so this
    // module does not import the context builder that imports it.
    isEdPatient: (patient) =>
      isEdDiagnosisKey(patient.edDiagnosis) || (isEdDischargeProtocolEnabled() && patient.conditionRoute === 'general'),
    now: () => new Date(),
    log: (event, fields) => {
      void import('../../../../../packages/common/src/logger')
        .then(({ createLogger }) => createLogger('call-plan').info(`call plan ${event}`, { ...fields, callflowEvent: `call_plan.${event}` }))
        .catch(() => undefined);
    },
  };
}

function resolveDeps(overrides: Partial<CallPlanRunnerDeps>): CallPlanRunnerDeps {
  return { ...defaultDeps(), ...overrides };
}

/** FEATURE_ED_CALL_PLAN, read on every call (no caching). */
export function isCallPlanFeatureOn(): boolean {
  return isFeatureEnabled('FEATURE_ED_CALL_PLAN');
}

/** The org may run the call plan (ED_CALL_PLAN_ORG_SLUGS, default demo and clinical-studio). */
export function isCallPlanOrgAllowed(orgSlug: string | null | undefined): boolean {
  return Boolean(orgSlug) && edCallPlanOrgSlugs().has(String(orgSlug).trim().toLowerCase());
}

type Obj = Record<string, unknown>;

/** caseContext as an object; null when it is free text (never written over). */
function parseCaseContext(raw: string | null | undefined): Obj | null {
  if (raw === null || raw === undefined || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Obj) : null;
  } catch {
    return null;
  }
}

type GateResult =
  | { ok: true; patient: CallPlanPatient; orgSlug: string; caseContext: Obj; raw: string | null }
  | { ok: false; reason: 'flag_off' | 'no_patient' | 'org_not_allowed' | 'not_ed' | 'case_context_not_json' };

async function gate(deps: CallPlanRunnerDeps, patientOrId: CallPlanPatient | string): Promise<GateResult> {
  if (!isCallPlanFeatureOn()) return { ok: false, reason: 'flag_off' };
  const patient = typeof patientOrId === 'string' ? await deps.findPatient(patientOrId) : patientOrId;
  if (!patient) return { ok: false, reason: 'no_patient' };
  const orgSlug = patient.organizationId ? await deps.findOrgSlug(patient.organizationId) : null;
  if (!isCallPlanOrgAllowed(orgSlug)) return { ok: false, reason: 'org_not_allowed' };
  if (!deps.isEdPatient(patient)) return { ok: false, reason: 'not_ed' };
  const raw = patient.caseContext ?? null;
  const caseContext = parseCaseContext(raw);
  if (!caseContext) return { ok: false, reason: 'case_context_not_json' };
  return { ok: true, patient, orgSlug: orgSlug!, caseContext, raw };
}

function currentHash(deps: CallPlanRunnerDeps, caseContext: Obj, orgSlug: string): {
  hash: string;
  sources: ReturnType<typeof callPlanSourcesFromCaseContext>;
  override: CallPlanConditionOverride | null;
  references: CallPlanReferenceIndex;
  enabledKb: EdKbConditionId[];
} {
  const sources = callPlanSourcesFromCaseContext(caseContext);
  const override = readCallPlanConditionOverride(caseContext);
  const references = deps.references();
  const enabledKb = deps.enabledKb(orgSlug);
  return { hash: callPlanInputsHash({ sources, override, references, enabledKb }), sources, override, references, enabledKb };
}

// ----------------------------------------------------------------------------
// The one writer
// ----------------------------------------------------------------------------

async function writeCaseContextKey(
  deps: CallPlanRunnerDeps,
  patientId: string,
  raw: string | null,
  apply: (caseContext: Obj) => Obj | null
): Promise<'stored' | 'conflict' | 'not_json' | 'skipped'> {
  let expected = raw;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const caseContext = parseCaseContext(expected);
    if (!caseContext) return 'not_json';
    const next = apply(caseContext);
    if (!next) return 'skipped';
    if (await deps.writeCaseContextCas(patientId, expected, JSON.stringify(next))) return 'stored';
    expected = (await deps.findPatient(patientId))?.caseContext ?? null;
  }
  return 'conflict';
}

/**
 * Store a built plan, only while the caseContext it was built from is still the
 * one on the record (its hash still matches).
 */
async function storeCallPlan(
  deps: CallPlanRunnerDeps,
  patientId: string,
  raw: string | null,
  plan: CallPlan,
  orgSlug: string
): Promise<'stored' | 'conflict' | 'not_json' | 'skipped'> {
  return writeCaseContextKey(deps, patientId, raw, (caseContext) => {
    if (currentHash(deps, caseContext, orgSlug).hash !== plan.inputsHash) return null;
    return { ...caseContext, callPlan: plan };
  });
}

// ----------------------------------------------------------------------------
// Rebuild
// ----------------------------------------------------------------------------

export type CallPlanTrigger = 'enrollment_scan' | 'upload' | 'call' | 'condition_change';

export type CallPlanRunOutcome =
  | 'flag_off'
  | 'no_patient'
  | 'org_not_allowed'
  | 'not_ed'
  | 'case_context_not_json'
  | 'no_papers'
  | 'fresh'
  | 'build_failed'
  | 'stored'
  | 'conflict'
  | 'skipped'
  | 'not_json'
  | 'error';

export interface RebuildOptions {
  trigger: CallPlanTrigger;
  /**
   * The page texts the enrollment scan read, before it clears them. Extra
   * checking material for the validator; not part of the stored hash.
   */
  pageTexts?: readonly string[];
}

/** Build and store the plan for one patient. Never throws. */
export async function rebuildCallPlanForPatient(
  patientId: string,
  options: RebuildOptions,
  overrides: Partial<CallPlanRunnerDeps> = {}
): Promise<CallPlanRunOutcome> {
  if (!isCallPlanFeatureOn()) return 'flag_off';
  const deps = resolveDeps(overrides);
  try {
    const g = await gate(deps, patientId);
    if (!g.ok) return g.reason;
    const { hash, sources, override, references, enabledKb } = currentHash(deps, g.caseContext, g.orgSlug);
    if (!hasCallPlanSources(sources)) return 'no_papers';
    const stored = g.caseContext.callPlan;
    if (isStoredCallPlan(stored) && stored.inputsHash === hash) return 'fresh';

    const pageTexts = options.pageTexts && options.pageTexts.length > 0 ? [...options.pageTexts] : sources.pageTexts;
    const papers = {
      pageTexts,
      confirmedText: sources.confirmedText,
      confirmedWarnings: sources.confirmedWarnings,
      parsed: sources.parsed,
      paperFacts: sources.paperFacts,
    };
    let condition: ReturnType<typeof detectCallPlanCondition> | undefined;
    if (override) {
      const detected = detectCallPlanCondition({
        pageTexts: [...pageTexts, ...sources.confirmedText],
        diagnoses: sources.parsed?.diagnoses,
        medicinesStarted: sources.parsed?.medicationsToStart,
        enabledKb,
      });
      condition = conditionFromOverride(override, detected, enabledKb, references);
    }
    const built = await buildCallPlan(
      {
        papers,
        references,
        enabledKb,
        patientPhones: g.patient.phone ? [g.patient.phone] : [],
        now: deps.now(),
        inputsHash: hash,
        ...(condition ? { condition } : {}),
      },
      { chat: deps.chat, log: deps.log }
    );
    if (!built) return 'build_failed';
    const outcome = await storeCallPlan(deps, patientId, g.raw, built.plan, g.orgSlug);
    deps.log('stored', {
      patientId,
      trigger: options.trigger,
      outcome,
      violations: built.violations,
      generic: built.plan.condition.whereToGoConditionId === null,
      needsRaReview: built.plan.needsRaReview,
    });
    return outcome;
  } catch {
    deps.log('failed', { patientId, trigger: options.trigger, reason: 'internal' });
    return 'error';
  }
}

const inFlight = new Map<string, Promise<CallPlanRunOutcome>>();
/**
 * R2 P2-12: at most one queued follow-up per patient. A request that lands while
 * a build runs (an upload during the scan's build) is kept here and started when
 * that build ends; it reads the record again, so a follow-up with nothing new
 * returns 'fresh' with no model call.
 */
const queued = new Map<string, { options: RebuildOptions; overrides: Partial<CallPlanRunnerDeps> }>();
const failedAt = new Map<string, number>();
/** After a failed build, the call-time trigger waits this long before trying again. */
export const CALL_PLAN_RETRY_AFTER_MS = 30 * 60 * 1000;

/** Drop back-off entries that have run out (R2 P2-12: the map never grows without bound). */
function pruneFailedAt(nowMs: number): void {
  for (const [id, at] of failedAt) if (nowMs - at >= CALL_PLAN_RETRY_AFTER_MS) failedAt.delete(id);
}

/** Fold a newer request into the queued one: an upload or scan trigger wins over a call, the newest page texts win. */
function mergeQueued(previous: RebuildOptions | undefined, next: RebuildOptions): RebuildOptions {
  if (!previous) return next;
  const trigger = next.trigger === 'call' ? previous.trigger : next.trigger;
  const pageTexts = next.pageTexts && next.pageTexts.length > 0 ? next.pageTexts : previous.pageTexts;
  return { trigger, ...(pageTexts && pageTexts.length > 0 ? { pageTexts } : {}) };
}

/**
 * Fire-and-forget rebuild: flag first (nothing at all when off), one at a time
 * per patient with one queued follow-up, and after a failure the call-time
 * trigger backs off. Returns the running promise for tests; callers do not
 * await it.
 *
 * The model call is not aborted when the builder's timeout fires: the client
 * (packages/models OpenAIClient) takes no abort signal, so a timed-out request
 * runs to its end and its answer is discarded.
 */
export function requestCallPlanRebuild(
  patientId: string,
  options: RebuildOptions,
  overrides: Partial<CallPlanRunnerDeps> = {}
): Promise<CallPlanRunOutcome> | null {
  if (!isCallPlanFeatureOn()) return null;
  const nowMs = (overrides.now ?? (() => new Date()))().getTime();
  pruneFailedAt(nowMs);
  const running = inFlight.get(patientId);
  if (running) {
    queued.set(patientId, { options: mergeQueued(queued.get(patientId)?.options, options), overrides });
    return running;
  }
  if (options.trigger === 'call' && failedAt.has(patientId)) return null;
  const work = rebuildCallPlanForPatient(patientId, options, overrides)
    .then((outcome) => {
      if (outcome === 'build_failed' || outcome === 'error') failedAt.set(patientId, nowMs);
      else failedAt.delete(patientId);
      return outcome;
    })
    .catch(() => 'error' as const)
    .finally(() => {
      inFlight.delete(patientId);
      const next = queued.get(patientId);
      if (next) {
        queued.delete(patientId);
        void requestCallPlanRebuild(patientId, next.options, next.overrides);
      }
    });
  inFlight.set(patientId, work);
  return work;
}

/** Test seam. */
export function resetCallPlanRunnerState(): void {
  inFlight.clear();
  queued.clear();
  failedAt.clear();
}

// ----------------------------------------------------------------------------
// The RA's condition override
// ----------------------------------------------------------------------------

/**
 * Store (or clear, with null) the RA's condition override and rebuild. RA edits
 * win, the enrollment scan's rule. Never throws.
 */
export async function setCallPlanConditionOverride(
  patientId: string,
  whereToGoConditionId: WhereToGoConditionId | null,
  overrides: Partial<CallPlanRunnerDeps> = {}
): Promise<CallPlanRunOutcome> {
  if (!isCallPlanFeatureOn()) return 'flag_off';
  const deps = resolveDeps(overrides);
  try {
    const g = await gate(deps, patientId);
    if (!g.ok) return g.reason;
    const at = deps.now().toISOString();
    const outcome = await writeCaseContextKey(deps, patientId, g.raw, (caseContext) => {
      const rest: Obj = { ...caseContext };
      delete rest.callPlanCondition;
      return whereToGoConditionId ? { ...rest, callPlanCondition: { whereToGoConditionId, by: 'ra', at } } : rest;
    });
    if (outcome === 'stored') void requestCallPlanRebuild(patientId, { trigger: 'condition_change' }, overrides);
    deps.log('condition_override', { patientId, outcome, cleared: whereToGoConditionId === null });
    return outcome;
  } catch {
    return 'error';
  }
}

// ----------------------------------------------------------------------------
// Call-time read (never a model call)
// ----------------------------------------------------------------------------

export type ActiveCallPlanRead =
  | {
      active: true;
      plan: CallPlan;
      module: EdDiagnosisModule;
      references: CallPlanReferenceIndex;
      /**
       * Set when this call does not use a current stored plan: 'stale' or
       * 'invalid' = the stored plan checked again (R3 F-13); 'paper_only' = no
       * usable stored plan and the papers read a different condition than the
       * keyed pick, so a plan from the papers and the table alone (R1 WSD-P1-1).
       */
      fallback?: 'stale' | 'invalid' | 'paper_only';
    }
  | {
      active: false;
      reason:
        | 'flag_off'
        | 'no_patient'
        | 'org_not_allowed'
        | 'not_ed'
        | 'case_context_not_json'
        | 'no_papers'
        | 'missing'
        | 'invalid'
        | 'stale'
        | 'no_module'
        | 'error';
    };

/**
 * R3 F-13: a stored plan that is stale (a deploy bumped the prompt or reference
 * versions, the papers or the RA's pick changed) or no longer has the plan's
 * shape, run through the validator again against the papers on the record now,
 * with the same condition rule as a rebuild. No model. Whatever is no longer on
 * the papers is dropped (the safe direction). Null when nothing is usable.
 */
/** The papers on the record and the condition a rebuild would use (the RA's override wins). */
function papersAndCondition(current: ReturnType<typeof currentHash>) {
  const { sources, override, references, enabledKb } = current;
  const papers = {
    pageTexts: sources.pageTexts,
    confirmedText: sources.confirmedText,
    confirmedWarnings: sources.confirmedWarnings,
    parsed: sources.parsed,
    paperFacts: sources.paperFacts,
  };
  const detected = detectCallPlanCondition({
    pageTexts: [...papers.pageTexts, ...papers.confirmedText],
    diagnoses: sources.parsed?.diagnoses,
    medicinesStarted: startedMedicines(papers),
    enabledKb,
  });
  return { papers, condition: override ? conditionFromOverride(override, detected, enabledKb, references) : detected };
}

function revalidateStoredPlan(
  g: Extract<GateResult, { ok: true }>,
  current: ReturnType<typeof currentHash>,
  stored: unknown
): { plan: CallPlan; violations: number } | null {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const { papers, condition } = papersAndCondition(current);
  const s = stored as Record<string, unknown>;
  const result = validateCallPlan({
    candidate: stored,
    papers,
    references: current.references,
    detected: condition,
    patientPhones: g.patient.phone ? [g.patient.phone] : [],
    meta: {
      // The stored hash, never the current one: this plan is never current.
      inputsHash: typeof s.inputsHash === 'string' ? s.inputsHash : `revalidated:${current.hash}`,
      builtAt: typeof s.builtAt === 'string' ? s.builtAt : new Date(0).toISOString(),
      model: typeof s.model === 'string' ? s.model : 'unknown',
    },
  });
  return result.plan ? { plan: result.plan, violations: result.violations } : null;
}

/**
 * R1 WSD-P1-1: a plan from the papers and the table alone, with no model: the
 * validator over an empty candidate fills every required part from the papers
 * and the table (the condition, the warning signs, the follow-up line). Used for
 * a call while no usable stored plan exists (building, failed, never built) when
 * the papers read a different condition than the keyed pick.
 */
function paperOnlyPlan(g: Extract<GateResult, { ok: true }>, current: ReturnType<typeof currentHash>, now: Date): CallPlan | null {
  const { papers, condition } = papersAndCondition(current);
  if (!condition) return null;
  return validateCallPlan({
    candidate: {},
    papers,
    references: current.references,
    detected: condition,
    patientPhones: g.patient.phone ? [g.patient.phone] : [],
    meta: { inputsHash: `paper-only:${current.hash}`, builtAt: now.toISOString(), model: 'none' },
  }).plan;
}

/** The keyed module this plan's condition stands under; null for a generic plan. */
function keyedKeyOf(plan: CallPlan): string | null {
  return keyedKeyForFamily(conditionFamilyOf(plan.condition.whereToGoConditionId));
}

/**
 * The plan for a call. A current stored plan is used as it is. Otherwise a
 * background rebuild starts (never a model call here) and, for this call:
 * - a stale or malformed stored plan is checked again against the papers (R3
 *   F-13) and used, unless nothing of it survived (no warning sign) and it reads
 *   the same condition as the keyed pick, where the keyed module says more;
 * - with no usable stored plan (building, failed, never built), when the papers
 *   read a different condition than the keyed pick, a plan from the papers and
 *   the table alone (R1 WSD-P1-1), so a headache paper enrolled as infection
 *   never hears the infection module, even in the first call;
 * - otherwise the keyed module, as today (the papers agree with the pick, or
 *   nothing on them can be read).
 */
export async function readActiveCallPlan(
  patient: CallPlanPatient,
  overrides: Partial<CallPlanRunnerDeps> = {}
): Promise<ActiveCallPlanRead> {
  if (!isCallPlanFeatureOn()) return { active: false, reason: 'flag_off' };
  const deps = resolveDeps(overrides);
  try {
    const g = await gate(deps, patient);
    if (!g.ok) return { active: false, reason: g.reason };
    const current = currentHash(deps, g.caseContext, g.orgSlug);
    const { hash, sources, references } = current;
    const stored = g.caseContext.callPlan;
    const present = stored !== undefined && stored !== null;
    if (present && isStoredCallPlan(stored) && stored.inputsHash === hash) {
      const module = callPlanToEdModule(stored, { references });
      if (!module) return { active: false, reason: 'no_module' };
      return { active: true, plan: stored, module, references };
    }
    if (!hasCallPlanSources(sources)) return { active: false, reason: present ? 'stale' : 'no_papers' };
    const reason = !present ? ('missing' as const) : isStoredCallPlan(stored) ? ('stale' as const) : ('invalid' as const);
    void requestCallPlanRebuild(patient.id, { trigger: 'call' }, overrides);
    const keyedPick = isEdDiagnosisKey(patient.edDiagnosis) ? patient.edDiagnosis : null;

    if (present) {
      const checked = revalidateStoredPlan(g, current, stored);
      const module = checked ? callPlanToEdModule(checked.plan, { references }) : null;
      const signs = checked ? checked.plan.warningSigns.er.key.length + checked.plan.warningSigns.er.other.length : 0;
      const sameAsKeyed = checked !== null && keyedPick !== null && keyedKeyOf(checked.plan) === keyedPick;
      const use = Boolean(checked && module) && (signs > 0 || !sameAsKeyed);
      deps.log('fallback_plan_read', { patientId: patient.id, reason, used: use, violations: checked?.violations ?? 0 });
      if (use && checked && module) {
        return { active: true, plan: checked.plan, module, references, fallback: reason === 'stale' ? 'stale' : 'invalid' };
      }
    }

    const paperOnly = paperOnlyPlan(g, current, deps.now());
    const disagrees = paperOnly !== null && keyedPick !== null && keyedKeyOf(paperOnly) !== keyedPick;
    const module = paperOnly && disagrees ? callPlanToEdModule(paperOnly, { references }) : null;
    deps.log('fallback_plan_read', { patientId: patient.id, reason, used: Boolean(module), paperOnly: true });
    if (paperOnly && module) return { active: true, plan: paperOnly, module, references, fallback: 'paper_only' };
    return { active: false, reason };
  } catch {
    return { active: false, reason: 'error' };
  }
}

/**
 * The keyed-diagnosis key a call with an active plan stands under, for the
 * teach-back row stamp and the approved-content folder: the plan's family
 * (abdominal, chest, infection) or null for a generic plan. undefined = no
 * active plan, so the caller keeps the patient's own `edDiagnosis`.
 */
export async function callPlanDiagnosisKeyFor(
  patient: CallPlanPatient,
  overrides: Partial<CallPlanRunnerDeps> = {}
): Promise<string | null | undefined> {
  if (!isCallPlanFeatureOn()) return undefined;
  const read = await readActiveCallPlan(patient, overrides);
  if (!read.active) return undefined;
  return keyedKeyForFamily(conditionFamilyOf(read.plan.condition.whereToGoConditionId));
}
