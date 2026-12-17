/**
 * Transcript Repository
 * Database operations for Transcript table (conversation history)
 */

import { eq, and, desc, gt, gte, lt, isNull, max, sql, inArray } from 'drizzle-orm';
import { db, patients, transcripts, type Transcript, type NewTranscript } from '../db';
import { createLogger } from '../../../common/src/logger';
import { buildInfoTags } from '../../../common/src/build-info';

const logger = createLogger('transcript-repository');

export class TranscriptRepository {
  /**
   * Create a new transcript
   *
   * Pilot P0-10: every transcript is version-tagged (git SHA + config version)
   * at creation so sessions are attributable to an exact prompt/config revision.
   * Callers may pass explicit values (e.g. replays); otherwise build info is used.
   */
  async create(data: NewTranscript): Promise<Transcript> {
    logger.info('Creating new transcript', {
      patientId: data.patientId,
      conversationId: data.conversationId,
    });
    const tags = buildInfoTags();
    const values: NewTranscript = {
      gitSha: tags.gitSha,
      configVersion: tags.configVersion,
      ...data,
    };
    const result = await db.insert(transcripts).values(values).returning();
    return result[0];
  }

  /**
   * Attach the resolved patient to a transcript created before the caller was
   * known (2.4, 2026-08-20 — every session gets a transcript row at start;
   * inbound callers resolve later). Never downgrades: a transcript with a
   * patient keeps it.
   */
  async setPatient(id: string, patientId: string): Promise<Transcript | undefined> {
    const result = await db
      .update(transcripts)
      .set({ patientId, updatedAt: new Date() })
      .where(eq(transcripts.id, id))
      .returning();
    return result[0];
  }

  /**
   * Update transcript messages
   */
  async update(id: string, messages: unknown, metadata?: { channel?: string }): Promise<Transcript> {
    logger.info('Updating transcript', { id });
    const result = await db
      .update(transcripts)
      .set({
        messages,
        updatedAt: new Date(),
        ...(metadata?.channel ? { channel: metadata.channel } : {}),
      })
      .where(eq(transcripts.id, id))
      .returning();

    if (!result || result.length === 0) {
      logger.warn('Transcript update affected zero rows', {
        id,
        attemptedMessagesLength: Array.isArray(messages) ? (messages as any[]).length : undefined,
      });
      throw new Error(`Transcript update failed or transcript not found: ${id}`);
    }

    return result[0];
  }

  /**
   * Update transcript messages, but only if the caller owns the transcript.
   *
   * Fixes H7: previously, any caller who knew a transcript UUID could overwrite
   * it via the chat route. This variant requires EITHER a matching createdByUserId
   * (authenticated) OR a matching visitorId (anonymous) to be eligible for update.
   */
  async updateOwned(
    id: string,
    owner: { userId?: string; visitorId?: string },
    messages: unknown
  ): Promise<Transcript | undefined> {
    if (!owner.userId && !owner.visitorId) {
      logger.warn('updateOwned called without owner predicate', { id });
      return undefined;
    }

    const ownerPredicate =
      owner.userId && owner.visitorId
        ? sql`(${transcripts.createdByUserId} = ${owner.userId} OR ${transcripts.visitorId} = ${owner.visitorId})`
        : owner.userId
          ? eq(transcripts.createdByUserId, owner.userId)
          : eq(transcripts.visitorId, owner.visitorId!);

    const result = await db
      .update(transcripts)
      .set({ messages, updatedAt: new Date() })
      .where(and(eq(transcripts.id, id), ownerPredicate))
      .returning();

    if (!result || result.length === 0) {
      logger.warn('Transcript update rejected: owner mismatch or not found', {
        id,
        hasUserId: !!owner.userId,
        hasVisitorId: !!owner.visitorId,
      });
      return undefined;
    }

    return result[0];
  }

  /**
   * Attach createdByUserId to an existing transcript if it is currently NULL.
   * This is useful for legacy transcripts created before we reliably set createdByUserId.
   */
  async setCreatedByUserIdIfNull(id: string, userId: string): Promise<void> {
    if (!userId) return;
    const result = await db
      .update(transcripts)
      .set({ createdByUserId: userId })
      .where(and(eq(transcripts.id, id), isNull(transcripts.createdByUserId)))
      .returning({ id: transcripts.id });

    if (result.length > 0) {
      logger.info('Backfilled createdByUserId on transcript', { id, userId });
    }
  }

