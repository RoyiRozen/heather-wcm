/**
 * Heather action ledger (0105 ADD-A1, FEATURE_ED_TRANSITIONS, off by default).
 *
 * THE ONE WRITER. `heather_actions` rows are inserted ONLY here, through
 * `recordHeatherAction` (and its thin wrappers `proposeAction`,
 * `approveAction`, `markActionExecuted`). Every place that acts — routing,
 * coordinator booking, SMS resource sends, re-teach, coverage confirm,
 * escalation paging — calls this module. Never insert from a route or any
 * other repository call.
 *
 * `promise_kept_at` has its own single setter here too: `markPromiseKept`,
 * called from the existing close paths (`pendingItemRepository` close,
 * `escalationRepository` review/confirm). Do not add a second close path.
 *
 * With the flag off, `recordHeatherAction` is a no-op that returns null — no
 * row is written, no exception is thrown for a disabled feature. A DB
 * failure on a non-handoff action never throws either (logged and
 * swallowed), so a best-effort action-log write can never break a call or
 * SMS path. A `handoff` row is different: its invariants (a non-empty
 * `proposedAction`, a `reason` drawn from `EXCEPTION_REASONS`) are asserted
 * in code and DO throw — a handoff missing either is a programmer error,
 * not a runtime condition to swallow, because every navigator-queue row
 * must have both by construction.
 */
import { createLogger } from '../../common/src/logger';
/**
 * TYPE-ONLY at module scope, loaded lazily at call time (`actionRepository()`).
 *
 * The repository module reaches the Drizzle client at import time, which logs
 * "DATABASE_URL is not set" to stderr in any process that has no database —
 * including the PURE ED episode simulation, which imports only
 * `validateHeatherActionInput` from this file. Importing a pure validator must
 * have no side effects, so the value import happens inside the writers instead.
 */
import type { heatherActionRepository } from '../../storage/src/repositories/heather-action-repository';
import type {
  ActivityType,
  HeatherAction,
  HeatherActionActor,
  HeatherActionKind,
  HeatherActionOutcome,
  HeatherActionRefType,
  NewHeatherAction,
} from '../../storage/src/schema';
import { EXCEPTION_REASONS, type ExceptionReason, isExceptionReason } from './exceptions';

const logger = createLogger('heather-actions');

/**
 * The real repository, resolved on first use. Every writer below awaits this
 * instead of closing over a module-scope import, so `import
 * { validateHeatherActionInput }` stays side-effect free.
 */
async function actionRepository(): Promise<typeof heatherActionRepository> {
  const module = await import('../../storage/src/repositories/heather-action-repository');
  return module.heatherActionRepository;
}

/**
 * The flag read, also lazy: `isEdTransitionsEnabled` is a pure env parse, but
 * it lives in `coverage-status-tool`, which imports three repositories at
 * module scope. There is still exactly ONE parse of FEATURE_ED_TRANSITIONS in
 * triage — it is just reached at call time rather than at import time.
 */
async function edTransitionsEnabled(): Promise<boolean> {
  const module = await import('./coverage-status-tool');
  return module.isEdTransitionsEnabled();
}

/**
 * The ledger also records the WCM ED pilot's activity under
 * FEATURE_ED_EPISODE_TRACKING (pilot-allowed), without switching on the
 * transitions lane. Callers for that flag pass `isEnabled` explicitly.
 */
