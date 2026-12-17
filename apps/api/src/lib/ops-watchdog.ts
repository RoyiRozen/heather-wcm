/**
 * Ops watchdog: a dead-man heartbeat (Nov 17, 2026, architecture review:
 * "a dead-man heartbeat that pages engineering if the escalation sweep
 * stops"; "0 error trackers, uptime monitors or ops alerts").
 *
 * Three conditions, each one alert to engineering (never to a patient):
 *  1. escalation_sweep_stalled: the re-page sweep (unanswered emergencies,
 *     failed clinician pages) has not run for 15 minutes. It runs only from
 *     Vercel Cron, every 5 minutes.
 *  2. scheduler_stalled: Railway's in-process every-minute pass (calls, texts,
 *     follow-ups) has not run for 5 minutes.
 *  3. openai_out_of_credits: an OpenAI request failed for lack of credits in
 *     the last 15 minutes (a text reply, a back-office job, or a voice call that
 *     ended with a credit failure). Happened twice in November, unnoticed.
 *
 * Both hosts run the watchdog, so each watches the other: Railway notices a
 * dead Vercel cron (1), the Vercel cron notices a dead Railway (2). Both dead
 * at once needs an outside monitor (owed).
 *
 * A heartbeat alerts only once it has been seen at least once (armed), so a
 * profile that never runs a given loop (wcm-pilot has no Vercel crons) never
 * alerts on it. Alerts repeat hourly while a condition holds and send one
 * "back to normal" when it clears. Only one host sends each alert: the state
 * row is claimed by compare-and-set. Messages carry no patient data.
 *
 * Recipients: OPS_ALERT_PHONES (texts) and/or OPS_ALERT_EMAILS (email).
 * None set = the alert is only logged (callflowEvent ops.alert.undelivered).
 * OPS_WATCHDOG=false turns the watchdog off.
 */
import { and, eq, gt, ilike, or } from 'drizzle-orm';
import { createLogger } from '../../../../packages/common/src/logger';
import { db } from '../../../../packages/storage/src/db';
import { streamingSessions, systemSettings } from '../../../../packages/storage/src/schema';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { registerProviderFailureListener } from '../../../../packages/models/src/provider-failure';

const logger = createLogger('ops-watchdog');

export const OPS_KEYS = {
  escalationSweep: 'ops_heartbeat:escalation_sla_sweep',
  scheduler: 'ops_heartbeat:railway_scheduler',
  quotaSignal: 'ops_signal:openai_quota',
} as const;

export type OpsCondition = 'escalation_sweep_stalled' | 'scheduler_stalled' | 'openai_out_of_credits';
export const OPS_CONDITIONS: readonly OpsCondition[] = ['escalation_sweep_stalled', 'scheduler_stalled', 'openai_out_of_credits'];

const MIN = 60_000;
export const THRESHOLDS = {
  escalationSweepStaleMs: 15 * MIN,
  schedulerStaleMs: 5 * MIN,
  quotaWindowMs: 15 * MIN,
  realertMs: 60 * MIN,
};

