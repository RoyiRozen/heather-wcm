/**
 * In-memory stand-ins for the investigator report repositories, with the same
 * compare-and-set semantics (claim a run once; re-claim only a building run
 * older than 30 minutes; claim a delivery only from queued/failed with tries
 * left). Used by the sender tests and by `npm run sim:investigator-report`, so
 * both exercise the real sender against the real rules without a database.
 * Never used by the running server.
 */

import { randomUUID } from 'crypto';
import type {
  InvestigatorPatientGroup,
  InvestigatorReportDelivery,
  InvestigatorReportRun,
  NewStudyInvestigator,
  StudyInvestigator,
} from '../../../../packages/storage/src/schema';
import type { InvestigatorReportStore, InvestigatorDirectory } from './investigator-report-sender';

const RUN_BUILD_STALE_MS = 30 * 60 * 1000;
const MAX_DELIVERY_ATTEMPTS = 3;

export interface MemoryStore {
  store: InvestigatorReportStore;
  directory: InvestigatorDirectory;
  runs: InvestigatorReportRun[];
  deliveries: InvestigatorReportDelivery[];
  investigators: StudyInvestigator[];
  addInvestigator(data: Omit<NewStudyInvestigator, 'id'> & { id?: string }): StudyInvestigator;
}

export function createMemoryStore(): MemoryStore {
  const runs: InvestigatorReportRun[] = [];
  const deliveries: InvestigatorReportDelivery[] = [];
  const investigators: StudyInvestigator[] = [];
  const clone = <T>(v: T): T => (v === undefined ? v : { ...v });

  const store: InvestigatorReportStore = {
    async claimRunForBuild(p) {
      const existing = runs.find(
        (r) => r.organizationId === p.organizationId && r.patientGroup === p.patientGroup && r.weekStart.getTime() === p.weekStart.getTime()
      );
      if (!existing) {
        const run: InvestigatorReportRun = {
          id: randomUUID(),
          organizationId: p.organizationId,
          patientGroup: p.patientGroup,
          weekStart: p.weekStart,
          weekEnd: p.weekEnd,
          timezone: p.timezone,
          status: 'building',
          heldReason: null,
          snapshot: null,
          patientCount: 0,
          claimedAt: p.now,
          builtAt: null,
          sentAt: null,
          error: null,
          createdAt: p.now,
          updatedAt: p.now,
        };
        runs.push(run);
        return { run: clone(run), claimed: true };
      }
      if (
        existing.status === 'building' &&
        (!existing.claimedAt || existing.claimedAt.getTime() < p.now.getTime() - RUN_BUILD_STALE_MS)
      ) {
        existing.claimedAt = p.now;
        existing.updatedAt = p.now;
        return { run: clone(existing), claimed: true };
      }
      return { run: clone(existing), claimed: false };
    },
    async reclaimRunForRebuild(runId, now) {
      const run = runs.find((r) => r.id === runId);
      if (!run || !['ready', 'held', 'failed'].includes(run.status)) return undefined;
      if (deliveries.some((d) => d.runId === runId && (d.status === 'sent' || d.status === 'sending'))) return undefined;
      Object.assign(run, { status: 'building', claimedAt: now, heldReason: null, error: null, updatedAt: now });
      return clone(run);
    },
    async findRun(organizationId, patientGroup, weekStart) {
      return clone(
        runs.find(
          (r) => r.organizationId === organizationId && r.patientGroup === patientGroup && r.weekStart.getTime() === weekStart.getTime()
        )
      );
    },
    async getRun(id) {
      return clone(runs.find((r) => r.id === id));
    },
    async saveSnapshot(runId, data) {
      const run = runs.find((r) => r.id === runId);
      if (run) Object.assign(run, { snapshot: JSON.parse(JSON.stringify(data.snapshot)), patientCount: data.patientCount, builtAt: data.builtAt, updatedAt: data.builtAt });
    },
    async setRunStatus(runId, data) {
      const run = runs.find((r) => r.id === runId);
      if (!run) return;
      run.status = data.status;
      run.heldReason = data.heldReason ?? null;
      run.updatedAt = data.now;
      if (data.sentAt !== undefined) run.sentAt = data.sentAt;
      if (data.error !== undefined) run.error = data.error ? data.error.slice(0, 300) : null;
    },
    async ensureDeliveries(runId, recipients) {
      for (const r of recipients) {
        const email = r.email.trim().toLowerCase();
        if (deliveries.some((d) => d.runId === runId && d.email === email)) continue;
        deliveries.push({
          id: randomUUID(),
          runId,
          investigatorId: r.investigatorId,
          email,
          status: 'queued',
          skipReason: null,
          attempts: 0,
          providerMessageId: null,
          error: null,
          claimedAt: null,
          sentAt: null,
          createdAt: new Date(0),
        });
      }
      return deliveries.filter((d) => d.runId === runId).map((d) => ({ ...d }));
    },
    async listDeliveries(runId) {
      return deliveries.filter((d) => d.runId === runId).map((d) => ({ ...d }));
    },
    async claimDelivery(id, now) {
      const d = deliveries.find((x) => x.id === id);
      if (!d || !(d.status === 'queued' || d.status === 'failed') || d.attempts >= MAX_DELIVERY_ATTEMPTS) return undefined;
      d.status = 'sending';
      d.claimedAt = now;
      d.attempts += 1;
      return { ...d };
    },
    async markDelivery(id, data) {
      const d = deliveries.find((x) => x.id === id);
      if (!d) return;
      d.status = data.status;
      d.skipReason = data.skipReason ?? null;
      d.providerMessageId = data.providerMessageId ?? null;
      d.error = data.error ? data.error.slice(0, 300) : null;
      d.sentAt = data.sentAt ?? null;
    },
    async requeueStaleSendingDeliveries(runId, claimedBefore) {
      let n = 0;
      for (const d of deliveries) {
        if (d.runId === runId && d.status === 'sending' && d.claimedAt && d.claimedAt.getTime() < claimedBefore.getTime()) {
          d.status = 'failed';
          d.error = 'interrupted while sending';
          n += 1;
        }
      }
      return n;
    },
    async requeueSkippedDeliveries(runId) {
      let n = 0;
      for (const d of deliveries) {
        if (d.runId === runId && d.status === 'skipped') {
          d.status = 'queued';
          d.skipReason = null;
          n += 1;
        }
      }
      return n;
    },
  };

  const active = (orgId: string) =>
    investigators.filter((i) => i.organizationId === orgId && i.isActive && i.receivesWeeklyReport);

  const directory: InvestigatorDirectory = {
    async listOrganizationIdsWithRecipients() {
      return Array.from(new Set(investigators.filter((i) => i.isActive && i.receivesWeeklyReport).map((i) => i.organizationId)));
    },
    async listActiveRecipientsForOrg(orgId) {
      return active(orgId).map((i) => ({ ...i }));
    },
    async listActiveRecipients(orgId, group: InvestigatorPatientGroup) {
      return active(orgId)
        .filter((i) => i.patientGroup === group)
        .map((i) => ({ ...i }));
    },
    async findActiveByEmail(orgId, email) {
      const e = email.trim().toLowerCase();
      return clone(investigators.find((i) => i.organizationId === orgId && i.isActive && i.email === e));
    },
  };

  return {
    store,
    directory,
    runs,
    deliveries,
    investigators,
    addInvestigator(data) {
      const row: StudyInvestigator = {
        id: data.id ?? randomUUID(),
        organizationId: data.organizationId,
        name: data.name,
        email: data.email.trim().toLowerCase(),
        role: data.role,
        patientGroup: data.patientGroup ?? 'all',
        receivesWeeklyReport: data.receivesWeeklyReport ?? true,
        isActive: data.isActive ?? true,
        createdByUserId: null,
        updatedByUserId: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      investigators.push(row);
      return row;
    },
  };
}