export function isEdEpisodeTrackingEnabled(): boolean {
  const raw = process.env.FEATURE_ED_EPISODE_TRACKING;
  return !!raw && ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/**
 * ED transitions G4 — the live-reasoning seam.
 *
 * The reasoning pane must show EXACTLY the `summary` the row stores, whichever
 * of the many call sites recorded it. Publishing from each call site would put
 * that guarantee on every future site's reviewer; publishing from here puts it
 * on the writer, where the row and its text already are. The listener is
 * invoked once per SUCCESSFUL insert, with the persisted row, and is
 * fire-and-forget: it is called after the write, never awaited, and every
 * throw or rejection it produces is swallowed. A pane is a view; it can never
 * cost a call, an SMS or a ledger row.
 *
 * `apps/api/src/lib/live-reasoning.ts` registers itself once at server start.
 * Registering is idempotent (last writer wins); `null` unregisters, which is
 * what tests use so no listener leaks between suites.
 */
export type HeatherActionListener = (action: HeatherAction) => void | Promise<void>;

let actionListener: HeatherActionListener | null = null;

export function setHeatherActionListener(listener: HeatherActionListener | null): void {
  actionListener = listener;
}

/** Invoke the listener without ever letting it reach the caller. */
function notifyActionListener(action: HeatherAction): void {
  const listener = actionListener;
  if (!listener) return;
  try {
    const result = listener(action);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      void (result as Promise<void>).catch((error) => {
        logger.warn('Heather action listener rejected (non-blocking)', {
          actionId: action.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  } catch (error) {
    logger.warn('Heather action listener threw (non-blocking)', {
      actionId: action.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export const ACTION_KINDS: readonly HeatherActionKind[] = [
  'found',
  'explained',
  'confirmed',
  'routed',
  'texted',
  'booked',
  'rescheduled',
  'verified',
  'paged',
  'handoff',
  'closed',
] as const;

const ACTION_KIND_SET = new Set<string>(ACTION_KINDS);

const ACTION_ACTORS: readonly HeatherActionActor[] = [
  'heather',
  'system',
  'navigator',
  'patient',
] as const;
const ACTION_ACTOR_SET = new Set<string>(ACTION_ACTORS);

const ACTION_OUTCOMES: readonly HeatherActionOutcome[] = [
  'done',
  'pending_verification',
  'verified',
  'failed',
  'superseded',
  'awaiting_approval',
  'approved',
] as const;
const ACTION_OUTCOME_SET = new Set<string>(ACTION_OUTCOMES);

export interface RecordHeatherActionInput {
  patientId: string;
  transcriptId?: string | null;
  at?: Date;
  kind: HeatherActionKind;
  actor?: HeatherActionActor;
  summary: string;
  refType?: HeatherActionRefType;
  refId?: string;
  outcome?: HeatherActionOutcome;
  verification?: string;
  /** kind=handoff only: must be one of EXCEPTION_REASONS. */
  reason?: ExceptionReason | string;
  /** kind=handoff only: required, non-empty. */
  proposedAction?: string;
  promisedToPatientAt?: Date;
  /**
   * Billing-ready activity fields (0111). Recorded only — no code, claim or
   * eligibility logic reads them (see docs/billing-readiness.md).
   */
  actorType?: 'AI' | 'HUMAN';
  activityType?: ActivityType;
  startedAt?: Date;
  endedAt?: Date;
  linkedTurnRefs?: string[];
  consentFlags?: Record<string, boolean>;
}

export interface RecordHeatherActionDeps {
  repository?: Pick<typeof heatherActionRepository, 'insert'>;
  isEnabled?: () => boolean;
  /**
   * The patient's name tokens (first/last), so the writer can refuse a free-text
   * field that names them. Supply them directly, or a loader; when neither is
   * given the name check is skipped (the pattern checks below still run).
   */
  patientNameTokens?: readonly string[];
  loadPatientNameTokens?: (patientId: string) => Promise<readonly string[]>;
}

/**
 * PHI patterns forbidden in a free-text action field. These are the SAME shapes
 * the weekly evidence pack's PHI lint asserts are absent from a rendered
 * payload — enforced here, at the writer, because the episode receipt renders
 * `summary` / `proposedAction` / `verification` verbatim. De-identification
 * that only holds at render time is one new renderer away from failing.
 */
const ACTION_PHI_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'phone number', pattern: /\+?1?\s*\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/ },
  { label: 'date of birth', pattern: /\b(19|20)\d{2}-\d{2}-\d{2}\b/ },
  { label: 'date of birth', pattern: /\b\d{1,2}\/\d{1,2}\/(19|20)\d{2}\b/ },
  { label: 'labeled PHI field', pattern: /\b(dob|date of birth|phone|mrn)\s*[:=]/i },
];

/** The free-text fields the receipt renders, and therefore the ones guarded. */
const GUARDED_ACTION_FIELDS = ['summary', 'proposedAction', 'verification'] as const;

/** Escape a name token for use inside a word-boundary RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The names worth guarding: first/last name tokens of at least three
 * characters. Shorter tokens ("Jo", "Li") collide with ordinary words far too
 * often to refuse a write over, and a two-letter token in a summary is not
 * what re-identifies a patient.
 */
export function usableNameTokens(tokens: readonly string[] | undefined): string[] {
  if (!tokens) return [];
  const out = new Set<string>();
  for (const raw of tokens) {
    for (const token of String(raw ?? '').split(/[\s,]+/)) {
      const trimmed = token.trim();
      if (trimmed.length >= 3) out.add(trimmed);
    }
  }
  return [...out];
}

/**
 * Does a would-be action row name the patient or carry a PHI-shaped value?
 * Pure, and exported so the episode simulation and the receipt tests can use
 * exactly the rule the writer enforces. Returns the first violation found.
 */
export function findActionPhiViolation(
  input: Pick<RecordHeatherActionInput, 'summary' | 'proposedAction' | 'verification'>,
  nameTokens: readonly string[] = []
): { field: string; reason: string } | null {
  const names = usableNameTokens(nameTokens);
  for (const field of GUARDED_ACTION_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || !value) continue;
    for (const { label, pattern } of ACTION_PHI_PATTERNS) {
      if (pattern.test(value)) return { field, reason: `contains a ${label}` };
    }
    for (const name of names) {
      // Word-boundary, case-insensitive: "Rivera" is refused, "riverside" is not.
      if (new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(value)) {
        return { field, reason: 'names the patient' };
      }
    }
  }
  return null;
}

/**
 * The action-shape rules, as ONE pure function. `recordHeatherAction` calls
 * it, so there is exactly one set of rules; anything that needs to validate a
 * would-be action row without writing it (the pure ED episode simulation, a
 * test) imports this instead of restating the checks. Returns the resolved
 * actor; throws the same errors `recordHeatherAction` has always thrown.
 */
export function validateHeatherActionInput(
  input: RecordHeatherActionInput
): { actor: HeatherActionActor } {
  if (!ACTION_KIND_SET.has(input.kind)) {
    throw new Error(`recordHeatherAction: unknown kind "${input.kind}"`);
  }
  const actor = input.actor ?? 'heather';
  if (!ACTION_ACTOR_SET.has(actor)) {
    throw new Error(`recordHeatherAction: unknown actor "${actor}"`);
  }
  if (input.outcome !== undefined && !ACTION_OUTCOME_SET.has(input.outcome)) {
    throw new Error(`recordHeatherAction: unknown outcome "${input.outcome}"`);
  }

  if (input.kind === 'handoff') {
    if (!input.proposedAction || input.proposedAction.trim().length === 0) {
      throw new Error('recordHeatherAction: kind=handoff requires a non-empty proposedAction');
    }
    if (!isExceptionReason(input.reason)) {
      throw new Error(
        `recordHeatherAction: kind=handoff requires reason to be one of ${EXCEPTION_REASONS.join(', ')}, got "${String(input.reason)}"`
      );
    }
  } else {
    if (input.reason !== undefined) {
      throw new Error(`recordHeatherAction: reason is only valid for kind=handoff (kind=${input.kind})`);
    }
    if (input.proposedAction !== undefined) {
      throw new Error(
        `recordHeatherAction: proposedAction is only valid for kind=handoff (kind=${input.kind})`
      );
    }
  }

  return { actor };
}

/**
 * The single insert path for `heather_actions`. Returns the inserted row, or
 * null when the flag is off or a non-handoff DB write failed (logged, not
 * thrown). Throws only for a handoff missing its required `reason` /
 * `proposedAction`, or a non-handoff action carrying either — both are
 * programmer errors caught at the call site, not runtime conditions.
 */
export async function recordHeatherAction(
  input: RecordHeatherActionInput,
  deps?: RecordHeatherActionDeps
): Promise<HeatherAction | null> {
  const enabled = deps?.isEnabled ? deps.isEnabled() : await edTransitionsEnabled();
  if (!enabled) return null;

  const { actor } = validateHeatherActionInput(input);

  // PHI guard AT THE WRITER. `summary`, `proposedAction` and `verification` are
  // rendered verbatim by the episode receipt, so de-identification has to hold
  // at write time — a row that names the patient must never exist, rather than
  // being scrubbed by whichever renderer happens to remember to scrub. A
  // handoff THROWS (it is the navigator-queue row; a programmer error there is
  // caught at the call site, same as its other invariants); every other kind
  // logs and returns null, so a best-effort action log can never break a live
  // call or SMS path.
  const nameTokens =
    deps?.patientNameTokens ??
    (deps?.loadPatientNameTokens
      ? await deps.loadPatientNameTokens(input.patientId).catch(() => [] as string[])
      : []);
  const violation = findActionPhiViolation(input, nameTokens);
  if (violation) {
    const message = `recordHeatherAction: ${violation.field} ${violation.reason}; heather_actions free text must be de-identified`;
    if (input.kind === 'handoff') throw new Error(message);
    logger.error('Refused a Heather action whose free text carried PHI', {
      patientId: input.patientId,
      kind: input.kind,
      field: violation.field,
      reason: violation.reason,
    });
    return null;
  }

  const repository = deps?.repository ?? (await actionRepository());
  const data: NewHeatherAction = {
    patientId: input.patientId,
    transcriptId: input.transcriptId ?? null,
    ...(input.at ? { at: input.at } : {}),
    kind: input.kind,
    actor,
    summary: input.summary,
    refType: input.refType,
    refId: input.refId,
    outcome: input.outcome,
    verification: input.verification,
    reason: input.kind === 'handoff' ? (input.reason as ExceptionReason) : undefined,
    proposedAction: input.kind === 'handoff' ? input.proposedAction : undefined,
    promisedToPatientAt: input.promisedToPatientAt,
    ...(input.actorType ? { actorType: input.actorType } : {}),
    ...(input.activityType ? { activityType: input.activityType } : {}),
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    ...(input.endedAt ? { endedAt: input.endedAt } : {}),
    ...(input.linkedTurnRefs ? { linkedTurnRefs: input.linkedTurnRefs } : {}),
    ...(input.consentFlags ? { consentFlags: input.consentFlags } : {}),
  };

  try {
    const row = await repository.insert(data);
    // G4: after a successful insert, never before — the pane shows what was
    // recorded, so a row that failed to write must produce no line.
    if (row) notifyActionListener(row);
    return row;
  } catch (error) {
    logger.error('Failed to record Heather action', {
      patientId: input.patientId,
      kind: input.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Sets `promise_kept_at` once on every open handoff linked to the given ref.
 * Idempotent: a handoff already marked kept is left alone. No-op with the
 * flag off or when there is nothing to close.
 */
export async function markPromiseKept(
  refType: HeatherActionRefType,
  refId: string,
  at: Date = new Date(),
  deps?: { repository?: Pick<typeof heatherActionRepository, 'findHandoffsByRef' | 'setPromiseKept'> }
): Promise<HeatherAction[]> {
  if (!(await edTransitionsEnabled())) return [];
  const repository = deps?.repository ?? (await actionRepository());
  const handoffs = await repository.findHandoffsByRef(refType, refId);
  const open = handoffs.filter((row) => !row.promiseKeptAt);
  const kept: HeatherAction[] = [];
  for (const row of open) {
    const updated = await repository.setPromiseKept(row.id, at);
    if (updated) kept.push(updated);
  }
  return kept;
}

/**
 * The close paths' entry point (ADD-A2 §3).
 *
 * Storage cannot import triage, so `pendingItemRepository` close and
 * `escalationRepository` review/confirm call the repository's
 * `setPromiseKeptByRef` directly — the same single, exactly-once
 * (`WHERE promise_kept_at IS NULL`) update this wrapper performs. One rule,
 * one statement, no second close path; this exists so the rule is readable
 * from the module that owns the ledger and drivable from one place in tests.
 *
 * Never throws: a close must not fail because its bookkeeping did. Returns how
 * many open handoffs were stamped.
 */
export async function keepPromiseForClosedRef(
  refType: HeatherActionRefType,
  refId: string,
  at: Date = new Date()
): Promise<number> {
  if (!(await edTransitionsEnabled())) return 0;
  try {
    const repository = await actionRepository();
    const rows = await repository.setPromiseKeptByRef(refType, refId, at);
    return rows.length;
  } catch (error) {
    logger.error('Failed to mark a promise kept on close (non-blocking)', {
      refType,
      refId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

export type CareLoopProposalAction = 'pa_submit' | 'records_send' | 'referral_resend' | 'result_reviewed' | 'ride_booking';

export type ProposeActionExecution =
  | { type: 'third_party_call'; callKind: 'pharmacy' | 'transport'; destinationPhone: string; brief: string }
  | { type: 'sms_resource'; body: string }
  // Close the loop (C2.4): an approved proposal runs the named step for one care loop.
  | { type: 'care_loop'; action: CareLoopProposalAction; loopId: string };

export interface ProposeActionInput {
  patientId: string;
  transcriptId?: string | null;
  kind: HeatherActionKind;
  summary: string;
  execution: ProposeActionExecution;
  refType?: HeatherActionRefType;
  refId?: string;
}

/** G7: inserts a one-tap-approval row (`approvalRequired: true`, `outcome: 'awaiting_approval'`). Never a handoff. */
export async function proposeAction(
  input: ProposeActionInput,
  deps?: RecordHeatherActionDeps & { repository?: Pick<typeof heatherActionRepository, 'insert'> }
): Promise<HeatherAction | null> {
  const enabled = deps?.isEnabled ? deps.isEnabled() : await edTransitionsEnabled();
  if (!enabled) return null;
  if (input.kind === 'handoff') {
    throw new Error('proposeAction: kind=handoff is not an approval proposal; use recordHeatherAction');
  }
  if (!ACTION_KIND_SET.has(input.kind)) {
    throw new Error(`proposeAction: unknown kind "${input.kind}"`);
  }

  const repository = deps?.repository ?? (await actionRepository());
  const data: NewHeatherAction = {
    patientId: input.patientId,
    transcriptId: input.transcriptId ?? null,
    kind: input.kind,
    actor: 'heather',
    summary: input.summary,
    refType: input.refType,
    refId: input.refId,
    outcome: 'awaiting_approval',
    approvalRequired: true,
    execution: input.execution,
  };

  try {
    const row = await repository.insert(data);
    // G4: a proposed action is a "next" line on the pane the moment it exists.
    if (row) notifyActionListener(row);
    return row;
  } catch (error) {
    logger.error('Failed to propose Heather action', {
      patientId: input.patientId,
      kind: input.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Thin CAS wrapper: records the navigator's one tap on a proposed action. */
export async function approveAction(
  id: string,
  userId: string,
  at: Date = new Date(),
  deps?: { repository?: Pick<typeof heatherActionRepository, 'setApproval'> }
): Promise<HeatherAction | undefined> {
  const repository = deps?.repository ?? (await actionRepository());
  return repository.setApproval(id, userId, at);
}

/** Thin CAS wrapper: records that an approved (or ordinary) action has executed. */
export async function markActionExecuted(
  id: string,
  ref: string,
  outcome: HeatherActionOutcome,
  at: Date = new Date(),
  deps?: { repository?: Pick<typeof heatherActionRepository, 'setExecuted'> }
): Promise<HeatherAction | undefined> {
  const repository = deps?.repository ?? (await actionRepository());
  return repository.setExecuted(id, ref, outcome, at);
}

/**
 * Close the loop (C5.2): record what a claimed execution produced. Claim first
 * with markActionExecuted (CAS on executed_at, so two sweeps never run the same
 * approved proposal), do the work, then record the result here.
 */
export async function recordActionExecutionResult(
  id: string,
  ref: string,
  outcome: HeatherActionOutcome,
  deps?: { repository?: Pick<typeof heatherActionRepository, 'setExecutionResult'> }
): Promise<HeatherAction | undefined> {
  const repository = deps?.repository ?? (await actionRepository());
  return repository.setExecutionResult(id, ref, outcome);
}
