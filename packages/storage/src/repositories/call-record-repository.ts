/**
 * Call Record Repository
 * Database operations for Call Records table
 */

import { liveCallMaxAgeMinutes } from '../../../common/src/deploy-drain';
import { eq, desc, or, sql, and, gte, lt, inArray, isNull } from 'drizzle-orm';
import { db, callRecords, patients, type CallRecord, type NewCallRecord } from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('call-record-repository');

export class CallRecordRepository {
  /**
   * Create a call record
   */
  async create(data: NewCallRecord): Promise<CallRecord> {
    logger.info('Creating call record', {
      patientId: data.patientId,
      twilioCallSid: data.twilioCallSid,
      initiatedBy: data.initiatedBy,
    });

    const result = await db.insert(callRecords).values(data).returning();
    return result[0];
  }

  /**
   * Find call record by ID
   */
  /**
   * Close stranded open calls (2026-08-20). A deploy force-close (or a lost
   * Twilio status callback) can leave a row at queued/ringing/in-progress with
   * no completedAt forever — the dashboard then shows "Call in progress" with
   * a live End-call button for a call that ended long ago. Any open row older
   * than the threshold cannot still be a real call; mark it failed with an
   * honest completion time. Run at boot; idempotent.
   */
  async closeStrandedOpenCalls(requestedMinutes = 15): Promise<number> {
    // Never younger than the call cap plus a margin (MED-41): with a drain as
    // long as the cap, a new container boots while the old one still holds
    // real calls, and 15 minutes marked those calls failed.
    const olderThanMinutes = Math.max(requestedMinutes, liveCallMaxAgeMinutes());
    const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
    const rows = await db
      .update(callRecords)
      .set({ callStatus: 'failed', completedAt: new Date() })
      .where(
        and(
          inArray(callRecords.callStatus, ['queued', 'ringing', 'in-progress']),
          isNull(callRecords.completedAt),
          lt(callRecords.createdAt, cutoff)
        )
      )
      .returning({ id: callRecords.id });
    if (rows.length > 0) {
      logger.warn('Closed stranded open call records', {
        callflowEvent: 'voice.call_record.stranded_closed',
        count: rows.length,
        olderThanMinutes,
      });
    }
    return rows.length;
  }

  async findById(id: string): Promise<CallRecord | undefined> {
    const result = await db
      .select()
      .from(callRecords)
      .where(eq(callRecords.id, id))
      .limit(1);

    return result[0];
  }

  /**
   * Find call record by Twilio Call SID
   */
  async findByCallSid(twilioCallSid: string): Promise<CallRecord | undefined> {
    const result = await db
      .select()
      .from(callRecords)
      .where(eq(callRecords.twilioCallSid, twilioCallSid))
      .limit(1);

    return result[0];
  }

  /**
   * Find the call record linked to a transcript (voice calls link
   * transcriptId once the transcript is persisted).
   */
  async findByTranscriptId(transcriptId: string): Promise<CallRecord | undefined> {
    const result = await db
      .select()
      .from(callRecords)
      .where(eq(callRecords.transcriptId, transcriptId))
      .orderBy(desc(callRecords.createdAt))
      .limit(1);

    return result[0];
  }

  /**
   * Get all call records for a patient
   */
  async findByPatientId(patientId: string, limit: number = 50): Promise<CallRecord[]> {
    return db
      .select()
      .from(callRecords)
      .where(eq(callRecords.patientId, patientId))
      .orderBy(desc(callRecords.createdAt))
      .limit(limit);
  }

  /** Call records for a patient created in [start, end), oldest first (activity timeline). */
  async findByPatientIdInPeriod(patientId: string, start: Date, end: Date): Promise<CallRecord[]> {
    return db
      .select()
      .from(callRecords)
      .where(
        and(eq(callRecords.patientId, patientId), gte(callRecords.createdAt, start), lt(callRecords.createdAt, end))
      )
      .orderBy(callRecords.createdAt);
  }

  /**
   * Call records created in [start, end) for patients of ONE organization,
   * oldest first (weekly investigator report). Always org-filtered.
   */
  async findInPeriodForOrganization(organizationId: string, start: Date, end: Date): Promise<CallRecord[]> {
    return db
      .select()
      .from(callRecords)
      .where(
        and(
          gte(callRecords.createdAt, start),
          lt(callRecords.createdAt, end),
          inArray(
            callRecords.patientId,
            db.select({ id: patients.id }).from(patients).where(eq(patients.organizationId, organizationId))
          )
        )
      )
      .orderBy(callRecords.createdAt);
  }

