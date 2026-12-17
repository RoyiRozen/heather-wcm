import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  cadenceRecommendations,
  db,
  patients,
  patientStatusSummaryRuns,
  type CadenceRecommendation,
  type NewCadenceRecommendation,
  type PatientStatusSummaryRun,
} from '../db';

const logger = createLogger('cadence-recommendation-repository');

export class CadenceRecommendationRepository {
  /** One recommendation per source call; concurrent workers race safely. */
  async create(data: NewCadenceRecommendation): Promise<CadenceRecommendation> {
    const inserted = await db
      .insert(cadenceRecommendations)
      .values(data)
      .onConflictDoNothing({ target: cadenceRecommendations.sourceTranscriptId })
      .returning();

    if (inserted[0]) {
      logger.info('Cadence recommendation created', {
        id: inserted[0].id,
        patientId: data.patientId,
        recommendation: data.recommendation,
      });
      return inserted[0];
    }

    const existing = await this.findBySourceTranscriptId(data.sourceTranscriptId);
    if (!existing) {
      throw new Error(
        `Cadence recommendation conflict but no row found: ${data.sourceTranscriptId}`
      );
    }
    return existing;
  }

  async findById(id: string): Promise<CadenceRecommendation | undefined> {
    const result = await db
      .select()
      .from(cadenceRecommendations)
      .where(eq(cadenceRecommendations.id, id))
      .limit(1);
    return result[0];
  }

  async findBySourceTranscriptId(
    sourceTranscriptId: string
  ): Promise<CadenceRecommendation | undefined> {
    const result = await db
      .select()
      .from(cadenceRecommendations)
      .where(eq(cadenceRecommendations.sourceTranscriptId, sourceTranscriptId))
      .limit(1);
    return result[0];
  }

  async findByPatientId(
    patientId: string,
    options: { statuses?: CadenceRecommendation['status'][]; limit?: number } = {}
  ): Promise<CadenceRecommendation[]> {
    const conditions = [eq(cadenceRecommendations.patientId, patientId)];
    if (options.statuses && options.statuses.length > 0) {
      conditions.push(inArray(cadenceRecommendations.status, options.statuses));
    }
    return db
      .select()
      .from(cadenceRecommendations)
      .where(and(...conditions))
      .orderBy(desc(cadenceRecommendations.createdAt))
      .limit(options.limit ?? 20);
  }

  /**
   * Completed status-summary runs (with a patient + snapshot) that don't have a
   * cadence recommendation yet — the work queue for the post-call cadence pass.
   */
  async findSummaryRunsAwaitingRecommendation(
    options: { limit?: number; since?: Date } = {}
  ): Promise<PatientStatusSummaryRun[]> {
    const since = options.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await db
      .select({ run: patientStatusSummaryRuns })
      .from(patientStatusSummaryRuns)
      .leftJoin(
        cadenceRecommendations,
        eq(cadenceRecommendations.sourceTranscriptId, patientStatusSummaryRuns.sourceTranscriptId)
      )
      .where(
        and(
          eq(patientStatusSummaryRuns.status, 'completed'),
          isNull(cadenceRecommendations.id)
        )
      )
      .orderBy(desc(patientStatusSummaryRuns.completedAt))
      .limit(options.limit ?? 10);

    return rows
      .map((row) => row.run)
      .filter(
        (run) =>
          run.patientId != null &&
          run.snapshotJson != null &&
          (run.completedAt ? new Date(run.completedAt).getTime() >= since.getTime() : false)
      );
  }

  /** Record the clinician's decision. Only a `proposed` row can be decided. */
  async decide(
    id: string,
    decision: {
      status: 'accepted' | 'overridden';
      decidedByUserId?: string | null;
      decisionNote?: string | null;
      appliedAction?: 'rescheduled' | 'created' | null;
      appliedTouchpointId?: string | null;
      appliedScheduledAt?: Date | null;
      previousScheduledAt?: Date | null;
    }
  ): Promise<CadenceRecommendation | undefined> {
    const result = await db
      .update(cadenceRecommendations)
      .set({
        status: decision.status,
        decidedByUserId: decision.decidedByUserId ?? null,
        decisionNote: decision.decisionNote ?? null,
        appliedAction: decision.appliedAction ?? null,
        appliedTouchpointId: decision.appliedTouchpointId ?? null,
        appliedScheduledAt: decision.appliedScheduledAt ?? null,
        previousScheduledAt: decision.previousScheduledAt ?? null,
        decidedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(cadenceRecommendations.id, id), eq(cadenceRecommendations.status, 'proposed')))
      .returning();
    return result[0];
  }

