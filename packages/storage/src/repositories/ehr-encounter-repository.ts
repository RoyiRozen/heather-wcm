/**
 * EHR discharge episodes (0113, FEATURE_EHR_FHIR). One row per
 * (connection, encounter). `facts` is the mapped DischargeFacts and never holds
 * a member id.
 */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { db, ehrEncounters, type EhrEncounter, type EhrIngestStatus, type NewEhrEncounter } from '../db';

export class EhrEncounterRepository {
  async upsert(data: NewEhrEncounter): Promise<EhrEncounter> {
    const [row] = await db
      .insert(ehrEncounters)
      .values(data)
      .onConflictDoUpdate({
        target: [ehrEncounters.connectionId, ehrEncounters.externalEncounterId],
        set: {
          patientExternalId: data.patientExternalId,
          encounterClass: data.encounterClass,
          dischargedAt: data.dischargedAt,
          facilityLabel: data.facilityLabel,
          bundleSha256: data.bundleSha256,
          facts: data.facts,
          ...(data.patientId ? { patientId: data.patientId } : {}),
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async get(connectionId: string, externalEncounterId: string): Promise<EhrEncounter | undefined> {
    const [row] = await db
      .select()
      .from(ehrEncounters)
      .where(and(eq(ehrEncounters.connectionId, connectionId), eq(ehrEncounters.externalEncounterId, externalEncounterId)))
      .limit(1);
    return row;
  }

  async getById(id: string): Promise<EhrEncounter | undefined> {
    const [row] = await db.select().from(ehrEncounters).where(eq(ehrEncounters.id, id)).limit(1);
    return row;
  }

  async setIngestStatus(id: string, status: EhrIngestStatus, error?: string | null): Promise<void> {
    await db
      .update(ehrEncounters)
      .set({ ingestStatus: status, ingestError: error ? error.slice(0, 500) : null, updatedAt: new Date() })
      .where(eq(ehrEncounters.id, id));
  }

  async linkPatient(id: string, patientId: string): Promise<void> {
    await db
      .update(ehrEncounters)
      .set({ patientId, updatedAt: new Date() })
      .where(and(eq(ehrEncounters.id, id), isNull(ehrEncounters.patientId)));
  }

  async listAwaitingEnrollment(connectionId?: string): Promise<EhrEncounter[]> {
    return db
      .select()
      .from(ehrEncounters)
      .where(
        and(
          eq(ehrEncounters.ingestStatus, 'awaiting_enrollment'),
          connectionId ? eq(ehrEncounters.connectionId, connectionId) : undefined
        )
      )
      .orderBy(asc(ehrEncounters.createdAt));
  }

  async listForPatient(patientId: string): Promise<EhrEncounter[]> {
    return db.select().from(ehrEncounters).where(eq(ehrEncounters.patientId, patientId)).orderBy(asc(ehrEncounters.createdAt));
  }
}

export const ehrEncounterRepository = new EhrEncounterRepository();
