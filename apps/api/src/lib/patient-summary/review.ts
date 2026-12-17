/**
 * Patient summary review: approve as is, edit and approve, or don't send. The
 * route checks who and which org; this decides what happens, through the one
 * writer. An edited text is cleaned to GSM-7 and re-checked only for what a
 * person cannot eyeball (length, the lock-screen line, dashes); its wording and
 * numbers are the reviewer's. Both texts are kept: edits are training data.
 */
import { toGsm7 } from '../../../../../packages/triage/src/patient-summary/text';
import { reviewTtlMs } from '../../../../../packages/triage/src/patient-summary/settings';
import { approveSummary, dismissSummary } from '../../../../../packages/triage/src/patient-summary/state';
import type { PatientSummaryRow, PatientSummaryStore } from '../../../../../packages/triage/src/patient-summary/store';
import { DISMISS_REASONS, type CheckCode, type DismissReason } from '../../../../../packages/triage/src/patient-summary/types';
import { verifyEditedText } from '../../../../../packages/triage/src/patient-summary/verify';

export type ReviewResult =
  | { ok: true; row: PatientSummaryRow }
  | { ok: false; status: 400 | 409; error: string; codes?: CheckCode[]; current?: string };

const MAX_NOTE = 500;

function storedMedicineNames(row: PatientSummaryRow): string[] {
  const names = (row.draft as { evidence?: { medicineNames?: unknown } } | null)?.evidence?.medicineNames;
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : [];
}

export async function approvePatientSummaryReview(
  store: PatientSummaryStore,
  row: PatientSummaryRow,
  input: { userId: string | null; text?: unknown; note?: unknown; now: Date }
): Promise<ReviewResult> {
  if (row.status !== 'needs_review') return { ok: false, status: 409, error: 'Summary is not waiting for review', current: row.status };
  const draft = (row.draftText ?? '').trim();
  let finalText = draft;
  if (input.text !== undefined && input.text !== null) {
    if (typeof input.text !== 'string') return { ok: false, status: 400, error: 'text must be a string' };
    finalText = toGsm7(input.text).replace(/\r\n/g, '\n').trim();
    const codes = verifyEditedText(finalText, { medicineNames: storedMedicineNames(row) });
    if (codes.length > 0) return { ok: false, status: 400, error: 'The edited text cannot be sent as written', codes };
  }
  if (!finalText) return { ok: false, status: 400, error: 'Nothing to send' };
  const note = typeof input.note === 'string' ? input.note.slice(0, MAX_NOTE) : null;
  const result = await approveSummary(store, row, {
    reviewedByUserId: input.userId,
    finalText,
    edited: finalText !== draft,
    note,
    now: input.now,
    // A person said yes: it may wait for the next send window (9 am) from here.
    expiresAt: new Date(input.now.getTime() + reviewTtlMs()),
  });
  return result.ok ? { ok: true, row: result.value } : { ok: false, status: 409, error: 'Summary was already reviewed', current: result.current?.status };
}

export async function dismissPatientSummaryReview(
  store: PatientSummaryStore,
  row: PatientSummaryRow,
  input: { userId: string | null; reason: unknown; note?: unknown; now: Date }
): Promise<ReviewResult> {
  if (row.status !== 'needs_review') return { ok: false, status: 409, error: 'Summary is not waiting for review', current: row.status };
  if (typeof input.reason !== 'string' || !(DISMISS_REASONS as readonly string[]).includes(input.reason)) {
    return { ok: false, status: 400, error: `reason must be one of ${DISMISS_REASONS.join(', ')}` };
  }
  const note = typeof input.note === 'string' ? input.note.slice(0, MAX_NOTE) : null;
  const result = await dismissSummary(store, row, { reviewedByUserId: input.userId, reason: input.reason as DismissReason, note, now: input.now });
  return result.ok ? { ok: true, row: result.value } : { ok: false, status: 409, error: 'Summary was already reviewed', current: result.current?.status };
}
