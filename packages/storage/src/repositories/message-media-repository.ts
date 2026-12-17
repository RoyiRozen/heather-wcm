/**
 * Inbound MMS media rows (0108).
 *
 * One row per attachment on one inbound message. Writes are idempotent on
 * (message_id, media_index) because Twilio retries a webhook that did not ack
 * quickly enough, and a retried photo must not become a second photo.
 *
 * `extractedText` is written ONLY for `discharge_document` rows. A
 * `wound_or_site` photo is never read by a model, so it never gets text.
 * Two methods write the extraction columns: `setExtraction` (the original
 * FEATURE_PATIENT_PHOTOS path) and `setPageRead` (FEATURE_DISCHARGE_PHOTOS,
 * 0117). Like `setExtraction`, `setPageRead` stores text only on a
 * `discharge_document` row, enforced in SQL against the row's current kind.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import {
  db,
  messageMedia,
  patients,
  type DischargePhotoReadQuality,
  type MessageMedia,
  type MessageMediaExtractionStatus,
  type MessageMediaKind,
  type NewMessageMedia,
} from '../db';

/** The claim / pending-page condition (plan section 4, Agent A brief). */
function claimablePage(now: Date, staleMs: number) {
  return and(
    eq(messageMedia.extractionStatus, 'pending'),
    isNotNull(messageMedia.packetId),
    eq(messageMedia.kind, 'discharge_document'),
    lt(messageMedia.readAttempts, 3),
    or(isNull(messageMedia.readClaimedAt), lt(messageMedia.readClaimedAt, new Date(now.getTime() - staleMs)))
  )!;
}

export class MessageMediaRepository {
  /** Record one attachment. Idempotent: a webhook retry returns the same row. */
  async record(input: NewMessageMedia): Promise<MessageMedia> {
    const [row] = await db
      .insert(messageMedia)
      .values(input)
      .onConflictDoUpdate({
        target: [messageMedia.messageId, messageMedia.mediaIndex],
        // A retry re-delivers identical media; refresh only the routing fields
        // so a re-classification can land, and never clobber extracted text.
        set: {
          kind: input.kind ?? 'unclassified',
          contentType: input.contentType,
          twilioMediaUrl: input.twilioMediaUrl,
        },
      })
      .returning();
    return row;
  }

  /**
   * Write the outcome of reading a DISCHARGE photo.
   *
   * The only writer of the extraction columns. `succeeded` requires text: a
   * success with nothing read is a failure wearing the wrong label.
   */
  async setExtraction(
    id: string,
    result: {
      extractionStatus: MessageMediaExtractionStatus;
      extractedText?: string;
      extractionError?: string;
      extractionModel?: string;
    }
  ): Promise<void> {
    await db
      .update(messageMedia)
      .set({
        extractionStatus: result.extractionStatus,
        extractedText: result.extractedText ?? null,
        extractionError: result.extractionError ?? null,
        extractionModel: result.extractionModel ?? null,
      })
      .where(eq(messageMedia.id, id));
  }

  /** Mark a body photo as having been put in front of a human. */
  async markRoutedToCareTeam(id: string): Promise<void> {
    await db
      .update(messageMedia)
      .set({ routedToCareTeamAt: new Date() })
      .where(eq(messageMedia.id, id));
  }

