import { and, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import {
  db,
  patientConversationLoops,
  patientMemoryEvents,
  patientMemoryTopicState,
  patientMemoryV2Runs,
  transcripts,
  type NewPatientConversationLoop,
  type NewPatientMemoryEvent,
  type NewPatientMemoryTopicState,
  type NewPatientMemoryV2Run,
  type PatientConversationLoop,
  type PatientMemoryEvent,
  type PatientMemoryTopicState,
  type PatientMemoryV2Run,
  type Transcript,
} from '../db';
import type { PatientMemoryTopic } from '../../../common/src/types';
export class PatientMemoryV2Repository {
  async enqueueRun(data: NewPatientMemoryV2Run): Promise<PatientMemoryV2Run> {
    const result = await db
      .insert(patientMemoryV2Runs)
      .values({ ...data, updatedAt: new Date() })
      .onConflictDoNothing()
      .returning();

    if (result[0]) return result[0];

    if (data.sourceTranscriptId) {
      const existing = await db
        .select()
        .from(patientMemoryV2Runs)
        .where(eq(patientMemoryV2Runs.sourceTranscriptId, data.sourceTranscriptId))
        .limit(1);
      if (existing[0]) return existing[0];
    }

    if (data.sourceAdminNoteId) {
      const existing = await db
        .select()
        .from(patientMemoryV2Runs)
        .where(eq(patientMemoryV2Runs.sourceAdminNoteId, data.sourceAdminNoteId))
        .limit(1);
      if (existing[0]) return existing[0];
    }

    throw new Error('Failed to enqueue patient memory V2 run');
  }

  async findDueQueued(limit = 5, now = new Date()): Promise<PatientMemoryV2Run[]> {
    return db
      .select()
      .from(patientMemoryV2Runs)
      .where(and(eq(patientMemoryV2Runs.status, 'queued'), lte(patientMemoryV2Runs.eligibleAt, now)))
      .orderBy(patientMemoryV2Runs.eligibleAt)
      .limit(limit);
  }

  async markRunRunning(id: string): Promise<PatientMemoryV2Run | undefined> {
    const result = await db
      .update(patientMemoryV2Runs)
      .set({ status: 'running', startedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(patientMemoryV2Runs.id, id), eq(patientMemoryV2Runs.status, 'queued')))
      .returning();
    return result[0];
  }

  async completeRun(
    id: string,
    data: {
      model?: string | null;
      inputSummary?: Record<string, unknown> | null;
      resultSummary?: Record<string, unknown> | null;
    }
  ): Promise<PatientMemoryV2Run> {
    const result = await db
      .update(patientMemoryV2Runs)
      .set({
        status: 'completed',
        model: data.model ?? null,
        inputSummary: data.inputSummary ?? null,
        resultSummary: data.resultSummary ?? null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(patientMemoryV2Runs.id, id))
      .returning();
    return result[0];
  }

  async failRun(
    id: string,
    message: string,
    detail?: Record<string, unknown> | null
  ): Promise<PatientMemoryV2Run> {
    const result = await db
      .update(patientMemoryV2Runs)
      .set({
        status: 'failed',
        errorMessage: message,
        errorDetail: detail ?? null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(patientMemoryV2Runs.id, id))
      .returning();
    return result[0];
  }

  async retryFailedRun(id: string): Promise<PatientMemoryV2Run | undefined> {
    const now = new Date();
    const result = await db
      .update(patientMemoryV2Runs)
      .set({
        status: 'queued',
        eligibleAt: now,
        model: null,
        inputSummary: null,
        resultSummary: null,
        errorMessage: null,
        errorDetail: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      })
      .where(and(eq(patientMemoryV2Runs.id, id), eq(patientMemoryV2Runs.status, 'failed')))
      .returning();
    return result[0];
  }

  async listRunsByPatientId(patientId: string, limit = 20): Promise<PatientMemoryV2Run[]> {
    return db
      .select()
      .from(patientMemoryV2Runs)
      .where(eq(patientMemoryV2Runs.patientId, patientId))
      .orderBy(desc(patientMemoryV2Runs.createdAt))
      .limit(limit);
  }

  async findRunByTranscriptId(transcriptId: string): Promise<PatientMemoryV2Run | undefined> {
    const result = await db
      .select()
      .from(patientMemoryV2Runs)
      .where(eq(patientMemoryV2Runs.sourceTranscriptId, transcriptId))
      .limit(1);
    return result[0];
  }

  async insertEvents(events: NewPatientMemoryEvent[]): Promise<PatientMemoryEvent[]> {
    if (events.length === 0) return [];
    return db.insert(patientMemoryEvents).values(events).returning();
  }

  async updateEventStatuses(ids: string[], status: PatientMemoryEvent['status']): Promise<void> {
    if (ids.length === 0) return;
    await db
      .update(patientMemoryEvents)
      .set({ status, updatedAt: new Date() })
      .where(inArray(patientMemoryEvents.id, ids));
  }

  async updateLoopStatuses(
    ids: string[],
    status: PatientConversationLoop['status'],
    options: { addressedAt?: Date; conversationId?: string | null } = {}
  ): Promise<void> {
    if (ids.length === 0) return;
    const addressedConversationIds = options.conversationId ? [options.conversationId] : null;
    await db
      .update(patientConversationLoops)
      .set({
        status,
        lastAddressedAt: options.addressedAt ?? new Date(),
        addressedConversationIds,
        updatedAt: new Date(),
      })
      .where(inArray(patientConversationLoops.id, ids));
  }

  async findEventsByPatientId(patientId: string, limit = 200): Promise<PatientMemoryEvent[]> {
    return db
      .select()
      .from(patientMemoryEvents)
      .where(eq(patientMemoryEvents.patientId, patientId))
      .orderBy(desc(patientMemoryEvents.observedAt), desc(patientMemoryEvents.createdAt))
      .limit(limit);
  }

  async findActiveEventsByPatientId(patientId: string): Promise<PatientMemoryEvent[]> {
    return db
      .select()
      .from(patientMemoryEvents)
      .where(and(eq(patientMemoryEvents.patientId, patientId), eq(patientMemoryEvents.status, 'active')))
      .orderBy(desc(patientMemoryEvents.importance), desc(patientMemoryEvents.observedAt));
  }

  async upsertTopicStates(states: NewPatientMemoryTopicState[]): Promise<PatientMemoryTopicState[]> {
    if (states.length === 0) return [];
    return db
      .insert(patientMemoryTopicState)
      .values(states)
      .onConflictDoUpdate({
        target: [patientMemoryTopicState.patientId, patientMemoryTopicState.topic],
        set: {
          currentSummary: sql`excluded.current_summary`,
          keyFacts: sql`excluded.key_facts`,
          currentBaselines: sql`excluded.current_baselines`,
          activeBarriers: sql`excluded.active_barriers`,
          preferences: sql`excluded.preferences`,
          relevantHistory: sql`excluded.relevant_history`,
          sourceMemoryEventIds: sql`excluded.source_memory_event_ids`,
          generatedByModel: sql`excluded.generated_by_model`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .returning();
  }

  async findTopicStatesByPatientId(patientId: string): Promise<PatientMemoryTopicState[]> {
    return db
      .select()
      .from(patientMemoryTopicState)
      .where(eq(patientMemoryTopicState.patientId, patientId))
      .orderBy(patientMemoryTopicState.topic);
  }

  async findTopicState(patientId: string, topic: PatientMemoryTopic): Promise<PatientMemoryTopicState | undefined> {
    const result = await db
      .select()
      .from(patientMemoryTopicState)
      .where(and(eq(patientMemoryTopicState.patientId, patientId), eq(patientMemoryTopicState.topic, topic)))
      .limit(1);
    return result[0];
  }

  async upsertLoops(loops: NewPatientConversationLoop[]): Promise<PatientConversationLoop[]> {
    if (loops.length === 0) return [];
    const inserted: PatientConversationLoop[] = [];
    for (const loop of loops) {
      const existing = await db
        .select()
        .from(patientConversationLoops)
        .where(
          and(
            eq(patientConversationLoops.patientId, loop.patientId),
            eq(patientConversationLoops.status, 'open'),
            eq(patientConversationLoops.topic, loop.topic),
            eq(patientConversationLoops.promptIntent, loop.promptIntent)
          )
        )
        .limit(1);

      if (existing[0]) {
        const updated = await db
          .update(patientConversationLoops)
          .set({
            reason: loop.reason,
            cadence: loop.cadence,
            suggestedPhase: loop.suggestedPhase,
            priority: loop.priority,
            dueAt: loop.dueAt,
            expiresAt: loop.expiresAt,
            sourceMemoryEventIds: loop.sourceMemoryEventIds,
            sourceTranscriptId: loop.sourceTranscriptId,
            sourceAdminNoteId: loop.sourceAdminNoteId,
            updatedAt: new Date(),
          })
          .where(eq(patientConversationLoops.id, existing[0].id))
          .returning();
        inserted.push(updated[0]);
        continue;
      }

      const created = await db.insert(patientConversationLoops).values(loop).returning();
      inserted.push(created[0]);
    }
    return inserted;
  }

  async findActiveLoops(patientId: string, now = new Date()): Promise<PatientConversationLoop[]> {
    return db
      .select()
      .from(patientConversationLoops)
      .where(
        and(
          eq(patientConversationLoops.patientId, patientId),
          eq(patientConversationLoops.status, 'open'),
          or(isNull(patientConversationLoops.expiresAt), sql`${patientConversationLoops.expiresAt} > ${now}`)
        )
      )
      .orderBy(desc(patientConversationLoops.priority), patientConversationLoops.dueAt);
  }

  async findInactiveSmsTranscriptsWithoutRuns(cutoff: Date, limit = 25): Promise<Transcript[]> {
    const result = await db
      .select({ transcript: transcripts })
      .from(transcripts)
      .leftJoin(patientMemoryV2Runs, eq(patientMemoryV2Runs.sourceTranscriptId, transcripts.id))
      .where(
        and(
          eq(transcripts.channel, 'sms'),
          isNull(transcripts.createdByUserId),
          lte(transcripts.updatedAt, cutoff),
          isNull(patientMemoryV2Runs.id)
        )
      )
      .orderBy(desc(transcripts.updatedAt))
      .limit(limit);
    return result.map((row) => row.transcript);
  }
}

export const patientMemoryV2Repository = new PatientMemoryV2Repository();
