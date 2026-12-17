/**
 * After-call patient summary client (FEATURE_PATIENT_SUMMARY).
 *
 * Mirrors `apps/api/src/routes/patient-summaries.ts` and the view built in
 * `apps/api/src/lib/patient-summary/view.ts`. The server resolves org scope;
 * every endpoint except /status 404s with the flag off, which the cards read
 * as "hide". A refused edit comes back as a thrown error with `status` 400 and
 * `code` (the first check code), which `editErrorMessage` turns into words.
 */
import { apiFetch } from '../api';

export type SummaryStatus =
  | 'queued'
  | 'drafting'
  | 'needs_review'
  | 'ready'
  | 'approved'
  | 'sending'
  | 'sent'
  | 'send_failed'
  | 'dismissed'
  | 'expired'
  | 'skipped'
  | 'failed'
  | 'superseded';

export type SummaryCheckCode =
  | 'structure'
  | 'bad_citation'
  | 'ungrounded_item'
  | 'number_not_allowed'
  | 'negation_mismatch'
  | 'red_flag_missing'
  | 'red_flag_present'
  | 'med_instruction_unverified'
  | 'guardrail'
  | 'promise_made'
  | 'lock_screen'
  | 'sensitive_topic'
  | 'reading_level'
  | 'jargon'
  | 'style';

export type SummarySection = 'talkedAbout' | 'toDo' | 'watchFor';

export type DismissReason = 'wrong_info' | 'not_needed' | 'sensitive' | 'patient_in_hospital' | 'other';

export interface SummaryItemView {
  section: SummarySection;
  index: number;
  text: string;
  codes: SummaryCheckCode[];
  turns: Array<{ n: number; role: 'patient' | 'heather'; text: string }>;
  facts: Array<{ id: string; text: string }>;
}

export interface PatientSummaryView {
  id: string;
  patientId: string;
  patientName: string | null;
  status: SummaryStatus;
  mode: 'review' | 'auto';
  testCall: boolean;
  createdAt: string;
  conversationEndedAt: string | null;
  draftedAt: string | null;
  expiresAt: string | null;
  text: string | null;
  draftText: string | null;
  edited: boolean;
  codes: SummaryCheckCode[];
  textCodes: SummaryCheckCode[];
  redFlag: boolean;
  readingGrade: number | null;
  items: SummaryItemView[];
  reviewerAction: 'approved' | 'edited' | 'dismissed' | null;
  reviewerReason: DismissReason | null;
  reviewerNote: string | null;
  reviewedAt: string | null;
  sentAt: string | null;
  deliveryStatus: 'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed' | null;
  skipReason: string | null;
  failCode: string | null;
  wordingReviewed: boolean;
}

export type SummaryQueueFilter = 'needs_review' | 'ready' | 'sent' | 'closed';

export const getPatientSummaryStatus = () => apiFetch<{ enabled: boolean }>('/api/patient-summaries/status');

export const getPatientSummaryQueue = (status: SummaryQueueFilter) =>
  apiFetch<{ status: SummaryQueueFilter; waitingForReview: number; summaries: PatientSummaryView[] }>(
    `/api/patient-summaries?status=${encodeURIComponent(status)}`
  );

export const getPatientSummariesForPatient = (patientId: string) =>
  apiFetch<{ summaries: PatientSummaryView[] }>(`/api/patient-summaries/patients/${encodeURIComponent(patientId)}`);

export const approvePatientSummary = (id: string, input: { text?: string; note?: string } = {}) =>
  apiFetch<{ summary: PatientSummaryView }>(`/api/patient-summaries/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const dismissPatientSummary = (id: string, input: { reason: DismissReason; note?: string }) =>
  apiFetch<{ summary: PatientSummaryView }>(`/api/patient-summaries/${encodeURIComponent(id)}/dismiss`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
