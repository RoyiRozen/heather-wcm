import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import { db, runtimeLogs, type NewRuntimeLog, type RuntimeLog } from '../db';

const logger = createLogger('runtime-log-repository');

export type RuntimeLogQuery = {
  sessionId?: string;
  callSid?: string;
  callflowEvent?: string;
  context?: string;
  level?: string;
  contains?: string;
  since?: Date;
  until?: Date;
  limit?: number;
  order?: 'asc' | 'desc';
};

export const runtimeLogRepository = {
  async createMany(logs: NewRuntimeLog[]): Promise<void> {
    if (logs.length === 0) {
      return;
    }

    await db.insert(runtimeLogs).values(logs);
  },

  async query(filters: RuntimeLogQuery = {}): Promise<RuntimeLog[]> {
    const conditions = [];

    if (filters.sessionId) {
      conditions.push(eq(runtimeLogs.sessionId, filters.sessionId));
    }
    if (filters.callSid) {
      conditions.push(eq(runtimeLogs.callSid, filters.callSid));
    }
    if (filters.callflowEvent) {
      conditions.push(eq(runtimeLogs.callflowEvent, filters.callflowEvent));
    }
    if (filters.context) {
      conditions.push(eq(runtimeLogs.context, filters.context));
    }
    if (filters.level) {
      conditions.push(eq(runtimeLogs.level, filters.level.toUpperCase()));
    }
    if (filters.since) {
      conditions.push(gte(runtimeLogs.timestamp, filters.since));
    }
    if (filters.until) {
      conditions.push(lte(runtimeLogs.timestamp, filters.until));
    }
    if (filters.contains) {
      const pattern = `%${filters.contains}%`;
      conditions.push(
        or(
          ilike(runtimeLogs.message, pattern),
          ilike(runtimeLogs.raw, pattern),
          sql`${runtimeLogs.data}::text ILIKE ${pattern}`
        )!
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const orderBy = filters.order === 'asc' ? asc(runtimeLogs.timestamp) : desc(runtimeLogs.timestamp);
    const limit = filters.limit && filters.limit > 0 ? filters.limit : 200;

    const query = db.select().from(runtimeLogs).orderBy(orderBy).limit(limit);
    return whereClause ? query.where(whereClause) : query;
  },

  async deleteOlderThan(cutoff: Date): Promise<number> {
    const result = await db
      .delete(runtimeLogs)
      .where(lte(runtimeLogs.timestamp, cutoff))
      .returning({ id: runtimeLogs.id });
    return result.length;
  },

  async countSince(since: Date): Promise<number> {
    const [result] = await db
      .select({ count: sql<number>`count(*)` })
      .from(runtimeLogs)
      .where(gte(runtimeLogs.timestamp, since));
    return Number(result?.count ?? 0);
  },

  async countAll(): Promise<number> {
    const [result] = await db.select({ count: sql<number>`count(*)` }).from(runtimeLogs);
    return Number(result?.count ?? 0);
  },

  async safeCreateMany(logs: NewRuntimeLog[]): Promise<void> {
    try {
      await this.createMany(logs);
    } catch (error) {
      // The query error carries every row it tried to insert; log only the
      // database's own short reason so one failure stays one short line.
      logger.error('Failed to persist runtime logs batch', undefined, {
        batchSize: logs.length,
        reason: shortDatabaseErrorReason(error),
      });
    }
  },
};

/** The driver's short reason (e.g. "unable to verify the first certificate"), capped. */
export function shortDatabaseErrorReason(error: unknown): string {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const pick = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'string' ? e : '');
  const reason = pick(cause) || pick(error) || 'unknown error';
  return reason.length > 200 ? `${reason.slice(0, 200)}...` : reason;
}
