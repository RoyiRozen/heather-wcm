/**
 * Patient summary × "Restart journey": every summary not sent yet (queued,
 * drafting, waiting for review, ready, approved) is recorded skipped with
 * reason journey_restart, through the one writer, so nothing about the earlier
 * journey is texted after the restart. Sent rows stay, like messages. Flag off
 * = nothing. Never throws; returns how many were withdrawn.
 */
import { isPatientSummaryEnabled } from '../../../../../packages/triage/src/patient-summary/settings';
import { skipSummary } from '../../../../../packages/triage/src/patient-summary/state';
import type { PatientSummaryStore, SummaryStatus } from '../../../../../packages/triage/src/patient-summary/store';

const UNSENT: readonly SummaryStatus[] = ['queued', 'drafting', 'needs_review', 'ready', 'approved'];

export async function withdrawUnsentSummariesForRestart(
  patientId: string,
  now: Date,
  deps: { store?: PatientSummaryStore } = {}
): Promise<number> {
  if (!isPatientSummaryEnabled()) return 0;
  try {
    const store =
      deps.store ??
      ((await import('../../../../../packages/storage/src/repositories/patient-summary-repository')).patientSummaryRepository as unknown as PatientSummaryStore);
    let withdrawn = 0;
    for (const row of await store.listPatientSummariesForPatient(patientId, 50)) {
      if (!UNSENT.includes(row.status as SummaryStatus)) continue;
      if ((await skipSummary(store, row, 'journey_restart', now)).ok) withdrawn += 1;
    }
    return withdrawn;
  } catch {
    return 0;
  }
}
