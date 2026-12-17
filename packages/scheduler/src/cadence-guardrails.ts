import {
  DEFAULT_CALL_WINDOW,
  addLocalDaysAtHour,
  clampToCallWindow,
  localParts,
  type CallWindow,
} from '../../storage/src/lib/local-time';
import type { CadenceRecommendationValue } from './cadence-recommendation';

// Re-exported so existing consumers/tests keep their import surface; the
// implementation lives in storage's local-time lib, shared with the base
// protocol scheduler (doc 11 PR-2).
export { addLocalDaysAtHour, localParts };

export type OrchestratorAction = 'reschedule' | 'create' | 'none';

export interface GuardrailContext {
  now: Date;
  nextTouchpointAt: Date | null;
  protocolStartDate: Date;
  protocolEndDate: Date | null;
  callWindow?: { startHourLocal: number; endHourLocal: number; timeZone: string };
  /** Most recent executed contact — anchors the weekly-floor cap on pushes. */
  lastContactAt?: Date | null;
  /** Day-in-protocol (0-based); the weekly floor applies through day 30. */
  dayInProtocol?: number | null;
}

export interface GuardrailResult {
  action: OrchestratorAction;
  targetAt: Date | null;
  clamped: boolean;
  reasons: string[];
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function enforceCallWindow(
  target: Date,
  window: CallWindow,
  reasons: string[]
): { target: Date; clamped: boolean } {
  const result = clampToCallWindow(target, window);
  if (result.clamped) {
    reasons.push(
      `rolled forward to next calling window (${window.startHourLocal}:00 ${window.timeZone})`
    );
  }
  return result;
}

export function clampProposedAction(
  recommendation: CadenceRecommendationValue,
  ctx: GuardrailContext
): GuardrailResult {
  const reasons: string[] = [];
  const window = ctx.callWindow ?? DEFAULT_CALL_WINDOW;
  const earliest = new Date(ctx.now.getTime() + 3 * HOUR_MS);

  if (recommendation === 'keep_protocol') {
    return { action: 'none', targetAt: null, clamped: false, reasons: ['protocol cadence retained'] };
  }

  // Tier changes are proposals for clinician review — never a calendar action,
  // never auto-applied (doc 11 §3c).
  if (recommendation === 'propose_tier_up' || recommendation === 'propose_tier_down') {
    return {
      action: 'none',
      targetAt: null,
      clamped: false,
      reasons: ['tier change is a clinician-approved proposal; no calendar change'],
    };
  }

  // Insert moves (doc 11 §3c): create ONE additional call without touching the
  // scheduled cadence. The runtime ≤2 calls/day ceiling still applies at
  // execution time regardless of what is created here.
  if (recommendation === 'add_recheck_tomorrow') {
    if (
      ctx.nextTouchpointAt &&
      ctx.nextTouchpointAt.getTime() <= ctx.now.getTime() + 36 * HOUR_MS
    ) {
      return {
        action: 'none',
        targetAt: null,
        clamped: false,
        reasons: ['a call is already coming within 36 hours; recheck folds into it'],
      };
    }
    let target = addLocalDaysAtHour(ctx.now, 1, 10, 0, window.timeZone);
    let clamped = false;
    if (target.getTime() < earliest.getTime()) {
      target = earliest;
      clamped = true;
      reasons.push('clamped to +3h floor');
    }
    const windowResult = enforceCallWindow(target, window, reasons);
    target = windowResult.target;
    clamped ||= windowResult.clamped;
    if (ctx.protocolEndDate && target.getTime() > ctx.protocolEndDate.getTime()) {
      return {
        action: 'none',
        targetAt: null,
        clamped: true,
        reasons: [...reasons, 'no valid room before protocol end date'],
      };
    }
    return { action: 'create', targetAt: target, clamped, reasons };
  }

  if (recommendation === 'add_med_change_safety') {
    const day6 = ctx.now.getTime() + 6 * DAY_MS;
    const day8 = ctx.now.getTime() + 8 * DAY_MS;
    if (
      ctx.nextTouchpointAt &&
      ctx.nextTouchpointAt.getTime() >= day6 &&
      ctx.nextTouchpointAt.getTime() <= day8
    ) {
      return {
        action: 'none',
        targetAt: null,
        clamped: false,
        reasons: ['an existing call on day 6–8 absorbs the safety screen'],
      };
    }
    let target = addLocalDaysAtHour(ctx.now, 7, 10, 0, window.timeZone);
    let clamped = false;
    const windowResult = enforceCallWindow(target, window, reasons);
    target = windowResult.target;
    clamped ||= windowResult.clamped;
    if (ctx.protocolEndDate && target.getTime() > ctx.protocolEndDate.getTime()) {
      return {
        action: 'none',
        targetAt: null,
        clamped: true,
        reasons: [...reasons, 'no valid room before protocol end date'],
      };
    }
    return { action: 'create', targetAt: target, clamped, reasons };
  }

  if (recommendation === 'schedule_call') {
    if (ctx.nextTouchpointAt) {
      return {
        action: 'none',
        targetAt: null,
        clamped: false,
        reasons: ['a pending call already exists; nothing to create'],
      };
    }
    // With no prior slot to anchor to, new calls use 10:00 patient-local on
    // the following local day: a consistent start-of-window-ish default.
    let target = addLocalDaysAtHour(ctx.now, 1, 10, 0, window.timeZone);
    let clamped = false;
    if (target.getTime() < earliest.getTime()) {
      target = earliest;
      clamped = true;
      reasons.push('clamped to +3h floor');
    }
    const windowResult = enforceCallWindow(target, window, reasons);
    target = windowResult.target;
    clamped ||= windowResult.clamped;
    if (ctx.protocolEndDate && target.getTime() > ctx.protocolEndDate.getTime()) {
      return {
        action: 'none',
        targetAt: null,
        clamped: true,
        reasons: [...reasons, 'no valid room before protocol end date'],
      };
    }
    return { action: 'create', targetAt: target, clamped, reasons };
  }

  if (!ctx.nextTouchpointAt) {
    return {
      action: 'none',
      targetAt: null,
      clamped: false,
      reasons: ['there is no pending call to reschedule'],
    };
  }

  const pushDays =
    recommendation === 'push_1_day'
      ? 1
      : recommendation === 'push_2_days'
        ? 2
        : recommendation === 'push_3_days'
          ? 3
          : null;
  let target: Date;
  let clamped = false;

  if (pushDays !== null) {
    const existingLocal = localParts(ctx.nextTouchpointAt, window.timeZone);
    target = addLocalDaysAtHour(
      ctx.nextTouchpointAt,
      pushDays,
      existingLocal.hour,
      existingLocal.minute,
      window.timeZone
    );
    const pushCap = new Date(ctx.nextTouchpointAt.getTime() + 3 * DAY_MS);
    if (target.getTime() > pushCap.getTime()) {
      target = pushCap;
      clamped = true;
      reasons.push('capped at +3 days from current scheduled slot');
    }
    // Deterministic floor (doc 11 §3c): through day 30, pushes can never open
    // a gap of more than 7 days since the last executed contact.
    if (ctx.dayInProtocol != null && ctx.dayInProtocol < 30) {
      const gapAnchor = ctx.lastContactAt ?? ctx.now;
      const weeklyFloorCap = new Date(gapAnchor.getTime() + 7 * DAY_MS);
      if (target.getTime() > weeklyFloorCap.getTime()) {
        target = weeklyFloorCap;
        clamped = true;
        reasons.push('clamped to weekly contact floor (≥1 contact/week through day 30)');
      }
    }
    if (ctx.protocolEndDate && target.getTime() > ctx.protocolEndDate.getTime()) {
      if (ctx.protocolEndDate.getTime() <= earliest.getTime()) {
        return {
          action: 'none',
          targetAt: null,
          clamped: true,
          reasons: ['no valid room to push before protocol end date'],
        };
      }
      target = new Date(ctx.protocolEndDate);
      clamped = true;
      reasons.push('capped at protocol end date');
    }
  } else if (recommendation === 'same_day') {
    target = new Date(ctx.now.getTime() + 3 * HOUR_MS);
  } else {
    const days = recommendation === 'next_day' ? 1 : recommendation === 'in_2_days' ? 2 : 3;
    const existingLocal = localParts(ctx.nextTouchpointAt, window.timeZone);
    target = addLocalDaysAtHour(
      ctx.now,
      days,
      existingLocal.hour,
      existingLocal.minute,
      window.timeZone
    );
  }

  if (target.getTime() < earliest.getTime()) {
    target = earliest;
    clamped = true;
    reasons.push('clamped to +3h floor');
  }

  const windowResult = enforceCallWindow(target, window, reasons);
  target = windowResult.target;
  clamped ||= windowResult.clamped;

  if (ctx.protocolEndDate && target.getTime() > ctx.protocolEndDate.getTime()) {
    if (ctx.protocolEndDate.getTime() <= earliest.getTime()) {
      return {
        action: 'none',
        targetAt: null,
        clamped: true,
        reasons: [...reasons, 'no valid room before protocol end date'],
      };
    }
    target = new Date(ctx.protocolEndDate);
    clamped = true;
    reasons.push('capped at protocol end date');
  }

  return { action: 'reschedule', targetAt: target, clamped, reasons };
}
