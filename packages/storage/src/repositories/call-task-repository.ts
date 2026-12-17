/**
 * Live task checklist storage (0114, FEATURE_CALL_TASK_CHECKLIST).
 *
 * `upsertSnapshot` is used ONLY by apps/api/src/lib/call-tasks/tracker.ts.
 * It writes the whole row and only replaces a stored row whose `version` is
 * lower, so a late fire-and-forget write can never move a task backwards.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { callTasks, db, type CallTask, type NewCallTask } from '../db';

/** A call has a handful of tasks; this only bounds a runaway loop. */
const MAX_TASKS_PER_CALL = 200;

class CallTaskRepository {
  /** THE single write path. Only the tracker calls this. */
  async upsertSnapshot(row: NewCallTask & { sessionId: string; taskKey: string; version: number }): Promise<void> {
    await db
      .insert(callTasks)
      .values(row)
      .onConflictDoUpdate({
        target: [callTasks.sessionId, callTasks.taskKey],
        set: {
          transcriptId: sql`coalesce(excluded.transcript_id, ${callTasks.transcriptId})`,
          toolName: sql`excluded.tool_name`,
          label: sql`excluded.label`,
          detail: sql`excluded.detail`,
          status: sql`excluded.status`,
          reason: sql`excluded.reason`,
          level: sql`excluded.level`,
          attempts: sql`excluded.attempts`,
          failures: sql`excluded.failures`,
          refType: sql`excluded.ref_type`,
          refId: sql`excluded.ref_id`,
          version: sql`excluded.version`,
          finishedAt: sql`excluded.finished_at`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`${callTasks.version} < excluded.version`,
      });
  }

  /** The session of the patient's most recent call that has tasks, or null. */
  async latestSessionForPatient(patientId: string): Promise<string | null> {
    const [row] = await db
      .select({ sessionId: callTasks.sessionId })
      .from(callTasks)
      .where(eq(callTasks.patientId, patientId))
      .orderBy(desc(callTasks.startedAt))
      .limit(1);
    return row?.sessionId ?? null;
  }

  async listForSession(patientId: string, sessionId: string): Promise<CallTask[]> {
    return db
      .select()
      .from(callTasks)
      .where(and(eq(callTasks.patientId, patientId), eq(callTasks.sessionId, sessionId)))
      .orderBy(callTasks.startedAt)
      .limit(MAX_TASKS_PER_CALL);
  }

  /** Recent calls for a patient (newest first), one entry per session. */
  async recentSessionsForPatient(
    patientId: string,
    limit = 5
  ): Promise<Array<{ sessionId: string; startedAt: Date; updatedAt: Date; channel: string }>> {
    const rows = await db
      .select({
        sessionId: callTasks.sessionId,
        channel: sql<string>`min(${callTasks.channel})`,
        startedAt: sql<Date>`min(${callTasks.startedAt})`,
        updatedAt: sql<Date>`max(${callTasks.updatedAt})`,
      })
      .from(callTasks)
      .where(eq(callTasks.patientId, patientId))
      .groupBy(callTasks.sessionId)
      .orderBy(sql`min(${callTasks.startedAt}) desc`)
      .limit(limit);
    return rows.map((r) => ({
      sessionId: r.sessionId,
      channel: r.channel,
      startedAt: new Date(r.startedAt),
      updatedAt: new Date(r.updatedAt),
    }));
  }
}

export const callTaskRepository = new CallTaskRepository();
