/**
 * Escalation Event Repository
 * Database operations for escalation_events table
 * Tracks individual SMS escalation sends for symptom follow-up protocols
 */

import { eq, desc } from 'drizzle-orm';
import { db, escalationEvents, type EscalationEvent, type NewEscalationEvent } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('escalation-event-repository');

export class EscalationEventRepository {
  /**
   * Create a new escalation event record
   */
  async create(data: NewEscalationEvent): Promise<EscalationEvent> {
    logger.info('Creating escalation event', {
      patientId: data.patientId,
      recipientType: data.recipientType,
      status: data.status,
    });
    const result = await db.insert(escalationEvents).values(data).returning();
    return result[0];
  }

  /**
   * Find all escalation events for an interaction checklist
   */
  async findByChecklistId(checklistId: string): Promise<EscalationEvent[]> {
    return db
      .select()
      .from(escalationEvents)
      .where(eq(escalationEvents.interactionChecklistId, checklistId))
      .orderBy(desc(escalationEvents.createdAt));
  }

  /**
   * Find all escalation events for a patient
   */
  async findByPatientId(patientId: string): Promise<EscalationEvent[]> {
    return db
      .select()
      .from(escalationEvents)
      .where(eq(escalationEvents.patientId, patientId))
      .orderBy(desc(escalationEvents.createdAt));
  }

  /**
   * Update status after SMS send attempt
   */
  async updateStatus(
    id: string,
    status: string,
    twilioSid?: string
  ): Promise<EscalationEvent | null> {
    const updates: Partial<EscalationEvent> = {
      status,
      sentAt: status === 'sent' ? new Date() : undefined,
    };
    if (twilioSid) {
      updates.twilioSid = twilioSid;
    }

    const result = await db
      .update(escalationEvents)
      .set(updates)
      .where(eq(escalationEvents.id, id))
      .returning();

    return result[0] || null;
  }
}

// Singleton export
export const escalationEventRepository = new EscalationEventRepository();
