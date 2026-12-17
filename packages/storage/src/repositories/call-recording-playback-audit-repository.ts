import { db, callRecordingPlaybackAudits, type NewCallRecordingPlaybackAudit } from '../db';

export class CallRecordingPlaybackAuditRepository {
  async record(data: NewCallRecordingPlaybackAudit): Promise<void> {
    await db.insert(callRecordingPlaybackAudits).values(data);
  }
}

export const callRecordingPlaybackAuditRepository =
  new CallRecordingPlaybackAuditRepository();
