/**
 * FHIR id ↔ MedComm patient links (0113, FEATURE_EHR_FHIR).
 *
 * A row with `patientId = null` is a chart the EHR told us about for someone
 * who is not enrolled. Nothing contacts them; enrollment links the row.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db, patientExternalIds, type PatientExternalId } from '../db';

export class PatientExternalIdRepository {
  /** Idempotent on (connection, resourceType, externalId). Never unlinks. */
  async upsert(params: {
    connectionId: string;
    resourceType: string;
    externalId: string;
    patientId?: string | null;
  }): Promise<PatientExternalId> {
    const [inserted] = await db
      .insert(patientExternalIds)
      .values({
        connectionId: params.connectionId,
        resourceType: params.resourceType,
        externalId: params.externalId,
        patientId: params.patientId ?? null,
        linkedAt: params.patientId ? new Date() : null,
      })
      .onConflictDoNothing({
        target: [patientExternalIds.connectionId, patientExternalIds.resourceType, patientExternalIds.externalId],
      })
      .returning();
    if (inserted) return inserted;
    const existing = await this.find(params.connectionId, params.resourceType, params.externalId);
    if (existing && !existing.patientId && params.patientId) {
      return (await this.link(existing.id, params.patientId)) ?? existing;
    }
    return existing!;
  }

  async find(connectionId: string, resourceType: string, externalId: string): Promise<PatientExternalId | undefined> {
    const [row] = await db
      .select()
      .from(patientExternalIds)
      .where(
        and(
          eq(patientExternalIds.connectionId, connectionId),
          eq(patientExternalIds.resourceType, resourceType),
          eq(patientExternalIds.externalId, externalId)
        )
      )
      .limit(1);
    return row;
  }

  /** Link only if still unlinked (never re-points an existing link). */
  async link(id: string, patientId: string): Promise<PatientExternalId | undefined> {
    const [row] = await db
      .update(patientExternalIds)
      .set({ patientId, linkedAt: new Date() })
      .where(and(eq(patientExternalIds.id, id), isNull(patientExternalIds.patientId)))
      .returning();
    return row;
  }

  /** Every Patient id known for a connection (linked or held), for per-patient polling. */
  async listPatientsForConnection(connectionId: string): Promise<PatientExternalId[]> {
    return db
      .select()
      .from(patientExternalIds)
      .where(and(eq(patientExternalIds.connectionId, connectionId), eq(patientExternalIds.resourceType, 'Patient')));
  }

  async listForPatient(patientId: string): Promise<PatientExternalId[]> {
    return db.select().from(patientExternalIds).where(eq(patientExternalIds.patientId, patientId));
  }
}

export const patientExternalIdRepository = new PatientExternalIdRepository();
