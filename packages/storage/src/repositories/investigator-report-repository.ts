/**
 * Weekly investigator report runs + deliveries (0116,
 * FEATURE_WEEKLY_INVESTIGATOR_REPORT).
 *
 * ONE WRITER: only apps/api/src/reporting/investigator-report-sender.ts may
 * call the status-changing methods here (claimRunForBuild,
 * reclaimRunForRebuild, saveSnapshot, setRunStatus, ensureDeliveries,
 * claimDelivery, markDelivery, requeueSkippedDeliveries,
 * requeueStaleSendingDeliveries). A grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Both claims are compare-and-set so the Vercel cron route and the in-process
 * scheduler can run the same pass at the same minute without building a run
 * twice or e-mailing anyone twice.
 */
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import {
  db,
  investigatorReportDeliveries,
  investigatorReportRuns,
  type InvestigatorPatientGroup,
  type InvestigatorReportDelivery,
  type InvestigatorReportDeliveryStatus,
  type InvestigatorReportHeldReason,
  type InvestigatorReportRun,
  type InvestigatorReportRunStatus,
} from '../db';

/** A `building` run whose claim is older than this is presumed crashed and may be re-claimed. */
export const RUN_BUILD_STALE_MS = 30 * 60 * 1000;
/** A delivery is tried at most this many times. */
export const MAX_DELIVERY_ATTEMPTS = 3;

export interface RunDeliveryCounts {
  queued: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
}

export type InvestigatorReportRunWithCounts = InvestigatorReportRun & { deliveries: RunDeliveryCounts };

