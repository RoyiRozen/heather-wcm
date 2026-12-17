/**
 * Discharge photo packets (0117, FEATURE_DISCHARGE_PHOTOS).
 *
 * ONE WRITER: packages/triage/src/discharge-photos/state.ts is the only module
 * that may call the write methods below (insertPacket, updatePacketCas and the
 * claim / bookkeeping writes). The grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every status write is compare-and-set on `version`. The claim and
 * bookkeeping writes never change `version` or `updated_at`; they carry their
 * own compare-and-set conditions. Events are appended with jsonb `||`, never
 * by read-modify-write. Nothing here logs page text, captions, facts or names.
 */
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, lte, notInArray, or, sql, type SQL } from 'drizzle-orm';
import {
  db,
  dischargePhotoPackets,
  messageMedia,
  patientPhotoViewAudits,
  type DischargePhotoPacket,
  type NewDischargePhotoPacket,
  type PacketEvent,
} from '../db';

/** The columns a status write may set (never id, patient, version, timestamps or events). */
export type PacketPatch = Partial<
  Omit<NewDischargePhotoPacket, 'id' | 'patientId' | 'version' | 'createdAt' | 'updatedAt' | 'events'>
>;

/** The only columns setFollowupResultCas may write. */
export type FollowupResultPatch = Partial<
  Pick<
    NewDischargePhotoPacket,
    'followupStatus' | 'lastFollowupText' | 'lastFollowupAt' | 'followupFactCount' | 'questionAnsweredAt'
  >
>;

/**
 * Follow-up statuses after which no live notice may be claimed: the text went
 * out, or it was deliberately not sent (opt-out, blocked, too late).
 */
export const FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE = ['sent', 'skipped_opt_out', 'blocked', 'skipped_late'] as const;

export type ReviewQueueFilter = 'to_review' | 'all';

export interface ImageViewAuditInput {
  mediaId: string;
  patientId: string;
  userId: string | null;
  organizationId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

const HOUR_MS = 60 * 60 * 1000;
/** A `requested` packet expires this long after requested_at (plan 3.14 REQUEST_OPEN_MS). */
export const PACKET_REQUEST_EXPIRY_MS = 24 * HOUR_MS;
/** A `needs_retake` packet expires this long after last_page_at (plan 3.14 NEEDS_RETAKE_EXPIRY_MS). */
export const PACKET_NEEDS_RETAKE_EXPIRY_MS = 72 * HOUR_MS;

const t = dischargePhotoPackets;

/** `events || '[event]'::jsonb`, or undefined (drizzle skips undefined keys) when there is no event. */
function appendEvent(event: PacketEvent | undefined): SQL | undefined {
  if (!event) return undefined;
  return sql`${t.events} || ${JSON.stringify([event])}::jsonb`;
}

function before(at: Date, ms: number): Date {
  return new Date(at.getTime() - ms);
}

function cap(value: string | null, max: number): string | null {
  if (value === null || value === undefined) return null;
  return value.length > max ? value.slice(0, max) : value;
}

export class DischargePhotoRepository {
  // ---------------------------------------------------------------- reads

  async findById(id: string): Promise<DischargePhotoPacket | null> {
    const [row] = await db.select().from(t).where(eq(t.id, id)).limit(1);
    return row ?? null;
  }

  /** Newest first. */
  async listForPatient(patientId: string, opts: { limit: number }): Promise<DischargePhotoPacket[]> {
    return db.select().from(t).where(eq(t.patientId, patientId)).orderBy(desc(t.createdAt)).limit(opts.limit);
  }

  /** Packets created at or after `since`, newest first. */
  async listRecentForPatient(patientId: string, since: Date): Promise<DischargePhotoPacket[]> {
    return db
      .select()
      .from(t)
      .where(and(eq(t.patientId, patientId), gte(t.createdAt, since)))
      .orderBy(desc(t.createdAt));
  }

  /**
   * Status `collecting`, `last_page_at <= now - minSettleMs`, and NOT EXISTS a
   * page of that packet with `extraction_status = 'pending'`. One query,
   * oldest last page first.
   */
  async listBuildable(opts: { now: Date; minSettleMs: number; limit: number }): Promise<DischargePhotoPacket[]> {
    return db
      .select()
      .from(t)
      .where(
        and(
          eq(t.status, 'collecting'),
          lte(t.lastPageAt, before(opts.now, opts.minSettleMs)),
          sql`NOT EXISTS (SELECT 1 FROM ${messageMedia} WHERE ${messageMedia.packetId} = ${t.id} AND ${messageMedia.extractionStatus} = 'pending')`
        )
      )
      .orderBy(asc(t.lastPageAt))
      .limit(opts.limit);
  }

  /** Status `reading` and `build_started_at < now - staleMs`. */
  async listStaleBuilds(now: Date, staleMs: number): Promise<DischargePhotoPacket[]> {
    return db
      .select()
      .from(t)
      .where(and(eq(t.status, 'reading'), lt(t.buildStartedAt, before(now, staleMs))));
  }

