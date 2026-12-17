/**
 * Tester workflow (0127): tester_sessions and tester_calls, plus the three
 * narrow updates the workflow makes to its OWN synthetic patient's protocol
 * steps (park, stage, release).
 *
 * The four write methods on the tester tables (insertTesterSession,
 * updateTesterSessionCas, insertTesterCall, updateTesterCallCas) are called
 * ONLY by apps/api/src/lib/tester/state.ts (grep-enforced in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts). Every update is a
 * compare-and-set on `version`.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  scheduledProtocolTouchpoints,
  streamingSessions,
  testerCalls,
  testerSessions,
  type NewTesterCall,
  type NewTesterSession,
  type TesterCall,
  type TesterSession,
} from '../schema';

/** blocked_reason on a tester patient's protocol step that is waiting for its Start press. */
export const TESTER_HOLD_REASON = 'tester_hold';

export type TesterSessionPatch = Partial<
  Pick<
    TesterSession,
    'stage' | 'patientId' | 'patientProtocolId' | 'finalFeedback' | 'email' | 'completedAt' | 'role' | 'lastName' | 'phone' | 'caseKey'
  >
>;

export type TesterCallPatch = Partial<
  Pick<
    TesterCall,
    | 'streamingSessionId'
    | 'callSid'
    | 'transcriptId'
    | 'status'
    | 'error'
    | 'answers'
    | 'verdicts'
    | 'overall'
    | 'turnAnnotations'
    | 'wouldHaveSaidText'
    | 'feedbackStatus'
    | 'feedbackCompletedAt'
    | 'scheduledTouchpointId'
  >
>;

class TesterRepository {
  // ----------------------------------------------------------------- sessions

  async insertTesterSession(data: NewTesterSession): Promise<TesterSession> {
    const [row] = await db.insert(testerSessions).values(data).returning();
    return row;
  }

  async getSession(id: string): Promise<TesterSession | null> {
    const [row] = await db.select().from(testerSessions).where(eq(testerSessions.id, id)).limit(1);
    return row ?? null;
  }

  async countSessions(): Promise<number> {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(testerSessions);
    return Number(row?.count ?? 0);
  }

  /**
   * Dec 1, 2026 (tester feedback: a callback did not show in the test log): the
   * test patient of the newest tester session on one of these numbers, active
   * since `since`. Tester patients carry a placeholder phone, so an inbound call
   * from the tester's own phone matched nobody. Read only.
   */
  async findRecentPatientIdForPhone(phones: string[], since: Date): Promise<string | null> {
    if (phones.length === 0) return null;
    const [row] = await db
      .select({ patientId: testerSessions.patientId })
      .from(testerSessions)
      .where(and(inArray(testerSessions.phone, phones), isNotNull(testerSessions.patientId), gte(testerSessions.updatedAt, since)))
      .orderBy(desc(testerSessions.updatedAt))
      .limit(1);
    return row?.patientId ?? null;
  }

  /** The first inbound call to this test patient that started after `since` (a tester calling back). Read only. */
  async findInboundSessionSince(patientId: string, since: Date) {
    const [row] = await db
      .select({
        id: streamingSessions.id,
        status: streamingSessions.status,
        transcriptId: streamingSessions.transcriptId,
        endedAt: streamingSessions.endedAt,
        endReason: streamingSessions.endReason,
        callSid: streamingSessions.callSid,
      })
      .from(streamingSessions)
      .where(and(eq(streamingSessions.patientId, patientId), eq(streamingSessions.direction, 'inbound'), gt(streamingSessions.startedAt, since)))
      .orderBy(asc(streamingSessions.startedAt))
      .limit(1);
    return row ?? null;
  }

