import { and, asc, eq, isNull } from 'drizzle-orm';

import { db, callThinkingEvents, type CallThinkingEventRow, type NewCallThinkingEventRow } from '../db';

/**
 * call_thinking_events (0135). Written only by
 * apps/api/src/lib/call-thinking/recorder.ts (the one writer); read by the
 * transcript view (routes/call-thinking.ts).
 */
export const callThinkingRepository = {
  async insert(row: NewCallThinkingEventRow): Promise<void> {
    await db.insert(callThinkingEvents).values(row).onConflictDoNothing();
  },

  /** Ties every row of a call to its transcript once the transcript exists. */
  async attachTranscript(sessionId: string, transcriptId: string): Promise<void> {
    await db
      .update(callThinkingEvents)
      .set({ transcriptId })
      .where(and(eq(callThinkingEvents.sessionId, sessionId), isNull(callThinkingEvents.transcriptId)));
  },

  async listForTranscript(transcriptId: string, limit = 2000): Promise<CallThinkingEventRow[]> {
    return db
      .select()
      .from(callThinkingEvents)
      .where(eq(callThinkingEvents.transcriptId, transcriptId))
      .orderBy(asc(callThinkingEvents.at), asc(callThinkingEvents.seq))
      .limit(limit);
  },
};