  async listForPatient(patientId: string): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.patientId, patientId))
      .orderBy(desc(messageMedia.createdAt));
  }

  async listForMessage(messageId: string): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.messageId, messageId))
      .orderBy(messageMedia.mediaIndex);
  }

  /** Body photos still waiting on a human — the care-team queue. */
  async listAwaitingCareTeam(patientId: string): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.patientId, patientId),
          eq(messageMedia.kind, 'wound_or_site'),
          isNull(messageMedia.routedToCareTeamAt)
        )
      )
      .orderBy(desc(messageMedia.createdAt));
  }

  // ------------------------------------------------------------------
  // FEATURE_DISCHARGE_PHOTOS (0117). `setPageRead` is a second writer of the
  // extraction columns and, like `setExtraction`, stores text only on
  // `discharge_document` rows.
  // ------------------------------------------------------------------

  async findById(id: string): Promise<MessageMedia | null> {
    const [row] = await db.select().from(messageMedia).where(eq(messageMedia.id, id)).limit(1);
    return row ?? null;
  }

  /** Every row recorded for one Twilio MessageSid (retry dedupe), oldest first. */
  async findByTwilioSid(sid: string): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.twilioMessageSid, sid))
      .orderBy(asc(messageMedia.createdAt), asc(messageMedia.mediaIndex));
  }

  /** Sets packet_id + page_number; with overLimit also skipped / 'over_limit'. */
  async attachToPacket(id: string, packetId: string, pageNumber: number, opts: { overLimit: boolean }): Promise<void> {
    await db
      .update(messageMedia)
      .set({
        packetId,
        pageNumber,
        ...(opts.overLimit ? { extractionStatus: 'skipped' as const, extractionError: 'over_limit' } : {}),
      })
      .where(eq(messageMedia.id, id));
  }

  /**
   * Compare-and-set on `extraction_status = 'pending' AND packet_id IS NOT NULL
   * AND kind = 'discharge_document' AND read_attempts < 3 AND (read_claimed_at
   * IS NULL OR read_claimed_at < now - stale)`. Sets read_claimed_at and
   * read_attempts + 1 in SQL.
   */
  async claimPageForReading(id: string, now: Date, staleMs: number): Promise<boolean> {
    const rows = await db
      .update(messageMedia)
      .set({ readClaimedAt: now, readAttempts: sql`${messageMedia.readAttempts} + 1` })
      .where(and(eq(messageMedia.id, id), claimablePage(now, staleMs)))
      .returning({ id: messageMedia.id });
    return rows.length > 0;
  }

  /** Same conditions as the claim, oldest first. */
  async listPendingPages(opts: {
    limit: number;
    onlyPatientId?: string | null;
    now: Date;
    staleMs: number;
  }): Promise<MessageMedia[]> {
    const conditions = [claimablePage(opts.now, opts.staleMs)];
    if (opts.onlyPatientId) conditions.push(eq(messageMedia.patientId, opts.onlyPatientId));
    return db
      .select()
      .from(messageMedia)
      .where(and(...conditions))
      .orderBy(asc(messageMedia.createdAt))
      .limit(opts.limit);
  }

  /** This patient's pending packet pages, any kind (the live watcher reads it), oldest first. */
  async listPendingPagesForPatient(
    patientId: string
  ): Promise<Array<{ id: string; createdAt: Date; readClaimedAt: Date | null }>> {
    return db
      .select({ id: messageMedia.id, createdAt: messageMedia.createdAt, readClaimedAt: messageMedia.readClaimedAt })
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.patientId, patientId),
          isNotNull(messageMedia.packetId),
          eq(messageMedia.extractionStatus, 'pending')
        )
      )
      .orderBy(asc(messageMedia.createdAt));
  }

  /** Pending packet pages with read_attempts >= 3 and a stale claim become failed / attempts_exhausted. */
  async failExhaustedPages(now: Date, staleMs: number): Promise<number> {
    const rows = await db
      .update(messageMedia)
      .set({ extractionStatus: 'failed', extractionError: 'attempts_exhausted' })
      .where(
        and(
          eq(messageMedia.extractionStatus, 'pending'),
          isNotNull(messageMedia.packetId),
          gte(messageMedia.readAttempts, 3),
          lt(messageMedia.readClaimedAt, new Date(now.getTime() - staleMs))
        )
      )
      .returning({ id: messageMedia.id });
    return rows.length;
  }

  /**
   * Writes the result of one page read and clears read_claimed_at. Fields left
   * undefined are unchanged. Text lands only on a discharge_document row (a
   * CASE on the row's current kind); any other row gets NULL.
   */
  async setPageRead(
    id: string,
    result: {
      extractionStatus: MessageMediaExtractionStatus;
      extractedText?: string | null;
      extractionError?: string | null;
      extractionModel?: string | null;
      readQuality?: DischargePhotoReadQuality | null;
      byteSize?: number | null;
      contentSha256?: string | null;
    }
  ): Promise<void> {
    await db
      .update(messageMedia)
      .set({
        extractionStatus: result.extractionStatus,
        extractedText:
          result.extractedText === undefined
            ? undefined
            : sql`CASE WHEN ${messageMedia.kind} = 'discharge_document' THEN ${result.extractedText}::text ELSE NULL END`,
        extractionError: result.extractionError,
        extractionModel: result.extractionModel,
        readQuality: result.readQuality,
        byteSize: result.byteSize,
        contentSha256: result.contentSha256,
        readClaimedAt: null,
      })
      .where(eq(messageMedia.id, id));
  }

  /**
   * Compare-and-set on `kind = from`. To discharge_document: extraction_status
   * pending, extraction_error cleared. To wound_or_site: routed_to_care_team_at = now().
   */
  async reclassify(id: string, from: MessageMediaKind, to: MessageMediaKind): Promise<boolean> {
    const rows = await db
      .update(messageMedia)
      .set({
        kind: to,
        ...(to === 'discharge_document' ? { extractionStatus: 'pending' as const, extractionError: null } : {}),
        ...(to === 'wound_or_site' ? { routedToCareTeamAt: new Date() } : {}),
      })
      .where(and(eq(messageMedia.id, id), eq(messageMedia.kind, from)))
      .returning({ id: messageMedia.id });
    return rows.length > 0;
  }

  /** Ordered by page number (unnumbered last), then arrival. */
  async listPagesForPacket(packetId: string): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.packetId, packetId))
      .orderBy(sql`${messageMedia.pageNumber} ASC NULLS LAST`, asc(messageMedia.createdAt));
  }

  /** The newest `unclassified` row for the patient created at or after `since`. */
  async latestUnclassifiedForPatient(patientId: string, since: Date): Promise<MessageMedia | null> {
    const [row] = await db
      .select()
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.patientId, patientId),
          eq(messageMedia.kind, 'unclassified'),
          gte(messageMedia.createdAt, since)
        )
      )
      .orderBy(desc(messageMedia.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** `wound_or_site` rows since `since`, newest first. */
  async listBodyPhotosForPatient(patientId: string, since: Date): Promise<MessageMedia[]> {
    return db
      .select()
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.patientId, patientId),
          eq(messageMedia.kind, 'wound_or_site'),
          gte(messageMedia.createdAt, since)
        )
      )
      .orderBy(desc(messageMedia.createdAt));
  }

  /** `wound_or_site` rows of patients in these orgs (null = unscoped, [] = none), newest first. */
  async listBodyPhotosForOrgs(opts: { orgIds: string[] | null; since: Date; limit: number }): Promise<MessageMedia[]> {
    if (opts.orgIds !== null && opts.orgIds.length === 0) return [];
    const conditions = [eq(messageMedia.kind, 'wound_or_site'), gte(messageMedia.createdAt, opts.since)];
    if (opts.orgIds !== null) {
      conditions.push(
        inArray(
          messageMedia.patientId,
          db.select({ id: patients.id }).from(patients).where(inArray(patients.organizationId, opts.orgIds))
        )
      );
    }
    return db
      .select()
      .from(messageMedia)
      .where(and(...conditions))
      .orderBy(desc(messageMedia.createdAt))
      .limit(opts.limit);
  }

  /**
   * The most recent successfully-read discharge photo text for a patient.
   * Used as conversation context, the same way an uploaded discharge document is.
   */
  async latestDischargeText(patientId: string): Promise<string | null> {
    const [row] = await db
      .select()
      .from(messageMedia)
      .where(
        and(
          eq(messageMedia.patientId, patientId),
          eq(messageMedia.kind, 'discharge_document'),
          eq(messageMedia.extractionStatus, 'succeeded'),
          sql`${messageMedia.extractedText} IS NOT NULL`
        )
      )
      .orderBy(desc(messageMedia.createdAt))
      .limit(1);
    return row?.extractedText ?? null;
  }
}

export const messageMediaRepository = new MessageMediaRepository();
