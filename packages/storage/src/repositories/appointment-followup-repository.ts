/**
 * Appointment follow-up loops (0104, FEATURE_APPOINTMENT_FOLLOWUP).
 *
 * Storage only. `state` must be changed through
 * packages/triage/src/appointment-followup.ts (the single writer: edge matrix +
 * compare-and-set) — never call `setState` from anywhere else.
 *
 * Step claims: each reminder step has a `*HandledAt` column. `claimStep` sets it
 * with a `WHERE column IS NULL` predicate, so when the Vercel cron and the
 * in-process scheduler sweep at the same moment only one of them sends.
 */
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  db,
  appointmentFollowups,
  type AppointmentFollowup,
  type NewAppointmentFollowup,
} from '../db';

export const APPOINTMENT_FOLLOWUP_STATES = [
  'upcoming',
  'attendance_due',
  'attended',
  'missed',
  'unconfirmed',
  'cancelled',
] as const;
export type AppointmentFollowupState = (typeof APPOINTMENT_FOLLOWUP_STATES)[number];

/** States the sweep still acts on. */
export const APPOINTMENT_FOLLOWUP_OPEN_STATES: AppointmentFollowupState[] = ['upcoming', 'attendance_due'];

export type AppointmentFollowupSourceType = 'scheduled_appointment' | 'appointment';

export type AppointmentFollowupStep =
  | 'confirmation'
  | 'day_before'
  | 'morning_of'
  | 'attendance_check'
  | 'attendance_call';

export type AppointmentFollowupEventKind =
  | AppointmentFollowupStep
  | 'at_risk'
  | 'outcome'
  | 'rescheduled'
  | 'cancelled'
  | 'care_team_task';

export interface AppointmentFollowupEvent {
  kind: AppointmentFollowupEventKind;
  at: string;
  /** sent | skipped | failed | scheduled | covered | recorded */
  status: string;
  channel?: 'sms' | 'call' | 'dashboard';
  /** Machine reason for a skip/failure, or the outcome value. */
  reason?: string;
  /** Human detail: the text that was sent, the patient's words, a note. */
  detail?: string;
}

const STEP_COLUMNS = {
  confirmation: appointmentFollowups.confirmationHandledAt,
  day_before: appointmentFollowups.dayBeforeHandledAt,
  morning_of: appointmentFollowups.morningOfHandledAt,
  attendance_check: appointmentFollowups.attendanceCheckHandledAt,
  attendance_call: appointmentFollowups.attendanceCallHandledAt,
} as const;

const STEP_FIELDS: Record<AppointmentFollowupStep, keyof NewAppointmentFollowup> = {
  confirmation: 'confirmationHandledAt',
  day_before: 'dayBeforeHandledAt',
  morning_of: 'morningOfHandledAt',
  attendance_check: 'attendanceCheckHandledAt',
  attendance_call: 'attendanceCallHandledAt',
};

class AppointmentFollowupRepository {
  /**
   * Create the loop for a source appointment, or return the existing one. The
   * unique (source_type, source_id) index makes concurrent arming safe.
   */
  async createIfAbsent(
    data: NewAppointmentFollowup
  ): Promise<{ row: AppointmentFollowup; created: boolean }> {
    const inserted = await db
      .insert(appointmentFollowups)
      .values(data)
      .onConflictDoNothing({ target: [appointmentFollowups.sourceType, appointmentFollowups.sourceId] })
      .returning();
    if (inserted[0]) return { row: inserted[0], created: true };
    const existing = await this.findBySource(
      data.sourceType as AppointmentFollowupSourceType,
      data.sourceId
    );
    if (!existing) throw new Error('appointment_followups insert conflicted but no row found');
    return { row: existing, created: false };
  }

  async findById(id: string): Promise<AppointmentFollowup | undefined> {
    const [row] = await db.select().from(appointmentFollowups).where(eq(appointmentFollowups.id, id)).limit(1);
    return row;
  }

