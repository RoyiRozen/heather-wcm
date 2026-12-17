/**
 * Consumer goal state machine (Consumer Heather, Wave 3.2) — the ONLY writer
 * of agent_goals.status. Mirrors escalation-verification.ts: an allowed-edge
 * matrix, compare-and-set transitions through the repository's raw
 * `setStatus(expectedFrom)`, and every side effect (stall bookkeeping,
 * completion stamps, next wake) applied here so no other module can write the
 * column with a different idea of the rules.
 *
 *   intake → researching → options_presented → awaiting_approval → executing
 *          → booked → done            (happy path)
 *   any active state → stalled (parking; resumes to `resumeStatus`) | cancelled
 *   done / cancelled are terminal.
 *
 * Nothing here talks to a model or a channel; the chat brain and orchestrator
 * call these helpers and do the talking.
 */

import { createLogger } from '../../common/src/logger';
import {
  agentGoalRepository,
  ACTIVE_GOAL_STATUSES,
  TERMINAL_GOAL_STATUSES,
} from '../../storage/src/repositories/agent-goal-repository';
import type { AgentGoal, AgentGoalKind, AgentGoalStatus, AgentAutonomyLevel } from '../../storage/src/db';

const logger = createLogger('consumer-goal-state');

/** Allowed edges. Anything not listed is rejected (returns null, logs). */
export const GOAL_TRANSITIONS: Record<AgentGoalStatus, AgentGoalStatus[]> = {
  intake: ['researching', 'options_presented', 'awaiting_approval', 'executing', 'done', 'stalled', 'cancelled'],
  researching: ['options_presented', 'awaiting_approval', 'executing', 'intake', 'done', 'stalled', 'cancelled'],
  options_presented: ['researching', 'awaiting_approval', 'executing', 'done', 'stalled', 'cancelled'],
  awaiting_approval: ['executing', 'options_presented', 'researching', 'done', 'stalled', 'cancelled'],
  executing: ['booked', 'options_presented', 'awaiting_approval', 'researching', 'done', 'stalled', 'cancelled'],
  booked: ['done', 'executing', 'stalled', 'cancelled'],
  stalled: [...ACTIVE_GOAL_STATUSES.filter((s) => s !== 'stalled'), 'cancelled'],
  done: [],
  cancelled: [],
};

