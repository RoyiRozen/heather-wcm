/**
 * Enrollment contact timing: text first, first call 5 minutes later.
 * ===================================================================
 * Runs right after a protocol's touchpoints are scheduled at enrollment (the
 * dashboard assignment, restart-journey and the org default journey all reach
 * it). Royi, 2026-10-15: Heather must never call right on enrollment. The
 * patient gets a text first, and the first call rings
 * ENROLLMENT_FIRST_CALL_DELAY_MINUTES after enrollment.
 *
 * - A pending CALL that would ring before now + 5 min (and is not already too
 *   overdue for the scheduler to ever fire it) moves to now + 5 min. Calls at
 *   or after that are untouched, so presets whose first call is later (ED
 *   teach-back +60 min, ED follow-up Day 2) do not change.
 * - When a call was moved, an unblocked pending SMS due at or before it is the
 *   heads-up. If its text promises "in about N minutes" (the HF onboarding
 *   text, stored in the template), the row's own copy is corrected to 5. If no
 *   such SMS exists (ED intro presets), one heads-up text is added at now.
 * - No calling-window clamp, and a failed text does not hold the call (both by
 *   Royi's decision).
 *
 * The planner is pure; `applyEnrollmentContactTiming` does the writes through
 * injectable repository methods and never throws.
 */
import { createLogger } from '../../common/src/logger';
import { ENROLLMENT_FIRST_CALL_DELAY_MINUTES } from '../../storage/src/lib/call-zero-touchpoint';

const logger = createLogger('enrollment-contact-timing');

export { ENROLLMENT_FIRST_CALL_DELAY_MINUTES };

/** Same window the scheduler uses (`SCHEDULER_MAX_OVERDUE_MINUTES`): an older row never fires, so it is left alone. */
const DEFAULT_OVERDUE_MINUTES = 15;

export const ENROLLMENT_HEADS_UP_SMS_PURPOSE = 'enrollment_heads_up_sms';

/** `{callTime}` is filled at send time from the next pending call (protocol-executor.ts). */
export const ENROLLMENT_HEADS_UP_SMS: Record<'en' | 'es', string> = {
  en: "Hi, this is Heather, your AI care companion from the care team. I'll call you in about 5 minutes, around {callTime}, for a quick welcome call. Reply here anytime if that's easier. If this is an emergency, call 9-1-1.",
  es: 'Hola, soy Heather, su asistente de cuidado con inteligencia artificial del equipo de atención. Le llamaré en unos 5 minutos, alrededor de las {callTime}, para una breve llamada de bienvenida. Puede responder aquí cuando quiera. Si es una emergencia, llame al 9-1-1.',
};

const MINUTES_PROMISE = /\bin about \d+ minutes?\b/i;

/**
 * Nov 6, 2026: the in-ED teach-back call is started by the RA (a button on the
 * profile), not on a timer. The call row is held with this reason until then,
 * and the heads-up text promises a call "shortly" instead of a time.
 */
export const RA_START_HOLD_REASON = 'awaiting_ra_start';

/** The heads-up text for an ED patient whose first call the RA starts. */
export const ENROLLMENT_RA_START_HEADS_UP_SMS: Record<'en' | 'es', string> = {
  en: "Hi, this is Heather, your AI care companion from the care team. You'll get a call from me shortly to go over your visit and what to expect at home. Please save this number. If this is an emergency, call 9-1-1.",
  es: 'Hola, soy Heather, su asistente de cuidado con inteligencia artificial del equipo de atención. Recibirá una llamada mía en breve para repasar su visita y qué esperar en casa. Por favor guarde este número. Si es una emergencia, llame al 9-1-1.',
};

export interface EnrollmentTimingRow {
  id: string;
  status: string;
  isBlocked: boolean;
  scheduledAt: Date;
  channel: 'call' | 'sms';
  messageTemplate: string | null;
}

export interface EnrollmentTimingPlan {
  moveCalls: Array<{ id: string; scheduledAt: Date }>;
  rewriteSms: Array<{ id: string; messageTemplate: string }>;
  addHeadsUpSmsAt: Date | null;
}

