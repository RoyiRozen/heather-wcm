/**
 * Which process runs the in-process scheduler (the every-minute pass).
 *
 * Two long-lived servers can be alive at once: the old and the new container
 * during a deploy, or two replicas one day. With SCHEDULER_LEASE=true each one
 * tries to hold the `in_process_scheduler` lease; only the holder runs the pass.
 *
 * Off by default (SCHEDULER_LEASE unset): nothing is read or written and every
 * process counts as the leader, which is the behavior before this file existed.
 *
 * It fails open. A lease that cannot be checked (database error) lets the pass
 * run: a pass that runs twice is claimed row by row, while a pass that never
 * runs means no calls, no texts and no re-pages.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../common/src/logger';
import { releaseLease, tryAcquireLease, type LeaseResult } from './job-lease';

const logger = createLogger('scheduler-leader');

export const SCHEDULER_LEASE_NAME = 'in_process_scheduler';
export const SCHEDULER_LEASE_TTL_MS = 90_000;
export const SCHEDULER_LEASE_RENEW_MS = 20_000;

type State = 'not_started' | 'pending' | 'leader' | 'follower' | 'stopped';

interface LeaderDeps {
  acquire: (input: { name: string; owner: string; ttlMs: number }) => Promise<LeaseResult>;
  release: (input: { name: string; owner: string }) => Promise<void>;
}

let state: State = 'not_started';
let timer: NodeJS.Timeout | null = null;
let owner = '';
let deps: LeaderDeps = { acquire: tryAcquireLease, release: releaseLease };

export function isSchedulerLeaseEnabled(): boolean {
  return process.env.SCHEDULER_LEASE?.trim().toLowerCase() === 'true';
}

/**
 * May this process run scheduled work right now? True when the lease is off,
 * when this process holds it, and after a failed check (fail open). False while
 * another process holds it, before the first check has answered, and once this
 * process has been told to stop.
 */
export function isSchedulerLeader(): boolean {
  return state === 'not_started' || state === 'leader';
}

async function refresh(): Promise<void> {
  if (state === 'stopped' || state === 'not_started') return;
  const result = await deps.acquire({ name: SCHEDULER_LEASE_NAME, owner, ttlMs: SCHEDULER_LEASE_TTL_MS });
  // A stop that landed while the statement was in flight wins.
  if ((state as State) === 'stopped') return;
  const next: State = result === 'held' ? 'follower' : 'leader';
  if (next !== state) {
    logger.info(next === 'leader' ? 'This process runs the scheduler' : 'Another process runs the scheduler; standing by', {
      callflowEvent: next === 'leader' ? 'scheduler.lease.leader' : 'scheduler.lease.follower',
      leaseResult: result,
    });
  }
  state = next;
}

/** Start competing for the lease. A no-op unless SCHEDULER_LEASE=true. Safe to call twice. */
export function startSchedulerLeadership(options?: { owner?: string; deps?: Partial<LeaderDeps> }): void {
  if (!isSchedulerLeaseEnabled()) return;
  if (state !== 'not_started' && state !== 'stopped') return;
  owner = options?.owner ?? randomUUID();
  deps = { acquire: tryAcquireLease, release: releaseLease, ...(options?.deps ?? {}) };
  state = 'pending';
  void refresh().catch(() => {
    state = 'leader';
  });
  timer = setInterval(() => {
    void refresh().catch(() => {
      if (state !== 'stopped') state = 'leader';
    });
  }, SCHEDULER_LEASE_RENEW_MS);
  timer.unref();
}

/**
 * Stop competing and hand the lease back so the next process takes over at once. Never throws.
 *
 * KNOWN GAP (code review, Nov 23, 2026), only with SCHEDULER_LEASE=true: a
 * refresh() already in flight when this runs can commit its INSERT ... ON
 * CONFLICT after the DELETE below, re-taking the lease for this (stopping)
 * process for up to the lease TTL (90 s). The new container then follows, with
 * no every-minute pass, until it expires. The initial refresh's catch above
 * also sets 'leader' without checking 'stopped'. Fix before turning
 * SCHEDULER_LEASE on: track the in-flight refresh promise, await it before the
 * DELETE, and check state !== 'stopped' in both catch handlers.
 */
export async function stopSchedulerLeadership(): Promise<void> {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  const wasRunning = state !== 'not_started' && state !== 'stopped';
  if (state !== 'not_started') state = 'stopped';
  if (wasRunning && owner) {
    await deps.release({ name: SCHEDULER_LEASE_NAME, owner }).catch(() => undefined);
  }
}

/** Tests only: one refresh, awaited. */
export async function refreshSchedulerLeadershipForTests(): Promise<void> {
  await refresh();
}

/** Tests only. */
export function resetSchedulerLeadershipForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  state = 'not_started';
  owner = '';
  deps = { acquire: tryAcquireLease, release: releaseLease };
}
