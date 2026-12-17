/**
 * Deploy readiness: is this a safe moment to restart the server?
 *
 * A Railway deploy (or a variable change, which redeploys) restarts this
 * process. Live calls are drained for a while and then cut (MED-41), calls that
 * come due during the restart are delayed, and in-memory callback timers are
 * lost. Until deploys stop cutting calls, the rule is: merge only when no call
 * is live and none is due in the next few minutes. This module answers that
 * question with counts only (no ids, no patient data).
 *
 * The rules are pure (`evaluateDeployReadiness`); the live numbers come from a
 * probe the server registers at startup, because the call sessions live in this
 * process's memory. No probe (a process that holds no calls) means unknown, and
 * unknown is "wait": the check fails closed.
 */

export const DEPLOY_READINESS_WINDOW_MINUTES = 10;

export interface LiveCallCounts {
  /** Patient phone calls bridged through /ws/voice. */
  phone: number;
  /** Browser voice sessions (/ws/web-client). */
  browser: number;
  /** Office calls (coordinator and clinic bridges). */
  office: number;
  /** In-memory callback timers that a restart would lose. */
  callbackTimers: number;
  /** True once a shutdown drain has started in this process. */
  draining: boolean;
}

export interface DueSoonCounts {
  /** Pending touchpoints due between the overdue floor and now + window. */
  dueSoon: number;
  /** Earliest of those, if any. */
  nextDueAt: Date | null;
  /** Touchpoints dispatched in the last few minutes and still awaiting an outcome. */
  inFlight: number;
}

export type DeployReadinessReason =
  | 'live_phone_calls'
  | 'live_browser_sessions'
  | 'live_office_calls'
  | 'calls_in_flight'
  | 'touchpoints_due_soon'
  | 'callback_timers_pending'
  | 'already_draining'
  | 'live_calls_unknown'
  | 'schedule_unknown';

export interface DeployReadinessInput {
  /** null = this process could not say (no probe registered). */
  live: LiveCallCounts | null;
  /** null = the schedule read failed. */
  due: DueSoonCounts | null;
  /** true = automated outreach is stopped, so due touchpoints will not fire. null = unknown. */
  outreachOnHold: boolean | null;
}

export interface DeployReadinessVerdict {
  verdict: 'go' | 'wait';
  reasons: DeployReadinessReason[];
}

/** Go only when every number is known and zero. Anything unknown is "wait". */
export function evaluateDeployReadiness(input: DeployReadinessInput): DeployReadinessVerdict {
  const reasons: DeployReadinessReason[] = [];

  if (!input.live) {
    reasons.push('live_calls_unknown');
  } else {
    if (input.live.draining) reasons.push('already_draining');
    if (input.live.phone > 0) reasons.push('live_phone_calls');
    if (input.live.browser > 0) reasons.push('live_browser_sessions');
    if (input.live.office > 0) reasons.push('live_office_calls');
    if (input.live.callbackTimers > 0) reasons.push('callback_timers_pending');
  }

  if (!input.due) {
    reasons.push('schedule_unknown');
  } else {
    // A call already dialed is about to be (or is) live whatever the hold says.
    if (input.due.inFlight > 0) reasons.push('calls_in_flight');
    // Due touchpoints only matter when they will actually fire. An unknown hold
    // is treated as "not on hold": the cautious reading.
    if (input.due.dueSoon > 0 && input.outreachOnHold !== true) reasons.push('touchpoints_due_soon');
  }

  return { verdict: reasons.length === 0 ? 'go' : 'wait', reasons };
}

// ---------------------------------------------------------------------------
// Live-call probe (registered by server.ts; per process)
// ---------------------------------------------------------------------------

type LiveCallProbe = () => LiveCallCounts;

let liveCallProbe: LiveCallProbe | null = null;

export function registerLiveCallProbe(probe: LiveCallProbe | null): void {
  liveCallProbe = probe;
}

/** The registered probe's answer, or null when none is registered or it throws. */
export function readLiveCalls(): LiveCallCounts | null {
  if (!liveCallProbe) return null;
  try {
    const counts = liveCallProbe();
    const n = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    return {
      phone: n(counts.phone),
      browser: n(counts.browser),
      office: n(counts.office),
      callbackTimers: n(counts.callbackTimers),
      draining: counts.draining === true,
    };
  } catch {
    return null;
  }
}
