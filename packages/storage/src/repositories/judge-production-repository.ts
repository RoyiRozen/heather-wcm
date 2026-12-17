/**
 * Judge-at-volume rows (CS8): the judge's verdicts on real patient calls.
 *
 * Kept apart from clinicalStudioRepository on purpose. That repository serves
 * the TRAIN/HELDOUT firewall, where every row means "a human judged this".
 * Nothing in this file can reach a judge prompt.
 */
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  judgeProductionScores,
  patients,
  transcripts,
  type JudgeProductionScore,
  type JudgeScoreReviewStatus,
  type NewJudgeProductionScore,
} from '../schema';

export interface UnscoredTranscript {
  id: string;
  patientId: string | null;
  organizationId: string | null;
  channel: string | null;
  messages: unknown;
  startedAt: Date;
}

class JudgeProductionRepository {
  /**
   * Real patient conversations not yet scored under this exact judge config.
   *
   * `patientId IS NOT NULL` is the line between a real call and everything
   * else the transcripts table holds — studio scenario calls, web demos and
   * playground sessions all lack a real patient, and scoring those would
   * quietly inflate the corpus with traffic no clinician ever cared about.
   */
  async listUnscoredTranscripts(input: {
    judgeVersion: number;
    rubricVersion: number;
    promptHash: string;
    since: Date;
    limit: number;
    organizationId?: string | null;
  }): Promise<UnscoredTranscript[]> {
    const alreadyScored = db
      .select({ transcriptId: judgeProductionScores.transcriptId })
      .from(judgeProductionScores)
      .where(
        and(
          eq(judgeProductionScores.judgeVersion, input.judgeVersion),
          eq(judgeProductionScores.rubricVersion, input.rubricVersion),
          eq(judgeProductionScores.promptHash, input.promptHash)
        )
      );

    const conditions = [
      gte(transcripts.startedAt, input.since),
      sql`${transcripts.patientId} IS NOT NULL`,
      sql`${transcripts.id} NOT IN ${alreadyScored}`,
    ];
    if (input.organizationId) {
      conditions.push(eq(patients.organizationId, input.organizationId));
    }

    const rows = await db
      .select({
        id: transcripts.id,
        patientId: transcripts.patientId,
        organizationId: patients.organizationId,
        channel: transcripts.channel,
        messages: transcripts.messages,
        startedAt: transcripts.startedAt,
      })
      .from(transcripts)
      .leftJoin(patients, eq(patients.id, transcripts.patientId))
      .where(and(...conditions))
      .orderBy(desc(transcripts.startedAt))
      .limit(input.limit);

    return rows as UnscoredTranscript[];
  }

  /**
   * Insert a score, ignoring a row that already exists for this exact config.
   * The unique index is what makes the sweep safe to re-run and safe to have
   * two crons overlap on.
   */
  async record(row: NewJudgeProductionScore): Promise<void> {
    await db.insert(judgeProductionScores).values(row).onConflictDoNothing();
  }

  /** Scores in a window — the trend and regression queries. */
  async listForWindow(input: {
    since: Date;
    until?: Date;
    organizationId?: string | null;
    limit?: number;
  }): Promise<JudgeProductionScore[]> {
    const conditions = [
      gte(judgeProductionScores.createdAt, input.since),
      isNull(judgeProductionScores.error),
    ];
    if (input.until) conditions.push(lt(judgeProductionScores.createdAt, input.until));
    if (input.organizationId) {
      conditions.push(eq(judgeProductionScores.organizationId, input.organizationId));
    }
    return db
      .select()
      .from(judgeProductionScores)
      .where(and(...conditions))
      .orderBy(desc(judgeProductionScores.createdAt))
      .limit(input.limit ?? 5000);
  }

  /** The spot-check queue: scored, nobody has looked yet, newest first. */
  async listForSpotCheck(input: {
    limit: number;
    organizationId?: string | null;
    statuses?: JudgeScoreReviewStatus[];
  }): Promise<JudgeProductionScore[]> {
    const conditions = [
      isNull(judgeProductionScores.error),
      inArray(judgeProductionScores.reviewStatus, input.statuses ?? ['unreviewed']),
    ];
    if (input.organizationId) {
      conditions.push(eq(judgeProductionScores.organizationId, input.organizationId));
    }
    return db
      .select()
      .from(judgeProductionScores)
      .where(and(...conditions))
      .orderBy(desc(judgeProductionScores.createdAt))
      .limit(input.limit);
  }

  async findById(id: string): Promise<JudgeProductionScore | undefined> {
    const [row] = await db
      .select()
      .from(judgeProductionScores)
      .where(eq(judgeProductionScores.id, id))
      .limit(1);
    return row;
  }

  /** A clinician's verdict on one scored call. */
  async recordReview(input: {
    id: string;
    reviewStatus: JudgeScoreReviewStatus;
    reviewedByUserId: string;
    reviewerVerdicts?: Record<string, string>;
    reviewerNote?: string | null;
    now?: Date;
  }): Promise<JudgeProductionScore | undefined> {
    const [row] = await db
      .update(judgeProductionScores)
      .set({
        reviewStatus: input.reviewStatus,
        reviewedByUserId: input.reviewedByUserId,
        reviewerVerdicts: input.reviewerVerdicts ?? {},
        reviewerNote: input.reviewerNote ?? null,
        reviewedAt: input.now ?? new Date(),
        updatedAt: input.now ?? new Date(),
      })
      .where(eq(judgeProductionScores.id, input.id))
      .returning();
    return row;
  }

  /** Corpus headline: how many real calls the judge has scored. */
  async countScored(organizationId?: string | null): Promise<number> {
    const conditions = [isNull(judgeProductionScores.error)];
    if (organizationId) {
      conditions.push(eq(judgeProductionScores.organizationId, organizationId));
    }
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(judgeProductionScores)
      .where(and(...conditions));
    return row?.n ?? 0;
  }
}

export const judgeProductionRepository = new JudgeProductionRepository();
