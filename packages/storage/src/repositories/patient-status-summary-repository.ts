import {
  and,
  asc,
  desc,
  eq,
  isNull,
  lte,
  or,
} from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  db,
  patientStatusSummaryRuns,
  transcripts,
  type NewPatientStatusSummaryRun,
  type PatientStatusSummaryRun,
  type Transcript,
} from '../db';

const logger = createLogger('patient-status-summary-repository');

export class PatientStatusSummaryRepository {
  async enqueueRun(data: NewPatientStatusSummaryRun): Promise<PatientStatusSummaryRun> {
    logger.info('Enqueueing patient status summary run', {
      sourceTranscriptId: data.sourceTranscriptId,
      conversationId: data.conversationId,
      channel: data.channel,
    });

    const inserted = await db
      .insert(patientStatusSummaryRuns)
      .values(data)
      .onConflictDoNothing({ target: patientStatusSummaryRuns.sourceTranscriptId })
      .returning();

    if (inserted[0]) {
      return inserted[0];
    }

    const existing = await this.findRunBySourceTranscriptId(data.sourceTranscriptId);
    if (!existing) {
      throw new Error(`Status summary run conflict but no row found: ${data.sourceTranscriptId}`);
    }
    return existing;
  }

  async findRunBySourceTranscriptId(
    sourceTranscriptId: string
  ): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .select()
      .from(patientStatusSummaryRuns)
      .where(eq(patientStatusSummaryRuns.sourceTranscriptId, sourceTranscriptId))
      .limit(1);
    return result[0];
  }

  async findDueQueued(limit = 10, now = new Date()): Promise<PatientStatusSummaryRun[]> {
    return db
      .select()
      .from(patientStatusSummaryRuns)
      .where(
        and(
          eq(patientStatusSummaryRuns.status, 'queued'),
          lte(patientStatusSummaryRuns.eligibleAt, now)
        )
      )
      .orderBy(asc(patientStatusSummaryRuns.eligibleAt))
      .limit(limit);
  }

  async markRunRunning(id: string): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .update(patientStatusSummaryRuns)
      .set({
        status: 'running',
        startedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
        errorDetails: null,
      })
      .where(eq(patientStatusSummaryRuns.id, id))
      .returning();
    return result[0];
  }

  async completeRun(
    id: string,
    updates: Pick<
      NewPatientStatusSummaryRun,
      | 'snapshotJson'
      | 'conversationHighlightsJson'
      | 'careTeamRecommendation'
      | 'inputSummary'
      | 'resultSummary'
      | 'model'
      | 'configVersion'
    >
  ): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .update(patientStatusSummaryRuns)
      .set({
        ...updates,
        status: 'completed',
        completedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
        errorDetails: null,
      })
      .where(eq(patientStatusSummaryRuns.id, id))
      .returning();
    return result[0];
  }

  async failRun(
    id: string,
    errorMessage: string,
    errorDetails?: unknown
  ): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .update(patientStatusSummaryRuns)
      .set({
        status: 'failed',
        errorMessage,
        errorDetails,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(patientStatusSummaryRuns.id, id))
      .returning();
    return result[0];
  }

  async findLatestCompletedByPatientId(
    patientId: string
  ): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .select()
      .from(patientStatusSummaryRuns)
      .where(
        and(
          eq(patientStatusSummaryRuns.patientId, patientId),
          eq(patientStatusSummaryRuns.status, 'completed')
        )
      )
      .orderBy(desc(patientStatusSummaryRuns.completedAt), desc(patientStatusSummaryRuns.createdAt))
      .limit(1);
    return result[0];
  }

  async findLatestRunByPatientId(patientId: string): Promise<PatientStatusSummaryRun | undefined> {
    const result = await db
      .select()
      .from(patientStatusSummaryRuns)
      .where(eq(patientStatusSummaryRuns.patientId, patientId))
      .orderBy(desc(patientStatusSummaryRuns.createdAt))
      .limit(1);
    return result[0];
  }

  async findCompletedRunsByPatientId(
    patientId: string,
    limit = 25
  ): Promise<PatientStatusSummaryRun[]> {
    return db
      .select()
      .from(patientStatusSummaryRuns)
      .where(
        and(
          eq(patientStatusSummaryRuns.patientId, patientId),
          eq(patientStatusSummaryRuns.status, 'completed')
        )
      )
      .orderBy(desc(patientStatusSummaryRuns.completedAt), desc(patientStatusSummaryRuns.createdAt))
      .limit(Math.min(Math.max(limit, 1), 100));
  }

  async findLatestEligibleTranscriptByPatientId(patientId: string): Promise<Transcript | undefined> {
    const result = await db
      .select()
      .from(transcripts)
      .where(
        and(
          eq(transcripts.patientId, patientId),
          or(
            and(eq(transcripts.channel, 'voice'), isNull(transcripts.createdByUserId)),
            and(eq(transcripts.channel, 'sms'), isNull(transcripts.createdByUserId))
          )
        )
      )
      .orderBy(desc(transcripts.updatedAt))
      .limit(1);
    return result[0];
  }

  async findUnauditedInactiveRealSmsTranscripts(
    cutoff: Date,
    limit = 25
  ): Promise<Transcript[]> {
    const rows = await db
      .select({ transcript: transcripts })
      .from(transcripts)
      .leftJoin(
        patientStatusSummaryRuns,
        eq(patientStatusSummaryRuns.sourceTranscriptId, transcripts.id)
      )
      .where(
        and(
          eq(transcripts.channel, 'sms'),
          isNull(transcripts.createdByUserId),
          lte(transcripts.updatedAt, cutoff),
          isNull(patientStatusSummaryRuns.id)
        )
      )
      .orderBy(asc(transcripts.updatedAt))
      .limit(limit);

    return rows.map((row) => row.transcript);
  }

}

export const patientStatusSummaryRepository = new PatientStatusSummaryRepository();
