/**
 * Agent Goal + Agent Action Repositories (Consumer Heather, migration 0079)
 *
 * A goal is a thing the consumer asked Heather to get done ("book my
 * cardiology referral"); actions are the steps taken toward it. Together they
 * are the autonomous-resolution audit trail.
 *
 * Two invariants live HERE (single write path), the same discipline as
 * escalation-repository.ts / care-setting-repository.ts:
 *
 *   - `AgentGoalRepository.setStatus` is a RAW compare-and-set write. Its ONLY
 *     legitimate caller is packages/triage/src/consumer-goal-state.ts, which
 *     owns the state machine (allowed edges, side effects). Nothing else may
 *     write agent_goals.status.
 *
 *   - An action with needsApproval=true cannot move to `executing` until
 *     approvedAt is set (`markExecuting` throws AgentActionGuardError). Approve
 *     and decline are compare-and-set from `pending_approval`, so a late reply
 *     can't flip an already-expired approval.
 */

import { and, asc, desc, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import {
  db,
  agentActions,
  agentGoals,
  type AgentAction,
  type AgentActionStatus,
  type AgentGoal,
  type AgentGoalStatus,
  type AgentAutonomyLevel,
  type NewAgentAction,
  type NewAgentGoal,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('agent-goal-repository');

/** Statuses from which a goal can still move (everything but done/cancelled). */
export const ACTIVE_GOAL_STATUSES: readonly AgentGoalStatus[] = [
  'intake',
  'researching',
  'options_presented',
  'awaiting_approval',
  'executing',
  'booked',
  'stalled',
] as const;

export const TERMINAL_GOAL_STATUSES: readonly AgentGoalStatus[] = ['done', 'cancelled'] as const;

/** Statuses the orchestrator tick is allowed to pick up (stalled waits for a human/reconnect). */
export const TICKABLE_GOAL_STATUSES: readonly AgentGoalStatus[] = [
  'intake',
  'researching',
  'options_presented',
  'awaiting_approval',
  'executing',
  'booked',
] as const;

export class AgentActionGuardError extends Error {
  readonly code = 'AGENT_ACTION_GUARD';
  constructor(message: string) {
    super(message);
    this.name = 'AgentActionGuardError';
  }
}

export interface SetGoalStatusOptions {
  /** Compare-and-set: only write if the row is currently in this status. */
  expectedFrom?: AgentGoalStatus;
  at?: Date;
  /** For the `stalled` edge: where to resume; cleared (null) on resume. */
  resumeStatus?: AgentGoalStatus | null;
  stallReason?: string | null;
  nextActionAt?: Date | null;
}

export class AgentGoalRepository {
  async create(data: NewAgentGoal): Promise<AgentGoal> {
    logger.info('Creating agent goal', {
      patientId: data.patientId,
      kind: data.kind,
      autonomyLevel: data.autonomyLevel ?? 'approve_irreversible',
    });
    const [row] = await db.insert(agentGoals).values(data).returning();
    return row;
  }

  async findById(id: string): Promise<AgentGoal | undefined> {
    const rows = await db.select().from(agentGoals).where(eq(agentGoals.id, id)).limit(1);
    return rows[0];
  }

  async findByPatient(patientId: string, opts?: { limit?: number }): Promise<AgentGoal[]> {
    const query = db
      .select()
      .from(agentGoals)
      .where(eq(agentGoals.patientId, patientId))
      .orderBy(desc(agentGoals.createdAt));
    return opts?.limit ? query.limit(opts.limit) : query;
  }

  /** Non-terminal goals for a patient, newest first (the chat brain's "what are we working on"). */
  async findActiveByPatient(patientId: string): Promise<AgentGoal[]> {
    return db
      .select()
      .from(agentGoals)
      .where(
        and(
          eq(agentGoals.patientId, patientId),
          inArray(agentGoals.status, [...ACTIVE_GOAL_STATUSES])
        )
      )
      .orderBy(desc(agentGoals.createdAt));
  }

  /**
   * The orchestrator tick's query: tickable goals whose nextActionAt is due,
   * oldest due first. `stalled` is excluded on purpose — it resumes only via
   * consumer-goal-state.ts (reconnect / user reply).
   */
  async findDue(now: Date = new Date(), opts?: { limit?: number }): Promise<AgentGoal[]> {
    const query = db
      .select()
      .from(agentGoals)
      .where(
        and(
          inArray(agentGoals.status, [...TICKABLE_GOAL_STATUSES]),
          isNotNull(agentGoals.nextActionAt),
          lte(agentGoals.nextActionAt, now)
        )
      )
      .orderBy(asc(agentGoals.nextActionAt));
    return opts?.limit ? query.limit(opts.limit) : query;
  }

  /**
   * Shallow-merge a patch into the goal's context JSON in SQL (`||`), so two
   * concurrent tool results don't clobber each other. Keys set to null are
   * kept as null (use them to explicitly clear a field).
   */
  async mergeContext(id: string, patch: Record<string, unknown>): Promise<AgentGoal | undefined> {
    const rows = await db
      .update(agentGoals)
      .set({
        context: sql`coalesce(${agentGoals.context}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(agentGoals.id, id))
      .returning();
    return rows[0];
  }

  async setNextActionAt(id: string, at: Date | null): Promise<AgentGoal | undefined> {
    const rows = await db
      .update(agentGoals)
      .set({ nextActionAt: at, updatedAt: new Date() })
      .where(eq(agentGoals.id, id))
      .returning();
    return rows[0];
  }

  /** Called once per orchestrator run: bump runCount, stamp lastRunAt, set the next wake. */
  async recordRun(
    id: string,
    opts: { at?: Date; nextActionAt: Date | null }
  ): Promise<AgentGoal | undefined> {
    const at = opts.at ?? new Date();
    const rows = await db
      .update(agentGoals)
      .set({
        runCount: sql`${agentGoals.runCount} + 1`,
        lastRunAt: at,
        nextActionAt: opts.nextActionAt,
        updatedAt: at,
      })
      .where(eq(agentGoals.id, id))
      .returning();
    return rows[0];
  }

  async setAutonomyLevel(id: string, level: AgentAutonomyLevel): Promise<AgentGoal | undefined> {
    const rows = await db
      .update(agentGoals)
      .set({ autonomyLevel: level, updatedAt: new Date() })
      .where(eq(agentGoals.id, id))
      .returning();
    return rows[0];
  }

  /**
   * RAW status write. The ONLY legitimate caller is
   * packages/triage/src/consumer-goal-state.ts, which owns the state machine
   * (allowed transitions, side effects). Everything else goes through that
   * module.
   *
   * `expectedFrom` makes the write compare-and-set so two ticks racing on the
   * same goal can't both advance it; undefined = unconditional. Returns
   * undefined when the compare fails (or the goal doesn't exist).
   */
  async setStatus(
    id: string,
    status: AgentGoalStatus,
    opts?: SetGoalStatusOptions
  ): Promise<AgentGoal | undefined> {
    const at = opts?.at ?? new Date();
    const conditions = [eq(agentGoals.id, id)];
    if (opts?.expectedFrom) conditions.push(eq(agentGoals.status, opts.expectedFrom));
    const set: Partial<NewAgentGoal> = {
      status,
      statusUpdatedAt: at,
      updatedAt: at,
    };
    if (opts && 'resumeStatus' in opts) set.resumeStatus = opts.resumeStatus ?? null;
    if (opts && 'stallReason' in opts) set.stallReason = opts.stallReason ?? null;
    if (opts && 'nextActionAt' in opts) set.nextActionAt = opts.nextActionAt ?? null;
    if (status === 'done') set.completedAt = at;
    if (status === 'cancelled') set.cancelledAt = at;
    if (status !== 'stalled' && !(opts && 'resumeStatus' in opts)) {
      // Leaving any non-stalled state clears stall bookkeeping by default.
      set.resumeStatus = null;
      set.stallReason = null;
    }
    const rows = await db
      .update(agentGoals)
      .set(set)
      .where(and(...conditions))
      .returning();
    return rows[0];
  }

  /** Metric helper: goals created in a window, optionally for one org. */
  async listCreatedBetween(
    from: Date,
    to: Date,
    opts?: { organizationId?: string }
  ): Promise<AgentGoal[]> {
    const conditions = [gte(agentGoals.createdAt, from), lte(agentGoals.createdAt, to)];
    if (opts?.organizationId) conditions.push(eq(agentGoals.organizationId, opts.organizationId));
    return db
      .select()
      .from(agentGoals)
      .where(and(...conditions))
      .orderBy(asc(agentGoals.createdAt));
  }
}

export const agentGoalRepository = new AgentGoalRepository();

// ---------------------------------------------------------------------------
// Agent actions
// ---------------------------------------------------------------------------

export interface ApprovalDecisionOptions {
  via: 'sms' | 'web';
  response?: string | null;
  at?: Date;
}

/**
 * Pure guard: may this action start executing? A needs-approval action must
 * carry approvedAt. Exported so the orchestrator can pre-check (and tests can
 * pin the rule) without a database.
 */
export function assertActionExecutable(
  action: Pick<AgentAction, 'id' | 'type' | 'needsApproval' | 'approvedAt' | 'status'>
): void {
  if (action.needsApproval && !action.approvedAt) {
    throw new AgentActionGuardError(
      `action ${action.id} (${action.type}) needs approval and has not been approved`
    );
  }
  if (action.status === 'declined' || action.status === 'expired' || action.status === 'cancelled') {
    throw new AgentActionGuardError(
      `action ${action.id} (${action.type}) is ${action.status} and cannot execute`
    );
  }
}

export class AgentActionRepository {
  /**
   * Create an action. Defaults: an action that needs approval starts as
   * `pending_approval` (with approvalRequestedAt stamped); everything else
   * starts `planned`. Passing status `executing` on a needs-approval action
   * without approvedAt is rejected.
   */
  async create(data: NewAgentAction): Promise<AgentAction> {
    const needsApproval = data.needsApproval === true;
    let status: AgentActionStatus = data.status ?? (needsApproval ? 'pending_approval' : 'planned');
    if (needsApproval && status === 'executing' && !data.approvedAt) {
      throw new AgentActionGuardError('an action that needs approval cannot start executing unapproved');
    }
    if (needsApproval && status === 'planned') status = 'pending_approval';
    const now = new Date();
    const values: NewAgentAction = {
      ...data,
      status,
      approvalRequestedAt:
        data.approvalRequestedAt ?? (status === 'pending_approval' ? now : null),
    };
    logger.info('Creating agent action', {
      goalId: data.goalId,
      type: data.type,
      status,
      needsApproval,
      idempotencyKey: data.idempotencyKey ?? undefined,
    });
    const [row] = await db.insert(agentActions).values(values).returning();
    return row;
  }

  async findById(id: string): Promise<AgentAction | undefined> {
    const rows = await db.select().from(agentActions).where(eq(agentActions.id, id)).limit(1);
    return rows[0];
  }

  async findByIdempotencyKey(key: string): Promise<AgentAction | undefined> {
    const rows = await db
      .select()
      .from(agentActions)
      .where(eq(agentActions.idempotencyKey, key))
      .limit(1);
    return rows[0];
  }

  async listByGoal(goalId: string): Promise<AgentAction[]> {
    return db
      .select()
      .from(agentActions)
      .where(eq(agentActions.goalId, goalId))
      .orderBy(asc(agentActions.createdAt));
  }

  /**
   * The inbound-SMS precedence check: the most recent action awaiting the
   * patient's yes/no. Checked BEFORE the chat loop (same slot as STOP).
   */
  async findPendingApprovalForPatient(patientId: string): Promise<AgentAction | undefined> {
    const rows = await db
      .select()
      .from(agentActions)
      .where(
        and(eq(agentActions.patientId, patientId), eq(agentActions.status, 'pending_approval'))
      )
      .orderBy(desc(agentActions.createdAt))
      .limit(1);
    return rows[0];
  }

  /** Compare-and-set pending_approval → approved. Undefined = not pending anymore. */
  async approve(id: string, opts: ApprovalDecisionOptions): Promise<AgentAction | undefined> {
    const at = opts.at ?? new Date();
    const rows = await db
      .update(agentActions)
      .set({
        status: 'approved',
        approvedAt: at,
        approvedVia: opts.via,
        approvalResponse: opts.response ?? null,
        updatedAt: at,
      })
      .where(and(eq(agentActions.id, id), eq(agentActions.status, 'pending_approval')))
      .returning();
    return rows[0];
  }

  /** Compare-and-set pending_approval → declined. */
  async decline(id: string, opts: ApprovalDecisionOptions): Promise<AgentAction | undefined> {
    const at = opts.at ?? new Date();
    const rows = await db
      .update(agentActions)
      .set({
        status: 'declined',
        declinedAt: at,
        approvedVia: opts.via,
        approvalResponse: opts.response ?? null,
        updatedAt: at,
      })
      .where(and(eq(agentActions.id, id), eq(agentActions.status, 'pending_approval')))
      .returning();
    return rows[0];
  }

  /**
   * Move an action to `executing`. GUARD: a needs-approval action must carry
   * approvedAt (i.e. be in `approved`), otherwise this throws — the approval
   * gate cannot be bypassed by any caller. Compare-and-set from
   * planned | approved so a retried tick can't double-start it.
   */
  async markExecuting(id: string, at: Date = new Date()): Promise<AgentAction | undefined> {
    const existing = await this.findById(id);
    if (!existing) return undefined;
    assertActionExecutable(existing);
    return this.writeExecuting(id, at);
  }

  /** Raw compare-and-set write — separated so tests can stub it. */
  protected async writeExecuting(id: string, at: Date): Promise<AgentAction | undefined> {
    const rows = await db
      .update(agentActions)
      .set({ status: 'executing', startedAt: at, updatedAt: at })
      .where(and(eq(agentActions.id, id), inArray(agentActions.status, ['planned', 'approved'])))
      .returning();
    return rows[0];
  }

  async complete(
    id: string,
    opts?: { output?: Record<string, unknown>; externalRef?: string | null; at?: Date }
  ): Promise<AgentAction | undefined> {
    const at = opts?.at ?? new Date();
    const set: Partial<NewAgentAction> = {
      status: 'succeeded',
      completedAt: at,
      updatedAt: at,
    };
    if (opts?.output) set.output = opts.output;
    if (opts && 'externalRef' in opts) set.externalRef = opts.externalRef ?? null;
    const rows = await db.update(agentActions).set(set).where(eq(agentActions.id, id)).returning();
    return rows[0];
  }

  async fail(
    id: string,
    opts: { error: string; output?: Record<string, unknown>; at?: Date }
  ): Promise<AgentAction | undefined> {
    const at = opts.at ?? new Date();
    const set: Partial<NewAgentAction> = {
      status: 'failed',
      error: opts.error,
      completedAt: at,
      updatedAt: at,
    };
    if (opts.output) set.output = opts.output;
    const rows = await db.update(agentActions).set(set).where(eq(agentActions.id, id)).returning();
    return rows[0];
  }

  async cancel(id: string, at: Date = new Date()): Promise<AgentAction | undefined> {
    const rows = await db
      .update(agentActions)
      .set({ status: 'cancelled', completedAt: at, updatedAt: at })
      .where(
        and(
          eq(agentActions.id, id),
          inArray(agentActions.status, ['planned', 'pending_approval', 'approved'])
        )
      )
      .returning();
    return rows[0];
  }

  /**
   * Approval-expiry sweep: pending approvals whose window has passed become
   * `expired`. Returns the rows so the caller can stall their goals and
   * re-ask. Compare-and-set on status, so a YES that lands in the same second
   * either wins or is ignored — never both.
   */
  async expirePendingApprovals(now: Date = new Date()): Promise<AgentAction[]> {
    return db
      .update(agentActions)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          eq(agentActions.status, 'pending_approval'),
          isNotNull(agentActions.approvalExpiresAt),
          lte(agentActions.approvalExpiresAt, now)
        )
      )
      .returning();
  }

  /** Replace the input payload (e.g. to record attempts / scheduledFor on a call). */
  async setInput(id: string, input: Record<string, unknown>, at: Date = new Date()): Promise<AgentAction | undefined> {
    const rows = await db.update(agentActions).set({ input, updatedAt: at }).where(eq(agentActions.id, id)).returning();
    return rows[0];
  }

  /** Merge into the output payload without clobbering (jsonb ||). */
  async mergeOutput(id: string, patch: Record<string, unknown>, at: Date = new Date()): Promise<AgentAction | undefined> {
    const rows = await db
      .update(agentActions)
      .set({ output: sql`coalesce(${agentActions.output}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`, updatedAt: at })
      .where(eq(agentActions.id, id))
      .returning();
    return rows[0];
  }

  async setExternalRef(id: string, externalRef: string | null, at: Date = new Date()): Promise<AgentAction | undefined> {
    const rows = await db.update(agentActions).set({ externalRef, updatedAt: at }).where(eq(agentActions.id, id)).returning();
    return rows[0];
  }

  /** Approved actions whose scheduled time (input.scheduledFor) has come — the tick places them. */
  async findApprovedDue(now: Date = new Date(), limit = 20): Promise<AgentAction[]> {
    const rows = await db
      .select()
      .from(agentActions)
      .where(and(eq(agentActions.status, 'approved'), inArray(agentActions.type, ['call', 'book', 'calendar_event'])))
      .orderBy(asc(agentActions.createdAt))
      .limit(limit * 4);
    return rows
      .filter((a) => {
        const scheduledFor = (a.input as Record<string, unknown> | null)?.scheduledFor;
        if (!scheduledFor) return true;
        const t = new Date(String(scheduledFor)).getTime();
        return !Number.isFinite(t) || t <= now.getTime();
      })
      .slice(0, limit);
  }

  /** Per-patient daily action cap input: actions created since `since`. */
  async countCreatedSince(patientId: string, since: Date): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentActions)
      .where(and(eq(agentActions.patientId, patientId), gte(agentActions.createdAt, since)));
    return Number(rows[0]?.count ?? 0);
  }
}

export const agentActionRepository = new AgentActionRepository();