  /**
   * Get all call records initiated by a specific user
   */
  async findByUserId(userId: string, limit: number = 50): Promise<CallRecord[]> {
    return db
      .select()
      .from(callRecords)
      .where(eq(callRecords.userId, userId))
      .orderBy(desc(callRecords.createdAt))
      .limit(limit);
  }

  /**
   * Update call record
   */
  async update(id: string, data: Partial<NewCallRecord>): Promise<CallRecord> {
    logger.info('Updating call record', { id, updates: Object.keys(data) });

    const result = await db
      .update(callRecords)
      .set(data)
      .where(eq(callRecords.id, id))
      .returning();

    return result[0];
  }

  /**
   * Update call status by Call SID
   */
  async updateStatusByCallSid(
    twilioCallSid: string,
    callStatus: 'queued' | 'ringing' | 'in-progress' | 'completed' | 'failed' | 'busy' | 'no-answer',
    duration?: number
  ): Promise<CallRecord | undefined> {
    logger.info('Updating call status', { twilioCallSid, callStatus, duration });

    const updates: Partial<NewCallRecord> = {
      callStatus,
    };

    if (duration !== undefined) {
      updates.duration = duration;
    }

    // Mark as completed if status is terminal
    if (['completed', 'failed', 'busy', 'no-answer'].includes(callStatus)) {
      updates.completedAt = new Date();
    }

    const result = await db
      .update(callRecords)
      .set(updates)
      .where(eq(callRecords.twilioCallSid, twilioCallSid))
      .returning();

    return result[0];
  }

  /**
   * Link transcript to call record
   */
  async linkTranscript(id: string, transcriptId: string): Promise<CallRecord> {
    logger.info('Linking transcript to call record', { id, transcriptId });

    const result = await db
      .update(callRecords)
      .set({ transcriptId })
      .where(eq(callRecords.id, id))
      .returning();

    return result[0];
  }

  /**
   * Increment escalations triggered count
   */
  async incrementEscalations(id: string): Promise<CallRecord> {
    const record = await this.findById(id);
    if (!record) {
      throw new Error(`Call record not found: ${id}`);
    }

    const result = await db
      .update(callRecords)
      .set({ escalationsTriggered: (record.escalationsTriggered || 0) + 1 })
      .where(eq(callRecords.id, id))
      .returning();

    return result[0];
  }

  /**
   * Get active calls (not in terminal state)
   */
  async findActiveCalls(): Promise<CallRecord[]> {
    return db
      .select()
      .from(callRecords)
      .where(
        or(
          eq(callRecords.callStatus, 'queued'),
          eq(callRecords.callStatus, 'ringing'),
          eq(callRecords.callStatus, 'in-progress')
        )
      )
      .orderBy(desc(callRecords.createdAt));
  }

  /**
   * Get call statistics for a patient
   */
  async getPatientCallStats(patientId: string): Promise<{
    totalCalls: number;
    completedCalls: number;
    failedCalls: number;
    totalDuration: number;
    avgDuration: number;
  }> {
    const calls = await this.findByPatientId(patientId, 1000);

    const totalCalls = calls.length;
    const completedCalls = calls.filter((c) => c.callStatus === 'completed').length;
    const failedCalls = calls.filter((c) => ['failed', 'busy', 'no-answer'].includes(c.callStatus)).length;
    const durations = calls.filter((c) => c.duration).map((c) => c.duration!);
    const totalDuration = durations.reduce((sum, d) => sum + d, 0);
    const avgDuration = durations.length > 0 ? totalDuration / durations.length : 0;

    return {
      totalCalls,
      completedCalls,
      failedCalls,
      totalDuration,
      avgDuration: Math.round(avgDuration),
    };
  }

  /**
   * Get aggregate call stats across all patients
   */
  async getAggregateStats(): Promise<{
    totalCalls: number;
    completedCalls: number;
    totalDurationSec: number;
  }> {
    const [stats] = await db
      .select({
        totalCalls: sql<number>`count(*)`,
        completedCalls: sql<number>`sum(case when ${callRecords.callStatus} = 'completed' then 1 else 0 end)`,
        totalDurationSec: sql<number>`coalesce(sum(${callRecords.duration}), 0)`,
      })
      .from(callRecords);

    return {
      totalCalls: Number(stats?.totalCalls ?? 0),
      completedCalls: Number(stats?.completedCalls ?? 0),
      totalDurationSec: Number(stats?.totalDurationSec ?? 0),
    };
  }
}

export const callRecordRepository = new CallRecordRepository();
