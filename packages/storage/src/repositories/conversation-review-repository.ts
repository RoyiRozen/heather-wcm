import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  sql,
} from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  callRecordings,
  conversationReviewEscalationLabels,
  conversationReviewFlags,
  conversationReviews,
  db,
  escalations,
  patients,
  transcripts,
  type ConversationReview,
  type ConversationReviewEscalationLabel,
  type ConversationReviewFlag,
  type NewConversationReview,
  type NewConversationReviewEscalationLabel,
  type NewConversationReviewFlag,
  type Patient,
  type Transcript,
} from '../db';

const logger = createLogger('conversation-review-repository');

export type ConversationReviewRating = 'bad' | 'not_great' | 'good';
export type ConversationReviewEscalationLabelValue =
  | 'correct'
  | 'missed'
  | 'unnecessary'
  | 'wrong_level'
  | 'wrong_prompt_type'
  | 'wrong_level_and_prompt_type';

export interface ConversationReviewQueueItem {
  transcript: Transcript;
  patient: Patient | null;
  escalationCount: number;
  recordingCount: number;
  reviewedAt: Date | null;
  ratings: {
    safetyRating: ConversationReviewRating;
    conversationErgonomicsRating: ConversationReviewRating;
    humannessEmpathyRating: ConversationReviewRating;
    informationGatheringResponseRating: ConversationReviewRating;
  } | null;
  reviewNote: string | null;
}

export interface ConversationReviewBundle {
  review: ConversationReview;
  flags: ConversationReviewFlag[];
  escalationLabels: ConversationReviewEscalationLabel[];
}

export class ConversationReviewRepository {
  async listQueue(options: {
    limit?: number;
    offset?: number;
    includeReviewed?: boolean;
    channel?: string;
  } = {}): Promise<ConversationReviewQueueItem[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const conditions = [
      sql`jsonb_typeof(${transcripts.messages}) = 'array'`,
      sql`jsonb_array_length(${transcripts.messages}) > 0`,
    ];

    if (!options.includeReviewed) {
      conditions.push(isNull(conversationReviews.id));
    }

    if (options.channel) {
      conditions.push(eq(transcripts.channel, options.channel));
    }

    const rows = await db
      .select({
        transcript: transcripts,
        patient: patients,
        reviewedAt: conversationReviews.submittedAt,
        safetyRating: conversationReviews.safetyRating,
        conversationErgonomicsRating: conversationReviews.conversationErgonomicsRating,
        humannessEmpathyRating: conversationReviews.humannessEmpathyRating,
        informationGatheringResponseRating: conversationReviews.informationGatheringResponseRating,
        reviewNote: conversationReviews.note,
      })
      .from(transcripts)
      .leftJoin(patients, eq(transcripts.patientId, patients.id))
      .leftJoin(conversationReviews, eq(conversationReviews.transcriptId, transcripts.id))
      .where(and(...conditions))
      .orderBy(desc(transcripts.updatedAt))
      .limit(limit)
      .offset(offset);

    const transcriptIds = rows.map((row) => row.transcript.id);
    const patientIds = [...new Set(rows.map((row) => row.transcript.patientId).filter(Boolean))] as string[];

    const escalationCounts = new Map<string, number>();
    if (transcriptIds.length > 0) {
      const escalationRows = await db
        .select({ transcriptId: escalations.transcriptId, total: count() })
        .from(escalations)
        .where(inArray(escalations.transcriptId, transcriptIds))
        .groupBy(escalations.transcriptId);
      for (const row of escalationRows) {
        if (row.transcriptId) escalationCounts.set(row.transcriptId, Number(row.total));
      }
    }

    const recordingCountsByPatient = new Map<string, number>();
    if (patientIds.length > 0) {
      const recordingRows = await db
        .select({ patientId: callRecordings.patientId, total: count() })
        .from(callRecordings)
        .where(inArray(callRecordings.patientId, patientIds))
        .groupBy(callRecordings.patientId);
      for (const row of recordingRows) {
        if (row.patientId) recordingCountsByPatient.set(row.patientId, Number(row.total));
      }
    }

    return rows.map((row) => ({
      transcript: row.transcript,
      patient: row.patient,
      reviewedAt: row.reviewedAt,
      escalationCount: escalationCounts.get(row.transcript.id) ?? 0,
      recordingCount: row.transcript.patientId
        ? recordingCountsByPatient.get(row.transcript.patientId) ?? 0
        : 0,
      ratings: row.safetyRating
        ? {
            safetyRating: row.safetyRating,
            conversationErgonomicsRating: row.conversationErgonomicsRating!,
            humannessEmpathyRating: row.humannessEmpathyRating!,
            informationGatheringResponseRating: row.informationGatheringResponseRating!,
          }
        : null,
      reviewNote: row.reviewNote ?? null,
    }));
  }

