/**
 * Filename a downloaded call recording is saved under.
 *
 * PHI-free on purpose — date + Twilio call SID, never the patient's name or
 * phone — so a Downloads folder does not reveal who was called. Mirrors
 * `callRecordingDownloadFilename` in apps/api/src/lib/call-recording-filename.ts;
 * keep them in sync.
 */
export function callRecordingFilename(recording: { callSid: string; createdAt: string | Date }): string {
  const created = recording.createdAt instanceof Date ? recording.createdAt : new Date(recording.createdAt);
  const day = Number.isNaN(created.getTime()) ? 'undated' : created.toISOString().slice(0, 10);
  const sid = recording.callSid.replace(/[^A-Za-z0-9]/g, '') || 'unknown';
  return `heather-call-${day}-${sid}.mp3`;
}
