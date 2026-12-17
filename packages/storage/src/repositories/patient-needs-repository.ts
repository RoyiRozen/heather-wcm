/** Block 27: needs assessment persistence — one assessment per patient per day. */
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db';
import { patientNeeds, cadenceDecisions, type PatientNeed, type NewPatientNeed, type CadenceDecision, type NewCadenceDecision } from '../schema';

class PatientNeedsRepository {
  /** Replace the day's assessment for a patient (idempotent per patient/day/source). */
  async replaceForDay(patientId: string, dayKey: string, source: string, rows: Omit<NewPatientNeed, 'patientId' | 'dayKey' | 'source'>[]): Promise<PatientNeed[]> {
    return db.transaction(async (tx) => {
      await tx.delete(patientNeeds).where(and(eq(patientNeeds.patientId, patientId), eq(patientNeeds.dayKey, dayKey), eq(patientNeeds.source, source)));
      if (rows.length === 0) return [];
      return tx.insert(patientNeeds).values(rows.map((r) => ({ ...r, patientId, dayKey, source }))).returning();
    });
  }
  async listOpenForPatient(patientId: string): Promise<PatientNeed[]> {
    return db.select().from(patientNeeds).where(and(eq(patientNeeds.patientId, patientId), inArray(patientNeeds.status, ['open', 'monitoring']), isNull(patientNeeds.resolvedAt))).orderBy(desc(patientNeeds.assessedAt));
  }
  async listForPatient(patientId: string): Promise<PatientNeed[]> {
    return db.select().from(patientNeeds).where(eq(patientNeeds.patientId, patientId)).orderBy(desc(patientNeeds.assessedAt));
  }
  async resolve(id: string): Promise<void> {
    await db.update(patientNeeds).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(patientNeeds.id, id));
  }
}
export const patientNeedsRepository = new PatientNeedsRepository();

class CadenceDecisionRepository {
  async record(row: NewCadenceDecision): Promise<CadenceDecision> {
    const [created] = await db.insert(cadenceDecisions).values(row).returning();
    return created;
  }
  async listForPatient(patientId: string): Promise<CadenceDecision[]> {
    return db.select().from(cadenceDecisions).where(eq(cadenceDecisions.patientId, patientId)).orderBy(desc(cadenceDecisions.decidedAt));
  }
  async listUnreviewed(limit = 50): Promise<CadenceDecision[]> {
    return db.select().from(cadenceDecisions).where(isNull(cadenceDecisions.reviewVerdict)).orderBy(desc(cadenceDecisions.decidedAt)).limit(limit);
  }
  async review(id: string, verdict: string, note: string | null, userId: string | null): Promise<void> {
    await db.update(cadenceDecisions).set({ reviewVerdict: verdict, reviewNote: note, reviewedByUserId: userId, reviewedAt: new Date() }).where(eq(cadenceDecisions.id, id));
  }
}
export const cadenceDecisionRepository = new CadenceDecisionRepository();
