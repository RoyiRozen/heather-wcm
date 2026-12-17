/**
 * patient_conversation_summaries (migration 0124): status edges and the store
 * port the one writer (state.ts), the worker and the routes use. The real
 * store is packages/storage/src/repositories/patient-summary-repository.ts;
 * tests and the sim use memory-store.ts. Pure.
 */
import type { NewPatientSummaryRow, PatientSummaryRow } from '../../../storage/src/schema';
import type { DeliveryStatus } from './types';

export type { NewPatientSummaryRow, PatientSummaryRow };

export const SUMMARY_STATUSES = [
  'queued',
  'drafting',
  'needs_review',
  'ready',
  'approved',
  'sending',
  'sent',
  'send_failed',
  'dismissed',
  'expired',
  'skipped',
  'failed',
  'superseded',
] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

/**
 * Allowed status edges.
 *   queued → drafting (claimed) | skipped | superseded
 *   drafting → drafting (a stale claim taken over) | needs_review | ready | skipped | failed | superseded
 *   needs_review → approved | dismissed | expired | superseded | skipped (journey restart, a gate)
 *   ready (auto mode, no check codes) → sending | expired | superseded | skipped
 *   approved (a person said yes) → sending | expired | skipped. Never superseded:
 *     a newer conversation gets its own summary.
 *   sending → sent | send_failed | skipped (a gate said no after the claim)
 * Everything else is terminal.
 */
export const SUMMARY_EDGES: Record<SummaryStatus, readonly SummaryStatus[]> = {
  queued: ['drafting', 'skipped', 'superseded'],
  drafting: ['drafting', 'needs_review', 'ready', 'skipped', 'failed', 'superseded'],
  needs_review: ['approved', 'dismissed', 'expired', 'superseded', 'skipped'],
  ready: ['sending', 'expired', 'superseded', 'skipped'],
  approved: ['sending', 'expired', 'skipped'],
  sending: ['sent', 'send_failed', 'skipped'],
  sent: [],
  send_failed: [],
  dismissed: [],
  expired: [],
  skipped: [],
  failed: [],
  superseded: [],
};

/** Not sent yet and not decided by a person: a newer conversation replaces these. */
export const SUPERSEDABLE_STATUSES: readonly SummaryStatus[] = ['queued', 'drafting', 'needs_review', 'ready'];
/** Waiting to go out. */
export const SENDABLE_STATUSES: readonly SummaryStatus[] = ['ready', 'approved'];
/** Expire when expires_at passes. */
export const EXPIRING_STATUSES: readonly SummaryStatus[] = ['needs_review', 'ready', 'approved'];

/** Delivery moves forward only: queued → sent → delivered | undelivered | failed. */
export const DELIVERY_FROM: Record<DeliveryStatus, readonly (DeliveryStatus | null)[]> = {
  queued: [null],
  sent: [null, 'queued'],
  delivered: [null, 'queued', 'sent'],
  undelivered: [null, 'queued', 'sent'],
  failed: [null, 'queued', 'sent'],
};

export function canTransitionSummary(from: string, to: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(SUMMARY_EDGES, from)) return false;
  return (SUMMARY_EDGES[from as SummaryStatus] as readonly string[]).includes(to);
}

export interface PatientSummaryStore {
  // ── writes: packages/triage/src/patient-summary/state.ts ONLY ──
  /** Insert; null when the transcript already has a summary (unique index). */
  insertPatientSummary(row: NewPatientSummaryRow): Promise<PatientSummaryRow | null>;
  /** WHERE id AND status IN (...) [AND version]; version + 1 and updated_at in SQL. */
  updatePatientSummaryCas(
    id: string,
    expect: { status: SummaryStatus | readonly SummaryStatus[]; version?: number },
    patch: Partial<NewPatientSummaryRow>
  ): Promise<PatientSummaryRow | null>;
  /** WHERE twilio_sid AND delivery_status IN (from); never bumps version. */
  setPatientSummaryDeliveryCas(
    twilioSid: string,
    from: readonly (DeliveryStatus | null)[],
    to: DeliveryStatus,
    at: Date
  ): Promise<PatientSummaryRow | null>;

  // ── reads ──
  findPatientSummaryById(id: string): Promise<PatientSummaryRow | null>;
  findPatientSummaryByTranscriptId(transcriptId: string): Promise<PatientSummaryRow | null>;
  /** queued rows due now, and drafting rows whose claim is older than staleBefore; oldest first. */
  listDuePatientSummaryDrafts(now: Date, staleBefore: Date, limit: number): Promise<PatientSummaryRow[]>;
  /** ready and approved rows, oldest first. */
  listSendablePatientSummaries(limit: number): Promise<PatientSummaryRow[]>;
  /** needs_review / ready / approved rows whose expires_at has passed. */
  listExpiredPatientSummaries(now: Date, limit: number): Promise<PatientSummaryRow[]>;
  /** sending rows claimed before `before` (the sender died mid-send). */
  listStaleSendingPatientSummaries(before: Date, limit: number): Promise<PatientSummaryRow[]>;
  /** A patient's queued / drafting / needs_review / ready rows. */
  listSupersedablePatientSummaries(patientId: string): Promise<PatientSummaryRow[]>;
  /** A patient's rows, newest first (the profile card). */
  listPatientSummariesForPatient(patientId: string, limit: number): Promise<PatientSummaryRow[]>;
  /** The review queue: rows in these statuses, org-scoped (null = every org), newest first. */
  listPatientSummariesByStatus(
    statuses: readonly SummaryStatus[],
    organizationIds: readonly string[] | null,
    limit: number
  ): Promise<PatientSummaryRow[]>;
  /** The newest sent row for a patient since `since` (SMS reply context). */
  findLatestSentPatientSummary(patientId: string, since: Date): Promise<PatientSummaryRow | null>;
}
