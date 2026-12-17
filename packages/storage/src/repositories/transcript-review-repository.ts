/**
 * Transcript Review Repository (pilot P0-5)
 *
 * Clinician Likert ratings over the six protocol-defined domains (Aim 1 / H2).
 * One row per (transcript, reviewer): submitting again upserts, so each of the
 * two study reviewers holds exactly one current rating per transcript.
 */

import { eq, inArray } from 'drizzle-orm';
import {
  db,
  transcriptReviews,
  type TranscriptReview,
  type NewTranscriptReview,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('transcript-review-repository');

export const REVIEW_DOMAINS = [
  'clinicalRelevance',
  'communicationStyle',
  'completeness',
  'barrierIdentification',
  'escalationAppropriateness',
  'missedUnnecessaryEscalation',
  'overall',
] as const;

export type ReviewDomain = (typeof REVIEW_DOMAINS)[number];

export class TranscriptReviewRepository {
  /** Upsert the reviewer's rating for a transcript (unique per transcript+reviewer). */
  async upsert(data: NewTranscriptReview): Promise<TranscriptReview> {
    logger.info('Upserting transcript review', {
      transcriptId: data.transcriptId,
      reviewerUserId: data.reviewerUserId,
    });
    const result = await db
      .insert(transcriptReviews)
      .values(data)
      .onConflictDoUpdate({
        target: [transcriptReviews.transcriptId, transcriptReviews.reviewerUserId],
        set: {
          clinicalRelevance: data.clinicalRelevance,
          communicationStyle: data.communicationStyle,
          completeness: data.completeness,
          barrierIdentification: data.barrierIdentification,
          escalationAppropriateness: data.escalationAppropriateness,
          missedUnnecessaryEscalation: data.missedUnnecessaryEscalation,
          overall: data.overall,
          comment: data.comment ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0];
  }

  async findByTranscriptId(transcriptId: string): Promise<TranscriptReview[]> {
    return db
      .select()
      .from(transcriptReviews)
      .where(eq(transcriptReviews.transcriptId, transcriptId));
  }

  async findByTranscriptIds(transcriptIds: string[]): Promise<TranscriptReview[]> {
    if (transcriptIds.length === 0) return [];
    return db
      .select()
      .from(transcriptReviews)
      .where(inArray(transcriptReviews.transcriptId, transcriptIds));
  }

  /**
   * Study summary: total reviews, distinct transcripts reviewed, dual-reviewed
   * transcript count, % overall >= 4 (the H2 "highly appropriate/excellent"
   * threshold), and two-reviewer exact-agreement on the overall item.
   */
  async summary(): Promise<{
    totalReviews: number;
    transcriptsReviewed: number;
    dualReviewed: number;
    overallHighlyAppropriatePct: number | null;
    dualExactAgreementPct: number | null;
  }> {
    const rows = await db.select().from(transcriptReviews);

    const byTranscript = new Map<string, TranscriptReview[]>();
    for (const row of rows) {
      const list = byTranscript.get(row.transcriptId) ?? [];
      list.push(row);
      byTranscript.set(row.transcriptId, list);
    }

    const dualPairs = [...byTranscript.values()].filter((list) => list.length >= 2);
    const agreements = dualPairs.filter((list) => list[0].overall === list[1].overall).length;

    return {
      totalReviews: rows.length,
      transcriptsReviewed: byTranscript.size,
      dualReviewed: dualPairs.length,
      overallHighlyAppropriatePct:
        rows.length > 0
          ? Math.round((rows.filter((r) => r.overall >= 4).length / rows.length) * 1000) / 10
          : null,
      dualExactAgreementPct:
        dualPairs.length > 0 ? Math.round((agreements / dualPairs.length) * 1000) / 10 : null,
    };
  }
}

export const transcriptReviewRepository = new TranscriptReviewRepository();
