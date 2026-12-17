/**
 * ED pilot — teach-back results repository (migration 0076).
 *
 * One row per teach-back item per call. Written by the `log_teach_back_result`
 * tool during a live ED call, read by the Comprehension card on the patient
 * profile, by the next call's prompt (so an item already answered `correct` is
 * not re-elicited), and by the de-identified study export.
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import {
  db,
  patients,
  teachBackResults,
  type NewTeachBackResult,
  type TeachBackResult,
} from '../db';

/** itemKey → last outcome. Mirrors TeachBackHistory in ed-diagnosis-modules. */
export type TeachBackHistoryMap = Record<string, 'correct' | 'partial' | 'incorrect' | undefined>;

export interface ComprehensionRollup {
  requiredItems: number;
  correctAtLatest: number;
  correctAfterReteach: number;
  scoredAgreementPct: number | null;
  /**
   * Rows whose `required` flag is still unknown (NULL). `required` is written
   * ONLY by the second reader, so a row it skipped or failed on stays NULL
   * forever and is excluded from `requiredItems` -- which silently shrinks the
   * denominator and inflates the ratio. Surfaced here so a caller can render
   * "n not yet classified" instead of quietly dropping them.
   */
  requiredUnknown: number;
  byItem: Array<{
    itemKey: string;
    latestOutcome: 'correct' | 'partial' | 'incorrect';
    scoredOutcome: 'correct' | 'partial' | 'incorrect' | null;
    attempts: number;
    reTaught: boolean;
    patientWords: string | null;
  }>;
}

/** Pure newest-row-per-item aggregation used by the repository and unit tests. */
export function computeComprehensionRollup(rows: TeachBackResult[]): ComprehensionRollup {
  const latestByItem = new Map<string, TeachBackResult>();
  for (const row of rows) {
    if (!latestByItem.has(row.itemKey)) latestByItem.set(row.itemKey, row);
  }

  const latestRows = [...latestByItem.values()];
  const required = latestRows.filter((row) => row.required === true);
  const scoredRequired = required.filter((row) => row.scoredOutcome !== null);
  const agreements = scoredRequired.filter((row) => row.scoredOutcome === row.outcome).length;

  return {
    requiredItems: required.length,
    requiredUnknown: latestRows.filter((row) => row.required === null || row.required === undefined)
      .length,
    correctAtLatest: required.filter((row) => row.outcome === 'correct').length,
    correctAfterReteach: required.filter(
      (row) => row.outcome === 'correct' && row.reTaught === true
    ).length,
    scoredAgreementPct:
      scoredRequired.length === 0 ? null : Math.round((agreements / scoredRequired.length) * 100),
    byItem: latestRows.map((row) => ({
      itemKey: row.itemKey,
      latestOutcome: row.outcome as 'correct' | 'partial' | 'incorrect',
      scoredOutcome: row.scoredOutcome as 'correct' | 'partial' | 'incorrect' | null,
      attempts: row.attempts,
      reTaught: row.reTaught,
      patientWords: row.patientWords,
    })),
  };
}

export class TeachBackRepository {
  /**
   * Record one teach-back outcome, upserting on (transcript_id, item_key).
   *
   * The model can legitimately log the same item twice in one call — typically
   * once before a re-teach and again after the re-ask — and the LAST write is
   * the one that reflects where the patient actually landed. Upserting keeps
   * the comprehension ratio honest instead of counting the item twice.
   *
   * Rows with a NULL transcript_id cannot participate in the unique index
   * (Postgres treats NULLs as distinct), so those insert plainly. That only
   * happens off the call path, where duplicates are not a concern.
   */
  async recordResult(input: NewTeachBackResult): Promise<TeachBackResult> {
    if (!input.transcriptId) {
      const [row] = await db.insert(teachBackResults).values(input).returning();
      return row;
    }

    const [row] = await db
      .insert(teachBackResults)
      .values(input)
      .onConflictDoUpdate({
        target: [teachBackResults.transcriptId, teachBackResults.itemKey],
        set: {
          outcome: input.outcome,
          attempts: input.attempts,
          reTaught: input.reTaught,
          patientWords: input.patientWords ?? null,
          missingConcepts: input.missingConcepts ?? null,
          diagnosis: input.diagnosis ?? null,
          phase: input.phase ?? null,
          // 0107 — provenance follows the answer it belongs to.
          episodeKey: input.episodeKey ?? null,
          rubricVersion: input.rubricVersion ?? null,
          contentVersion: input.contentVersion ?? null,
          latestAttemptId: input.latestAttemptId ?? null,
          // baselineAttemptId is deliberately NOT reset: the baseline is the
          // FIRST attempt of the pair and must survive the post-teaching write
          // that lands on this same row.
          ...(input.baselineAttemptId ? { baselineAttemptId: input.baselineAttemptId } : {}),

          // A GRADE MUST NEVER OUTLIVE THE ANSWER IT SCORED.
          //
          // Previously this `set` omitted every `scored*` column, so re-logging
          // an item after it had been scored left the OLD grade attached to the
          // NEW answer -- and because `scoredAt` stayed non-null,
          // `listUnscoredForTranscript` (WHERE scored_at IS NULL) never
          // re-queued it. `runTeachBackPostCall` then compared a fresh outcome
          // against a stale grade and could page a case manager over a
          // disagreement that did not exist.
          //
          // Clearing them when the answer changes makes the row honestly
          // "unscored again", which re-queues it for the second reader.
          // `sql` compares the stored row (teach_back_results) with the
          // proposed row (excluded) so an identical re-log keeps its grade.
          scoredOutcome: sql`CASE WHEN ${teachBackResults.patientWords} IS DISTINCT FROM excluded.patient_words THEN NULL ELSE ${teachBackResults.scoredOutcome} END`,
          scoredConfidence: sql`CASE WHEN ${teachBackResults.patientWords} IS DISTINCT FROM excluded.patient_words THEN NULL ELSE ${teachBackResults.scoredConfidence} END`,
          scoredMissingConcepts: sql`CASE WHEN ${teachBackResults.patientWords} IS DISTINCT FROM excluded.patient_words THEN NULL ELSE ${teachBackResults.scoredMissingConcepts} END`,
          scorerModel: sql`CASE WHEN ${teachBackResults.patientWords} IS DISTINCT FROM excluded.patient_words THEN NULL ELSE ${teachBackResults.scorerModel} END`,
          scoredAt: sql`CASE WHEN ${teachBackResults.patientWords} IS DISTINCT FROM excluded.patient_words THEN NULL ELSE ${teachBackResults.scoredAt} END`,
        },
      })
      .returning();
    return row;
  }

