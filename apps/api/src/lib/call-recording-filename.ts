/**
 * Filename a downloaded call recording lands under.
 *
 * Deliberately PHI-free — date + Twilio call SID only, never the patient's
 * name or phone — so a clinician's Downloads folder never reveals who was
 * called. Mirrored by `callRecordingFilename` in
 * apps/dashboard/frontend/src/lib/call-recording-filename.ts; keep them in sync.
 */
export function callRecordingDownloadFilename(recording: {
  callSid: string;
  createdAt: Date | string;
}): string {
  const created = recording.createdAt instanceof Date ? recording.createdAt : new Date(recording.createdAt);
  const day = Number.isNaN(created.getTime()) ? 'undated' : created.toISOString().slice(0, 10);
  const sid = recording.callSid.replace(/[^A-Za-z0-9]/g, '') || 'unknown';
  return `heather-call-${day}-${sid}.mp3`;
}
