/**
 * AI Interaction Repository
 * Database operations for AI Interactions table (care management notes)
 */

import { eq, desc, and, gte, lt, inArray } from 'drizzle-orm';
import { db, aiInteractions, patients, type AIInteraction, type NewAIInteraction } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('ai-interaction-repository');

export class AIInteractionRepository {
  /**
   * Create a new AI interaction record
   */
  async create(data: NewAIInteraction): Promise<AIInteraction> {
    logger.info('Creating new AI interaction', {
      patientId: data.patientId,
      interactionType: data.interactionType,
      channel: data.channel,
      status: data.status,
    });
    const result = await db.insert(aiInteractions).values(data).returning();
    return result[0];
  }

  /**
   * Get all AI interactions for a patient
   */
  async findByPatientId(patientId: string): Promise<AIInteraction[]> {
    return db
      .select()
      .from(aiInteractions)
      .where(eq(aiInteractions.patientId, patientId))
      .orderBy(desc(aiInteractions.createdAt));
  }

  /**
   * Get AI interaction by ID
   */
  async findById(id: string): Promise<AIInteraction | undefined> {
    const result = await db
      .select()
      .from(aiInteractions)
      .where(eq(aiInteractions.id, id))
      .limit(1);
    return result[0];
  }

  /**
   * Update an AI interaction
   */
  async update(id: string, data: Partial<NewAIInteraction>): Promise<AIInteraction> {
    logger.info('Updating AI interaction', { id });
    const result = await db
      .update(aiInteractions)
      .set(data)
      .where(eq(aiInteractions.id, id))
      .returning();
    return result[0];
  }

  /**
   * Get care notes (interactions with summary) for a patient
   */
  async findCareNotesByPatientId(patientId: string): Promise<AIInteraction[]> {
    const results = await db
      .select()
      .from(aiInteractions)
      .where(eq(aiInteractions.patientId, patientId))
      .orderBy(desc(aiInteractions.createdAt));
    
    // Filter to only those with summaries (care notes)
    return results.filter(r => r.summary && r.summary.length > 0);
  }

  /**
   * Care-management notes (interactionType 'care_mgmt_followup', non-empty
   * summary) created in [start, end) for these patients, oldest first. Their
   * transcript_id is never set, so notes are matched to a week by patient and
   * createdAt (weekly investigator report).
   */
  async findCareNotesForPatientsInPeriod(patientIds: string[], start: Date, end: Date): Promise<AIInteraction[]> {
    if (patientIds.length === 0) return [];
    const rows = await db
      .select()
      .from(aiInteractions)
      .where(
        and(
          inArray(aiInteractions.patientId, patientIds),
          eq(aiInteractions.interactionType, 'care_mgmt_followup'),
          gte(aiInteractions.createdAt, start),
          lt(aiInteractions.createdAt, end)
        )
      )
      .orderBy(aiInteractions.createdAt);
    return rows.filter((r) => r.summary && r.summary.trim().length > 0);
  }

  /**
   * Get recent AI interactions across all patients
   */
  async findRecent(limit: number = 50): Promise<AIInteraction[]> {
    return db
      .select()
      .from(aiInteractions)
      .orderBy(desc(aiInteractions.createdAt))
      .limit(limit);
  }

  /**
   * Contact diagnostics for a period (Laura units): attempts / completed /
   * unreachable, optionally restricted to patients in the given organizations
   * (undefined = unscoped, [] = none). Same definitions the legacy study-metrics
   * endpoint uses, just scoped and windowed.
   */
  async contactCountsInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<{ attempts: number; completed: number; unreachable: number }> {
    const conditions = [gte(aiInteractions.startedAt, params.start), lt(aiInteractions.startedAt, params.end)];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) return { attempts: 0, completed: 0, unreachable: 0 };
      conditions.push(
        inArray(
          aiInteractions.patientId,
          db
            .select({ id: patients.id })
            .from(patients)
            .where(inArray(patients.organizationId, params.organizationIds))
        )
      );
    }
    const rows = await db
      .select({ status: aiInteractions.status })
      .from(aiInteractions)
      .where(and(...conditions));
    return {
      attempts: rows.length,
      completed: rows.filter((r) => r.status === 'completed').length,
      unreachable: rows.filter((r) => r.status === 'patient_unreachable').length,
    };
  }
}

export const aiInteractionRepository = new AIInteractionRepository();

