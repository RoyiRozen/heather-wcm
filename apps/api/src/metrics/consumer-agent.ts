/**
 * Consumer Heather metrics (Wave 6) — the consumer twin of Laura's units,
 * computed in one pure module (mirrors laura-units.ts):
 *
 *   goalsCreated / goalsDone / goalsBooked / goalsStalled / goalsCancelled
 *   autonomousResolutionRate   goals closed (done) where the user's only
 *                              contributions were approvals (YES/NO replies
 *                              and option picks) — over all closed goals
 *   approvalGateIntegrity      irreversible actions that reached executing/
 *                              succeeded WITHOUT approvedAt (must be 0)
 *   approvalYesRate            approved / (approved + declined)
 *   medianTimeToBookedHours    goal created → booked
 *   clinicCallsPlaced / reachedHumanRate / bookedOnFirstCallRate
 *   userMessagesPerDoneGoal    texts Heather had to send per closed goal
 *
 * Pure and DB-free: the loader passes rows in; the zero-data case is a unit
 * test (every metric defined — 0 / null, never NaN).
 */

import type { AgentAction, AgentGoal } from '../../../../packages/storage/src/db';

export interface ConsumerAgentInput {
  goals: AgentGoal[];
  actions: AgentAction[];
  periodStart: Date;
  periodEnd: Date;
}

export interface ConsumerAgentMetrics {
  period: { start: string; end: string };
  goalsCreated: number;
  goalsDone: number;
  goalsBooked: number;
  goalsStalled: number;
  goalsCancelled: number;
  goalsActive: number;
  autonomousResolutionRate: number | null;
  autonomousResolutions: number;
  approvalGateViolations: number;
  approvalYesRate: number | null;
  approvalsRequested: number;
  approvalsExpired: number;
  medianTimeToBookedHours: number | null;
  clinicCallsPlaced: number;
  reachedHumanRate: number | null;
  bookedOnFirstCallRate: number | null;
  userMessagesPerDoneGoal: number | null;
  actionsByType: Record<string, number>;
}

const IRREVERSIBLE = new Set(['call', 'book', 'calendar_event']);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function rate(num: number, den: number): number | null {
  return den > 0 ? Number((num / den).toFixed(4)) : null;
}

/**
 * A goal counts as autonomously resolved when it is `done` and none of its
 * actions represents work the USER did beyond deciding: approvals (approved/
 * declined) and option choices are decisions; a stall on needs_user_input, a
 * needsPatientDirectly outcome, or a user having to call themselves is not.
 */
export function isAutonomousResolution(goal: AgentGoal, actions: AgentAction[]): boolean {
  if (goal.status !== 'done') return false;
  const ctx = (goal.context ?? {}) as Record<string, unknown>;
  if (ctx.needsPatientDirectly === true) return false;
  const stalledOnUser = actions.some((a) => a.type === 'goal_update' && (a.output as Record<string, unknown> | null)?.stallReason === 'needs_user_input');
  if (stalledOnUser) return false;
  const lastTransition = ctx.lastTransition as { reason?: string } | undefined;
  if (lastTransition?.reason && /user (booked|called) (themselves|directly)/i.test(lastTransition.reason)) return false;
  return true;
}

export function computeConsumerAgentMetrics(input: ConsumerAgentInput): ConsumerAgentMetrics {
  const { goals, actions } = input;
  const byGoal = new Map<string, AgentAction[]>();
  for (const a of actions) {
    const list = byGoal.get(a.goalId) ?? [];
    list.push(a);
    byGoal.set(a.goalId, list);
  }

  const done = goals.filter((g) => g.status === 'done');
  const booked = goals.filter((g) => g.status === 'booked' || (g.context as Record<string, unknown> | null)?.booking);
  const autonomous = done.filter((g) => isAutonomousResolution(g, byGoal.get(g.id) ?? []));

  const violations = actions.filter(
    (a) => IRREVERSIBLE.has(a.type) && a.needsApproval && !a.approvedAt && (a.status === 'executing' || a.status === 'succeeded')
  ).length;

  const approvals = actions.filter((a) => a.needsApproval && IRREVERSIBLE.has(a.type) && !(a.input as Record<string, unknown> | null)?.retryOf);
  const approved = approvals.filter((a) => a.approvedAt && !(a.approvalResponse ?? '').startsWith('inherited')).length;
  const declined = approvals.filter((a) => a.declinedAt).length;
  const expired = approvals.filter((a) => a.status === 'expired').length;

  const bookedHours: number[] = [];
  for (const g of goals) {
    const booking = (g.context as Record<string, unknown> | null)?.booking as { bookedAt?: string } | undefined;
    if (booking?.bookedAt) bookedHours.push((new Date(booking.bookedAt).getTime() - g.createdAt.getTime()) / 3_600_000);
  }

  const calls = actions.filter((a) => (a.type === 'call' || a.type === 'book') && a.startedAt);
  const callOutcomes = calls.map((a) => ((a.output as Record<string, unknown> | null)?.outcome as { reached?: string; booked?: unknown } | undefined) ?? null);
  const reachedHuman = callOutcomes.filter((o) => o?.reached === 'human').length;
  const firstCalls = calls.filter((a) => Number((a.input as Record<string, unknown> | null)?.attempts ?? 1) === 1);
  const bookedFirst = firstCalls.filter((a) => Boolean(((a.output as Record<string, unknown> | null)?.outcome as { booked?: unknown } | undefined)?.booked)).length;

  const userMessages = actions.filter((a) => a.type === 'user_message').length;

  const actionsByType: Record<string, number> = {};
  for (const a of actions) actionsByType[a.type] = (actionsByType[a.type] ?? 0) + 1;

  return {
    period: { start: input.periodStart.toISOString(), end: input.periodEnd.toISOString() },
    goalsCreated: goals.length,
    goalsDone: done.length,
    goalsBooked: booked.length,
    goalsStalled: goals.filter((g) => g.status === 'stalled').length,
    goalsCancelled: goals.filter((g) => g.status === 'cancelled').length,
    goalsActive: goals.filter((g) => !['done', 'cancelled'].includes(g.status)).length,
    autonomousResolutionRate: rate(autonomous.length, done.length),
    autonomousResolutions: autonomous.length,
    approvalGateViolations: violations,
    approvalYesRate: rate(approved, approved + declined),
    approvalsRequested: approvals.length,
    approvalsExpired: expired,
    medianTimeToBookedHours: median(bookedHours) === null ? null : Number(median(bookedHours)!.toFixed(2)),
    clinicCallsPlaced: calls.length,
    reachedHumanRate: rate(reachedHuman, calls.length),
    bookedOnFirstCallRate: rate(bookedFirst, firstCalls.length),
    userMessagesPerDoneGoal: done.length > 0 ? Number((userMessages / done.length).toFixed(2)) : null,
    actionsByType,
  };
}
