/**
 * Audit rows for "Restart journey" (migration 0118). Written only by
 * apps/api/src/lib/restart-journey.ts; ids only, never patient text.
 */

import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  db,
  patientCallSummaries,
  patientConversationLoops,
  patientDaySummaries,
  patientJourneyRestarts,
  patientMemoryEvents,
  patientMemoryTopicState,
  patientMemoryV2Runs,
  type NewPatientJourneyRestart,
  type PatientJourneyRestart,
} from '../db';

/** Memory that came from talking to the patient. Care-team admin notes are not journey context. */
const CONVERSATION_MEMORY_SOURCES = ['voice_conversation', 'sms_conversation'] as const;

export const JOURNEY_RESTART_MEMORY_RUN_NOTE = 'Skipped: patient journey restarted.';

export interface ClearedJourneyContext {
  callSummaries: number;
  daySummaries: number;
  memoryEvents: number;
  memoryTopics: number;
  conversationLoops: number;
  skippedMemoryRuns: number;
}

export class PatientJourneyRestartRepository {
  /**
   * Delete what Heather wrote about the earlier journey, in one transaction:
   * per-call and per-day notes (the profile's "Patient summary" card and the
   * next call's continuity context), memory events from calls and texts, every
   * topic rollup, and loops from those conversations. Queued memory runs for
   * earlier conversations are closed as failed so they cannot write it back;
   * completed run rows stay so the SMS sweep does not re-extract old threads.
   * Transcripts, messages and every clinical record are untouched. Memory
   * events and loops from care-team admin notes stay; a rollup mixes both
   * sources, so it goes while the admin-note events themselves remain.
   */
  async clearJourneyContext(patientId: string, now = new Date()): Promise<ClearedJourneyContext> {
    return db.transaction(async (tx) => {
      const callSummaries = await tx
        .delete(patientCallSummaries)
        .where(eq(patientCallSummaries.patientId, patientId))
        .returning({ id: patientCallSummaries.id });
      const daySummaries = await tx
        .delete(patientDaySummaries)
        .where(eq(patientDaySummaries.patientId, patientId))
        .returning({ id: patientDaySummaries.id });
      const skippedMemoryRuns = await tx
        .update(patientMemoryV2Runs)
        .set({
          status: 'failed',
          errorMessage: JOURNEY_RESTART_MEMORY_RUN_NOTE,
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(patientMemoryV2Runs.patientId, patientId),
            eq(patientMemoryV2Runs.status, 'queued'),
            inArray(patientMemoryV2Runs.source, [...CONVERSATION_MEMORY_SOURCES])
          )
        )
        .returning({ id: patientMemoryV2Runs.id });
      const conversationLoops = await tx
        .delete(patientConversationLoops)
        .where(
          and(eq(patientConversationLoops.patientId, patientId), isNull(patientConversationLoops.sourceAdminNoteId))
        )
        .returning({ id: patientConversationLoops.id });
      const memoryTopics = await tx
        .delete(patientMemoryTopicState)
        .where(eq(patientMemoryTopicState.patientId, patientId))
        .returning({ id: patientMemoryTopicState.id });
      const memoryEvents = await tx
        .delete(patientMemoryEvents)
        .where(
          and(
            eq(patientMemoryEvents.patientId, patientId),
            inArray(patientMemoryEvents.source, [...CONVERSATION_MEMORY_SOURCES])
          )
        )
        .returning({ id: patientMemoryEvents.id });
      return {
        callSummaries: callSummaries.length,
        daySummaries: daySummaries.length,
        memoryEvents: memoryEvents.length,
        memoryTopics: memoryTopics.length,
        conversationLoops: conversationLoops.length,
        skippedMemoryRuns: skippedMemoryRuns.length,
      };
    });
  }

  async record(row: NewPatientJourneyRestart): Promise<PatientJourneyRestart> {
    const [created] = await db.insert(patientJourneyRestarts).values(row).returning();
    return created;
  }

  async latestForPatient(patientId: string): Promise<PatientJourneyRestart | null> {
    const [row] = await db
      .select()
      .from(patientJourneyRestarts)
      .where(eq(patientJourneyRestarts.patientId, patientId))
      .orderBy(desc(patientJourneyRestarts.createdAt))
      .limit(1);
    return row ?? null;
  }
}

export const patientJourneyRestartRepository = new PatientJourneyRestartRepository();
