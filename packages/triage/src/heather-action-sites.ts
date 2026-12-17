/**
 * Call-site helpers for the Heather action ledger (ADD-A2,
 * FEATURE_ED_TRANSITIONS, off by default).
 *
 * `recordHeatherAction` is the one writer; this module is the one way call
 * sites REACH it. Every site in the product — routing, coordinator booking,
 * coverage confirm, teach-back, the escalation page, the sweeps — goes through
 * `logHeatherAction` (non-handoff verbs) or `logHeatherHandoff` (exceptions),
 * so three rules hold by construction rather than by review:
 *
 *   1. LANE-GATED. Nothing is written unless the patient is on an ED
 *      transitions preset (`isEdTransitionsLanePatient`). HF and WCM study-arm
 *      patients get zero writes even in an org that flipped the flag.
 *   2. NEVER THROWS. `recordHeatherAction` throws on a handoff whose
 *      `proposedAction`/`reason` is malformed or whose free text carries PHI —
 *      correct for a programmer error, fatal if it reaches a live call, a
 *      clinician page, a cron sweep or a tool result. Every call here is
 *      wrapped: a throw is logged loudly and swallowed. The page already
 *      landed; the ledger is bookkeeping and must never be able to undo it.
 *   3. TEMPLATED PROPOSED ACTIONS. A handoff's proposed action comes from
 *      `EXCEPTION_PROPOSED_ACTION_TEMPLATES`, so the navigator queue's copy
 *      has one source and the writer's non-empty invariant cannot be missed.
 *
 * Summaries built here are plain sentences with no names, phones or dates of
 * birth (the writer refuses those) and no clinical inference.
 */

import { createLogger } from '../../common/src/logger';
import { isCareLoopsFlagOn, isCareLoopsLanePatient } from '../../storage/src/lib/care-loops-lane';
import { isEdTransitionsLanePatient } from '../../storage/src/lib/ed-transitions-lane';
import type { HeatherActionRefType } from '../../storage/src/schema';
import {
  EXCEPTION_PROPOSED_ACTION_TEMPLATES,
  type ExceptionReason,
  type ExceptionTemplateVars,
} from './exceptions';
import {
  proposeAction,
  recordHeatherAction,
  type CareLoopProposalAction,
  type RecordHeatherActionInput,
  type RecordHeatherActionDeps,
} from './heather-actions';

const logger = createLogger('heather-action-sites');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * The SYNCHRONOUS flag read, done FIRST at every call site — before the lane
 * lookup, before the name-token read, before anything that touches a database.
 *
 * This is a safety property, not an optimization. These helpers sit on the
 * clinician-paging path, on live voice tool results and in cron sweeps. With
 * FEATURE_ED_TRANSITIONS off the ledger must cost exactly zero I/O, so a
 * flag-off deployment's page timing is byte-for-byte what it was before this
 * branch existed. Same env parse as `coverage-status-tool.isEdTransitionsEnabled`,
 * read here without importing that module (it pulls in three repositories).
 */
function edTransitionsFlagOn(): boolean {
  const raw = process.env.FEATURE_ED_TRANSITIONS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export interface HeatherActionSiteDeps extends RecordHeatherActionDeps {
  /** Injected for tests; the default is the storage-level preset lookup. */
  isOnLane?: (patientId: string) => Promise<boolean>;
  /** Injected for tests; the default is the one writer. */
  record?: typeof recordHeatherAction;
  /** Injected for tests; the default is the synchronous env parse. */
  isFlagOn?: () => boolean;
}

function flagOn(deps?: HeatherActionSiteDeps): boolean {
  try {
    return (deps?.isFlagOn ?? edTransitionsFlagOn)();
  } catch {
    return false;
  }
}

async function onLane(patientId: string, deps?: HeatherActionSiteDeps): Promise<boolean> {
  try {
    return await (deps?.isOnLane ?? isEdTransitionsLanePatient)(patientId);
  } catch {
    return false;
  }
}

/**
 * Patient name tokens for the writer's PHI name check, cached per patient for
 * five minutes so a chatty call does not re-read the row per action.
 *
 * Without these, `findActionPhiViolation` only runs its pattern checks and a
 * summary naming the patient would be written (item 6 of the fix queue). The
 * read happens AFTER the flag and lane gates, so a flag-off or off-lane patient
 * still costs zero I/O, and it is best-effort: a failed read yields no tokens
 * and the pattern checks still run.
 */
const NAME_TOKEN_TTL_MS = 5 * 60_000;
const nameTokenCache = new Map<string, { at: number; tokens: readonly string[] }>();

/** Test seam: drop the cached patient name tokens. */
export function resetNameTokenCacheForTests(): void {
  nameTokenCache.clear();
}

async function patientNameTokens(patientId: string): Promise<readonly string[]> {
  const now = Date.now();
  const cached = nameTokenCache.get(patientId);
  if (cached && now - cached.at < NAME_TOKEN_TTL_MS) return cached.tokens;
  try {
    const { patientRepository } = await import(
      '../../storage/src/repositories/patient-repository'
    );
    const patient = await patientRepository.findById(patientId);
    const tokens = [patient?.firstName, patient?.lastName].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0
    );
    nameTokenCache.set(patientId, { at: now, tokens });
    return tokens;
  } catch {
    // Do NOT cache a failure: the next action re-reads. No tokens means the
    // pattern checks still run; the name check is simply not strengthened.
    return [];
  }
}