  /**
   * Claim all anonymous transcripts for a visitor by linking them to a user.
   * Only rewrites rows where createdByUserId IS NULL so we never steal another user's
   * conversation if the same browser is reused.
   *
   * Returns the number of transcripts that were linked.
   */
  async linkVisitorTranscriptsToUser(visitorId: string, userId: string): Promise<number> {
    if (!visitorId || !userId) return 0;
    const result = await db
      .update(transcripts)
      .set({ createdByUserId: userId })
      .where(and(eq(transcripts.visitorId, visitorId), isNull(transcripts.createdByUserId)))
      .returning({ id: transcripts.id });

    if (result.length > 0) {
      logger.info('Linked anonymous transcripts to user account', {
        visitorId,
        userId,
        linkedCount: result.length,
      });
    }

    return result.length;
  }

  /**
   * Get transcripts for an anonymous visitor (no user account yet).
   * Used to list conversations in the /chat tab for visitors who haven't signed up.
   */
  async findByVisitorId(visitorId: string): Promise<Transcript[]> {
    if (!visitorId) return [];
    return db
      .select()
      .from(transcripts)
      .where(eq(transcripts.visitorId, visitorId))
      .orderBy(desc(transcripts.updatedAt));
  }

  /**
   * Text and web-chat conversations (channel 'sms' | 'web') STARTED in
   * [start, end) for patients of ONE organization (weekly investigator
   * report). Always org-filtered. Returns createdByUserId so callers can drop
   * staff test sessions.
   */
  async findTextConversationsStartedInPeriodForOrganization(
    organizationId: string,
    start: Date,
    end: Date
  ): Promise<
    Array<Pick<Transcript, 'id' | 'patientId' | 'channel' | 'startedAt' | 'createdByUserId' | 'messages'>>
  > {
    return db
      .select({
        id: transcripts.id,
        patientId: transcripts.patientId,
        channel: transcripts.channel,
        startedAt: transcripts.startedAt,
        createdByUserId: transcripts.createdByUserId,
        messages: transcripts.messages,
      })
      .from(transcripts)
      .where(
        and(
          inArray(transcripts.channel, ['sms', 'web']),
          gte(transcripts.startedAt, start),
          lt(transcripts.startedAt, end),
          inArray(
            transcripts.patientId,
            db.select({ id: patients.id }).from(patients).where(eq(patients.organizationId, organizationId))
          )
        )
      )
      .orderBy(transcripts.startedAt);
  }

  /**
   * Get active conversation for a patient
   */
  async findActiveConversation(
    patientId: string,
    conversationId: string
  ): Promise<Transcript | undefined> {
    const result = await db
      .select()
      .from(transcripts)
      .where(
        and(eq(transcripts.patientId, patientId), eq(transcripts.conversationId, conversationId))
      )
      .orderBy(desc(transcripts.updatedAt))
      .limit(1);
    return result[0];
  }