  /** `requested` older than 24 h (requested_at), `needs_retake` older than 72 h (last_page_at). */
  async listExpirable(now: Date): Promise<DischargePhotoPacket[]> {
    return db
      .select()
      .from(t)
      .where(
        or(
          and(eq(t.status, 'requested'), lt(t.requestedAt, before(now, PACKET_REQUEST_EXPIRY_MS))),
          and(eq(t.status, 'needs_retake'), lt(t.lastPageAt, before(now, PACKET_NEEDS_RETAKE_EXPIRY_MS)))
        )
      );
  }

  /**
   * Status in (ready, needs_retake, held, failed), followup_status in
   * (deferred_live_call, waiting), followup_claimed_at IS NULL,
   * live_notice_spoken_at IS NULL. Oldest first.
   */
  async listDeferredFollowups(_now: Date, limit: number): Promise<DischargePhotoPacket[]> {
    return db
      .select()
      .from(t)
      .where(
        and(
          inArray(t.status, ['ready', 'needs_retake', 'held', 'failed']),
          inArray(t.followupStatus, ['deferred_live_call', 'waiting']),
          isNull(t.followupClaimedAt),
          isNull(t.liveNoticeSpokenAt)
        )
      )
      .orderBy(asc(t.createdAt))
      .limit(limit);
  }

  /** `orgIds: null` means unscoped; `[]` means nothing. `to_review` = unreviewed ready/held/failed. Newest first. */
  async listReviewQueue(opts: {
    orgIds: string[] | null;
    since: Date;
    limit: number;
    filter: ReviewQueueFilter;
  }): Promise<DischargePhotoPacket[]> {
    if (opts.orgIds !== null && opts.orgIds.length === 0) return [];
    const conditions: SQL[] = [gte(t.createdAt, opts.since)];
    if (opts.orgIds !== null) conditions.push(inArray(t.organizationId, opts.orgIds));
    if (opts.filter === 'to_review') {
      conditions.push(eq(t.reviewStatus, 'unreviewed'));
      conditions.push(inArray(t.status, ['ready', 'held', 'failed']));
    }
    return db
      .select()
      .from(t)
      .where(and(...conditions))
      .orderBy(desc(t.createdAt))
      .limit(opts.limit);
  }

  /** Packets created since `since`, and the media rows attached to them (over-limit included). */
  async countRecentForPatient(patientId: string, since: Date): Promise<{ packets: number; pages: number }> {
    const [packetRow] = await db
      .select({ n: count() })
      .from(t)
      .where(and(eq(t.patientId, patientId), gte(t.createdAt, since)));
    const [pageRow] = await db
      .select({ n: count() })
      .from(messageMedia)
      .innerJoin(t, eq(messageMedia.packetId, t.id))
      .where(and(eq(t.patientId, patientId), gte(t.createdAt, since)));
    return { packets: Number(packetRow?.n ?? 0), pages: Number(pageRow?.n ?? 0) };
  }

  /** Audit insert into patient_photo_view_audits (not the packet table). */
  async recordImageView(input: ImageViewAuditInput): Promise<void> {
    await db.insert(patientPhotoViewAudits).values({
      messageMediaId: input.mediaId,
      patientId: input.patientId,
      userId: input.userId,
      organizationId: input.organizationId,
      ipAddress: cap(input.ipAddress, 64),
      userAgent: cap(input.userAgent, 300),
    });
  }

  // ------------------------------------------- writes (state.ts ONLY)

  async insertPacket(row: NewDischargePhotoPacket, event?: PacketEvent): Promise<DischargePhotoPacket> {
    const events = [...(row.events ?? []), ...(event ? [event] : [])];
    const [inserted] = await db
      .insert(t)
      .values({ ...row, events })
      .returning();
    return inserted;
  }

  /**
   * `WHERE id = $1 AND version = $2`; sets `version = version + 1`,
   * `updated_at = now()`, appends the event. The updated row, or null when the
   * version no longer matches.
   */
  async updatePacketCas(
    id: string,
    expectedVersion: number,
    patch: PacketPatch,
    event?: PacketEvent
  ): Promise<DischargePhotoPacket | null> {
    const [row] = await db
      .update(t)
      .set({
        ...patch,
        version: sql`${t.version} + 1`,
        updatedAt: new Date(),
        events: appendEvent(event),
      })
      .where(and(eq(t.id, id), eq(t.version, expectedVersion)))
      .returning();
    return row ?? null;
  }