/**
 * Deps for the writer, with name tokens supplied unless the caller already
 * provided them (or a loader). Only ever called past the flag + lane gates.
 */
async function withNameTokens(
  patientId: string,
  deps?: HeatherActionSiteDeps
): Promise<HeatherActionSiteDeps> {
  if (deps?.patientNameTokens || deps?.loadPatientNameTokens) return deps;
  return { ...(deps ?? {}), patientNameTokens: await patientNameTokens(patientId) };
}

/**
 * Record a non-handoff verb (`found`, `routed`, `texted`, `booked`, …).
 * Lane-gated, best-effort, never throws. Returns true when a row was written.
 *
 * Call sites may fire this without awaiting it; when they do they must still
 * hold the returned promise (`void logHeatherAction(...)`) so no unhandled
 * rejection can escape — this function resolves rather than rejecting, so a
 * bare `void` call is safe.
 */
export async function logHeatherAction(
  input: RecordHeatherActionInput,
  deps?: HeatherActionSiteDeps
): Promise<boolean> {
  try {
    // Flag FIRST, synchronously: flag off costs zero I/O (no lane lookup, no
    // patient read), so a paging or tool path is untouched when it is off.
    if (!flagOn(deps)) return false;
    if (!(await onLane(input.patientId, deps))) return false;
    const record = deps?.record ?? recordHeatherAction;
    const row = await record(input, await withNameTokens(input.patientId, deps));
    return Boolean(row);
  } catch (error) {
    logger.error('Failed to record a Heather action (non-blocking)', {
      patientId: input.patientId,
      kind: input.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export interface HeatherHandoffInput {
  patientId: string;
  reason: ExceptionReason;
  /** One plain, patient-safe sentence: what happened, no names/phones/DOB. */
  summary: string;
  refType: HeatherActionRefType;
  refId: string;
  /** Template variables for this reason's proposed-action text. */
  vars?: ExceptionTemplateVars;
  /**
   * Set ONLY when the handoff was created during a call or SMS turn, i.e. a
   * transcript is in scope and Heather told the patient a human would follow
   * up. Post-call and sweep-created handoffs leave it null, and the queue
   * shows "patient not yet told".
   */
  transcriptId?: string | null;
  promisedToPatientAt?: Date;
  at?: Date;
  verification?: string;
  outcome?: RecordHeatherActionInput['outcome'];
}

/**
 * Record ONE exception handoff, linked by ref to the escalation or pending
 * item that already exists. Lane-gated, templated, and wrapped so the writer's
 * invariant throws can never break the host path. Returns true when a row was
 * written.
 */
export async function logHeatherHandoff(
  input: HeatherHandoffInput,
  deps?: HeatherActionSiteDeps
): Promise<boolean> {
  try {
    // Flag FIRST, synchronously — see `logHeatherAction`.
    if (!flagOn(deps)) return false;
    if (!(await onLane(input.patientId, deps))) return false;
    const proposedAction = EXCEPTION_PROPOSED_ACTION_TEMPLATES[input.reason](input.vars ?? {});
    const record = deps?.record ?? recordHeatherAction;
    const row = await record(
      {
        patientId: input.patientId,
        transcriptId: input.transcriptId ?? null,
        ...(input.at ? { at: input.at } : {}),
        kind: 'handoff',
        summary: input.summary,
        refType: input.refType,
        refId: input.refId,
        reason: input.reason,
        proposedAction,
        ...(input.promisedToPatientAt ? { promisedToPatientAt: input.promisedToPatientAt } : {}),
        ...(input.verification ? { verification: input.verification } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
      },
      await withNameTokens(input.patientId, deps)
    );
    return Boolean(row);
  } catch (error) {
    // A handoff's invariants (listed reason, non-empty proposed action,
    // de-identified free text) throw at the writer. That is a programmer
    // error, and it is logged as one — but it is swallowed here, because the
    // page, the pending item and the tool result this rides behind have
    // already happened and must not be undone by a bookkeeping failure.
    logger.error('Failed to record a Heather handoff (non-blocking)', {
      patientId: input.patientId,
      reason: input.reason,
      refType: input.refType,
      refId: input.refId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Close the loop (C2.4): care-loop call sites.
//
// Same three rules as above — templated text, a handoff needs an
// EXCEPTION_REASONS reason and a non-empty templated proposed action, the writer
// refuses name/phone/DOB-shaped text — but gated on FEATURE_CARE_LOOPS + the
// care-loops lane instead of the ED lane, and they resolve to the inserted
// row's id (or null) so the loop worker can await the id when a transition
// needs it (handed_off requires the handoff row id) and fire-and-forget
// otherwise. They never throw.
// ─────────────────────────────────────────────────────────────────────────────

async function careLoopGate(patientId: string, deps?: HeatherActionSiteDeps): Promise<boolean> {
  try {
    if (!(deps?.isFlagOn ?? isCareLoopsFlagOn)()) return false;
    return await (deps?.isOnLane ?? ((id: string) => isCareLoopsLanePatient(id)))(patientId);
  } catch {
    return false;
  }
}

/** The writer's own flag gate is the ED flag; care-loop rows pass their own (already checked) gate. */
function careLoopWriterDeps(deps: HeatherActionSiteDeps): HeatherActionSiteDeps {
  return { ...deps, isEnabled: () => true };
}

export interface CareLoopActionInput extends Omit<RecordHeatherActionInput, 'refType' | 'refId' | 'reason' | 'proposedAction'> {
  loopId: string;
}

/** Record a non-handoff verb for a care loop. Resolves to the row id, or null. */
export async function logCareLoopAction(input: CareLoopActionInput, deps?: HeatherActionSiteDeps): Promise<string | null> {
  try {
    if (input.kind === 'handoff') throw new Error('logCareLoopAction: use logCareLoopHandoff for handoffs');
    if (!(await careLoopGate(input.patientId, deps))) return null;
    const { loopId, ...rest } = input;
    const record = deps?.record ?? recordHeatherAction;
    const row = await record(
      { ...rest, refType: 'care_loop', refId: loopId },
      careLoopWriterDeps(await withNameTokens(input.patientId, deps))
    );
    return row?.id ?? null;
  } catch (error) {
    logger.error('Failed to record a care loop action (non-blocking)', {
      patientId: input.patientId,
      kind: input.kind,
      loopId: input.loopId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface CareLoopHandoffInput {
  patientId: string;
  loopId: string;
  reason: ExceptionReason;
  /** One plain, patient-safe sentence: what happened, no names/phones/DOB. */
  summary: string;
  vars?: ExceptionTemplateVars;
  transcriptId?: string | null;
  at?: Date;
  verification?: string;
}

/** Record ONE care-loop handoff (the only thing that reaches a navigator). Resolves to the row id, or null. */
export async function logCareLoopHandoff(input: CareLoopHandoffInput, deps?: HeatherActionSiteDeps): Promise<string | null> {
  try {
    if (!(await careLoopGate(input.patientId, deps))) return null;
    const proposedAction = EXCEPTION_PROPOSED_ACTION_TEMPLATES[input.reason](input.vars ?? {});
    const record = deps?.record ?? recordHeatherAction;
    const row = await record(
      {
        patientId: input.patientId,
        transcriptId: input.transcriptId ?? null,
        ...(input.at ? { at: input.at } : {}),
        kind: 'handoff',
        summary: input.summary,
        refType: 'care_loop',
        refId: input.loopId,
        reason: input.reason,
        proposedAction,
        ...(input.verification ? { verification: input.verification } : {}),
      },
      careLoopWriterDeps(await withNameTokens(input.patientId, deps))
    );
    return row?.id ?? null;
  } catch (error) {
    logger.error('Failed to record a care loop handoff (non-blocking)', {
      patientId: input.patientId,
      reason: input.reason,
      loopId: input.loopId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface CareLoopProposalInput {
  patientId: string;
  loopId: string;
  action: CareLoopProposalAction;
  /** Plain, templated sentence shown on the approval button's card. */
  summary: string;
  kind?: RecordHeatherActionInput['kind'];
  transcriptId?: string | null;
}

/** A one-tap proposal for a care-loop step (awaiting_approval). Resolves to the row id, or null. */
export async function logCareLoopProposal(
  input: CareLoopProposalInput,
  deps?: HeatherActionSiteDeps & { propose?: typeof proposeAction }
): Promise<string | null> {
  try {
    if (!(await careLoopGate(input.patientId, deps))) return null;
    const propose = deps?.propose ?? proposeAction;
    const row = await propose(
      {
        patientId: input.patientId,
        transcriptId: input.transcriptId ?? null,
        kind: input.kind ?? 'routed',
        summary: input.summary,
        refType: 'care_loop',
        refId: input.loopId,
        execution: { type: 'care_loop', action: input.action, loopId: input.loopId },
      },
      { ...(deps ?? {}), isEnabled: () => true }
    );
    return row?.id ?? null;
  } catch (error) {
    logger.error('Failed to propose a care loop action (non-blocking)', {
      patientId: input.patientId,
      action: input.action,
      loopId: input.loopId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