  async findBySource(
    sourceType: AppointmentFollowupSourceType,
    sourceId: string
  ): Promise<AppointmentFollowup | undefined> {
    const [row] = await db
      .select()
      .from(appointmentFollowups)
      .where(and(eq(appointmentFollowups.sourceType, sourceType), eq(appointmentFollowups.sourceId, sourceId)))
      .limit(1);
    return row;
  }

  /** Every loop for a patient, newest appointment first. */
  async listForPatient(patientId: string, limit = 20): Promise<AppointmentFollowup[]> {
    return db
      .select()
      .from(appointmentFollowups)
      .where(eq(appointmentFollowups.patientId, patientId))
      .orderBy(desc(appointmentFollowups.appointmentAt))
      .limit(limit);
  }

  /** Loops the sweep still has work on. */
  async listOpen(limit = 500): Promise<AppointmentFollowup[]> {
    return db
      .select()
      .from(appointmentFollowups)
      .where(inArray(appointmentFollowups.state, APPOINTMENT_FOLLOWUP_OPEN_STATES))
      .orderBy(appointmentFollowups.appointmentAt)
      .limit(limit);
  }

  /**
   * The care-team board: everything still open or unconfirmed, plus loops whose
   * appointment fell inside the lookback (so closed loops stay visible).
   */
  async listForBoard(since: Date, limit = 300): Promise<AppointmentFollowup[]> {
    return db
      .select()
      .from(appointmentFollowups)
      .where(
        or(
          inArray(appointmentFollowups.state, [...APPOINTMENT_FOLLOWUP_OPEN_STATES, 'unconfirmed']),
          gte(appointmentFollowups.appointmentAt, since)
        )
      )
      .orderBy(desc(appointmentFollowups.appointmentAt))
      .limit(limit);
  }

  /**
   * Compare-and-set state change. Returns the updated row, or undefined when the
   * row was no longer in `expectedFrom` (a concurrent writer won).
   * ONLY packages/triage/src/appointment-followup.ts may call this.
   */
  async setState(
    id: string,
    to: AppointmentFollowupState,
    opts: { expectedFrom: AppointmentFollowupState; patch?: Partial<NewAppointmentFollowup>; at?: Date }
  ): Promise<AppointmentFollowup | undefined> {
    const [row] = await db
      .update(appointmentFollowups)
      .set({ ...(opts.patch ?? {}), state: to, updatedAt: opts.at ?? new Date() })
      .where(and(eq(appointmentFollowups.id, id), eq(appointmentFollowups.state, opts.expectedFrom)))
      .returning();
    return row;
  }

  /** Claim a step exactly once. Returns undefined when another runner already has it. */
  async claimStep(id: string, step: AppointmentFollowupStep, at: Date): Promise<AppointmentFollowup | undefined> {
    const [row] = await db
      .update(appointmentFollowups)
      .set({ [STEP_FIELDS[step]]: at, updatedAt: at } as Partial<NewAppointmentFollowup>)
      .where(and(eq(appointmentFollowups.id, id), isNull(STEP_COLUMNS[step])))
      .returning();
    return row;
  }

  /** Give a claim back (a send failed and the window is still open). */
  async releaseStep(id: string, step: AppointmentFollowupStep): Promise<void> {
    await db
      .update(appointmentFollowups)
      .set({ [STEP_FIELDS[step]]: null, updatedAt: new Date() } as Partial<NewAppointmentFollowup>)
      .where(eq(appointmentFollowups.id, id));
  }

  /** Append to the event log atomically (no read-modify-write). */
  async appendEvent(id: string, event: AppointmentFollowupEvent): Promise<void> {
    await db
      .update(appointmentFollowups)
      .set({
        events: sql`${appointmentFollowups.events} || ${JSON.stringify([event])}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(appointmentFollowups.id, id));
  }

  /** Non-state fields only (snapshot refresh, pendingItemId, re-arming claims after a reschedule). */
  async update(
    id: string,
    patch: Partial<Omit<NewAppointmentFollowup, 'state'>>
  ): Promise<AppointmentFollowup | undefined> {
    const [row] = await db
      .update(appointmentFollowups)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(appointmentFollowups.id, id))
      .returning();
    return row;
  }
}

export const appointmentFollowupRepository = new AppointmentFollowupRepository();
