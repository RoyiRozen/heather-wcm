/**
 * Patient summary → Heather's SMS replies. The summary text is not in the SMS
 * transcript (it is sent by the worker, like the appointment reminders), so
 * for 48 hours after a send this block rides `smsSystemExtra` (webhooks.ts):
 * a reply like "what did you mean by the fever one?" then has context.
 *
 * Flag first: off = null, no I/O. No summary sent = null, so every SMS prompt
 * is byte-identical for everyone else. Never throws.
 */
import { SMS_CONTEXT_HOURS, isPatientSummaryEnabled } from '../../../../../packages/triage/src/patient-summary/settings';
import type { PatientSummaryStore } from '../../../../../packages/triage/src/patient-summary/store';

export function patientSummarySmsBlock(text: string, sentAt: Date): string {
  const day = sentAt.toISOString().slice(0, 10);
  return [
    `=== AFTER-CALL SUMMARY YOU TEXTED THIS PATIENT (${day}) ===`,
    'After their last call you texted them this summary. If they reply about it, answer from it and from their papers.',
    'It is not new advice: do not add to it, and do not change what it says about medicines, visits or warning signs.',
    '---',
    text.trim(),
    '---',
  ].join('\n');
}

export async function loadPatientSummarySmsContext(
  patientId: string | null | undefined,
  deps: { store?: PatientSummaryStore; now?: Date } = {}
): Promise<string | null> {
  if (!isPatientSummaryEnabled() || !patientId) return null;
  try {
    const store =
      deps.store ??
      ((await import('../../../../../packages/storage/src/repositories/patient-summary-repository')).patientSummaryRepository as unknown as PatientSummaryStore);
    const now = deps.now ?? new Date();
    const row = await store.findLatestSentPatientSummary(patientId, new Date(now.getTime() - SMS_CONTEXT_HOURS * 60 * 60 * 1000));
    const text = row?.finalText ?? row?.draftText;
    if (!row || !text || !row.sentAt) return null;
    return patientSummarySmsBlock(text, row.sentAt);
  } catch {
    return null;
  }
}
