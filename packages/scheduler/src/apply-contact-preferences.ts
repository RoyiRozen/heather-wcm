/**
 * Apply a patient's contact preferences to their already-scheduled protocol
 * touchpoints (Block 12, 2026-08-18).
 *
 * Call 0 happens AFTER enrollment has materialized the whole cascade, so the
 * preferences the patient gives on that call must be applied to what is
 * already scheduled — this is the write-back the block asks for ("the
 * scheduler respects them when materializing later touchpoints").
 *
 * Two dimensions, both enforced in CODE:
 *  * TIME OF DAY — pending future CALL touchpoints move to the patient's
 *    preferred local clock time (coarse time-of-day → HH:MM), clamped into the
 *    calling window with the existing laura-units clamp (local-time.ts).
 *    Explicitly-scheduled touchpoints (a clinician picked the time) are left
 *    alone, same rule the contact-time reasoner uses.
 *  * FREQUENCY — "daily is a lot for our patient population" (Jeanette). Plain
 *    call days beyond the patient's stated frequency are cancelled (with their
 *    same-day SMS heads-up and retry). Days that carry a focus module
 *    (onboarding, fill_check, teach_back, appointment_support, gdmt_check,
 *    med_change_safety, graduation) and Call 0 itself are ANCHORS and are
 *    never thinned — the clinical skeleton stays; only the routine check-ins
 *    between them are spaced out.
 *
 * Pure planning is separated from persistence so the rule is unit-testable
 * without a database (planContactPreferenceChanges).
 */
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import {
  clampToCallWindow,
  localParts,
  localDayKey,
  localDateTimeToDate,
  DEFAULT_CALL_WINDOW,
} from '../../storage/src/lib/local-time';
import { createLogger } from '../../common/src/logger';
import {
  CONTACT_FREQUENCY_MAX_DAYS_PER_WEEK,
  PREFERRED_TIME_OF_DAY_TO_HHMM,
  type ContactTimingPrefs,
} from './scheduling-preferences';

const logger = createLogger('apply-contact-preferences');

/** Days whose call carries a focus module — never thinned by a frequency preference. */
const ANCHOR_VARIANTS = new Set([
  'call_0',
  'onboarding',
  'fill_check',
  'teach_back',
  'appointment_support',
  'gdmt_check',
  'med_change_safety',
  'graduation',
]);

export type PlannableTouchpoint = {
  id: string;
  scheduledAt: Date;
  status: string;
  definitionSnapshot?: unknown;
};

export type ContactPreferencePlan = {
  reschedule: Array<{ id: string; from: Date; to: Date }>;
  cancel: Array<{ id: string; reason: 'frequency_preference' }>;
  keptDays: string[];
  thinnedDays: string[];
};

function snapshotOf(tp: PlannableTouchpoint): Record<string, unknown> {
  const snap = tp.definitionSnapshot;
  return snap && typeof snap === 'object' ? (snap as Record<string, unknown>) : {};
}
function channelOf(tp: PlannableTouchpoint): string {
  const c = snapshotOf(tp).channel;
  return typeof c === 'string' ? c : 'call';
}
function variantOf(tp: PlannableTouchpoint): string | null {
  const v = snapshotOf(tp).callVariant;
  return typeof v === 'string' ? v : null;
}
function isExplicitlyScheduled(tp: PlannableTouchpoint): boolean {
  return snapshotOf(tp).explicitSchedule === true;
}

