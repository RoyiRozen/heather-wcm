/**
 * Call Recording Repository
 * Database operations for the call_recordings table (mp3 recordings of
 * Twilio voice conversations; bytes live in Vercel Blob, URL + metadata
 * here).
 */

import { eq, desc, or } from 'drizzle-orm';
import {
  db,
  callRecordings,
  streamingSessions,
  type CallRecording,
  type NewCallRecording,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('call-recording-repository');

export class CallRecordingRepository {
  async create(data: NewCallRecording): Promise<CallRecording> {
    logger.info('Creating call recording row', {
      callSid: data.callSid,
      sessionId: data.sessionId,
      patientId: data.patientId,
      status: data.status ?? 'pending',
    });

    const result = await db.insert(callRecordings).values(data).returning();
    return result[0];
  }

  async findById(id: string): Promise<CallRecording | undefined> {
    const result = await db
      .select()
      .from(callRecordings)
      .where(eq(callRecordings.id, id))
      .limit(1);

    return result[0];
  }

  async findByCallSid(callSid: string): Promise<CallRecording | undefined> {
    const result = await db
      .select()
      .from(callRecordings)
      .where(eq(callRecordings.callSid, callSid))
      .orderBy(desc(callRecordings.createdAt))
      .limit(1);

    return result[0];
  }

  async findBySessionId(sessionId: string): Promise<CallRecording | undefined> {
    const result = await db
      .select()
      .from(callRecordings)
      .where(eq(callRecordings.sessionId, sessionId))
      .orderBy(desc(callRecordings.createdAt))
      .limit(1);

    return result[0];
  }

  async findByPatientId(
    patientId: string,
    limit: number = 50
  ): Promise<CallRecording[]> {
    const rows = await db
      .select({ recording: callRecordings })
      .from(callRecordings)
      .leftJoin(streamingSessions, eq(callRecordings.sessionId, streamingSessions.id))
      .where(
        or(
          eq(callRecordings.patientId, patientId),
          eq(streamingSessions.patientId, patientId)
        )
      )
      .orderBy(desc(callRecordings.createdAt))
      .limit(limit);

    return rows.map((row) => row.recording);
  }

  async updateByCallSid(
    callSid: string,
    data: Partial<NewCallRecording>
  ): Promise<CallRecording | undefined> {
    const updates: Partial<NewCallRecording> = {
      ...data,
      updatedAt: new Date(),
    };

    logger.info('Updating call recording by callSid', {
      callSid,
      fields: Object.keys(data),
    });

    const result = await db
      .update(callRecordings)
      .set(updates)
      .where(eq(callRecordings.callSid, callSid))
      .returning();

    return result[0];
  }
}

export const callRecordingRepository = new CallRecordingRepository();
