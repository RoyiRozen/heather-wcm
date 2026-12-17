/**
 * Second Reader Repository (Jev second reader, migration 0103)
 *
 * One row per turn the second reader looked at, shadow mode included. Rows
 * carry probabilities and the decision, never the turn text. The only writer
 * is `packages/triage/src/second-reader-runner.ts`.
 */

import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import {
  db,
  secondReaderDecisions,
  type NewSecondReaderDecisionRow,
  type SecondReaderDecisionRow,
} from '../db';

export interface SecondReaderSummary {
  total: number;
  /** Patient-turn rows by `decision.action` (none | auto_red | review_yellow | skipped). */
  byAction: Record<string, number>;
  /** All rows by status (ok | timeout | error | skipped). */
  byStatus: Record<string, number>;
}

export class SecondReaderRepository {
  async create(data: NewSecondReaderDecisionRow): Promise<SecondReaderDecisionRow> {
    const result = await db.insert(secondReaderDecisions).values(data).returning();
    return result[0];
  }

  async attachPrimaryOutcome(id: string, outcome: unknown): Promise<void> {
    await db
      .update(secondReaderDecisions)
      .set({ primaryOutcome: outcome })
      .where(eq(secondReaderDecisions.id, id));
  }

  async attachEscalation(id: string, escalationId: string): Promise<void> {
    await db
      .update(secondReaderDecisions)
      .set({ escalationId })
      .where(eq(secondReaderDecisions.id, id));
  }

  async listForTranscript(transcriptId: string): Promise<SecondReaderDecisionRow[]> {
    return db
      .select()
      .from(secondReaderDecisions)
      .where(eq(secondReaderDecisions.transcriptId, transcriptId))
      .orderBy(asc(secondReaderDecisions.createdAt));
  }

  async listSince(options: { since: Date; until?: Date; channel?: string }): Promise<SecondReaderDecisionRow[]> {
    const conditions = [gte(secondReaderDecisions.createdAt, options.since)];
    if (options.until) conditions.push(lt(secondReaderDecisions.createdAt, options.until));
    if (options.channel) conditions.push(eq(secondReaderDecisions.channel, options.channel));
    return db
      .select()
      .from(secondReaderDecisions)
      .where(and(...conditions))
      .orderBy(asc(secondReaderDecisions.createdAt));
  }

  async summarize(options: { since: Date; channel?: string }): Promise<SecondReaderSummary> {
    const conditions = [gte(secondReaderDecisions.createdAt, options.since)];
    if (options.channel) conditions.push(eq(secondReaderDecisions.channel, options.channel));

    const rows = await db
      .select({
        turnRole: secondReaderDecisions.turnRole,
        status: secondReaderDecisions.status,
        action: sql<string | null>`${secondReaderDecisions.decision}->>'action'`,
        count: sql<number>`count(*)::int`,
      })
      .from(secondReaderDecisions)
      .where(and(...conditions))
      .groupBy(
        secondReaderDecisions.turnRole,
        secondReaderDecisions.status,
        sql`${secondReaderDecisions.decision}->>'action'`
      );

    const summary: SecondReaderSummary = { total: 0, byAction: {}, byStatus: {} };
    for (const row of rows) {
      summary.total += row.count;
      summary.byStatus[row.status] = (summary.byStatus[row.status] ?? 0) + row.count;
      if (row.turnRole === 'patient' && row.action) {
        summary.byAction[row.action] = (summary.byAction[row.action] ?? 0) + row.count;
      }
    }
    return summary;
  }
}

export const secondReaderRepository = new SecondReaderRepository();