  /** `SET last_ack_at = at WHERE id AND (last_ack_at IS NULL OR last_ack_at < at - throttle)`. */
  async claimAckCas(id: string, at: Date, throttleMs: number, event?: PacketEvent): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({ lastAckAt: at, events: appendEvent(event) })
      .where(and(eq(t.id, id), or(isNull(t.lastAckAt), lt(t.lastAckAt, before(at, throttleMs)))))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /**
   * `SET followup_claimed_at = at WHERE id AND version AND followup_claimed_at IS NULL`.
   * With `requireNoLiveClaim` (the worker's deferred / fallback text) also
   * `AND live_notice_claimed_at IS NULL AND live_notice_spoken_at IS NULL`, so
   * a text never races a notice a call has already taken. With
   * `liveClaimAbandonedBefore` a claim older than that (a crashed process
   * never released it) no longer blocks: `(live_notice_claimed_at IS NULL OR
   * live_notice_claimed_at < liveClaimAbandonedBefore)`.
   */
  async claimFollowupCas(
    id: string,
    version: number,
    at: Date,
    opts?: { requireNoLiveClaim?: boolean; liveClaimAbandonedBefore?: Date }
  ): Promise<boolean> {
    const conditions: SQL[] = [eq(t.id, id), eq(t.version, version), isNull(t.followupClaimedAt)];
    if (opts?.requireNoLiveClaim) {
      const noClaim = opts.liveClaimAbandonedBefore
        ? (or(isNull(t.liveNoticeClaimedAt), lt(t.liveNoticeClaimedAt, opts.liveClaimAbandonedBefore)) as SQL)
        : isNull(t.liveNoticeClaimedAt);
      conditions.push(noClaim, isNull(t.liveNoticeSpokenAt));
    }
    const rows = await db
      .update(t)
      .set({ followupClaimedAt: at })
      .where(and(...conditions))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /** `SET followup_claimed_at = NULL WHERE id AND version`. */
  async releaseFollowupClaim(id: string, version: number): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({ followupClaimedAt: null })
      .where(and(eq(t.id, id), eq(t.version, version)))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /** `WHERE id AND version`; only the FollowupResultPatch columns. */
  async setFollowupResultCas(
    id: string,
    version: number,
    patch: FollowupResultPatch,
    event?: PacketEvent
  ): Promise<boolean> {
    const allowed: FollowupResultPatch = {
      followupStatus: patch.followupStatus,
      lastFollowupText: patch.lastFollowupText,
      lastFollowupAt: patch.lastFollowupAt,
      followupFactCount: patch.followupFactCount,
      questionAnsweredAt: patch.questionAnsweredAt,
    };
    const where = and(eq(t.id, id), eq(t.version, version));
    const nothingToSet = !event && Object.values(allowed).every((v) => v === undefined);
    if (nothingToSet) {
      // An empty SET is invalid SQL; the answer is just "does the version still match".
      const rows = await db.select({ id: t.id }).from(t).where(where).limit(1);
      return rows.length > 0;
    }
    const rows = await db
      .update(t)
      .set({ ...allowed, events: appendEvent(event) })
      .where(where)
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /**
   * `WHERE id AND version AND live_notice_spoken_at IS NULL AND
   * (live_notice_session_id IS NULL OR live_notice_session_id = sessionId OR
   * live_notice_claimed_at < at - stale) AND followup_claimed_at IS NULL AND
   * (followup_status IS NULL OR followup_status NOT IN
   * FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE)`: once a text is claimed or went
   * out, the call never speaks the same news again.
   */
  async claimLiveNoticeCas(
    id: string,
    sessionId: string,
    version: number,
    at: Date,
    staleMs: number,
    event?: PacketEvent
  ): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({ liveNoticeSessionId: sessionId, liveNoticeClaimedAt: at, events: appendEvent(event) })
      .where(
        and(
          eq(t.id, id),
          eq(t.version, version),
          isNull(t.liveNoticeSpokenAt),
          or(
            isNull(t.liveNoticeSessionId),
            eq(t.liveNoticeSessionId, sessionId),
            lt(t.liveNoticeClaimedAt, before(at, staleMs))
          ),
          isNull(t.followupClaimedAt),
          or(isNull(t.followupStatus), notInArray(t.followupStatus, [...FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE]))
        )
      )
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /**
   * `WHERE id AND live_notice_session_id = sessionId AND live_notice_spoken_at
   * IS NULL`; sets live_notice_spoken_at and followup_status = 'delivered_on_call'.
   */
  async markLiveNoticeSpokenCas(
    id: string,
    sessionId: string,
    at: Date,
    event?: PacketEvent,
    factCount?: number
  ): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({
        liveNoticeSpokenAt: at,
        followupStatus: 'delivered_on_call',
        // A spoken answer is a delivered follow-up: a later rebuild compares against it.
        ...(typeof factCount === 'number' ? { followupFactCount: factCount } : {}),
        events: appendEvent(event),
      })
      .where(and(eq(t.id, id), eq(t.liveNoticeSessionId, sessionId), isNull(t.liveNoticeSpokenAt)))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  /** Same WHERE as the mark; clears live_notice_session_id and live_notice_claimed_at. */
  async releaseLiveNoticeCas(id: string, sessionId: string, event?: PacketEvent): Promise<boolean> {
    const rows = await db
      .update(t)
      .set({ liveNoticeSessionId: null, liveNoticeClaimedAt: null, events: appendEvent(event) })
      .where(and(eq(t.id, id), eq(t.liveNoticeSessionId, sessionId), isNull(t.liveNoticeSpokenAt)))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  async setCareTeamItemId(id: string, itemId: string, event?: PacketEvent): Promise<void> {
    await db
      .update(t)
      .set({ careTeamItemId: itemId, events: appendEvent(event) })
      .where(eq(t.id, id));
  }
}

export const dischargePhotoRepository = new DischargePhotoRepository();