  /**
   * Get all transcripts for a patient
   */
  async findByPatientId(patientId: string): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .where(eq(transcripts.patientId, patientId))
      .orderBy(desc(transcripts.startedAt));
  }

  /**
   * Get transcripts updated after a given timestamp for a patient.
   */
  async findByPatientIdUpdatedAfter(patientId: string, updatedAfter: Date): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .where(
        and(
          eq(transcripts.patientId, patientId),
          gt(transcripts.updatedAt, updatedAfter)
        )
      )
      .orderBy(desc(transcripts.updatedAt));
  }

  /**
   * Get the latest transcript update timestamp for a patient.
   */
  async findLatestUpdatedAtByPatientId(patientId: string): Promise<Date | undefined> {
    const result = await db
      .select({ latestUpdatedAt: max(transcripts.updatedAt) })
      .from(transcripts)
      .where(eq(transcripts.patientId, patientId));

    return result[0]?.latestUpdatedAt ?? undefined;
  }

  /**
   * Get transcripts for a patient filtered by channel (sms, voice, web).
   * Only returns transcripts explicitly tagged with the given channel.
   */
  async findByPatientIdAndChannel(patientId: string, channel: string): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .where(and(eq(transcripts.patientId, patientId), eq(transcripts.channel, channel)))
      .orderBy(desc(transcripts.startedAt));
  }

  /**
   * Cheap "has this patient been called before?" check.
   *
   * findByPatientIdAndChannel is SELECT *, which drags every transcript's full
   * `messages` blob and its stored system prompt (~14KB each) across the wire.
   * That is fine for a page render and badly wrong on the voice bootstrap path,
   * where this runs before Heather's first word on every call. Selects one id.
   *
   * `startedBefore` excludes the in-flight call's own row, so the answer does not
   * depend on whether that row exists yet when the caller asks.
   */
  async hasTranscriptBefore(
    patientId: string,
    channel: string,
    startedBefore: Date
  ): Promise<boolean> {
    const [row] = await db
      .select({ id: transcripts.id })
      .from(transcripts)
      .where(
        and(
          eq(transcripts.patientId, patientId),
          eq(transcripts.channel, channel),
          lt(transcripts.startedAt, startedBefore)
        )
      )
      .limit(1);
    return !!row;
  }

  /**
   * Get the latest transcript for a patient/channel by update time.
   * Used by SMS inactivity windowing; older transcripts should not be reused
   * after a quiet period.
   */
  async findLatestByPatientIdAndChannel(
    patientId: string,
    channel: string
  ): Promise<Transcript | undefined> {
    const result = await db
      .select()
      .from(transcripts)
      .where(and(eq(transcripts.patientId, patientId), eq(transcripts.channel, channel)))
      .orderBy(desc(transcripts.updatedAt))
      .limit(1);
    return result[0];
  }

  /**
   * Get transcript by ID
   */
  async findById(id: string): Promise<Transcript | undefined> {
    const result = await db.select().from(transcripts).where(eq(transcripts.id, id)).limit(1);
    return result[0];
  }

  /**
   * Get all transcripts created by a specific user
   */
  async findByUserId(userId: string): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .where(eq(transcripts.createdByUserId, userId))
      .orderBy(desc(transcripts.startedAt));
  }

  /**
   * Get a transcript for a specific conversation owned by a user.
   */
  async findByConversationIdAndUserId(
    conversationId: string,
    userId: string
  ): Promise<Transcript | undefined> {
    const result = await db
      .select()
      .from(transcripts)
      .where(
        and(
          eq(transcripts.conversationId, conversationId),
          eq(transcripts.createdByUserId, userId)
        )
      )
      .orderBy(desc(transcripts.updatedAt))
      .limit(1);

    return result[0];
  }

  /**
   * Get a transcript for a specific conversation owned by a visitor id.
   */
  async findByConversationIdAndVisitorId(
    conversationId: string,
    visitorId: string
  ): Promise<Transcript | undefined> {
    const result = await db
      .select()
      .from(transcripts)
      .where(
        and(
          eq(transcripts.conversationId, conversationId),
          eq(transcripts.visitorId, visitorId)
        )
      )
      .orderBy(desc(transcripts.updatedAt))
      .limit(1);

    return result[0];
  }

  /**
   * Get transcripts for a patient filtered by user
   */
  async findByPatientIdAndUserId(patientId: string, userId: string): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .where(and(eq(transcripts.patientId, patientId), eq(transcripts.createdByUserId, userId)))
      .orderBy(desc(transcripts.startedAt));
  }

  /**
   * Get all transcripts with pagination (admin only)
   */
  async findAllWithPagination(limit: number = 50, offset: number = 0): Promise<Transcript[]> {
    return db
      .select()
      .from(transcripts)
      .orderBy(desc(transcripts.updatedAt))
      .limit(limit)
      .offset(offset);
  }

  /**
   * Get all transcripts (admin only)
   */
  async findAll(): Promise<Transcript[]> {
    return db.select().from(transcripts).orderBy(desc(transcripts.startedAt));
  }
}

export const transcriptRepository = new TranscriptRepository();
