import { and, desc, eq } from 'drizzle-orm';
import { db, patientNavigationOutcomes, patients } from '../db';
import type { NavigationOutcomeInput, NavigationOutcomeKind, NavigationOutcomeRecord } from '../../../common/src/navigation-outcomes';

type Row = typeof patientNavigationOutcomes.$inferSelect;
function serialize(row: Row): NavigationOutcomeRecord {
  return {
    ...row,
    kind: row.kind as NavigationOutcomeKind,
    status: row.status as NavigationOutcomeRecord['status'],
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    followUpAt: row.followUpAt?.toISOString() ?? null,
    recordedAt: row.recordedAt.toISOString(),
  };
}

export const patientNavigationRepository = {
  async list(patientId: string): Promise<NavigationOutcomeRecord[]> {
    // PostgreSQL DISTINCT ON returns one latest revision per outcome, not every historical row.
    const rows = await db.selectDistinctOn([patientNavigationOutcomes.kind]).from(patientNavigationOutcomes)
      .where(eq(patientNavigationOutcomes.patientId, patientId))
      .orderBy(patientNavigationOutcomes.kind, desc(patientNavigationOutcomes.revision));
    return rows.map(serialize);
  },
  async history(patientId: string, kind: NavigationOutcomeKind): Promise<NavigationOutcomeRecord[]> {
    const rows = await db.select().from(patientNavigationOutcomes)
      .where(and(eq(patientNavigationOutcomes.patientId, patientId), eq(patientNavigationOutcomes.kind, kind)))
      .orderBy(desc(patientNavigationOutcomes.revision)).limit(50);
    return rows.map(serialize);
  },
  async record(patientId: string, kind: NavigationOutcomeKind, input: NavigationOutcomeInput, actor: { id: string; name: string }): Promise<NavigationOutcomeRecord | null> {
    return db.transaction(async (tx) => {
      // Serialize per patient, including the first insert, and reject stale editors.
      await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, patientId)).for('update');
      const [latest] = await tx.select({ revision: patientNavigationOutcomes.revision }).from(patientNavigationOutcomes)
        .where(and(eq(patientNavigationOutcomes.patientId, patientId), eq(patientNavigationOutcomes.kind, kind)))
        .orderBy(desc(patientNavigationOutcomes.revision)).limit(1);
      if ((latest?.revision ?? 0) !== input.expectedRevision) return null;
      const { expectedRevision, confirmedAt, followUpAt, ...data } = input;
      const [row] = await tx.insert(patientNavigationOutcomes).values({
        ...data, patientId, kind, revision: expectedRevision + 1,
        confirmedAt: confirmedAt ? new Date(confirmedAt) : null,
        followUpAt: followUpAt ? new Date(followUpAt) : null,
        recordedBy: actor.id, recordedByName: actor.name,
      }).returning();
      return serialize(row);
    });
  },
};
