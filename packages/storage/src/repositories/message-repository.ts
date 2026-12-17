/**
 * Message Repository
 * Database operations for Message table
 */

import { and, desc, eq, gte } from 'drizzle-orm';
import { db, messages, type Message, type NewMessage } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('message-repository');

export class MessageRepository {
  /**
   * Create a new message
   */
  async create(data: NewMessage): Promise<Message> {
    logger.info('Creating new message', { 
      patientId: data.patientId, 
      direction: data.direction, 
      channel: data.channel 
    });
    const result = await db.insert(messages).values(data).returning();
    return result[0];
  }

  /**
   * Get messages for a patient
   */
  async findByPatientId(patientId: string, limit = 50): Promise<Message[]> {
    return db
      .select()
      .from(messages)
      .where(eq(messages.patientId, patientId))
      .orderBy(desc(messages.createdAt))
      .limit(limit);
  }

  /**
   * The newest outbound SMS row for a patient since `since`, or null.
   * FEATURE_DISCHARGE_PHOTOS reads it to see whether the last text Heather
   * sent was the "what does this photo show?" question.
   */
  async findLatestOutboundSms(patientId: string, since: Date): Promise<Message | null> {
    const [row] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.patientId, patientId),
          eq(messages.direction, 'outbound'),
          eq(messages.channel, 'sms'),
          gte(messages.createdAt, since)
        )
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    return row ?? null;
  }

  /**
   * Get recent messages across all patients
   */
  async findRecent(limit = 100): Promise<Message[]> {
    return db
      .select()
      .from(messages)
      .orderBy(desc(messages.createdAt))
      .limit(limit);
  }
}

export const messageRepository = new MessageRepository();

