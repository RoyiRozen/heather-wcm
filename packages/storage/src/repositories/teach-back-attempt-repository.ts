/**
 * ED comprehension loop (0107) — the teach-back ATTEMPT ledger.
 *
 * One row per attempt, append-only. `teach_back_results` keeps its meaning
 * ("where the patient finally landed on this call") and every existing reader
 * is untouched; this is the evidence underneath it, which is what makes the
 * before/after comparison possible at all.
 *
 * THREE INVARIANTS, each of which exists because the old shape broke it:
 *
 *  1. AN ATTEMPT IS NEVER OVERWRITTEN BY A DIFFERENT ANSWER.
 *     `recordAttempt` conflicts on (transcript_id, item_key, stage,
 *     attempt_number) and updates only when the patient's words are unchanged
 *     -- a duplicate tool call or a webhook retry is absorbed, but a genuinely
 *     new answer must arrive as a new attempt_number, not as a mutation of an
 *     older one.
 *
 *  2. A GRADE IS BOUND TO THE ATTEMPT IT READ.
 *     `setAttemptScore` takes the `patientWords` the scorer actually scored and
 *     writes with `WHERE patient_words IS NOT DISTINCT FROM :scored`. If the
 *     answer changed underneath a slow scorer, the write lands nowhere and the
 *     caller is told. On the old table this was impossible to express: the
 *     grade went on by id while the words could change beneath it.
 *
 *  3. A FAILED SCORE IS RECORDED AS A FAILURE.
 *     `setAttemptScoringError` keeps the answer and records why no grade
 *     exists. Nothing is ever silently promoted to mastery.
 */
import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import {
  db,
  patients,
  teachBackAttempts,
  type NewTeachBackAttempt,
  type TeachBackAttempt,
  type TeachBackAttemptStage,
} from '../db';

export class TeachBackAttemptRepository {
  /**
   * Append one attempt.
   *
   * Idempotent on (transcript_id, item_key, stage, attempt_number). The
   * conflict update is deliberately narrow: it fills in detail on a retry of
   * the SAME answer, and is a no-op when the stored answer differs, so a
   * re-delivered older message can never clobber a newer one. The returned row
   * is always the row that now exists, so callers can bind a grade to it.
   */
  async recordAttempt(input: NewTeachBackAttempt): Promise<TeachBackAttempt> {
    if (!input.transcriptId) {
      // No transcript: cannot participate in the partial unique index
      // (Postgres treats NULLs as distinct). Off the call path only.
      const [row] = await db.insert(teachBackAttempts).values(input).returning();
      return row;
    }

    const [row] = await db
      .insert(teachBackAttempts)
      .values(input)
      .onConflictDoUpdate({
        target: [
          teachBackAttempts.transcriptId,
          teachBackAttempts.itemKey,
          teachBackAttempts.stage,
          teachBackAttempts.attemptNumber,
        ],
        /**
         * REQUIRED, not decorative. `teach_back_attempts_unique_idx` is a
         * PARTIAL index (WHERE transcript_id IS NOT NULL), and Postgres will
         * not match a bare `ON CONFLICT (cols)` against a partial index -- it
         * raises "there is no unique or exclusion constraint matching the ON
         * CONFLICT specification" and the write throws. The predicate here
         * must stay identical to the index's. Caught in migration rehearsal
         * against a real Postgres, not by typecheck.
         */
        targetWhere: sql`${teachBackAttempts.transcriptId} IS NOT NULL`,
        set: {
          outcome: input.outcome,
          missingConcepts: input.missingConcepts ?? null,
          rubricVersion: input.rubricVersion ?? null,
          contentVersion: input.contentVersion ?? null,
          diagnosis: input.diagnosis ?? null,
          language: input.language ?? null,
          phase: input.phase ?? null,
          // Teach-back v2 (0111): a retried write of the same answer keeps its score.
          topic: input.topic ?? null,
          score: input.score ?? null,
          evidenceTurnRefs: input.evidenceTurnRefs ?? [],
        },
        // Absorb a retry of the same answer; refuse to rewrite a different one.
        setWhere: sql`${teachBackAttempts.patientWords} IS NOT DISTINCT FROM ${input.patientWords ?? null}`,
      })
      .returning();

    if (row) return row;

    // The conflict fired but `setWhere` refused: the stored attempt holds a
    // DIFFERENT answer. Return the existing row rather than inventing one --
    // the caller decides whether to write a new attempt_number.
    const [existing] = await db
      .select()
      .from(teachBackAttempts)
      .where(
        and(
          eq(teachBackAttempts.transcriptId, input.transcriptId),
          eq(teachBackAttempts.itemKey, input.itemKey),
          eq(teachBackAttempts.stage, input.stage as TeachBackAttemptStage),
          eq(teachBackAttempts.attemptNumber, input.attemptNumber)
        )
      )
      .limit(1);
    return existing;
  }

  /** One attempt by id (the clinician-score route scope-checks its patient). */
  async findById(attemptId: string): Promise<TeachBackAttempt | null> {
    const [row] = await db.select().from(teachBackAttempts).where(eq(teachBackAttempts.id, attemptId)).limit(1);
    return row ?? null;
  }

  /** Teach-back v2: every topic-scored attempt in an episode, oldest first. */
  async listTopicAttemptsForEpisode(patientId: string, episodeKey: string): Promise<TeachBackAttempt[]> {
    return db
      .select()
      .from(teachBackAttempts)
      .where(
        and(
          eq(teachBackAttempts.patientId, patientId),
          eq(teachBackAttempts.episodeKey, episodeKey),
          sql`${teachBackAttempts.topic} IS NOT NULL`
        )
      )
      .orderBy(teachBackAttempts.createdAt);
  }

