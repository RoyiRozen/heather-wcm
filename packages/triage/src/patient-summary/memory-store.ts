/**
 * In-memory PatientSummaryStore for tests and the sim. Same semantics as the
 * repository: unique transcript, compare-and-set with version + 1, forward-only
 * delivery. Not for production.
 */
import { randomUUID } from 'crypto';
import {
  EXPIRING_STATUSES,
  SENDABLE_STATUSES,
  SUPERSEDABLE_STATUSES,
  type NewPatientSummaryRow,
  type PatientSummaryRow,
  type PatientSummaryStore,
  type SummaryStatus,
} from './store';
import type { DeliveryStatus } from './types';

export function createMemoryPatientSummaryStore(opts: { now?: () => Date; idPrefix?: string } = {}): PatientSummaryStore & {
  rows: Map<string, PatientSummaryRow>;
} {
  const rows = new Map<string, PatientSummaryRow>();
  const now = opts.now ?? (() => new Date());
  let seq = 0;
  const nextId = () => (opts.idPrefix ? `${opts.idPrefix}-${String(++seq).padStart(4, '0')}` : randomUUID());

  const byCreatedDesc = (a: PatientSummaryRow, b: PatientSummaryRow) => b.createdAt.getTime() - a.createdAt.getTime();
  const byCreatedAsc = (a: PatientSummaryRow, b: PatientSummaryRow) => a.createdAt.getTime() - b.createdAt.getTime();

  return {
    rows,
    async insertPatientSummary(row: NewPatientSummaryRow) {
      for (const r of rows.values()) if (r.transcriptId === row.transcriptId) return null;
      const at = now();
      const full = {
        id: nextId(),
        organizationId: null,
        conversationKey: null,
        channel: 'voice',
        lane: null,
        language: null,
        conversationStartedAt: null,
        conversationEndedAt: null,
        status: 'queued',
        version: 1,
        mode: 'review',
        testCall: false,
        eligibleAt: at,
        claimedAt: null,
        attempts: 0,
        skipReason: null,
        failCode: null,
        supersededById: null,
        draft: null,
        draftText: null,
        checkCodes: [],
        findings: [],
        readingGrade: null,
        redFlag: false,
        todoItems: [],
        model: null,
        promptVersion: null,
        copyVersion: null,
        configVersion: null,
        draftedAt: null,
        expiresAt: null,
        reviewerAction: null,
        reviewerReason: null,
        reviewerNote: null,
        reviewedByUserId: null,
        reviewedAt: null,
        finalText: null,
        sendClaimedAt: null,
        sentAt: null,
        messageId: null,
        twilioSid: null,
        deliveryStatus: null,
        deliveryUpdatedAt: null,
        createdAt: at,
        updatedAt: at,
        ...row,
      } as PatientSummaryRow;
      rows.set(full.id, full);
      return { ...full };
    },
    async updatePatientSummaryCas(id, expect, patch) {
      const r = rows.get(id);
      if (!r) return null;
      const statuses = typeof expect.status === 'string' ? [expect.status] : [...expect.status];
      if (!statuses.includes(r.status as SummaryStatus)) return null;
      if (expect.version !== undefined && r.version !== expect.version) return null;
      const { id: _i, patientId: _p, version: _v, createdAt: _c, ...rest } = patch as Record<string, unknown>;
      void _i;
      void _p;
      void _v;
      void _c;
      const next = { ...r, ...rest, version: r.version + 1, updatedAt: (patch.updatedAt as Date | undefined) ?? now() } as PatientSummaryRow;
      rows.set(id, next);
      return { ...next };
    },
    async setPatientSummaryDeliveryCas(twilioSid, from, to, at) {
      for (const r of rows.values()) {
        if (r.twilioSid !== twilioSid) continue;
        if (!from.includes((r.deliveryStatus ?? null) as DeliveryStatus | null)) return null;
        const next = { ...r, deliveryStatus: to, deliveryUpdatedAt: at } as PatientSummaryRow;
        rows.set(r.id, next);
        return { ...next };
      }
      return null;
    },
    async findPatientSummaryById(id) {
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    async findPatientSummaryByTranscriptId(transcriptId) {
      for (const r of rows.values()) if (r.transcriptId === transcriptId) return { ...r };
      return null;
    },
    async listDuePatientSummaryDrafts(at, staleBefore, limit) {
      return [...rows.values()]
        .filter(
          (r) =>
            (r.status === 'queued' && r.eligibleAt.getTime() <= at.getTime()) ||
            (r.status === 'drafting' && (!r.claimedAt || r.claimedAt.getTime() < staleBefore.getTime()))
        )
        .sort(byCreatedAsc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listSendablePatientSummaries(limit) {
      return [...rows.values()]
        .filter((r) => SENDABLE_STATUSES.includes(r.status as SummaryStatus))
        .sort(byCreatedAsc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listExpiredPatientSummaries(at, limit) {
      return [...rows.values()]
        .filter((r) => EXPIRING_STATUSES.includes(r.status as SummaryStatus) && r.expiresAt && r.expiresAt.getTime() <= at.getTime())
        .sort(byCreatedAsc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listStaleSendingPatientSummaries(before, limit) {
      return [...rows.values()]
        .filter((r) => r.status === 'sending' && (!r.sendClaimedAt || r.sendClaimedAt.getTime() < before.getTime()))
        .sort(byCreatedAsc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listSupersedablePatientSummaries(patientId) {
      return [...rows.values()]
        .filter((r) => r.patientId === patientId && SUPERSEDABLE_STATUSES.includes(r.status as SummaryStatus))
        .sort(byCreatedAsc)
        .map((r) => ({ ...r }));
    },
    async listPatientSummariesForPatient(patientId, limit) {
      return [...rows.values()]
        .filter((r) => r.patientId === patientId)
        .sort(byCreatedDesc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async listPatientSummariesByStatus(statuses, organizationIds, limit) {
      return [...rows.values()]
        .filter((r) => statuses.includes(r.status as SummaryStatus))
        .filter((r) => organizationIds === null || (r.organizationId !== null && organizationIds.includes(r.organizationId)))
        .sort(byCreatedDesc)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async findLatestSentPatientSummary(patientId, since) {
      const sent = [...rows.values()]
        .filter((r) => r.patientId === patientId && r.status === 'sent' && r.sentAt && r.sentAt.getTime() >= since.getTime())
        .sort((a, b) => (b.sentAt!.getTime() - a.sentAt!.getTime()));
      return sent[0] ? { ...sent[0] } : null;
    },
  };
}