function emptyCounts(): RunDeliveryCounts {
  return { queued: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
}

export class InvestigatorReportRepository {
  /**
   * Claim the (org, group, week) run for building. Inserts it when missing; a
   * `building` run whose claim went stale (crash mid-build) is re-claimed.
   * `claimed: false` means another pass owns it or it is already built.
   */
  async claimRunForBuild(params: {
    organizationId: string;
    patientGroup: InvestigatorPatientGroup;
    weekStart: Date;
    weekEnd: Date;
    timezone: string;
    now: Date;
  }): Promise<{ run: InvestigatorReportRun | undefined; claimed: boolean }> {
    const [inserted] = await db
      .insert(investigatorReportRuns)
      .values({
        organizationId: params.organizationId,
        patientGroup: params.patientGroup,
        weekStart: params.weekStart,
        weekEnd: params.weekEnd,
        timezone: params.timezone,
        status: 'building',
        claimedAt: params.now,
      })
      .onConflictDoNothing({
        target: [investigatorReportRuns.organizationId, investigatorReportRuns.patientGroup, investigatorReportRuns.weekStart],
      })
      .returning();
    if (inserted) return { run: inserted, claimed: true };

    const staleBefore = new Date(params.now.getTime() - RUN_BUILD_STALE_MS);
    const [reclaimed] = await db
      .update(investigatorReportRuns)
      .set({ claimedAt: params.now, updatedAt: params.now })
      .where(
        and(
          eq(investigatorReportRuns.organizationId, params.organizationId),
          eq(investigatorReportRuns.patientGroup, params.patientGroup),
          eq(investigatorReportRuns.weekStart, params.weekStart),
          eq(investigatorReportRuns.status, 'building'),
          or(isNull(investigatorReportRuns.claimedAt), lt(investigatorReportRuns.claimedAt, staleBefore))
        )
      )
      .returning();
    if (reclaimed) return { run: reclaimed, claimed: true };

    return { run: await this.findRun(params.organizationId, params.patientGroup, params.weekStart), claimed: false };
  }

  /**
   * Manual rebuild (Admin "build last week"): only before anything was sent.
   * Moves a built run back to `building` under a fresh claim.
   */
  async reclaimRunForRebuild(runId: string, now: Date): Promise<InvestigatorReportRun | undefined> {
    const [row] = await db
      .update(investigatorReportRuns)
      .set({ status: 'building', claimedAt: now, heldReason: null, error: null, updatedAt: now })
      .where(
        and(
          eq(investigatorReportRuns.id, runId),
          inArray(investigatorReportRuns.status, ['ready', 'held', 'failed']),
          sql`NOT EXISTS (SELECT 1 FROM ${investigatorReportDeliveries} d WHERE d.run_id = ${investigatorReportRuns.id} AND d.status IN ('sent', 'sending'))`
        )
      )
      .returning();
    return row;
  }

  async findRun(
    organizationId: string,
    patientGroup: InvestigatorPatientGroup,
    weekStart: Date
  ): Promise<InvestigatorReportRun | undefined> {
    const [row] = await db
      .select()
      .from(investigatorReportRuns)
      .where(
        and(
          eq(investigatorReportRuns.organizationId, organizationId),
          eq(investigatorReportRuns.patientGroup, patientGroup),
          eq(investigatorReportRuns.weekStart, weekStart)
        )
      )
      .limit(1);
    return row;
  }

  async getRun(id: string): Promise<InvestigatorReportRun | undefined> {
    const [row] = await db.select().from(investigatorReportRuns).where(eq(investigatorReportRuns.id, id)).limit(1);
    return row;
  }

  async saveSnapshot(
    runId: string,
    data: { snapshot: Record<string, unknown>; patientCount: number; builtAt: Date }
  ): Promise<void> {
    await db
      .update(investigatorReportRuns)
      .set({ snapshot: data.snapshot, patientCount: data.patientCount, builtAt: data.builtAt, updatedAt: data.builtAt })
      .where(eq(investigatorReportRuns.id, runId));
  }

  async setRunStatus(
    runId: string,
    data: {
      status: InvestigatorReportRunStatus;
      heldReason?: InvestigatorReportHeldReason | null;
      sentAt?: Date | null;
      error?: string | null;
      now: Date;
    }
  ): Promise<void> {
    const patch: Partial<typeof investigatorReportRuns.$inferInsert> = {
      status: data.status,
      heldReason: data.heldReason ?? null,
      updatedAt: data.now,
    };
    if (data.sentAt !== undefined) patch.sentAt = data.sentAt;
    if (data.error !== undefined) patch.error = data.error ? data.error.slice(0, 300) : null;
    await db.update(investigatorReportRuns).set(patch).where(eq(investigatorReportRuns.id, runId));
  }

  /** The last `limit` runs for an org, newest week first, with delivery counts. */
  async listRuns(organizationId: string, limit = 12): Promise<InvestigatorReportRunWithCounts[]> {
    const runs = await db
      .select()
      .from(investigatorReportRuns)
      .where(eq(investigatorReportRuns.organizationId, organizationId))
      .orderBy(desc(investigatorReportRuns.weekStart), investigatorReportRuns.patientGroup)
      .limit(limit);
    if (runs.length === 0) return [];
    const counts = await db
      .select({
        runId: investigatorReportDeliveries.runId,
        status: investigatorReportDeliveries.status,
        n: sql<number>`count(*)::int`,
      })
      .from(investigatorReportDeliveries)
      .where(inArray(investigatorReportDeliveries.runId, runs.map((r) => r.id)))
      .groupBy(investigatorReportDeliveries.runId, investigatorReportDeliveries.status);
    const byRun = new Map<string, RunDeliveryCounts>();
    for (const row of counts) {
      const c = byRun.get(row.runId) ?? emptyCounts();
      const key = row.status as InvestigatorReportDeliveryStatus;
      if (key in c) c[key] += Number(row.n);
      byRun.set(row.runId, c);
    }
    return runs.map((r) => ({ ...r, deliveries: byRun.get(r.id) ?? emptyCounts() }));
  }

  /** Create a queued delivery per recipient (idempotent per run + email); returns every delivery of the run. */
  async ensureDeliveries(
    runId: string,
    recipients: Array<{ investigatorId: string | null; email: string }>
  ): Promise<InvestigatorReportDelivery[]> {
    if (recipients.length > 0) {
      await db
        .insert(investigatorReportDeliveries)
        .values(
          recipients.map((r) => ({
            runId,
            investigatorId: r.investigatorId,
            email: r.email.trim().toLowerCase(),
            status: 'queued' as const,
          }))
        )
        .onConflictDoNothing({ target: [investigatorReportDeliveries.runId, investigatorReportDeliveries.email] });
    }
    return this.listDeliveries(runId);
  }

  async listDeliveries(runId: string): Promise<InvestigatorReportDelivery[]> {
    return db
      .select()
      .from(investigatorReportDeliveries)
      .where(eq(investigatorReportDeliveries.runId, runId))
      .orderBy(investigatorReportDeliveries.email);
  }

  /**
   * Compare-and-set claim before a send: only a queued or failed delivery with
   * tries left moves to `sending`. Two passes racing on the same row: one wins.
   */
  async claimDelivery(id: string, now: Date): Promise<InvestigatorReportDelivery | undefined> {
    const [row] = await db
      .update(investigatorReportDeliveries)
      .set({
        status: 'sending',
        claimedAt: now,
        attempts: sql`${investigatorReportDeliveries.attempts} + 1`,
      })
      .where(
        and(
          eq(investigatorReportDeliveries.id, id),
          inArray(investigatorReportDeliveries.status, ['queued', 'failed']),
          lt(investigatorReportDeliveries.attempts, MAX_DELIVERY_ATTEMPTS)
        )
      )
      .returning();
    return row;
  }

  async markDelivery(
    id: string,
    data: {
      status: Extract<InvestigatorReportDeliveryStatus, 'sent' | 'failed' | 'skipped'>;
      skipReason?: string | null;
      providerMessageId?: string | null;
      error?: string | null;
      sentAt?: Date | null;
    }
  ): Promise<void> {
    await db
      .update(investigatorReportDeliveries)
      .set({
        status: data.status,
        skipReason: data.skipReason ?? null,
        providerMessageId: data.providerMessageId ?? null,
        error: data.error ? data.error.slice(0, 300) : null,
        sentAt: data.sentAt ?? null,
      })
      .where(eq(investigatorReportDeliveries.id, id));
  }

  /**
   * Manual "send now": skipped deliveries go back to queued so the same
   * claim-time checks run again (the recipient may be eligible now).
   */
  async requeueSkippedDeliveries(runId: string): Promise<number> {
    const rows = await db
      .update(investigatorReportDeliveries)
      .set({ status: 'queued', skipReason: null })
      .where(and(eq(investigatorReportDeliveries.runId, runId), eq(investigatorReportDeliveries.status, 'skipped')))
      .returning({ id: investigatorReportDeliveries.id });
    return rows.length;
  }

  /**
   * Manual "send now" only: a delivery stuck in `sending` since before
   * `claimedBefore` (the process died between claim and send) goes back to
   * failed so it can be claimed again. Never done automatically, because the
   * e-mail may have gone out; an admin pressing "send now" accepts that.
   */
  async requeueStaleSendingDeliveries(runId: string, claimedBefore: Date): Promise<number> {
    const rows = await db
      .update(investigatorReportDeliveries)
      .set({ status: 'failed', error: 'interrupted while sending' })
      .where(
        and(
          eq(investigatorReportDeliveries.runId, runId),
          eq(investigatorReportDeliveries.status, 'sending'),
          lt(investigatorReportDeliveries.claimedAt, claimedBefore)
        )
      )
      .returning({ id: investigatorReportDeliveries.id });
    return rows.length;
  }

  /** Most recent delivery per investigator (the Admin list's "Last sent" column). */
  async lastDeliveryByInvestigator(
    investigatorIds: string[]
  ): Promise<Map<string, Pick<InvestigatorReportDelivery, 'status' | 'sentAt' | 'createdAt' | 'skipReason'>>> {
    const out = new Map<string, Pick<InvestigatorReportDelivery, 'status' | 'sentAt' | 'createdAt' | 'skipReason'>>();
    if (investigatorIds.length === 0) return out;
    const rows = await db
      .selectDistinctOn([investigatorReportDeliveries.investigatorId], {
        investigatorId: investigatorReportDeliveries.investigatorId,
        status: investigatorReportDeliveries.status,
        sentAt: investigatorReportDeliveries.sentAt,
        createdAt: investigatorReportDeliveries.createdAt,
        skipReason: investigatorReportDeliveries.skipReason,
      })
      .from(investigatorReportDeliveries)
      .where(inArray(investigatorReportDeliveries.investigatorId, investigatorIds))
      .orderBy(investigatorReportDeliveries.investigatorId, desc(investigatorReportDeliveries.createdAt));
    for (const row of rows) {
      if (row.investigatorId) out.set(row.investigatorId, row);
    }
    return out;
  }
}

export const investigatorReportRepository = new InvestigatorReportRepository();
