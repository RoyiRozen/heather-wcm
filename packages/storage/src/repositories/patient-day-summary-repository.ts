import { and, desc, eq, inArray } from 'drizzle-orm';

import { db, patientDaySummaries, type PatientDaySummary } from '../db';
import type { StructuredCallSummary } from '../types/call-summary';

/**
 * Day-level rollups, one row per patient per day.
 *
 * A day is written once and only once it is CLOSED — it is over, or the per-day
 * call cap has been reached — so a row existing means "this day is finished and
 * this is what it came to". `callCount` records how many call notes it was built
 * from, which is what lets a caller notice that another call has landed on a day
 * that was already rolled up.
 */
export const patientDaySummaryRepository = {
  /** The rollup for one day, or undefined while the day is still open. */
  async findByPatientAndDay(
    patientId: string,
    day: string
  ): Promise<PatientDaySummary | undefined> {
    const [row] = await db
      .select()
      .from(patientDaySummaries)
      .where(and(eq(patientDaySummaries.patientId, patientId), eq(patientDaySummaries.day, day)))
      .limit(1);
    return row;
  },

  /** Rollups for several days at once — newest day first. */
  async findByPatientAndDays(patientId: string, days: string[]): Promise<PatientDaySummary[]> {
    if (days.length === 0) return [];
    return db
      .select()
      .from(patientDaySummaries)
      .where(and(eq(patientDaySummaries.patientId, patientId), inArray(patientDaySummaries.day, days)))
      .orderBy(desc(patientDaySummaries.day));
  },

  /** Every rollup for a patient, newest day first. */
  async listByPatientId(patientId: string, limit = 60): Promise<PatientDaySummary[]> {
    return db
      .select()
      .from(patientDaySummaries)
      .where(eq(patientDaySummaries.patientId, patientId))
      .orderBy(desc(patientDaySummaries.day))
      .limit(limit);
  },

  /**
   * Written on (patient, day), so re-closing a day whose calls have changed
   * replaces the rollup rather than adding a second one.
   */
  async upsert(input: {
    patientId: string;
    day: string;
    protocolDay?: number | null;
    summary: string;
    structured?: StructuredCallSummary | null;
    callCount: number;
    closedReason: 'day_over' | 'call_limit';
    model?: string | null;
  }): Promise<PatientDaySummary> {
    const now = new Date();
    const [row] = await db
      .insert(patientDaySummaries)
      .values({
        patientId: input.patientId,
        day: input.day,
        protocolDay: input.protocolDay ?? null,
        summary: input.summary,
        structured: input.structured ?? null,
        callCount: input.callCount,
        closedReason: input.closedReason,
        model: input.model ?? null,
        generatedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [patientDaySummaries.patientId, patientDaySummaries.day],
        set: {
          protocolDay: input.protocolDay ?? null,
          summary: input.summary,
          structured: input.structured ?? null,
          callCount: input.callCount,
          closedReason: input.closedReason,
          model: input.model ?? null,
          generatedAt: now,
          updatedAt: now,
        },
      })
      .returning();
    return row;
  },

  /**
   * Drop one day's rollup. Used when a test-lab checkpoint is redone: the calls
   * the rollup was built from are being discarded, so the day reopens.
   */
  async deleteByPatientAndDay(patientId: string, day: string): Promise<boolean> {
    const deleted = await db
      .delete(patientDaySummaries)
      .where(and(eq(patientDaySummaries.patientId, patientId), eq(patientDaySummaries.day, day)))
      .returning({ id: patientDaySummaries.id });
    return deleted.length > 0;
  },

  /** Drop every rollup for a patient (full history clear). */
  async deleteByPatientId(patientId: string): Promise<boolean> {
    const deleted = await db
      .delete(patientDaySummaries)
      .where(eq(patientDaySummaries.patientId, patientId))
      .returning({ id: patientDaySummaries.id });
    return deleted.length > 0;
  },
};
