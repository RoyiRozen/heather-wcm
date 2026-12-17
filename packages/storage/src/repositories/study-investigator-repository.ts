/**
 * Study investigators (0116, FEATURE_WEEKLY_INVESTIGATOR_REPORT).
 *
 * The people at a site who get the weekly investigator report, managed in
 * Admin -> Investigators. E-mail is stored trimmed and lowercase; at most one
 * ACTIVE row per (organization, email). Removal is soft (is_active = false) so
 * past deliveries keep pointing at a row.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import {
  db,
  studyInvestigators,
  type InvestigatorPatientGroup,
  type NewStudyInvestigator,
  type StudyInvestigator,
} from '../db';

export function normalizeInvestigatorEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type StudyInvestigatorPatch = Partial<
  Pick<NewStudyInvestigator, 'name' | 'email' | 'role' | 'patientGroup' | 'receivesWeeklyReport' | 'updatedByUserId'>
>;

export class StudyInvestigatorRepository {
  /** Active investigators first, then removed ones (kept for the audit trail). */
  async listForOrg(organizationId: string, opts: { includeInactive?: boolean } = {}): Promise<StudyInvestigator[]> {
    const conditions = [eq(studyInvestigators.organizationId, organizationId)];
    if (!opts.includeInactive) conditions.push(eq(studyInvestigators.isActive, true));
    return db
      .select()
      .from(studyInvestigators)
      .where(and(...conditions))
      .orderBy(asc(studyInvestigators.name));
  }

  /**
   * Who should receive the `group` report for this org right now: active,
   * weekly report switched on, and assigned to exactly that patient group.
   */
  async listActiveRecipients(
    organizationId: string,
    group: InvestigatorPatientGroup
  ): Promise<StudyInvestigator[]> {
    return db
      .select()
      .from(studyInvestigators)
      .where(
        and(
          eq(studyInvestigators.organizationId, organizationId),
          eq(studyInvestigators.patientGroup, group),
          eq(studyInvestigators.isActive, true),
          eq(studyInvestigators.receivesWeeklyReport, true)
        )
      )
      .orderBy(asc(studyInvestigators.email));
  }

  /** Every active recipient in an org, any group (used to find which group reports exist). */
  async listActiveRecipientsForOrg(organizationId: string): Promise<StudyInvestigator[]> {
    return db
      .select()
      .from(studyInvestigators)
      .where(
        and(
          eq(studyInvestigators.organizationId, organizationId),
          eq(studyInvestigators.isActive, true),
          eq(studyInvestigators.receivesWeeklyReport, true)
        )
      )
      .orderBy(asc(studyInvestigators.email));
  }

  /** Org ids that have at least one active recipient (the weekly pass walks only these). */
  async listOrganizationIdsWithRecipients(): Promise<string[]> {
    const rows = await db
      .selectDistinct({ organizationId: studyInvestigators.organizationId })
      .from(studyInvestigators)
      .where(and(eq(studyInvestigators.isActive, true), eq(studyInvestigators.receivesWeeklyReport, true)));
    return rows.map((r) => r.organizationId);
  }

  async getById(id: string): Promise<StudyInvestigator | undefined> {
    const [row] = await db.select().from(studyInvestigators).where(eq(studyInvestigators.id, id)).limit(1);
    return row;
  }

  async findActiveByEmail(organizationId: string, email: string): Promise<StudyInvestigator | undefined> {
    const [row] = await db
      .select()
      .from(studyInvestigators)
      .where(
        and(
          eq(studyInvestigators.organizationId, organizationId),
          eq(studyInvestigators.email, normalizeInvestigatorEmail(email)),
          eq(studyInvestigators.isActive, true)
        )
      )
      .limit(1);
    return row;
  }

  async countActive(organizationId: string): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(studyInvestigators)
      .where(and(eq(studyInvestigators.organizationId, organizationId), eq(studyInvestigators.isActive, true)));
    return Number(row?.n ?? 0);
  }

  async create(data: NewStudyInvestigator): Promise<StudyInvestigator> {
    const [row] = await db
      .insert(studyInvestigators)
      .values({ ...data, email: normalizeInvestigatorEmail(data.email), name: data.name.trim() })
      .returning();
    return row;
  }

  async update(id: string, patch: StudyInvestigatorPatch): Promise<StudyInvestigator | undefined> {
    const next: StudyInvestigatorPatch = { ...patch };
    if (typeof next.email === 'string') next.email = normalizeInvestigatorEmail(next.email);
    if (typeof next.name === 'string') next.name = next.name.trim();
    const [row] = await db
      .update(studyInvestigators)
      .set({ ...next, updatedAt: new Date() })
      .where(eq(studyInvestigators.id, id))
      .returning();
    return row;
  }

  async deactivate(id: string, updatedByUserId?: string | null): Promise<StudyInvestigator | undefined> {
    const [row] = await db
      .update(studyInvestigators)
      .set({ isActive: false, updatedByUserId: updatedByUserId ?? null, updatedAt: new Date() })
      .where(eq(studyInvestigators.id, id))
      .returning();
    return row;
  }
}

export const studyInvestigatorRepository = new StudyInvestigatorRepository();