export function isOpsWatchdogEnabled(): boolean {
  const v = process.env.OPS_WATCHDOG?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

// ─── Pure core ──────────────────────────────────────────────────────────────

export interface OpsObservations {
  now: Date;
  escalationSweepAt: Date | null;
  schedulerAt: Date | null;
  quotaSignalAt: Date | null;
  quotaFailedCalls: number;
}

/** Which conditions hold right now. A never-seen heartbeat is not armed. */
export function evaluateOpsConditions(o: OpsObservations): Record<OpsCondition, boolean> {
  const age = (at: Date | null) => (at ? o.now.getTime() - at.getTime() : null);
  const sweepAge = age(o.escalationSweepAt);
  const schedulerAge = age(o.schedulerAt);
  const quotaAge = age(o.quotaSignalAt);
  return {
    escalation_sweep_stalled: sweepAge !== null && sweepAge > THRESHOLDS.escalationSweepStaleMs,
    scheduler_stalled: schedulerAge !== null && schedulerAge > THRESHOLDS.schedulerStaleMs,
    openai_out_of_credits: (quotaAge !== null && quotaAge <= THRESHOLDS.quotaWindowMs) || o.quotaFailedCalls > 0,
  };
}

export interface AlertState {
  active: boolean;
  lastAlertAt: string | null;
}

export function parseAlertState(raw: string | null): AlertState {
  if (!raw) return { active: false, lastAlertAt: null };
  try {
    const v = JSON.parse(raw) as Partial<AlertState>;
    return { active: v.active === true, lastAlertAt: typeof v.lastAlertAt === 'string' ? v.lastAlertAt : null };
  } catch {
    return { active: false, lastAlertAt: null };
  }
}

/** What to send for one condition, and the state to claim before sending. */
export function decideAlert(
  holds: boolean,
  state: AlertState,
  now: Date
): { send: 'alert' | 'recovered' | null; next: AlertState } {
  if (holds) {
    const last = state.lastAlertAt ? Date.parse(state.lastAlertAt) : NaN;
    const due = !state.active || !Number.isFinite(last) || now.getTime() - last >= THRESHOLDS.realertMs;
    return due
      ? { send: 'alert', next: { active: true, lastAlertAt: now.toISOString() } }
      : { send: null, next: state };
  }
  if (state.active) return { send: 'recovered', next: { active: false, lastAlertAt: state.lastAlertAt } };
  return { send: null, next: state };
}

function minutesAgo(at: Date | null, now: Date): string {
  if (!at) return 'unknown';
  return `${Math.round((now.getTime() - at.getTime()) / MIN)} min ago`;
}

/** The message text. Fixed wording, no patient data. */
export function alertText(condition: OpsCondition, kind: 'alert' | 'recovered', o: OpsObservations): string {
  if (kind === 'recovered') {
    const what = {
      escalation_sweep_stalled: 'the escalation re-page sweep is running again',
      scheduler_stalled: "Railway's every-minute scheduler is running again",
      openai_out_of_credits: 'OpenAI requests are succeeding again (no credit failures in 15 min)',
    }[condition];
    return `MedComm ops: back to normal, ${what}.`;
  }
  switch (condition) {
    case 'escalation_sweep_stalled':
      return `MedComm ops ALERT: the escalation re-page sweep has not run since ${minutesAgo(o.escalationSweepAt, o.now)} (expected every 5 min). Unanswered emergencies are not being re-paged and failed clinician pages are not being retried. Check the Vercel cron /api/cron/escalation-sla-sweep.`;
    case 'scheduler_stalled':
      return `MedComm ops ALERT: Railway's every-minute scheduler has not run since ${minutesAgo(o.schedulerAt, o.now)}. Scheduled calls, texts and follow-ups are not going out. Check the Railway service.`;
    case 'openai_out_of_credits':
      return `MedComm ops ALERT: OpenAI is refusing requests for lack of credits${o.quotaFailedCalls > 0 ? ` (${o.quotaFailedCalls} call(s) failed in the last 15 min)` : ''}. Heather cannot talk or text. Add credits to the OpenAI account now.`;
  }
}

// ─── Side effects ───────────────────────────────────────────────────────────

export interface OpsWatchdogDeps {
  readSetting(key: string): Promise<string | null>;
  /** Compare-and-set; true only for the caller that won. `expected` null = row must not exist. */
  claimSetting(key: string, expected: string | null, next: string): Promise<boolean>;
  countQuotaFailedCalls(since: Date): Promise<number>;
  deliver(text: string): Promise<{ delivered: number }>;
}

function parseDate(raw: string | null): Date | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** One watchdog pass. Never throws. */
export async function runOpsWatchdog(options: { now?: Date; deps?: OpsWatchdogDeps } = {}): Promise<{
  conditions: Record<OpsCondition, boolean> | null;
  sent: Array<{ condition: OpsCondition; kind: 'alert' | 'recovered' }>;
}> {
  const sent: Array<{ condition: OpsCondition; kind: 'alert' | 'recovered' }> = [];
  if (!isOpsWatchdogEnabled()) return { conditions: null, sent };
  const now = options.now ?? new Date();
  const deps = options.deps ?? defaultDeps();
  try {
    const [sweep, scheduler, quota, quotaFailedCalls] = await Promise.all([
      deps.readSetting(OPS_KEYS.escalationSweep),
      deps.readSetting(OPS_KEYS.scheduler),
      deps.readSetting(OPS_KEYS.quotaSignal),
      deps.countQuotaFailedCalls(new Date(now.getTime() - THRESHOLDS.quotaWindowMs)),
    ]);
    const observations: OpsObservations = {
      now,
      escalationSweepAt: parseDate(sweep),
      schedulerAt: parseDate(scheduler),
      quotaSignalAt: parseDate(quota),
      quotaFailedCalls,
    };
    const conditions = evaluateOpsConditions(observations);

    for (const condition of OPS_CONDITIONS) {
      const key = `ops_alert:${condition}`;
      const raw = await deps.readSetting(key);
      const decision = decideAlert(conditions[condition], parseAlertState(raw), now);
      if (!decision.send) continue;
      // Only the host that claims the state row sends (both hosts run this).
      const won = await deps.claimSetting(key, raw, JSON.stringify(decision.next));
      if (!won) continue;
      const text = alertText(condition, decision.send, observations);
      const { delivered } = await deps.deliver(text);
      logger[decision.send === 'alert' ? 'error' : 'info'](
        delivered > 0 ? 'Ops alert sent' : 'Ops alert has no recipients (set OPS_ALERT_PHONES or OPS_ALERT_EMAILS)',
        {
          callflowEvent: delivered > 0 ? 'ops.alert.sent' : 'ops.alert.undelivered',
          condition,
          kind: decision.send,
          delivered,
          text,
        }
      );
      sent.push({ condition, kind: decision.send });
    }
    return { conditions, sent };
  } catch (error) {
    logger.error('Ops watchdog pass failed', error);
    return { conditions: null, sent };
  }
}

/** Stamp a heartbeat (fire-and-forget at call sites). Never throws. */
export async function stampOpsHeartbeat(key: string, now: Date = new Date()): Promise<void> {
  try {
    await systemSettingsRepository.set(key, now.toISOString());
  } catch (error) {
    logger.warn('Could not stamp ops heartbeat', { key, error: error instanceof Error ? error.message : 'unknown' });
  }
}

let lastQuotaStampAt = 0;
let disposeQuotaListener: (() => void) | null = null;

/** Register the OpenAI / Anthropic credit-failure listener once per process. */
export function initOpsSignals(): void {
  if (disposeQuotaListener) return;
  disposeQuotaListener = registerProviderFailureListener((kind, context) => {
    if (kind !== 'openai_quota_exhausted' && kind !== 'anthropic_credits_exhausted') return;
    logger.error('A model provider refused a request for lack of credits', {
      callflowEvent: `ops.${kind}`,
      feature: context.feature,
      model: context.model,
    });
    const now = Date.now();
    if (now - lastQuotaStampAt < MIN) return; // at most one write a minute
    lastQuotaStampAt = now;
    void stampOpsHeartbeat(OPS_KEYS.quotaSignal, new Date(now));
  });
}

function recipients(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function defaultDeps(): OpsWatchdogDeps {
  return {
    readSetting: (key) => systemSettingsRepository.get(key),
    async claimSetting(key, expected, next) {
      if (expected === null) {
        const rows = await db
          .insert(systemSettings)
          .values({ key, value: next })
          .onConflictDoNothing()
          .returning({ key: systemSettings.key });
        return rows.length > 0;
      }
      const rows = await db
        .update(systemSettings)
        .set({ value: next, updatedAt: new Date() })
        .where(and(eq(systemSettings.key, key), eq(systemSettings.value, expected)))
        .returning({ key: systemSettings.key });
      return rows.length > 0;
    },
    async countQuotaFailedCalls(since) {
      const rows = await db
        .select({ id: streamingSessions.id })
        .from(streamingSessions)
        .where(
          and(
            eq(streamingSessions.endReason, 'provider_failure'),
            gt(streamingSessions.endedAt, since),
            or(
              ilike(streamingSessions.endDetail, '%credit%'),
              ilike(streamingSessions.endDetail, '%quota%')
            )
          )
        )
        .limit(50);
      return rows.length;
    },
    async deliver(text) {
      let delivered = 0;
      const phones = recipients('OPS_ALERT_PHONES');
      if (phones.length > 0) {
        const { createSMSClient } = await import('../../../../packages/transport/src/sms-client');
        const sms = createSMSClient();
        for (const to of phones) {
          try {
            // demo-guard: n/a engineering ops alert to OPS_ALERT_PHONES, never a patient; no PHI
            await sms.sendSMS({ to, body: text });
            delivered += 1;
          } catch (error) {
            logger.error('Ops alert text failed', error, { recipientIndex: phones.indexOf(to) });
          }
        }
      }
      const emails = recipients('OPS_ALERT_EMAILS');
      if (emails.length > 0) {
        try {
          const { createEmailClient } = await import('../../../../packages/transport/src/email-client');
          await createEmailClient().sendEmail({ to: emails, subject: text.split(':')[0], text });
          delivered += emails.length;
        } catch (error) {
          logger.error('Ops alert email failed', error);
        }
      }
      return { delivered };
    },
  };
}
