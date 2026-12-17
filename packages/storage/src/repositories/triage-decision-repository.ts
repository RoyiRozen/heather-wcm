import { desc, eq, gte } from 'drizzle-orm';

import { db, triageDecisions, type NewTriageDecisionRow, type TriageDecisionRow } from '../db';

/**
 * triage_decisions (0129). Insert-only from apps/api/src/lib/triage-decision/shadow.ts
 * (the one writer); read by the shadow report. No patient words are stored.
 */
export const triageDecisionRepository = {
  async insert(row: NewTriageDecisionRow): Promise<void> {
    await db.insert(triageDecisions).values(row);
  },

  async listSince(since: Date, limit = 2000): Promise<TriageDecisionRow[]> {
    return db
      .select()
      .from(triageDecisions)
      .where(gte(triageDecisions.createdAt, since))
      .orderBy(desc(triageDecisions.createdAt))
      .limit(limit);
  },

  /** The decisions made on one call or text conversation, newest first (the alert card's "why"). */
  async listForTranscript(transcriptId: string, limit = 50): Promise<TriageDecisionRow[]> {
    return db
      .select()
      .from(triageDecisions)
      .where(eq(triageDecisions.transcriptId, transcriptId))
      .orderBy(desc(triageDecisions.createdAt))
      .limit(limit);
  },
};
