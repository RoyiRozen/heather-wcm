/**
 * "Start teach-back" on the enrollment banner: start the in-ED session, and
 * nothing else.
 *
 * It used to attach a second protocol first (`ed_followup_7day` for the
 * teach-back-only arm, `ed_teachback_7day` for anyone else), so a patient the
 * RA enrolled on "Teach-Back only (no follow-up)" started getting texts and
 * calls for a week (ED session fix P0-2, 2026-09-28). The arm the RA picked at
 * enrollment IS the protocol; this only starts, or reports on, its Day-0
 * session. "Teach-back now, follow-up later" would be its own explicit button.
 */
import { startEdTeachBackSession } from '../../api';

export type StartTeachBackOutcome =
  | { status: 'started' }
  | { status: 'failed'; error: string; alreadyRan: boolean };

export async function startInEdTeachBack(patientId: string): Promise<StartTeachBackOutcome> {
  try {
    const result = await startEdTeachBackSession(patientId);
    if (result?.success) return { status: 'started' };
    return {
      status: 'failed',
      error: result?.message || 'Could not start the session.',
      alreadyRan: false,
    };
  } catch (err) {
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : 'Could not start the session.',
      alreadyRan: (err as { code?: string } | null)?.code === 'TEACHBACK_ALREADY_RAN',
    };
  }
}
