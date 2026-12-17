/** Block 20 (2026-08-18): follow-up appointment status observations. */
import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { db } from '../db';
import { appointmentStatusHistory, type AppointmentStatusHistory } from '../schema';

// booked | needs_booking | barrier: the follow-up BOOKING funnel (Block 20).
// attended | no_show: day-of ATTENDANCE, recorded on the next call after an
// appointment (FEATURE_APPOINTMENT_LOOP). Same table, one row per observation;
// the funnel (appointment-funnel.ts) only reads the three booking statuses.
export const APPOINTMENT_STATUSES = ['booked', 'needs_booking', 'barrier', 'attended', 'no_show', 'unknown'] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export const APPOINTMENT_BARRIER_REASONS = ['transportation', 'timing', 'cost', 'no_provider', 'phone_access', 'insurance', 'other'] as const;
export type AppointmentBarrierReason = (typeof APPOINTMENT_BARRIER_REASONS)[number];

class AppointmentStatusHistoryRepository {
  async record(row: {
    patientId: string;
    transcriptId?: string | null;
    status: AppointmentStatus;
    barrierReason?: AppointmentBarrierReason | null;
    detail?: string | null;
    source?: string;
    recordedAt?: Date;
  }): Promise<AppointmentStatusHistory> {
    const [created] = await db
      .insert(appointmentStatusHistory)
      .values({
        patientId: row.patientId,
        transcriptId: row.transcriptId ?? null,
        status: row.status,
        barrierReason: row.barrierReason ?? null,
        detail: row.detail ?? null,
        source: row.source ?? 'voice_tool',
        recordedAt: row.recordedAt ?? new Date(),
      })
      .returning();
    return created;
  }

  async listForPatient(patientId: string): Promise<AppointmentStatusHistory[]> {
    return db
      .select()
      .from(appointmentStatusHistory)
      .where(eq(appointmentStatusHistory.patientId, patientId))
      .orderBy(desc(appointmentStatusHistory.recordedAt));
  }

  async listBetween(from: Date, to: Date): Promise<AppointmentStatusHistory[]> {
    return db
      .select()
      .from(appointmentStatusHistory)
      .where(and(gte(appointmentStatusHistory.recordedAt, from), lte(appointmentStatusHistory.recordedAt, to)))
      .orderBy(appointmentStatusHistory.patientId, appointmentStatusHistory.recordedAt);
  }
}

export const appointmentStatusHistoryRepository = new AppointmentStatusHistoryRepository();
