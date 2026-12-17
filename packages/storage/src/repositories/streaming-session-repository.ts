/**
 * Streaming Session Repository
 * Manages database operations for real-time voice streaming sessions
 */

import { liveCallMaxAgeMinutes } from '../../../common/src/deploy-drain';
import { db } from '../db';
import { patients, streamingSessions, turnMetrics } from '../schema';
import type { StreamingSession, NewStreamingSession, TurnMetric, NewTurnMetric } from '../schema';
import { eq, desc, sql, and, lt, or, isNull, isNotNull, gte, inArray, notLike } from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('streaming-session-repo');

export const streamingSessionRepository = {
  /**
   * Create a new streaming session
   */
  async create(data: NewStreamingSession): Promise<StreamingSession> {
    logger.info('Creating streaming session', {
      direction: data.direction,
      patientId: data.patientId,
    });

    const [session] = await db
      .insert(streamingSessions)
      .values(data)
      .returning();

    logger.info('Streaming session created', { sessionId: session.id });
    return session;
  },

  /**
   * Find session by ID
   */
  async findById(id: string): Promise<StreamingSession | undefined> {
    const [session] = await db
      .select()
      .from(streamingSessions)
      .where(eq(streamingSessions.id, id));

    return session;
  },

  /**
   * Find session by call SID
   */
  async findByCallSid(callSid: string): Promise<StreamingSession | undefined> {
    const [session] = await db
      .select()
      .from(streamingSessions)
      .where(eq(streamingSessions.callSid, callSid));

    return session;
  },

  /**
   * Update session
   */
  async update(
    id: string,
    data: Partial<Omit<StreamingSession, 'id' | 'createdAt'>>
  ): Promise<StreamingSession> {
    const [updated] = await db
      .update(streamingSessions)
      .set(data)
      .where(eq(streamingSessions.id, id))
      .returning();

    if (!updated) {
      throw new Error(`Session ${id} not found`);
    }

    return updated;
  },

  /**
   * Get recent sessions for a patient
   */
  async findByPatientId(
    patientId: string,
    limit: number = 10
  ): Promise<StreamingSession[]> {
    const sessions = await db
      .select()
      .from(streamingSessions)
      .where(eq(streamingSessions.patientId, patientId))
      .orderBy(desc(streamingSessions.createdAt))
      .limit(limit);

    return sessions;
  },

  /**
   * Sessions started in [start, end) for patients of ONE organization, oldest
   * first (weekly investigator report). Always org-filtered; sessions with no
   * patient are never returned.
   */
  async findInPeriodForOrganization(
    organizationId: string,
    start: Date,
    end: Date
  ): Promise<StreamingSession[]> {
    return db
      .select()
      .from(streamingSessions)
      .where(
        and(
          gte(streamingSessions.startedAt, start),
          lt(streamingSessions.startedAt, end),
          inArray(
            streamingSessions.patientId,
            db.select({ id: patients.id }).from(patients).where(eq(patients.organizationId, organizationId))
          )
        )
      )
      .orderBy(streamingSessions.startedAt);
  },

  /**
   * Mark long-stale 'active' sessions terminal. A session normally reaches a
   * terminal state via cleanupSession, but a hard process kill mid-call leaves
   * it status='active'/ended_at=null forever — which makes protocol checkpoints
   * hang on 'pending' ("could not finish") and shows an empty conversation log.
   * This sweeps those orphans so they resolve instead of stranding the pipeline.
   * Returns the number reaped.
   */
  async reapStaleActiveSessions(
    cutoffMinutes = 15,
    connectingCutoffMinutes = 10
  ): Promise<number> {
    const now = Date.now();
    // An 'active' session younger than the call cap can still be a real call
    // (MED-41). The every-minute pass asked for 30 minutes, which marked any
    // call longer than that as failed while the patient was still talking.
    const activeMinutes = Math.max(cutoffMinutes, liveCallMaxAgeMinutes());
    const activeCutoff = new Date(now - activeMinutes * 60 * 1000);
    // 'connecting' means the row exists but the media stream never attached.
    // That normally resolves in seconds, so it gets a much shorter fuse than a
    // call that was genuinely under way.
    const connectingCutoff = new Date(now - connectingCutoffMinutes * 60 * 1000);
    const reaped = await db
      .update(streamingSessions)
      .set({
        status: 'failed',
        endedAt: new Date(),
        endReason: 'server_failure',
        endDetail: 'stale_active_reaped',
      })
      .where(
        or(
          and(eq(streamingSessions.status, 'active'), lt(streamingSessions.createdAt, activeCutoff)),
          and(
            eq(streamingSessions.status, 'connecting'),
            lt(streamingSessions.createdAt, connectingCutoff)
          )
        )
      )
      .returning({ id: streamingSessions.id });
    if (reaped.length > 0) {
      logger.info('Reaped stale streaming sessions', {
        count: reaped.length,
        cutoffMinutes,
        connectingCutoffMinutes,
      });
    }
    return reaped.length;
  },

  /**
   * End one session on a clinician's instruction.
   *
   * Only closes a row that is still open, so a session that ended on its own
   * between the click and this write keeps its real outcome rather than being
   * relabelled. Returns the row it closed, or null if there was nothing to close.
   */
  async endSessionByClinician(
    sessionId: string,
    detail = 'clinician_ended'
  ): Promise<StreamingSession | null> {
    const [ended] = await db
      .update(streamingSessions)
      .set({
        status: 'completed',
        endedAt: new Date(),
        endReason: 'completed',
        endDetail: detail,
      })
      .where(
        and(
          eq(streamingSessions.id, sessionId),
          isNull(streamingSessions.endedAt),
          or(
            eq(streamingSessions.status, 'connecting'),
            eq(streamingSessions.status, 'active')
          )
        )
      )
      .returning();
    return ended ?? null;
  },

  /**
   * FEATURE_DISCHARGE_PHOTOS: the newest live PHONE call with this patient on
   * the line (status active, not ended, started within `maxAgeMinutes`, a
   * Twilio call sid that is not a browser `web_` session, and the patient,
   * not a caregiver, on the line), on a call whose discharge-photo lane is on
   * (`discharge_photos_lane = true`, set by markDischargePhotosLane). Null
   * otherwise: a call without the lane has no watcher to deliver the news.
   *
   * The column (0117) is referenced in raw SQL on purpose and is NOT in the
   * drizzle `streamingSessions` table: every other streaming-session select
   * and insert must keep working on a database 0117 has not reached yet.
   */
  async findActiveForPatient(patientId: string, maxAgeMinutes: number = 45): Promise<{ id: string } | null> {
    const startedAfter = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
    const [row] = await db
      .select({ id: streamingSessions.id })
      .from(streamingSessions)
      .where(
        and(
          eq(streamingSessions.patientId, patientId),
          eq(streamingSessions.status, 'active'),
          isNull(streamingSessions.endedAt),
          gte(streamingSessions.startedAt, startedAfter),
          isNotNull(streamingSessions.callSid),
          // Browser sessions write call_sid as `web_<id>` and have no watcher.
          notLike(streamingSessions.callSid, 'web\\_%'),
          // A caregiver call is not the patient on the phone.
          or(isNull(streamingSessions.contactedRole), eq(streamingSessions.contactedRole, 'patient')),
          // Only a call whose discharge-photo lane is on can deliver the news.
          sql`discharge_photos_lane = true`
        )
      )
      .orderBy(desc(streamingSessions.startedAt))
      .limit(1);
    return row ? { id: row.id } : null;
  },

  /**
   * FEATURE_DISCHARGE_PHOTOS: the call's discharge-photo lane turned on (the
   * call watches for photo news). Idempotent. May throw; the caller catches.
   */
  async markDischargePhotosLane(sessionId: string): Promise<void> {
    await db.execute(sql`UPDATE streaming_sessions SET discharge_photos_lane = true WHERE id = ${sessionId}`);
  },

  /**
   * Per-call provenance (0126): which model, prompt, release and switches this
   * call ran. Raw SQL on purpose (the column is not in the drizzle table), so
   * session creation never depends on the migration. May throw; the caller
   * catches. Contains hashes and settings only, never prompt text or PHI.
   */
  async setProvenance(sessionId: string, provenance: Record<string, unknown>): Promise<void> {
    await db.execute(
      sql`UPDATE streaming_sessions SET provenance = ${JSON.stringify(provenance)}::jsonb WHERE id = ${sessionId}`
    );
  },

  /**
   * Get all active sessions
   */
  async findActiveSessions(): Promise<StreamingSession[]> {
    const sessions = await db
      .select()
      .from(streamingSessions)
      .where(eq(streamingSessions.status, 'active'));

    return sessions;
  },

  /** Most recent streaming sessions (any status), newest first. For the Voice Lab. */
  async findRecent(limit: number = 25): Promise<StreamingSession[]> {
    return db
      .select()
      .from(streamingSessions)
      .orderBy(desc(streamingSessions.startedAt))
      .limit(limit);
  },

  /**
   * Record turn metrics
   */
  async recordTurnMetrics(data: NewTurnMetric): Promise<TurnMetric> {
    logger.info('Recording turn metrics', {
      sessionId: data.sessionId,
      turnIndex: data.turnIndex,
      hadBargeIn: data.hadBargeIn,
    });

    const [metric] = await db
      .insert(turnMetrics)
      .values(data)
      .returning();

    return metric;
  },

  /**
   * Get turn metrics for a session
   */
  async getTurnMetrics(sessionId: string): Promise<TurnMetric[]> {
    const metrics = await db
      .select()
      .from(turnMetrics)
      .where(eq(turnMetrics.sessionId, sessionId))
      .orderBy(turnMetrics.turnIndex);

    return metrics;
  },

  /**
   * Get average latencies for a session
   */
  async getAverageLatencies(sessionId: string): Promise<{
    avgMicToPartial: number | null;
    avgFinalToFirstToken: number | null;
    avgFirstTokenToAudio: number | null;
    avgBargeInReaction: number | null;
    totalTurns: number;
    bargeInCount: number;
  }> {
    const metrics = await this.getTurnMetrics(sessionId);

    if (metrics.length === 0) {
      return {
        avgMicToPartial: null,
        avgFinalToFirstToken: null,
        avgFirstTokenToAudio: null,
        avgBargeInReaction: null,
        totalTurns: 0,
        bargeInCount: 0,
      };
    }

    const sum = (arr: (number | null)[]) => {
      const filtered = arr.filter((n): n is number => n !== null);
      return filtered.length > 0
        ? filtered.reduce((a, b) => a + b, 0) / filtered.length
        : null;
    };

    return {
      avgMicToPartial: sum(metrics.map((m) => m.micToPartialMs)),
      avgFinalToFirstToken: sum(metrics.map((m) => m.finalToFirstTokenMs)),
      avgFirstTokenToAudio: sum(metrics.map((m) => m.firstTokenToAudioMs)),
      avgBargeInReaction: sum(
        metrics.filter((m) => m.hadBargeIn).map((m) => m.bargeInReactionMs)
      ),
      totalTurns: metrics.length,
      bargeInCount: metrics.filter((m) => m.hadBargeIn).length,
    };
  },

  /**
   * Get aggregate durations (seconds) across realtime sessions.
   * Counts completed sessions by their recorded endedAt/start time and
   * adds live seconds for currently active sessions.
   */
  async getAggregateDurations(): Promise<{
    totalSeconds: number;
    activeSeconds: number;
  }> {
    const [completed] = await db
      .select({
        seconds: sql<number>`coalesce(sum(extract(epoch from ${streamingSessions.endedAt} - ${streamingSessions.startedAt})), 0)`,
      })
      .from(streamingSessions)
      .where(eq(streamingSessions.status, 'completed'));

    const [active] = await db
      .select({
        seconds: sql<number>`coalesce(sum(extract(epoch from (now() at time zone 'utc') - ${streamingSessions.startedAt})), 0)`,
      })
      .from(streamingSessions)
      .where(eq(streamingSessions.status, 'active'));

    const completedSeconds = Number(completed?.seconds ?? 0);
    const activeSeconds = Number(active?.seconds ?? 0);

    return {
      totalSeconds: completedSeconds + activeSeconds,
      activeSeconds,
    };
  },
};

