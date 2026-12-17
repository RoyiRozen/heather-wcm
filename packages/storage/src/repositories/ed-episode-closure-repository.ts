/**
 * ED episode closure notes (0111, FEATURE_ED_EPISODE_TRACKING): the note a
 * human approves in one click before an ED episode is closed. One row per
 * (patient, episode) — drafting twice is a no-op.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import {
  edEpisodeClosures,
  patients,
  type EdEpisodeClosure,
  type EdEpisodeClosureStatus,
  type NewEdEpisodeClosure,
} from '../schema';

class EdEpisodeClosureRepository {
  /** Insert unless this episode already has a note; returns the row either way. */
  async draftOnce(row: NewEdEpisodeClosure): Promise<{ row: EdEpisodeClosure; created: boolean }> {
    const [created] = await db.insert(edEpisodeClosures).values(row).onConflictDoNothing().returning();
    if (created) return { row: created, created: true };
    const [existing] = await db
      .select()
      .from(edEpisodeClosures)
      .where(and(eq(edEpisodeClosures.patientId, row.patientId), eq(edEpisodeClosures.episodeKey, row.episodeKey)))
      .limit(1);
    return { row: existing, created: false };
  }

  async listByStatus(
    status: EdEpisodeClosureStatus,
    organizationIds: string[] | null,
    limit = 200
  ): Promise<Array<EdEpisodeClosure & { patientFirstName: string | null; patientLastName: string | null }>> {
    if (organizationIds && !organizationIds.length) return [];
    const where = organizationIds
      ? and(eq(edEpisodeClosures.status, status), inArray(edEpisodeClosures.organizationId, organizationIds))
      : eq(edEpisodeClosures.status, status);
    const rows = await db
      .select({ closure: edEpisodeClosures, firstName: patients.firstName, lastName: patients.lastName })
      .from(edEpisodeClosures)
      .innerJoin(patients, eq(edEpisodeClosures.patientId, patients.id))
      .where(where)
      .orderBy(desc(edEpisodeClosures.createdAt))
      .limit(limit);
    return rows.map((r) => ({ ...r.closure, patientFirstName: r.firstName, patientLastName: r.lastName }));
  }

  async findById(id: string): Promise<EdEpisodeClosure | null> {
    const [row] = await db.select().from(edEpisodeClosures).where(eq(edEpisodeClosures.id, id)).limit(1);
    return row ?? null;
  }

  /** Compare-and-set from pending_review only: a closed note is never re-reviewed silently. */
  async review(
    id: string,
    input: { status: 'approved' | 'returned'; reviewedByUserId: string; reviewerNote?: string | null }
  ): Promise<EdEpisodeClosure | null> {
    const [row] = await db
      .update(edEpisodeClosures)
      .set({
        status: input.status,
        reviewedByUserId: input.reviewedByUserId,
        reviewedAt: new Date(),
        reviewerNote: input.reviewerNote ?? null,
      })
      .where(and(eq(edEpisodeClosures.id, id), eq(edEpisodeClosures.status, 'pending_review')))
      .returning();
    return row ?? null;
  }
}

export const edEpisodeClosureRepository = new EdEpisodeClosureRepository();