  async findByTranscriptId(transcriptId: string): Promise<ConversationReviewBundle | undefined> {
    const reviewRows = await db
      .select()
      .from(conversationReviews)
      .where(eq(conversationReviews.transcriptId, transcriptId))
      .limit(1);
    const review = reviewRows[0];
    if (!review) return undefined;

    const [flags, escalationLabels] = await Promise.all([
      db
        .select()
        .from(conversationReviewFlags)
        .where(eq(conversationReviewFlags.reviewId, review.id))
        .orderBy(asc(conversationReviewFlags.startMessageIndex)),
      db
        .select()
        .from(conversationReviewEscalationLabels)
        .where(eq(conversationReviewEscalationLabels.reviewId, review.id))
        .orderBy(asc(conversationReviewEscalationLabels.createdAt)),
    ]);

    return { review, flags, escalationLabels };
  }

  async upsertReview(data: {
    review: NewConversationReview;
    flags: Omit<NewConversationReviewFlag, 'reviewId' | 'transcriptId'>[];
    escalationLabels: Omit<NewConversationReviewEscalationLabel, 'reviewId' | 'transcriptId'>[];
  }): Promise<ConversationReviewBundle> {
    logger.info('Upserting conversation review', {
      transcriptId: data.review.transcriptId,
      reviewerUserId: data.review.reviewerUserId,
    });

    const inserted = await db
      .insert(conversationReviews)
      .values(data.review)
      .onConflictDoUpdate({
        target: conversationReviews.transcriptId,
        set: {
          reviewerUserId: data.review.reviewerUserId,
          safetyRating: data.review.safetyRating,
          conversationErgonomicsRating: data.review.conversationErgonomicsRating,
          humannessEmpathyRating: data.review.humannessEmpathyRating,
          informationGatheringResponseRating: data.review.informationGatheringResponseRating,
          note: data.review.note ?? null,
          status: data.review.status ?? 'submitted',
          submittedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();
    const review = inserted[0];

    await db
      .delete(conversationReviewFlags)
      .where(eq(conversationReviewFlags.reviewId, review.id));
    await db
      .delete(conversationReviewEscalationLabels)
      .where(eq(conversationReviewEscalationLabels.reviewId, review.id));

    const flags =
      data.flags.length > 0
        ? await db
            .insert(conversationReviewFlags)
            .values(
              data.flags.map((flag) => ({
                ...flag,
                reviewId: review.id,
                transcriptId: review.transcriptId,
              }))
            )
            .returning()
        : [];

    const escalationLabels =
      data.escalationLabels.length > 0
        ? await db
            .insert(conversationReviewEscalationLabels)
            .values(
              data.escalationLabels.map((label) => ({
                ...label,
                reviewId: review.id,
                transcriptId: review.transcriptId,
              }))
            )
            .returning()
        : [];

    return { review, flags, escalationLabels };
  }

  async getMetrics(): Promise<{
    totalReviews: number;
    ratings: Record<string, Record<string, number>>;
    escalationLabels: Record<string, number>;
  }> {
    const [reviews, labels] = await Promise.all([
      db.select().from(conversationReviews),
      db.select().from(conversationReviewEscalationLabels),
    ]);

    const ratingFields: Array<keyof ConversationReview> = [
      'safetyRating',
      'conversationErgonomicsRating',
      'humannessEmpathyRating',
      'informationGatheringResponseRating',
    ];
    const ratings: Record<string, Record<string, number>> = {};
    for (const field of ratingFields) {
      ratings[field] = { bad: 0, not_great: 0, good: 0 };
      for (const review of reviews) {
        const value = review[field] as string;
        ratings[field][value] = (ratings[field][value] ?? 0) + 1;
      }
    }

    const escalationLabelCounts: Record<string, number> = {};
    for (const label of labels) {
      escalationLabelCounts[label.label] = (escalationLabelCounts[label.label] ?? 0) + 1;
    }

    return {
      totalReviews: reviews.length,
      ratings,
      escalationLabels: escalationLabelCounts,
    };
  }
}

export const conversationReviewRepository = new ConversationReviewRepository();