export function planEnrollmentContactTiming(input: {
  now: Date;
  rows: EnrollmentTimingRow[];
  overdueMinutes?: number;
}): EnrollmentTimingPlan {
  const plan: EnrollmentTimingPlan = { moveCalls: [], rewriteSms: [], addHeadsUpSmsAt: null };
  const nowMs = input.now.getTime();
  const windowStartMs = nowMs - (input.overdueMinutes ?? DEFAULT_OVERDUE_MINUTES) * 60_000;
  const firstCallAt = new Date(nowMs + ENROLLMENT_FIRST_CALL_DELAY_MINUTES * 60_000);
  const pending = input.rows.filter(
    (row) => row.status === 'pending' && row.scheduledAt.getTime() >= windowStartMs
  );

  for (const row of pending) {
    // A held call (the in-ED call the RA starts) never rings on a timer.
    if (row.channel === 'call' && !row.isBlocked && row.scheduledAt.getTime() < firstCallAt.getTime()) {
      plan.moveCalls.push({ id: row.id, scheduledAt: firstCallAt });
    }
  }
  if (plan.moveCalls.length === 0) return plan;

  const headsUp = pending.filter(
    (row) => row.channel === 'sms' && !row.isBlocked && row.scheduledAt.getTime() <= firstCallAt.getTime()
  );
  if (headsUp.length === 0) {
    plan.addHeadsUpSmsAt = input.now;
    return plan;
  }
  for (const row of headsUp) {
    if (!row.messageTemplate || !MINUTES_PROMISE.test(row.messageTemplate)) continue;
    const corrected = row.messageTemplate.replace(
      MINUTES_PROMISE,
      `in about ${ENROLLMENT_FIRST_CALL_DELAY_MINUTES} minutes`
    );
    if (corrected !== row.messageTemplate) plan.rewriteSms.push({ id: row.id, messageTemplate: corrected });
  }
  return plan;
}

interface ScheduledRowLike {
  id: string;
  status: string;
  isBlocked: boolean;
  scheduledAt: Date | string;
  definitionSnapshot?: unknown;
}

export interface EnrollmentTimingDeps {
  findScheduledTouchpoints(protocolId: string): Promise<ScheduledRowLike[]>;
  rescheduleTouchpointIfPending(id: string, scheduledAt: Date): Promise<unknown>;
  tagTouchpointSnapshot(id: string, extra: Record<string, unknown>): Promise<unknown>;
  addTouchpointToProtocol(
    protocolId: string,
    data: { channel: 'sms'; scheduledAt: Date; purpose: string; messageTemplate: string }
  ): Promise<unknown>;
}

async function defaultDeps(): Promise<EnrollmentTimingDeps> {
  const { patientProtocolRepository } = await import(
    '../../storage/src/repositories/patient-protocol-repository'
  );
  return patientProtocolRepository;
}

function toRow(row: ScheduledRowLike): EnrollmentTimingRow {
  const snapshot = (row.definitionSnapshot ?? {}) as { channel?: string; messageTemplate?: string | null };
  return {
    id: row.id,
    status: row.status,
    isBlocked: row.isBlocked,
    scheduledAt: new Date(row.scheduledAt),
    channel: snapshot.channel === 'call' ? 'call' : 'sms',
    messageTemplate: snapshot.messageTemplate ?? null,
  };
}

/** Applies the plan to one freshly scheduled protocol. Returns how many rows changed; never throws. */
export async function applyEnrollmentContactTiming(
  protocolId: string,
  options: { now?: Date; language?: string | null } = {},
  deps?: EnrollmentTimingDeps
): Promise<{ changed: number }> {
  try {
    const repo = deps ?? (await defaultDeps());
    const now = options.now ?? new Date();
    const rows = (await repo.findScheduledTouchpoints(protocolId)).map(toRow);
    const plan = planEnrollmentContactTiming({
      now,
      rows,
      overdueMinutes: Number(process.env.SCHEDULER_MAX_OVERDUE_MINUTES) || DEFAULT_OVERDUE_MINUTES,
    });

    for (const move of plan.moveCalls) {
      await repo.rescheduleTouchpointIfPending(move.id, move.scheduledAt);
    }
    for (const rewrite of plan.rewriteSms) {
      await repo.tagTouchpointSnapshot(rewrite.id, { messageTemplate: rewrite.messageTemplate });
    }
    if (plan.addHeadsUpSmsAt) {
      await repo.addTouchpointToProtocol(protocolId, {
        channel: 'sms',
        scheduledAt: plan.addHeadsUpSmsAt,
        purpose: ENROLLMENT_HEADS_UP_SMS_PURPOSE,
        messageTemplate: ENROLLMENT_HEADS_UP_SMS[options.language === 'es' ? 'es' : 'en'],
      });
    }

    const changed = plan.moveCalls.length + plan.rewriteSms.length + (plan.addHeadsUpSmsAt ? 1 : 0);
    if (changed > 0) {
      logger.info('Enrollment contact timing applied', {
        callflowEvent: 'enrollment.contact_timing',
        protocolId,
        callsMoved: plan.moveCalls.length,
        smsRewritten: plan.rewriteSms.length,
        headsUpAdded: Boolean(plan.addHeadsUpSmsAt),
      });
    }
    return { changed };
  } catch (error) {
    logger.warn('Enrollment contact timing failed; keeping template times', {
      protocolId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { changed: 0 };
  }
}
