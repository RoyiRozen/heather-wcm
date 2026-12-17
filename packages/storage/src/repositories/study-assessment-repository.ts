/**
 * The study assessment (0120 `study_assessment_items`, WS-C, ED_STUDY_ASSESSMENT).
 *
 * One row per answer to one IRB comprehension item, keyed by
 * (patient, session, timepoint, domain, kind). The ONLY caller that writes is
 * apps/api/src/lib/study-assessment/record.ts (ONE_WRITER_RULES in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts). Reads are for the study
 * export (participant id, timepoint, domain, kind, answer, time): no names, no
 * phone numbers.
 */
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { db, studyAssessmentItems, type NewStudyAssessmentItem, type StudyAssessmentItem } from '../db';

export class StudyAssessmentRepository {
  /**
   * Insert one answer, or replace the answer to the same item in the same
   * session (a corrected answer, or a retried tool call): the last answer wins.
   */
  async upsertItem(input: NewStudyAssessmentItem): Promise<StudyAssessmentItem> {
    const [row] = await db
      .insert(studyAssessmentItems)
      .values(input)
      .onConflictDoUpdate({
        target: [
          studyAssessmentItems.patientId,
          studyAssessmentItems.sessionKey,
          studyAssessmentItems.timepoint,
          studyAssessmentItems.domain,
          studyAssessmentItems.kind,
        ],
        set: {
          likert: input.likert ?? null,
          likertNa: input.likertNa ?? false,
          words: input.words ?? null,
          transcriptId: input.transcriptId ?? null,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    return row;
  }

  /**
   * Rows for the study export, oldest first, optionally scoped to organizations
   * and a period. `organizationIds`: null or omitted = unscoped (platform
   * roles); an EMPTY list is a deny scope (a user in no org) and returns no
   * rows (R2 P1-9), never every org's.
   */
  async listForExport(opts: { organizationIds?: readonly string[] | null; since?: Date; until?: Date } = {}): Promise<StudyAssessmentItem[]> {
    if (opts.organizationIds && opts.organizationIds.length === 0) return [];
    const conditions = [];
    if (opts.organizationIds && opts.organizationIds.length > 0) {
      conditions.push(inArray(studyAssessmentItems.organizationId, [...opts.organizationIds]));
    }
    if (opts.since) conditions.push(gte(studyAssessmentItems.createdAt, opts.since));
    if (opts.until) conditions.push(lt(studyAssessmentItems.createdAt, opts.until));
    return db
      .select()
      .from(studyAssessmentItems)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(studyAssessmentItems.patientId), asc(studyAssessmentItems.createdAt));
  }

  /** One participant's answers for one session (the study block's own reads). */
  async listForSession(patientId: string, sessionKey: string): Promise<StudyAssessmentItem[]> {
    return db
      .select()
      .from(studyAssessmentItems)
      .where(and(eq(studyAssessmentItems.patientId, patientId), eq(studyAssessmentItems.sessionKey, sessionKey)))
      .orderBy(asc(studyAssessmentItems.createdAt));
  }
}

export const studyAssessmentRepository = new StudyAssessmentRepository();
