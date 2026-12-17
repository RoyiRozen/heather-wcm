import { desc, eq, and, gte, lt, inArray } from 'drizzle-orm';

import { db, patientCallSummaries, type PatientCallSummary } from '../db';
import type { StructuredCallSummary } from '../types/call-summary';

/**
 * Continuity notes, one row per CALL.
 *
 * Was one row per patient (upserted) until 0065, which meant every call destroyed
 * the previous note: the test lab could only ever show a single summary whichever
 * checkpoint you selected, and redoing a checkpoint took the earlier day's note
 * with it. Now each call keeps its own row — the live voice path reads the most
 * recent one, the test lab reads the one belonging to a given call.
 *
 * Context only — never chart truth.
 */
export const patientCallSummaryRepository = {
  /** The note the NEXT call should carry: most recent for this patient. */
  async findLatestByPatientId(patientId: string): Promise<PatientCallSummary | undefined> {
    const [row] = await db
      .select()
      .from(patientCallSummaries)
      .where(eq(patientCallSummaries.patientId, patientId))
      .orderBy(desc(patientCallSummaries.generatedAt))
      .limit(1);
    return row;
  },

  /**
   * Back-compat alias. Callers that predate per-call storage mean "the note for
   * this patient", which is now the latest one.
   */
  async findByPatientId(patientId: string): Promise<PatientCallSummary | undefined> {
    return this.findLatestByPatientId(patientId);
  },

  /** The note generated FROM a specific call — what a test-lab checkpoint shows. */
  async findBySourceTranscriptId(
    transcriptId: string
  ): Promise<PatientCallSummary | undefined> {
    const [row] = await db
      .select()
      .from(patientCallSummaries)
      .where(eq(patientCallSummaries.sourceTranscriptId, transcriptId))
      .limit(1);
    return row;
  },

  /** Notes for a patient generated in [start, end), oldest first (activity timeline). */
  async listByPatientIdInPeriod(patientId: string, start: Date, end: Date): Promise<PatientCallSummary[]> {
    return db
      .select()
      .from(patientCallSummaries)
      .where(
        and(
          eq(patientCallSummaries.patientId, patientId),
          gte(patientCallSummaries.generatedAt, start),
          lt(patientCallSummaries.generatedAt, end)
        )
      )
      .orderBy(patientCallSummaries.generatedAt);
  },

  /** Notes for these patients generated in [start, end), oldest first (weekly investigator report). */
  async listByPatientIdsInPeriod(patientIds: string[], start: Date, end: Date): Promise<PatientCallSummary[]> {
    if (patientIds.length === 0) return [];
    return db
      .select()
      .from(patientCallSummaries)
      .where(
        and(
          inArray(patientCallSummaries.patientId, patientIds),
          gte(patientCallSummaries.generatedAt, start),
          lt(patientCallSummaries.generatedAt, end)
        )
      )
      .orderBy(patientCallSummaries.generatedAt);
  },

  /** Every note for a patient, newest first. */
  async listByPatientId(patientId: string, limit = 50): Promise<PatientCallSummary[]> {
    return db
      .select()
      .from(patientCallSummaries)
      .where(eq(patientCallSummaries.patientId, patientId))
      .orderBy(desc(patientCallSummaries.generatedAt))
      .limit(limit);
  },

  /**
   * Drop the note for one call. Used when a test-lab checkpoint is redone: that
   * call's note was generated from the run being discarded, while earlier
   * checkpoints keep theirs — which the old per-patient row could not express.
   */
  async deleteBySourceTranscriptId(transcriptId: string): Promise<boolean> {
    const deleted = await db
      .delete(patientCallSummaries)
      .where(eq(patientCallSummaries.sourceTranscriptId, transcriptId))
      .returning({ id: patientCallSummaries.id });
    return deleted.length > 0;
  },

  /** Drop every note for a patient (full history clear). */
  async deleteByPatientId(patientId: string): Promise<boolean> {
    const deleted = await db
      .delete(patientCallSummaries)
      .where(eq(patientCallSummaries.patientId, patientId))
      .returning({ id: patientCallSummaries.id });
    return deleted.length > 0;
  },

  /**
   * Upserted on source_transcript_id so re-running summary generation for the
   * same call replaces that call's note rather than adding a duplicate.
   */
  async upsert(input: {
    patientId: string;
    summary: string;
    structured?: StructuredCallSummary | null;
    sourceTranscriptId?: string | null;
    /**
     * YYYY-MM-DD the call belongs to, from the patient's effective clock. Passed
     * in rather than derived from now() because a test-lab run writes a whole
     * protocol's worth of days within one wall-clock hour.
     */
    effectiveDay?: string | null;
    model?: string | null;
  }): Promise<PatientCallSummary> {
    const now = new Date();

    // Without a transcript id there is nothing to key the upsert on, so this is a
    // plain insert. Rare — the generator always has the transcript it summarized.
    if (!input.sourceTranscriptId) {
      const [row] = await db
        .insert(patientCallSummaries)
        .values({
          patientId: input.patientId,
          summary: input.summary,
          structured: input.structured ?? null,
          sourceTranscriptId: null,
          effectiveDay: input.effectiveDay ?? null,
          model: input.model ?? null,
          generatedAt: now,
          updatedAt: now,
        })
        .returning();
      return row;
    }

    const [row] = await db
      .insert(patientCallSummaries)
      .values({
        patientId: input.patientId,
        summary: input.summary,
        structured: input.structured ?? null,
        sourceTranscriptId: input.sourceTranscriptId,
        effectiveDay: input.effectiveDay ?? null,
        model: input.model ?? null,
        generatedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: patientCallSummaries.sourceTranscriptId,
        set: {
          summary: input.summary,
          structured: input.structured ?? null,
          effectiveDay: input.effectiveDay ?? null,
          model: input.model ?? null,
          generatedAt: now,
          updatedAt: now,
        },
      })
      .returning();
    return row;
  },
};
