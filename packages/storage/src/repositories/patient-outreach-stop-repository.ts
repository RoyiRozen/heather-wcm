/**
 * Rows for "Stop all outreach" (migration 0123). A row is open while
 * `resumed_at` is null, and a partial unique index allows one open row per
 * patient. Written only by apps/api/src/lib/patient-outreach-stop.ts; the hot
 * read (`isOpen`) runs on every automated call and text through
 * packages/storage/src/lib/patient-outreach-stop.ts. Ids, counts and names of
 * staff only, never patient text.
 */

import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  db,
  patientOutreachStops,
  patients,
  type PatientOutreachStop,
  type PatientOutreachStopClosedCounts,
} from '../db';

/** One open stop with the patient it belongs to (Admin → Protocol controls). */
export interface OpenPatientOutreachStopRow {
  stop: PatientOutreachStop;
  patient: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    organizationId: string | null;
  };
}

export class PatientOutreachStopRepository {
  /** Is outreach stopped for this patient right now? One indexed lookup. */
  async isOpen(patientId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: patientOutreachStops.id })
      .from(patientOutreachStops)
      .where(and(eq(patientOutreachStops.patientId, patientId), isNull(patientOutreachStops.resumedAt)))
      .limit(1);
    return Boolean(row);
  }

  /** Which of these patients have an open stop (one query, for sweeps). */
  async findOpenPatientIds(patientIds: string[]): Promise<Set<string>> {
    if (patientIds.length === 0) return new Set();
    const rows = await db
      .select({ patientId: patientOutreachStops.patientId })
      .from(patientOutreachStops)
      .where(and(inArray(patientOutreachStops.patientId, patientIds), isNull(patientOutreachStops.resumedAt)));
    return new Set(rows.map((row) => row.patientId));
  }

  async findOpen(patientId: string): Promise<PatientOutreachStop | null> {
    const [row] = await db
      .select()
      .from(patientOutreachStops)
      .where(and(eq(patientOutreachStops.patientId, patientId), isNull(patientOutreachStops.resumedAt)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Open a stop. When one is already open (a second press, or two admins at
   * once) the partial unique index refuses the insert and the open row is
   * returned with `created: false`, so a stop is never recorded twice.
   */
  async openStop(input: {
    patientId: string;
    stoppedByUserId: string | null;
    stoppedByName: string | null;
    reason: string | null;
    now: Date;
  }): Promise<{ stop: PatientOutreachStop; created: boolean }> {
    const [created] = await db
      .insert(patientOutreachStops)
      .values({
        patientId: input.patientId,
        stoppedAt: input.now,
        stoppedByUserId: input.stoppedByUserId,
        stoppedByName: input.stoppedByName,
        reason: input.reason,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return { stop: created, created: true };
    const existing = await this.findOpen(input.patientId);
    if (!existing) {
      // The conflicting row was closed between the insert and this read.
      throw new Error('Outreach stop could not be opened');
    }
    return { stop: existing, created: false };
  }

  /** What the stop cancelled, filled in after the cancelling ran. */
  async recordStopResults(
    stopId: string,
    results: {
      cancelledProtocolIds: string[];
      closedCounts: PatientOutreachStopClosedCounts;
      warnings: string[];
      now: Date;
    }
  ): Promise<void> {
    await db
      .update(patientOutreachStops)
      .set({
        cancelledProtocolIds: results.cancelledProtocolIds,
        closedCounts: results.closedCounts,
        warnings: results.warnings,
        updatedAt: results.now,
      })
      .where(eq(patientOutreachStops.id, stopId));
  }

  /** Close the open stop. Returns null when outreach was not stopped. */
  async closeStop(
    patientId: string,
    input: {
      resumedByUserId: string | null;
      resumedByName: string | null;
      resumeReason: string | null;
      now: Date;
    }
  ): Promise<PatientOutreachStop | null> {
    const [row] = await db
      .update(patientOutreachStops)
      .set({
        resumedAt: input.now,
        resumedByUserId: input.resumedByUserId,
        resumedByName: input.resumedByName,
        resumeReason: input.resumeReason,
        updatedAt: input.now,
      })
      .where(and(eq(patientOutreachStops.patientId, patientId), isNull(patientOutreachStops.resumedAt)))
      .returning();
    return row ?? null;
  }

  /** The newest stop for this patient, open or closed. */
  async latestForPatient(patientId: string): Promise<PatientOutreachStop | null> {
    const [row] = await db
      .select()
      .from(patientOutreachStops)
      .where(eq(patientOutreachStops.patientId, patientId))
      .orderBy(desc(patientOutreachStops.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** Every open stop, newest first, optionally one organization's patients. */
  async listOpen(filter: { organizationId?: string } = {}): Promise<OpenPatientOutreachStopRow[]> {
    const rows = await db
      .select({
        stop: patientOutreachStops,
        patientId: patients.id,
        firstName: patients.firstName,
        lastName: patients.lastName,
        organizationId: patients.organizationId,
      })
      .from(patientOutreachStops)
      .innerJoin(patients, eq(patientOutreachStops.patientId, patients.id))
      .where(
        and(
          isNull(patientOutreachStops.resumedAt),
          filter.organizationId ? eq(patients.organizationId, filter.organizationId) : sql`true`
        )
      )
      .orderBy(desc(patientOutreachStops.stoppedAt));
    return rows.map((row) => ({
      stop: row.stop,
      patient: {
        id: row.patientId,
        firstName: row.firstName ?? null,
        lastName: row.lastName ?? null,
        organizationId: row.organizationId ?? null,
      },
    }));
  }
}

export const patientOutreachStopRepository = new PatientOutreachStopRepository();
