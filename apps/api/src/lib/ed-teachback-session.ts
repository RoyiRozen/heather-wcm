/**
 * Find a patient's ED in-ED teach-back session (the `ed_teachback_session`
 * touchpoint) — the ONE lookup behind both "Start teach-back" buttons:
 * `POST /api/protocols/patients/:patientId/start-teach-back` (enrollment
 * banner) and `POST /api/dev/time-travel/patients/:patientId/restart-teach-back`
 * (the tester bar). Extracted verbatim from startTeachBackHandler (ED session
 * fix P0-7) so the two can never disagree about which row is "the session".
 */

import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';

export const ED_TEACHBACK_SESSION_PURPOSE = 'ed_teachback_session';

/** Statuses the executor will still run. */
const RUNNABLE = new Set(['pending', 'overdue', 'skipped']);

export interface EdTeachBackSessionLookup {
  /** Every protocol on the patient that was not cancelled. */
  protocols: Awaited<ReturnType<typeof patientProtocolRepository.findByPatientId>>;
  /** A session that has not run yet, in an active protocol. */
  target: { id: string; scheduledAt: Date | string } | null;
  /** The most recent session that already ran — the source for a rerun. */
  lastRun: { id: string; scheduledAt: Date | string } | null;
}

export async function findEdTeachBackSession(patientId: string): Promise<EdTeachBackSessionLookup> {
  // A teach-back-only protocol completes once its single session runs, so
  // look through every protocol that was not cancelled, not just active ones.
  const protocols = (await patientProtocolRepository.findByPatientId(patientId)).filter(
    (protocol) => protocol.status !== 'cancelled'
  );

  // The Day-0 teach-back session, identified by PURPOSE rather than by
  // position so a preset edit cannot silently launch the wrong touchpoint.
  // `purpose` lives on the template touchpoint (and on the scheduled row's
  // definitionSnapshot), never as a column on the scheduled row itself, so
  // resolve it through findScheduledTouchpointWithDetails.
  let target: EdTeachBackSessionLookup['target'] = null;
  let lastRun: EdTeachBackSessionLookup['lastRun'] = null;

  for (const protocol of protocols) {
    const scheduled = await patientProtocolRepository.findScheduledTouchpoints(protocol.id);
    for (const row of scheduled) {
      const status = row.status as string;
      const runnable = RUNNABLE.has(status) && protocol.status === 'active';
      if (!runnable && status !== 'completed') continue;

      const snapshotPurpose = (row.definitionSnapshot as { purpose?: string } | null)?.purpose;
      let purpose = snapshotPurpose;
      if (!purpose) {
        const details = await patientProtocolRepository.findScheduledTouchpointWithDetails(row.id);
        purpose = details?.touchpoint?.purpose ?? undefined;
      }
      if (purpose !== ED_TEACHBACK_SESSION_PURPOSE) continue;

      if (runnable) {
        target = { id: row.id, scheduledAt: row.scheduledAt };
        break;
      }
      if (!lastRun || new Date(row.scheduledAt).getTime() > new Date(lastRun.scheduledAt).getTime()) {
        lastRun = { id: row.id, scheduledAt: row.scheduledAt };
      }
    }
    if (target) break;
  }

  return { protocols, target, lastRun };
}
