/**
 * SDOH code bank (0112, FEATURE_SDOH_CODE_CAPTURE).
 *
 * Runs: one reasoning pass per transcript; the unique transcript index makes
 * enqueueing idempotent and `claimRun` (queued → running compare-and-set) keeps
 * the Vercel cron and the in-process scheduler from running the same pass.
 *
 * Captures: `status` is written ONLY by packages/triage/src/sdoh-code-review.ts
 * through `setStatus` (compare-and-set) — never call it from anywhere else.
 */
import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  db,
  sdohCaptureRuns,
  sdohCodeCaptures,
  transcripts,
  type NewSdohCaptureRun,
  type NewSdohCodeCapture,
  type SdohCaptureRun,
  type SdohCodeCapture,
} from '../db';

export const SDOH_CAPTURE_STATUSES = ['suggested', 'accepted', 'dismissed', 'retracted'] as const;
export type SdohCaptureStatus = (typeof SDOH_CAPTURE_STATUSES)[number];

export type SdohEvidenceItem = {
  transcriptId: string;
  turnIndex: number;
  quote: string;
  channel: string;
  dateOfService: string;
  runId: string;
};

class SdohCodeRepository {
  // ── runs ──

  async enqueueRun(data: NewSdohCaptureRun): Promise<SdohCaptureRun | undefined> {
    const [row] = await db
      .insert(sdohCaptureRuns)
      .values(data)
      .onConflictDoNothing({ target: [sdohCaptureRuns.transcriptId] })
      .returning();
    return row;
  }

  async findDueRuns(now: Date, limit = 5): Promise<SdohCaptureRun[]> {
    return db
      .select()
      .from(sdohCaptureRuns)
      .where(and(eq(sdohCaptureRuns.status, 'queued'), lte(sdohCaptureRuns.eligibleAt, now)))
      .orderBy(sdohCaptureRuns.eligibleAt)
      .limit(limit);
  }

  async claimRun(id: string, at: Date): Promise<SdohCaptureRun | undefined> {
    const [row] = await db
      .update(sdohCaptureRuns)
      .set({ status: 'running', startedAt: at })
      .where(and(eq(sdohCaptureRuns.id, id), eq(sdohCaptureRuns.status, 'queued')))
      .returning();
    return row;
  }

  async finishRun(
    id: string,
    patch: Pick<Partial<NewSdohCaptureRun>, 'status' | 'model' | 'catalogVersion' | 'suggestedCount' | 'rejected' | 'error'>,
    at: Date
  ): Promise<void> {
    await db
      .update(sdohCaptureRuns)
      .set({ ...patch, completedAt: at })
      .where(eq(sdohCaptureRuns.id, id));
  }

  /**
   * SMS conversations have no "call end": pick transcripts that went quiet
   * (updated before `quietBefore`, after `notBefore`) and have no run yet.
   */
  async findQuietSmsTranscriptsWithoutRun(
    quietBefore: Date,
    notBefore: Date,
    limit = 25
  ): Promise<Array<{ id: string; patientId: string | null }>> {
    return db
      .select({ id: transcripts.id, patientId: transcripts.patientId })
      .from(transcripts)
      .leftJoin(sdohCaptureRuns, eq(sdohCaptureRuns.transcriptId, transcripts.id))
      .where(
        and(
          eq(transcripts.channel, 'sms'),
          lt(transcripts.updatedAt, quietBefore),
          gte(transcripts.updatedAt, notBefore),
          isNull(sdohCaptureRuns.id)
        )
      )
      .orderBy(transcripts.updatedAt)
      .limit(limit);
  }

  // ── captures ──

  async findById(id: string): Promise<SdohCodeCapture | undefined> {
    const [row] = await db.select().from(sdohCodeCaptures).where(eq(sdohCodeCaptures.id, id)).limit(1);
    return row;
  }

  /**
   * The row new evidence for (patient, code) should join: an open suggestion,
   * or an acceptance reviewed on/after `acceptedSince` (recent enough that a
   * repeat mention is corroboration, not a new finding).
   */
  async findMergeTarget(patientId: string, code: string, acceptedSince: Date): Promise<SdohCodeCapture | undefined> {
    const [row] = await db
      .select()
      .from(sdohCodeCaptures)
      .where(
        and(
          eq(sdohCodeCaptures.patientId, patientId),
          eq(sdohCodeCaptures.code, code),
          or(
            eq(sdohCodeCaptures.status, 'suggested'),
            and(eq(sdohCodeCaptures.status, 'accepted'), gte(sdohCodeCaptures.reviewedAt, acceptedSince))
          )
        )
      )
      .orderBy(desc(sdohCodeCaptures.createdAt))
      .limit(1);
    return row;
  }

  async create(data: NewSdohCodeCapture): Promise<SdohCodeCapture> {
    const [row] = await db.insert(sdohCodeCaptures).values(data).returning();
    return row;
  }

  /** Appends one evidence item (jsonb concat, so concurrent appends don't clobber). */
  async appendEvidence(id: string, item: SdohEvidenceItem, at: Date): Promise<SdohCodeCapture | undefined> {
    const [row] = await db
      .update(sdohCodeCaptures)
      .set({
        evidence: sql`${sdohCodeCaptures.evidence} || ${JSON.stringify([item])}::jsonb`,
        updatedAt: at,
      })
      .where(eq(sdohCodeCaptures.id, id))
      .returning();
    return row;
  }

  /** ONE caller: sdoh-code-review.ts `transitionSdohCaptureStatus`. */
  async setStatus(
    id: string,
    to: SdohCaptureStatus,
    opts: {
      expectedFrom: SdohCaptureStatus;
      patch?: Pick<Partial<NewSdohCodeCapture>, 'reviewedByUserId' | 'reviewedByName' | 'reviewedAt' | 'reviewNote'>;
      at: Date;
    }
  ): Promise<SdohCodeCapture | undefined> {
    const [row] = await db
      .update(sdohCodeCaptures)
      .set({ ...(opts.patch ?? {}), status: to, updatedAt: opts.at })
      .where(and(eq(sdohCodeCaptures.id, id), eq(sdohCodeCaptures.status, opts.expectedFrom)))
      .returning();
    return row;
  }

  async listForBoard(opts: { statuses?: SdohCaptureStatus[]; since?: Date; limit?: number } = {}): Promise<SdohCodeCapture[]> {
    const conds = [];
    if (opts.statuses?.length) conds.push(inArray(sdohCodeCaptures.status, opts.statuses));
    if (opts.since) conds.push(gte(sdohCodeCaptures.updatedAt, opts.since));
    return db
      .select()
      .from(sdohCodeCaptures)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(sdohCodeCaptures.updatedAt))
      .limit(opts.limit ?? 500);
  }

  async listForPatient(patientId: string, limit = 50): Promise<SdohCodeCapture[]> {
    return db
      .select()
      .from(sdohCodeCaptures)
      .where(eq(sdohCodeCaptures.patientId, patientId))
      .orderBy(desc(sdohCodeCaptures.updatedAt))
      .limit(limit);
  }
}

export const sdohCodeRepository = new SdohCodeRepository();