  async countSessionsForPhoneSince(phone: string, since: Date): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(testerSessions)
      .where(and(eq(testerSessions.phone, phone), gte(testerSessions.createdAt, since)));
    return Number(row?.count ?? 0);
  }

  /** Dec 7, 2026: one number's runs, newest first (the tester's "earlier runs" list). */
  async listSessionsForPhone(phone: string, limit = 50): Promise<TesterSession[]> {
    return db.select().from(testerSessions).where(eq(testerSessions.phone, phone)).orderBy(desc(testerSessions.createdAt)).limit(limit);
  }

  /** Compare-and-set on `version`. Null when another write got there first. */
  async updateTesterSessionCas(id: string, version: number, patch: TesterSessionPatch): Promise<TesterSession | null> {
    const [row] = await db
      .update(testerSessions)
      .set({ ...patch, version: version + 1, updatedAt: new Date() })
      .where(and(eq(testerSessions.id, id), eq(testerSessions.version, version)))
      .returning();
    return row ?? null;
  }

  async listSessions(limit = 200, offset = 0): Promise<TesterSession[]> {
    return db
      .select()
      .from(testerSessions)
      .orderBy(desc(testerSessions.createdAt))
      .limit(Math.min(Math.max(limit, 1), 1000))
      .offset(Math.max(offset, 0));
  }

  // -------------------------------------------------------------------- calls

  async insertTesterCall(data: NewTesterCall): Promise<TesterCall> {
    const [row] = await db.insert(testerCalls).values(data).returning();
    return row;
  }

  async getCall(id: string): Promise<TesterCall | null> {
    const [row] = await db.select().from(testerCalls).where(eq(testerCalls.id, id)).limit(1);
    return row ?? null;
  }

  async listCallsForSession(testerSessionId: string): Promise<TesterCall[]> {
    return db
      .select()
      .from(testerCalls)
      .where(eq(testerCalls.testerSessionId, testerSessionId))
      .orderBy(asc(testerCalls.createdAt));
  }

  /** The tester call a voice session belongs to (coached re-calls read their corrections from it). */
  async findCallByStreamingSessionId(streamingSessionId: string): Promise<TesterCall | null> {
    const [row] = await db
      .select()
      .from(testerCalls)
      .where(eq(testerCalls.streamingSessionId, streamingSessionId))
      .orderBy(desc(testerCalls.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** The newest call still in flight for a tester patient, started after `since`. */
  async findNewestInProgressCallForPatient(patientId: string, since: Date): Promise<TesterCall | null> {
    const [row] = await db
      .select()
      .from(testerCalls)
      .where(and(eq(testerCalls.patientId, patientId), eq(testerCalls.status, 'in_progress'), gte(testerCalls.createdAt, since)))
      .orderBy(desc(testerCalls.createdAt))
      .limit(1);
    return row ?? null;
  }

  async listCallsForSessions(testerSessionIds: string[]): Promise<TesterCall[]> {
    if (testerSessionIds.length === 0) return [];
    return db
      .select()
      .from(testerCalls)
      .where(inArray(testerCalls.testerSessionId, testerSessionIds))
      .orderBy(asc(testerCalls.createdAt));
  }

  async updateTesterCallCas(id: string, version: number, patch: TesterCallPatch): Promise<TesterCall | null> {
    const [row] = await db
      .update(testerCalls)
      .set({ ...patch, version: version + 1, updatedAt: new Date() })
      .where(and(eq(testerCalls.id, id), eq(testerCalls.version, version)))
      .returning();
    return row ?? null;
  }

  // ----------------------------------------------- the patient's protocol steps
  //
  // A tester patient's phone is a placeholder, so nothing on its protocol may
  // ever be dialed by the scheduler. The two steps the workflow runs stay
  // 'pending' but blocked (the every-minute pass skips blocked rows) until the
  // tester presses Start.

  /** Hold a pending step: blocked, not claimed. */
  async parkTouchpoint(id: string): Promise<boolean> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ isBlocked: true, blockedReason: TESTER_HOLD_REASON, executedAt: null, updatedAt: new Date() })
      .where(and(eq(scheduledProtocolTouchpoints.id, id), eq(scheduledProtocolTouchpoints.status, 'pending')))
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.length > 0;
  }

  /**
   * Stage a held step for the call about to be placed: due now (so the ED
   * prompt reads it as the running step) and claimed (executedAt set, so the
   * every-minute pass never dials it). One compare-and-set on the hold, so a
   * double press stages it once.
   */
  async stageTouchpoint(id: string, now: Date): Promise<boolean> {
    const rows = await db
      .update(scheduledProtocolTouchpoints)
      .set({ isBlocked: false, blockedReason: null, scheduledAt: now, executedAt: now, updatedAt: new Date() })
      .where(
        and(
          eq(scheduledProtocolTouchpoints.id, id),
          eq(scheduledProtocolTouchpoints.status, 'pending'),
          eq(scheduledProtocolTouchpoints.blockedReason, TESTER_HOLD_REASON)
        )
      )
      .returning({ id: scheduledProtocolTouchpoints.id });
    return rows.length > 0;
  }
}

export const testerRepository = new TesterRepository();