  /**
   * A clinician's score, kept NEXT TO the model's (never overwriting it): the
   * difference between the two is the scorer's eval data.
   */
  async setClinicianScore(
    attemptId: string,
    input: { score: number; scoredBy: string; note?: string | null }
  ): Promise<TeachBackAttempt | null> {
    const [row] = await db
      .update(teachBackAttempts)
      .set({
        clinicianScore: input.score,
        clinicianScoredBy: input.scoredBy,
        clinicianScoredAt: new Date(),
        clinicianNote: input.note ?? null,
      })
      .where(eq(teachBackAttempts.id, attemptId))
      .returning();
    return row ?? null;
  }

  /** The next free attempt number for this (transcript, item, stage). */
  async nextAttemptNumber(
    transcriptId: string,
    itemKey: string,
    stage: TeachBackAttemptStage
  ): Promise<number> {
    const [row] = await db
      .select({ max: sql<number>`coalesce(max(${teachBackAttempts.attemptNumber}), 0)` })
      .from(teachBackAttempts)
      .where(
        and(
          eq(teachBackAttempts.transcriptId, transcriptId),
          eq(teachBackAttempts.itemKey, itemKey),
          eq(teachBackAttempts.stage, stage)
        )
      );
    return Number(row?.max ?? 0) + 1;
  }

  /**
   * Attach an independent grade to the exact attempt it scored.
   *
   * `scoredPatientWords` is what the scorer READ. The compare-and-set means a
   * grade computed against a superseded answer is dropped instead of being
   * silently mis-attached. Returns false when nothing was written.
   */
  async setAttemptScore(
    attemptId: string,
    scoredPatientWords: string | null,
    score: {
      scoredOutcome: 'correct' | 'partial' | 'incorrect' | 'unscorable';
      scoredConfidence: number;
      scoredMissingConcepts: string[];
      scorerModel: string;
      scorerVersion: string;
      required: boolean;
    }
  ): Promise<boolean> {
    const updated = await db
      .update(teachBackAttempts)
      .set({
        scoredOutcome: score.scoredOutcome,
        scoredConfidence: String(score.scoredConfidence),
        scoredMissingConcepts: score.scoredMissingConcepts,
        scorerModel: score.scorerModel,
        scorerVersion: score.scorerVersion,
        required: score.required,
        scoredAt: new Date(),
        scoringError: null,
      })
      .where(
        and(
          eq(teachBackAttempts.id, attemptId),
          sql`${teachBackAttempts.patientWords} IS NOT DISTINCT FROM ${scoredPatientWords}`
        )
      )
      .returning({ id: teachBackAttempts.id });
    return updated.length > 0;
  }

  /** Record that scoring was attempted and failed. The answer is preserved. */
  async setAttemptScoringError(attemptId: string, message: string): Promise<void> {
    await db
      .update(teachBackAttempts)
      .set({ scoringError: message.slice(0, 500), scoredAt: null })
      .where(eq(teachBackAttempts.id, attemptId));
  }

  /**
   * Patient-spoken attempts on one call with no grade and no recorded failure.
   * Mirrors `listUnscoredForTranscript` on the projection table.
   */
  async listUnscoredForTranscript(transcriptId: string): Promise<TeachBackAttempt[]> {
    return db
      .select()
      .from(teachBackAttempts)
      .where(
        and(
          eq(teachBackAttempts.transcriptId, transcriptId),
          sql`${teachBackAttempts.patientWords} IS NOT NULL`,
          sql`btrim(${teachBackAttempts.patientWords}) <> ''`,
          sql`${teachBackAttempts.scoredAt} IS NULL`,
          sql`${teachBackAttempts.scoringError} IS NULL`
        )
      )
      .orderBy(asc(teachBackAttempts.createdAt));
  }

  /** Every attempt in one episode, oldest first — the before/after evidence. */
  async listForEpisode(patientId: string, episodeKey: string): Promise<TeachBackAttempt[]> {
    return db
      .select()
      .from(teachBackAttempts)
      .where(
        and(
          eq(teachBackAttempts.patientId, patientId),
          eq(teachBackAttempts.episodeKey, episodeKey)
        )
      )
      .orderBy(asc(teachBackAttempts.createdAt), asc(teachBackAttempts.attemptNumber));
  }

  /** Every attempt for a patient, newest first — the profile view. */
  async listForPatient(patientId: string): Promise<TeachBackAttempt[]> {
    return db
      .select()
      .from(teachBackAttempts)
      .where(eq(teachBackAttempts.patientId, patientId))
      .orderBy(desc(teachBackAttempts.createdAt));
  }

  async listForTranscript(transcriptId: string): Promise<TeachBackAttempt[]> {
    return db
      .select()
      .from(teachBackAttempts)
      .where(eq(teachBackAttempts.transcriptId, transcriptId))
      .orderBy(asc(teachBackAttempts.createdAt), asc(teachBackAttempts.attemptNumber));
  }

  /** Attempts created in [start, end), optionally org-scoped — the export. */
  async findCreatedInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<TeachBackAttempt[]> {
    const conditions = [
      gte(teachBackAttempts.createdAt, params.start),
      lt(teachBackAttempts.createdAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            teachBackAttempts.patientId,
            db
              .select({ id: patients.id })
              .from(patients)
              .where(inArray(patients.organizationId, params.organizationIds))
          )
        );
      }
    }
    return db
      .select()
      .from(teachBackAttempts)
      .where(and(...conditions))
      .orderBy(asc(teachBackAttempts.createdAt));
  }
}

export const teachBackAttemptRepository = new TeachBackAttemptRepository();