/** Resolve the preferred HH:MM from the prefs, if any. */
export function preferredClockTime(prefs: ContactTimingPrefs): { hour: number; minute: number } | null {
  const hhmm =
    prefs.preferredCallTime ||
    (prefs.preferredTimeOfDay ? PREFERRED_TIME_OF_DAY_TO_HHMM[prefs.preferredTimeOfDay] : undefined);
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/**
 * Pure planner. Given the pending touchpoints of ONE protocol, the patient's
 * prefs, the patient-local timezone and "now", decide what moves and what is
 * thinned. Never touches the past, executed rows, or anchors.
 */
export function planContactPreferenceChanges(
  touchpoints: PlannableTouchpoint[],
  prefs: ContactTimingPrefs,
  timeZone: string,
  now: Date = new Date()
): ContactPreferencePlan {
  const plan: ContactPreferencePlan = { reschedule: [], cancel: [], keptDays: [], thinnedDays: [] };
  const future = touchpoints.filter((tp) => tp.status === 'pending' && tp.scheduledAt.getTime() > now.getTime());

  // --- frequency: thin plain call days ------------------------------------
  const maxPerWeek = prefs.contactFrequency ? CONTACT_FREQUENCY_MAX_DAYS_PER_WEEK[prefs.contactFrequency] : null;
  const cancelledDays = new Set<string>();
  if (maxPerWeek !== null && maxPerWeek < 7) {
    // Group by local day; a day is an anchor if any call on it carries an anchor variant.
    const byDay = new Map<string, PlannableTouchpoint[]>();
    for (const tp of future) {
      const key = localDayKey(tp.scheduledAt, timeZone);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key)!.push(tp);
    }
    const dayKeys = [...byDay.keys()].sort();
    const isAnchorDay = (key: string) => byDay.get(key)!.some((tp) => channelOf(tp) === 'call' && ANCHOR_VARIANTS.has(variantOf(tp) ?? ''));
    const hasCall = (key: string) => byDay.get(key)!.some((tp) => channelOf(tp) === 'call');
    // Walk in 7-day windows from the first future day; keep anchors, then plain
    // days spaced evenly until the weekly budget is spent.
    const firstDay = dayKeys[0];
    const weekIndexOf = (key: string) => {
      const a = new Date(`${firstDay}T00:00:00Z`).getTime();
      const b = new Date(`${key}T00:00:00Z`).getTime();
      return Math.floor((b - a) / (7 * 24 * 60 * 60 * 1000));
    };
    const weeks = new Map<number, string[]>();
    for (const key of dayKeys) {
      if (!hasCall(key)) continue;
      const w = weekIndexOf(key);
      if (!weeks.has(w)) weeks.set(w, []);
      weeks.get(w)!.push(key);
    }
    for (const [, days] of weeks) {
      const anchors = days.filter(isAnchorDay);
      const plain = days.filter((d) => !isAnchorDay(d));
      let budget = Math.max(0, maxPerWeek - anchors.length);
      // Even spacing: pick every k-th plain day.
      const keep = new Set<string>();
      if (budget > 0 && plain.length > 0) {
        const step = plain.length / budget;
        for (let i = 0; i < budget && Math.floor(i * step) < plain.length; i++) keep.add(plain[Math.floor(i * step)]);
      }
      for (const d of plain) {
        if (keep.has(d)) plan.keptDays.push(d);
        else {
          cancelledDays.add(d);
          plan.thinnedDays.push(d);
        }
      }
      plan.keptDays.push(...anchors);
    }
    for (const tp of future) {
      const key = localDayKey(tp.scheduledAt, timeZone);
      if (cancelledDays.has(key)) plan.cancel.push({ id: tp.id, reason: 'frequency_preference' });
    }
  }

  // --- time of day: move remaining pending calls -------------------------
  const clock = preferredClockTime(prefs);
  if (clock) {
    for (const tp of future) {
      if (channelOf(tp) !== 'call') continue;
      if (isExplicitlyScheduled(tp)) continue;
      if (cancelledDays.has(localDayKey(tp.scheduledAt, timeZone))) continue;
      const local = localParts(tp.scheduledAt, timeZone);
      if (local.hour === clock.hour && local.minute === clock.minute) continue;
      const desired = localDateTimeToDate(
        { ...local, hour: clock.hour, minute: clock.minute, second: 0 },
        timeZone
      );
      const clamped = clampToCallWindow(desired, { ...DEFAULT_CALL_WINDOW, timeZone }).target;
      if (clamped.getTime() <= now.getTime()) continue;
      plan.reschedule.push({ id: tp.id, from: tp.scheduledAt, to: clamped });
    }
  }

  return plan;
}

/** Persist the plan across every active protocol the patient has. */
export async function applyContactPreferencesToPatientSchedule(
  patientId: string,
  prefs: ContactTimingPrefs,
  now: Date = new Date()
): Promise<{ rescheduled: number; cancelled: number; protocols: number }> {
  const protocols = await patientProtocolRepository.findActiveByPatientId(patientId);
  let rescheduled = 0;
  let cancelled = 0;
  for (const protocol of protocols) {
    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id);
    const rows = await patientProtocolRepository.findScheduledTouchpoints(protocol.id);
    const plan = planContactPreferenceChanges(
      rows.map((r) => ({
        id: r.id,
        scheduledAt: new Date(r.scheduledAt),
        status: r.status,
        definitionSnapshot: r.definitionSnapshot,
      })),
      prefs,
      timeZone,
      now
    );
    for (const c of plan.cancel) {
      if (await patientProtocolRepository.cancelTouchpointIfPending(c.id)) cancelled++;
    }
    for (const r of plan.reschedule) {
      if (await patientProtocolRepository.rescheduleTouchpointIfPending(r.id, r.to)) rescheduled++;
    }
    logger.info('Applied contact preferences to protocol schedule', {
      callflowEvent: 'schedule.contact_preferences.applied',
      patientId,
      protocolId: protocol.id,
      rescheduled: plan.reschedule.length,
      cancelled: plan.cancel.length,
      thinnedDays: plan.thinnedDays,
      contactFrequency: prefs.contactFrequency,
      preferredTimeOfDay: prefs.preferredTimeOfDay,
      preferredChannel: prefs.preferredChannel,
    });
  }
  return { rescheduled, cancelled, protocols: protocols.length };
}
