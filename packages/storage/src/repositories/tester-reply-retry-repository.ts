import { and, asc, count, desc, eq, gte, inArray } from 'drizzle-orm';

import { db, testerReplyRetries, type NewTesterReplyRetryRow, type TesterReplyRetryRow, type TesterRetryVerdict } from '../db';

/**
 * tester_reply_retries (0136). Written only by
 * apps/api/src/lib/tester/reply-retry.ts (the one writer); read by the /try
 * page and the admin export (routes/tester.ts).
 */
export const testerReplyRetryRepository = {
  async insertTesterReplyRetry(row: NewTesterReplyRetryRow): Promise<TesterReplyRetryRow> {
    const [created] = await db.insert(testerReplyRetries).values(row).returning();
    return created;
  },

  async countForCall(testerCallId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(testerReplyRetries)
      .where(eq(testerReplyRetries.testerCallId, testerCallId));
    return Number(row?.n ?? 0);
  },

  async listForCall(testerCallId: string): Promise<TesterReplyRetryRow[]> {
    return db
      .select()
      .from(testerReplyRetries)
      .where(eq(testerReplyRetries.testerCallId, testerCallId))
      .orderBy(asc(testerReplyRetries.turnIdx), asc(testerReplyRetries.createdAt));
  },

  /** Every try on these calls (an original call and its coached re-calls), oldest first. */
  async listForCalls(testerCallIds: string[]): Promise<TesterReplyRetryRow[]> {
    if (testerCallIds.length === 0) return [];
    return db
      .select()
      .from(testerReplyRetries)
      .where(inArray(testerReplyRetries.testerCallId, testerCallIds))
      .orderBy(asc(testerReplyRetries.createdAt));
  },

  async findForCall(testerCallId: string, id: string): Promise<TesterReplyRetryRow | undefined> {
    const [row] = await db
      .select()
      .from(testerReplyRetries)
      .where(and(eq(testerReplyRetries.id, id), eq(testerReplyRetries.testerCallId, testerCallId)))
      .limit(1);
    return row;
  },

  async setTesterReplyRetryVerdict(id: string, verdict: TesterRetryVerdict, verdictReason: string | null): Promise<TesterReplyRetryRow | undefined> {
    const [row] = await db
      .update(testerReplyRetries)
      .set({ verdict, verdictReason, updatedAt: new Date() })
      .where(eq(testerReplyRetries.id, id))
      .returning();
    return row;
  },

  async listSince(since: Date, limit = 5000): Promise<TesterReplyRetryRow[]> {
    return db
      .select()
      .from(testerReplyRetries)
      .where(gte(testerReplyRetries.createdAt, since))
      .orderBy(desc(testerReplyRetries.createdAt))
      .limit(limit);
  },
};
