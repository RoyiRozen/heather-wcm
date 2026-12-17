/**
 * Coverage observation storage (0105, FEATURE_ED_TRANSITIONS).
 *
 * Observations preserve the patient's words and eligibility results as an
 * append-only history; `patients.payer` remains the payer class of record.
 */
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import {
  coverageObservations,
  db,
  patients,
  type CoverageObservationSource,
  type CoverageObservation,
  type NewCoverageObservation,
} from '../db';

class CoverageObservationRepository {
  async record(data: NewCoverageObservation): Promise<CoverageObservation> {
    const [row] = await db.insert(coverageObservations).values(data).returning();
    return row;
  }

  async latestForPatient(patientId: string): Promise<CoverageObservation | undefined> {
    const [row] = await db
      .select()
      .from(coverageObservations)
      .where(eq(coverageObservations.patientId, patientId))
      .orderBy(desc(coverageObservations.recordedAt))
      .limit(1);
    return row;
  }

  async latestForPatientBySource(
    patientId: string,
    source: string
  ): Promise<CoverageObservation | undefined> {
    const [row] = await db
      .select()
      .from(coverageObservations)
      .where(
        and(
          eq(coverageObservations.patientId, patientId),
          eq(coverageObservations.source, source as CoverageObservationSource)
        )
      )
      .orderBy(desc(coverageObservations.recordedAt))
      .limit(1);
    return row;
  }

  async listForPatient(patientId: string, limit = 20): Promise<CoverageObservation[]> {
    return db
      .select()
      .from(coverageObservations)
      .where(eq(coverageObservations.patientId, patientId))
      .orderBy(desc(coverageObservations.recordedAt))
      .limit(limit);
  }

  /** Coverage observations recorded in [start, end), optionally org-scoped. */
  async findRecordedInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<CoverageObservation[]> {
    const conditions = [
      gte(coverageObservations.recordedAt, params.start),
      lt(coverageObservations.recordedAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            coverageObservations.patientId,
            db
              .select({ id: patients.id })
              .from(patients)
              .where(inArray(patients.organizationId, params.organizationIds))
          )
        );
      }
    }
    return db
      .select()
      .from(coverageObservations)
      .where(and(...conditions))
      .orderBy(coverageObservations.recordedAt);
  }
}

export const coverageObservationRepository = new CoverageObservationRepository();
