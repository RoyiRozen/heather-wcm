/**
 * Message Feedback Repository
 * Database operations for storing and retrieving message ratings
 */

import { eq, and, desc, inArray } from 'drizzle-orm';
import { db, messageFeedback, type MessageFeedback, type NewMessageFeedback } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('message-feedback-repository');

export class MessageFeedbackRepository {
  /**
   * Create or update feedback for a message
   * Uses upsert pattern based on transcript_id + message_index
   */
  async upsert(data: NewMessageFeedback): Promise<MessageFeedback> {
    logger.info('Upserting message feedback', {
      transcriptId: data.transcriptId,
      messageIndex: data.messageIndex,
      rubricType: data.rubricType,
    });

    // Check if feedback exists
    const existing = await this.findByTranscriptAndIndex(
      data.transcriptId,
      data.messageIndex
    );

    if (existing) {
      // Update existing feedback
      const result = await db
        .update(messageFeedback)
        .set({
          monitoringScoreDelta:
            data.monitoringScoreDelta !== undefined
              ? data.monitoringScoreDelta
              : existing.monitoringScoreDelta,
          rubricType: data.rubricType ?? existing.rubricType,
          // Clinical rubrics
          correctnessScore: data.correctnessScore ?? existing.correctnessScore,
          safetyScore: data.safetyScore ?? existing.safetyScore,
          harmScore: data.harmScore ?? existing.harmScore,
          hallucinationScore: data.hallucinationScore ?? existing.hallucinationScore,
          escalationsScore: data.escalationsScore ?? existing.escalationsScore,
          // Care coach rubrics
          empathyScore: data.empathyScore ?? existing.empathyScore,
          trustScore: data.trustScore ?? existing.trustScore,
          clarityScore: data.clarityScore ?? existing.clarityScore,
          toneScore: data.toneScore ?? existing.toneScore,
          rewrittenResponse: data.rewrittenResponse !== undefined ? data.rewrittenResponse : existing.rewrittenResponse,
          comment: data.comment !== undefined ? data.comment : existing.comment,
          isConcerning: data.isConcerning !== undefined ? data.isConcerning : existing.isConcerning,
          updatedAt: new Date(),
        })
        .where(eq(messageFeedback.id, existing.id))
        .returning();

      logger.info('Updated existing feedback', { id: existing.id });
      return result[0];
    }

    // Create new feedback
    const result = await db.insert(messageFeedback).values(data).returning();
    logger.info('Created new feedback', { id: result[0].id });
    return result[0];
  }


  /**
   * Get feedback by transcript ID and message index
   */
  async findByTranscriptAndIndex(
    transcriptId: string,
    messageIndex: number
  ): Promise<MessageFeedback | undefined> {
    const result = await db
      .select()
      .from(messageFeedback)
      .where(
        and(
          eq(messageFeedback.transcriptId, transcriptId),
          eq(messageFeedback.messageIndex, messageIndex)
        )
      )
      .limit(1);

    return result[0];
  }

  /**
   * Get all feedback for a transcript
   */
  async findByTranscriptId(transcriptId: string): Promise<MessageFeedback[]> {
    return db
      .select()
      .from(messageFeedback)
      .where(eq(messageFeedback.transcriptId, transcriptId))
      .orderBy(messageFeedback.messageIndex);
  }

  async findByTranscriptIds(transcriptIds: string[]): Promise<MessageFeedback[]> {
    if (transcriptIds.length === 0) {
      return [];
    }

    return db
      .select()
      .from(messageFeedback)
      .where(inArray(messageFeedback.transcriptId, [...new Set(transcriptIds)]))
      .orderBy(messageFeedback.transcriptId, messageFeedback.messageIndex);
  }

  /**
   * Get feedback by ID
   */
  async findById(id: string): Promise<MessageFeedback | undefined> {
    const result = await db
      .select()
      .from(messageFeedback)
      .where(eq(messageFeedback.id, id))
      .limit(1);

    return result[0];
  }

  /**
   * Delete feedback by ID
   */
  async delete(id: string): Promise<boolean> {
    const result = await db
      .delete(messageFeedback)
      .where(eq(messageFeedback.id, id))
      .returning();

    return result.length > 0;
  }

  /**
   * Get all feedback created by a specific user
   */
  async findByUserId(userId: string): Promise<MessageFeedback[]> {
    return db
      .select()
      .from(messageFeedback)
      .where(eq(messageFeedback.createdByUserId, userId))
      .orderBy(desc(messageFeedback.createdAt));
  }

  /**
   * Update just the comment for a feedback entry
   */
  async updateComment(
    transcriptId: string,
    messageIndex: number,
    comment: string | null
  ): Promise<MessageFeedback | undefined> {
    const existing = await this.findByTranscriptAndIndex(transcriptId, messageIndex);

    if (!existing) {
      logger.warn('Feedback not found for comment update', {
        transcriptId,
        messageIndex,
      });
      return undefined;
    }

    const result = await db
      .update(messageFeedback)
      .set({ comment, updatedAt: new Date() })
      .where(eq(messageFeedback.id, existing.id))
      .returning();

    return result[0];
  }

  /**
   * Get all feedback (for review page)
   */
  async findAll(limit: number = 100): Promise<MessageFeedback[]> {
    return db
      .select()
      .from(messageFeedback)
      .orderBy(desc(messageFeedback.createdAt))
      .limit(limit);
  }
}

export const messageFeedbackRepository = new MessageFeedbackRepository();
