import { eq } from 'drizzle-orm';
import { createLogger } from '../../../common/src/logger';
import {
  db,
  patientCallRubrics,
  type NewPatientCallRubric,
  type PatientCallRubric,
} from '../db';

const logger = createLogger('call-rubric-repository');

export class CallRubricRepository {
  async findByPatientId(patientId: string): Promise<PatientCallRubric | undefined> {
    const result = await db
      .select()
      .from(patientCallRubrics)
      .where(eq(patientCallRubrics.patientId, patientId))
      .limit(1);
    return result[0];
  }

  /** One rubric per patient — insert or replace in place. */
  async upsertForPatient(data: NewPatientCallRubric): Promise<PatientCallRubric> {
    const [row] = await db
      .insert(patientCallRubrics)
      .values(data)
      .onConflictDoUpdate({
        target: patientCallRubrics.patientId,
        set: {
          recommendedWindows: data.recommendedWindows ?? [],
          timezone: data.timezone ?? 'America/New_York',
          channelPreference: data.channelPreference ?? null,
          approachNotes: data.approachNotes ?? null,
          confidence: data.confidence ?? null,
          rationale: data.rationale ?? null,
          keySignals: data.keySignals ?? [],
          statsSnapshot: data.statsSnapshot ?? null,
          callsAnalyzed: data.callsAnalyzed ?? 0,
          lastCallAt: data.lastCallAt ?? null,
          model: data.model ?? null,
          configVersion: data.configVersion ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    logger.info('Patient call rubric upserted', {
      patientId: data.patientId,
      callsAnalyzed: data.callsAnalyzed,
      confidence: data.confidence,
    });
    return row;
  }

  async deleteForPatient(patientId: string): Promise<void> {
    await db.delete(patientCallRubrics).where(eq(patientCallRubrics.patientId, patientId));
  }
}

export const callRubricRepository = new CallRubricRepository();