export function isGoalTransitionAllowed(from: AgentGoalStatus, to: AgentGoalStatus): boolean {
  return GOAL_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalGoalStatus(status: AgentGoalStatus): boolean {
  return (TERMINAL_GOAL_STATUSES as readonly string[]).includes(status);
}

export type StallReason =
  | 'connection_expired'
  | 'connection_missing'
  | 'approval_expired'
  | 'approval_declined'
  | 'no_response'
  | 'tool_error'
  | 'clinic_unreachable'
  | 'needs_user_input'
  | 'daily_cap';

export interface TransitionOptions {
  /** Compare-and-set: only if the goal is currently in this status (defaults to goal.status). */
  expectedFrom?: AgentGoalStatus;
  at?: Date;
  /** When to wake the orchestrator next (null = don't wake until something happens). */
  nextActionAt?: Date | null;
  /** Context patch merged in the same logical step (jsonb ||). */
  contextPatch?: Record<string, unknown>;
  reason?: string;
}

/**
 * Core: move a goal along an allowed edge, compare-and-set. Returns the
 * updated goal, or null when the edge is not allowed / the compare failed.
 */
export async function transitionGoalState(
  goal: Pick<AgentGoal, 'id' | 'status'>,
  to: AgentGoalStatus,
  opts: TransitionOptions = {}
): Promise<AgentGoal | null> {
  const from = opts.expectedFrom ?? goal.status;
  if (!isGoalTransitionAllowed(from, to)) {
    logger.warn('Goal transition rejected (not an allowed edge)', { goalId: goal.id, from, to });
    return null;
  }
  const at = opts.at ?? new Date();
  const updated = await agentGoalRepository.setStatus(goal.id, to, {
    expectedFrom: from,
    at,
    ...(opts.nextActionAt !== undefined ? { nextActionAt: opts.nextActionAt } : {}),
    // Leaving `stalled` (or any non-stall edge) clears stall bookkeeping.
    ...(to !== 'stalled' ? { resumeStatus: null, stallReason: null } : {}),
  });
  if (!updated) {
    logger.warn('Goal transition lost the compare-and-set', { goalId: goal.id, from, to });
    return null;
  }
  if (opts.contextPatch && Object.keys(opts.contextPatch).length > 0) {
    await agentGoalRepository.mergeContext(goal.id, {
      ...opts.contextPatch,
      lastTransition: { from, to, at: at.toISOString(), reason: opts.reason ?? null },
    });
  } else {
    await agentGoalRepository.mergeContext(goal.id, {
      lastTransition: { from, to, at: at.toISOString(), reason: opts.reason ?? null },
    });
  }
  logger.info('Goal transitioned', { goalId: goal.id, from, to, reason: opts.reason });
  return (await agentGoalRepository.findById(goal.id)) ?? updated;
}

/** Create a goal in `intake` (the only way a goal is born). */
export async function createGoal(input: {
  patientId: string;
  organizationId?: string | null;
  kind: AgentGoalKind;
  goalText: string;
  autonomyLevel?: AgentAutonomyLevel;
  context?: Record<string, unknown>;
  sourceChannel?: 'sms' | 'web' | 'voice';
  /** Default: wake the orchestrator right away. */
  nextActionAt?: Date | null;
}): Promise<AgentGoal> {
  const now = new Date();
  const goal = await agentGoalRepository.create({
    patientId: input.patientId,
    organizationId: input.organizationId ?? null,
    kind: input.kind,
    goalText: input.goalText.trim().slice(0, 2000),
    status: 'intake',
    statusUpdatedAt: now,
    autonomyLevel: input.autonomyLevel ?? 'approve_irreversible',
    context: input.context ?? {},
    sourceChannel: input.sourceChannel ?? 'sms',
    nextActionAt: input.nextActionAt === undefined ? now : input.nextActionAt,
  });
  logger.info('Goal created', { goalId: goal.id, patientId: goal.patientId, kind: goal.kind });
  return goal;
}

/** Park a goal. Records where to resume and why. */
export async function stallGoal(
  goal: Pick<AgentGoal, 'id' | 'status'>,
  reason: StallReason,
  opts?: { at?: Date; note?: string; contextPatch?: Record<string, unknown> }
): Promise<AgentGoal | null> {
  if (goal.status === 'stalled') return (await agentGoalRepository.findById(goal.id)) ?? null;
  if (!isGoalTransitionAllowed(goal.status, 'stalled')) return null;
  const at = opts?.at ?? new Date();
  const updated = await agentGoalRepository.setStatus(goal.id, 'stalled', {
    expectedFrom: goal.status,
    at,
    resumeStatus: goal.status,
    stallReason: reason,
    nextActionAt: null,
  });
  if (!updated) return null;
  await agentGoalRepository.mergeContext(goal.id, {
    ...(opts?.contextPatch ?? {}),
    lastTransition: { from: goal.status, to: 'stalled', at: at.toISOString(), reason, note: opts?.note ?? null },
  });
  logger.info('Goal stalled', { goalId: goal.id, from: goal.status, reason });
  return (await agentGoalRepository.findById(goal.id)) ?? updated;
}

/** Un-park: back to resumeStatus (or intake), waking the orchestrator now. */
export async function resumeGoal(
  goal: Pick<AgentGoal, 'id' | 'status' | 'resumeStatus'>,
  opts?: { at?: Date; reason?: string }
): Promise<AgentGoal | null> {
  if (goal.status !== 'stalled') return (await agentGoalRepository.findById(goal.id)) ?? null;
  const target: AgentGoalStatus =
    goal.resumeStatus && !isTerminalGoalStatus(goal.resumeStatus) && goal.resumeStatus !== 'stalled'
      ? goal.resumeStatus
      : 'intake';
  return transitionGoalState(goal, target, {
    at: opts?.at,
    nextActionAt: opts?.at ?? new Date(),
    reason: opts?.reason ?? 'resumed',
  });
}

export async function cancelGoal(
  goal: Pick<AgentGoal, 'id' | 'status'>,
  reason: string
): Promise<AgentGoal | null> {
  if (isTerminalGoalStatus(goal.status)) return null;
  return transitionGoalState(goal, 'cancelled', { nextActionAt: null, reason });
}

export async function completeGoal(
  goal: Pick<AgentGoal, 'id' | 'status'>,
  opts?: { reason?: string; contextPatch?: Record<string, unknown> }
): Promise<AgentGoal | null> {
  if (isTerminalGoalStatus(goal.status)) return null;
  if (!isGoalTransitionAllowed(goal.status, 'done')) return null;
  return transitionGoalState(goal, 'done', {
    nextActionAt: null,
    reason: opts?.reason ?? 'done',
    contextPatch: opts?.contextPatch,
  });
}

/** Resume every stalled goal for a patient whose stall reason matches (e.g. after a reconnect). */
export async function resumeStalledGoalsForPatient(
  patientId: string,
  reasons: StallReason[],
  opts?: { at?: Date }
): Promise<AgentGoal[]> {
  const goals = await agentGoalRepository.findActiveByPatient(patientId);
  const resumed: AgentGoal[] = [];
  for (const goal of goals) {
    if (goal.status !== 'stalled') continue;
    if (goal.stallReason && !reasons.includes(goal.stallReason as StallReason)) continue;
    const r = await resumeGoal(goal, { at: opts?.at, reason: `resumed:${goal.stallReason ?? 'unknown'}` });
    if (r) resumed.push(r);
  }
  return resumed;
}