  /**
   * Latest outcome per item for this patient, across every call in the
   * protocol. Feeds the diagnosis-module prompt block, which drops any item
   * already answered `correct` so a later call re-teaches only what was missed.
   */
  async getHistoryForPatient(patientId: string): Promise<TeachBackHistoryMap> {
    const rows = await db
      .select()
      .from(teachBackResults)
      .where(eq(teachBackResults.patientId, patientId))
      .orderBy(desc(teachBackResults.createdAt));

    const history: TeachBackHistoryMap = {};
    // Rows arrive newest-first, so the first sighting of an item key is its
    // latest outcome; later (older) rows for the same key are ignored.
    for (const row of rows) {
      if (history[row.itemKey] === undefined) {
        history[row.itemKey] = row.outcome as 'correct' | 'partial' | 'incorrect';
      }
    }
    return history;
  }

  /** Every result logged on one call — the per-call comprehension score. */
  async listForTranscript(transcriptId: string): Promise<TeachBackResult[]> {
    return db
      .select()
      .from(teachBackResults)
      .where(eq(teachBackResults.transcriptId, transcriptId))
      .orderBy(teachBackResults.createdAt);
  }

  /** Every result for a patient, newest first — the profile's Comprehension card. */
  async listForPatient(patientId: string): Promise<TeachBackResult[]> {
    return db
      .select()
      .from(teachBackResults)
      .where(eq(teachBackResults.patientId, patientId))
      .orderBy(desc(teachBackResults.createdAt));
  }

  /** Teach-back results created in [start, end), optionally org-scoped. */
  async findCreatedInPeriod(params: {
    start: Date;
    end: Date;
    organizationIds?: string[];
  }): Promise<TeachBackResult[]> {
    const conditions = [
      gte(teachBackResults.createdAt, params.start),
      lt(teachBackResults.createdAt, params.end),
    ];
    if (params.organizationIds) {
      if (params.organizationIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          inArray(
            teachBackResults.patientId,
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
      .from(teachBackResults)
      .where(and(...conditions))
      .orderBy(teachBackResults.createdAt);
  }

  /** Patient-spoken rows on one call that have not yet received a second-reader score. */
  async listUnscoredForTranscript(transcriptId: string): Promise<TeachBackResult[]> {
    return db
      .select()
      .from(teachBackResults)
      .where(
        and(
          eq(teachBackResults.transcriptId, transcriptId),
          isNotNull(teachBackResults.patientWords),
          sql`btrim(${teachBackResults.patientWords}) <> ''`,
          isNull(teachBackResults.scoredAt)
        )
      )
      .orderBy(teachBackResults.createdAt);
  }

  /** Persist only the independent second-reader fields; Heather's outcome is immutable here. */
  async setScore(
    id: string,
    score: {
      scoredOutcome: 'correct' | 'partial' | 'incorrect';
      scoredConfidence: number;
      scoredMissingConcepts: string[];
      scorerModel: string;
      required: boolean;
    }
  ): Promise<void> {
    await db
      .update(teachBackResults)
      .set({
        scoredOutcome: score.scoredOutcome,
        scoredConfidence: String(score.scoredConfidence),
        scoredMissingConcepts: score.scoredMissingConcepts,
        scorerModel: score.scorerModel,
        required: score.required,
        scoredAt: new Date(),
      })
      .where(eq(teachBackResults.id, id));
  }

  async comprehensionRollupForPatient(patientId: string): Promise<ComprehensionRollup> {
    return computeComprehensionRollup(await this.listForPatient(patientId));
  }
}

export const teachBackRepository = new TeachBackRepository();