  /** Claim a proposed recommendation for automatic application (CAS). */
  async claimForApply(id: string): Promise<CadenceRecommendation | null> {
    const result = await db
      .update(cadenceRecommendations)
      .set({
        status: 'applied',
        appliedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(cadenceRecommendations.id, id), eq(cadenceRecommendations.status, 'proposed')))
      .returning();
    return result[0] ?? null;
  }

  /** Complete the audit fields after the calendar write succeeds. */
  async finalizeApply(
    id: string,
    patch: {
      appliedAction: 'rescheduled' | 'created';
      appliedTouchpointId: string;
      appliedScheduledAt: Date;
      previousScheduledAt: Date | null;
    }
  ): Promise<CadenceRecommendation> {
    const result = await db
      .update(cadenceRecommendations)
      .set({
        appliedAction: patch.appliedAction,
        appliedTouchpointId: patch.appliedTouchpointId,
        appliedScheduledAt: patch.appliedScheduledAt,
        previousScheduledAt: patch.previousScheduledAt,
        updatedAt: new Date(),
      })
      .where(eq(cadenceRecommendations.id, id))
      .returning();
    if (!result[0]) {
      throw new Error(`Claimed cadence recommendation disappeared before finalize: ${id}`);
    }
    return result[0];
  }

  async markExpiredAfterFailedApply(
    id: string,
    note: string
  ): Promise<CadenceRecommendation | undefined> {
    const result = await db
      .update(cadenceRecommendations)
      .set({ status: 'expired', decisionNote: note, updatedAt: new Date() })
      .where(eq(cadenceRecommendations.id, id))
      .returning();
    return result[0];
  }

  /**
   * Mark an applied recommendation reverted, provided nobody won the race
   * first. Covers both autopilot rows (`applied`) and rows a clinician applied
   * manually (`accepted`).
   */
  async markReverted(
    id: string,
    opts: { revertedByUserId: string | null; revertNote: string | null }
  ): Promise<CadenceRecommendation | null> {
    const result = await db
      .update(cadenceRecommendations)
      .set({
        status: 'reverted',
        revertedAt: new Date(),
        revertedByUserId: opts.revertedByUserId,
        revertNote: opts.revertNote,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(cadenceRecommendations.id, id),
          inArray(cadenceRecommendations.status, ['applied', 'accepted'])
        )
      )
      .returning();
    return result[0] ?? null;
  }

  /** Record a clinician's manual time adjustment of an applied change. */
  async updateAppliedSchedule(
    id: string,
    scheduledAt: Date
  ): Promise<CadenceRecommendation | null> {
    const result = await db
      .update(cadenceRecommendations)
      .set({ appliedScheduledAt: scheduledAt, updatedAt: new Date() })
      .where(
        and(
          eq(cadenceRecommendations.id, id),
          inArray(cadenceRecommendations.status, ['applied', 'accepted'])
        )
      )
      .returning();
    return result[0] ?? null;
  }

  async findRecentActivity(options: { limit?: number } = {}): Promise<
    Array<
      CadenceRecommendation & {
        patientFirstName: string | null;
        patientLastName: string | null;
      }
    >
  > {
    const rows = await db
      .select({
        recommendation: cadenceRecommendations,
        patientFirstName: patients.firstName,
        patientLastName: patients.lastName,
      })
      .from(cadenceRecommendations)
      .leftJoin(patients, eq(cadenceRecommendations.patientId, patients.id))
      .where(inArray(cadenceRecommendations.status, ['applied', 'accepted', 'reverted']))
      .orderBy(
        sql`coalesce(${cadenceRecommendations.appliedAt}, ${cadenceRecommendations.decidedAt}) desc nulls last`
      )
      .limit(options.limit ?? 25);

    return rows.map((row) => ({
      ...row.recommendation,
      patientFirstName: row.patientFirstName,
      patientLastName: row.patientLastName,
    }));
  }

  /** Proposed recommendations older than `maxAgeMs` are stale — expire them. */
  async expireStaleProposed(maxAgeMs = 48 * 60 * 60 * 1000, now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - maxAgeMs);
    const result = await db
      .update(cadenceRecommendations)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          eq(cadenceRecommendations.status, 'proposed'),
          lt(cadenceRecommendations.createdAt, cutoff)
        )
      )
      .returning({ id: cadenceRecommendations.id });
    return result.length;
  }
}

export const cadenceRecommendationRepository = new CadenceRecommendationRepository();
