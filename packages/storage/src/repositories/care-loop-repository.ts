/**
 * Care loop storage (0113, FEATURE_CARE_LOOPS).
 *
 * `status`, `details`, `attempts`, `closure`, `patientAsks` and `reopenCount`
 * are changed ONLY through packages/triage/src/care-loop-state.ts (the single
 * writer: edge matrix + compare-and-set on `version`). The methods marked
 * "single writer only" below must never be called from anywhere else — a grep
 * test in scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * "Enrolled" for loop work means: a patients row exists (EHR ingest never
 * creates one; every patients row is a consented enrollment) and the patient
 * has not opted out.
 */
import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  careLoops,
  db,
  patients,
  type CareLoop,
  type CareLoopAttempt,
  type CareLoopClosure,
  type CareLoopStatus,
  type NewCareLoop,
} from '../db';

/** Loops the worker may act on. Terminal and handed-off loops wait for a human. */
export const WORKABLE_LOOP_STATUSES: CareLoopStatus[] = ['open', 'working', 'waiting_external'];

/**
 * Drop the loops of patients an admin stopped all outreach for (0123). Fails
 * open: a read error keeps every loop, and the contact hook still refuses any
 * call or text for a stopped patient at send time.
 */
async function withoutStoppedPatients(loops: CareLoop[]): Promise<CareLoop[]> {
  if (loops.length === 0) return loops;
  try {
    const { patientOutreachStopRepository } = await import('./patient-outreach-stop-repository');
    const stopped = await patientOutreachStopRepository.findOpenPatientIds([...new Set(loops.map((l) => l.patientId))]);
    return stopped.size === 0 ? loops : loops.filter((l) => !stopped.has(l.patientId));
  } catch {
    return loops;
  }
}

export class CareLoopRepository {
  /** Idempotent on (episode_key, spec_key): returns the existing row when present. */
  async createLoop(data: NewCareLoop): Promise<{ row: CareLoop; created: boolean }> {
    const [inserted] = await db
      .insert(careLoops)
      .values(data)
      .onConflictDoNothing({ target: [careLoops.episodeKey, careLoops.specKey] })
      .returning();
    if (inserted) return { row: inserted, created: true };
    const [existing] = await db
      .select()
      .from(careLoops)
      .where(and(eq(careLoops.episodeKey, data.episodeKey), eq(careLoops.specKey, data.specKey)))
      .limit(1);
    return { row: existing, created: false };
  }

  async getById(id: string): Promise<CareLoop | undefined> {
    const [row] = await db.select().from(careLoops).where(eq(careLoops.id, id)).limit(1);
    return row;
  }

  async getByEpisodeSpec(episodeKey: string, specKey: string): Promise<CareLoop | undefined> {
    const [row] = await db
      .select()
      .from(careLoops)
      .where(and(eq(careLoops.episodeKey, episodeKey), eq(careLoops.specKey, specKey)))
      .limit(1);
    return row;
  }

  async listByPatient(patientId: string): Promise<CareLoop[]> {
    return db.select().from(careLoops).where(eq(careLoops.patientId, patientId)).orderBy(asc(careLoops.createdAt));
  }

  async listByEpisode(episodeKey: string): Promise<CareLoop[]> {
    return db.select().from(careLoops).where(eq(careLoops.episodeKey, episodeKey)).orderBy(asc(careLoops.createdAt));
  }

  async listByFollowupRequirement(requirementId: string): Promise<CareLoop[]> {
    return db.select().from(careLoops).where(eq(careLoops.followupRequirementId, requirementId));
  }

  async listByCoordinatorRequest(requestId: string): Promise<CareLoop[]> {
    return db.select().from(careLoops).where(eq(careLoops.coordinatorRequestId, requestId));
  }

  async countForPatient(patientId: string): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(careLoops)
      .where(eq(careLoops.patientId, patientId));
    return row?.n ?? 0;
  }

  /** Org-scoped listing for metrics (null = all orgs, [] = none). */
  async listForOrgs(params: { organizationIds: string[] | null; since?: Date }): Promise<CareLoop[]> {
    if (params.organizationIds && params.organizationIds.length === 0) return [];
    const conditions = [];
    if (params.organizationIds) conditions.push(inArray(careLoops.organizationId, params.organizationIds));
    if (params.since) conditions.push(sql`${careLoops.createdAt} >= ${params.since}`);
    return db
      .select()
      .from(careLoops)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(careLoops.createdAt));
  }

  /** Loops closed on verified evidence since `since` (the daily receipt reads these), oldest close first. */
  async listClosedVerifiedSince(since: Date, limit = 500): Promise<CareLoop[]> {
    return db
      .select()
      .from(careLoops)
      .where(and(eq(careLoops.status, 'closed_verified'), sql`${careLoops.closedAt} >= ${since}`))
      .orderBy(asc(careLoops.closedAt))
      .limit(limit);
  }

  /**
   * Due loops of enrolled (not opted-out) patients, oldest check first. A
   * patient an admin stopped all outreach for (0123) is skipped like an opt-out:
   * the stop cancels their loops, and this keeps any loop added later idle.
   * That filter is a separate read that fails open, so it can never stop the
   * sweep for everyone.
   */
  async listDue(now: Date, limit: number): Promise<CareLoop[]> {
    const rows = await db
      .select({ loop: careLoops })
      .from(careLoops)
      .innerJoin(patients, eq(careLoops.patientId, patients.id))
      .where(
        and(
          inArray(careLoops.status, WORKABLE_LOOP_STATUSES),
          lte(careLoops.nextCheckAt, now),
          isNull(patients.optOutAt)
        )
      )
      .orderBy(asc(careLoops.nextCheckAt))
      .limit(limit);
    return withoutStoppedPatients(rows.map((r) => r.loop));
  }

  /**
   * Claim a due loop for one worker pass: bump `version` and push
   * `next_check_at` to `leaseUntil` so a concurrent runner neither sees it as
   * due nor wins the version race. Returns null when another runner won.
   */
  async claimForWork(id: string, expectedVersion: number, leaseUntil: Date): Promise<CareLoop | null> {
    const [row] = await db
      .update(careLoops)
      .set({ version: sql`${careLoops.version} + 1`, nextCheckAt: leaseUntil, updatedAt: new Date() })
      .where(
        and(
          eq(careLoops.id, id),
          eq(careLoops.version, expectedVersion),
          inArray(careLoops.status, WORKABLE_LOOP_STATUSES)
        )
      )
      .returning();
    return row ?? null;
  }

  /** Single writer only (care-loop-state.ts). CAS on (status, version). */
  async setStatusCas(
    id: string,
    params: {
      expectedStatus: CareLoopStatus;
      expectedVersion: number;
      to: CareLoopStatus;
      at: Date;
      closure?: CareLoopClosure | null;
      handoffActionId?: string | null;
      incrementReopen?: boolean;
      owner?: NewCareLoop['owner'];
      nextCheckAt?: Date | null;
      closedAt?: Date | null;
      details?: Record<string, unknown>;
    }
  ): Promise<CareLoop | null> {
    const patch: Record<string, unknown> = {
      status: params.to,
      version: sql`${careLoops.version} + 1`,
      statusChangedAt: params.at,
      updatedAt: params.at,
    };
    if (params.closure !== undefined) patch.closure = params.closure;
    if (params.handoffActionId !== undefined) patch.handoffActionId = params.handoffActionId;
    if (params.incrementReopen) patch.reopenCount = sql`${careLoops.reopenCount} + 1`;
    if (params.owner !== undefined) patch.owner = params.owner;
    if (params.nextCheckAt !== undefined) patch.nextCheckAt = params.nextCheckAt;
    if (params.closedAt !== undefined) patch.closedAt = params.closedAt;
    if (params.details !== undefined) patch.details = params.details;
    const [row] = await db
      .update(careLoops)
      .set(patch)
      .where(
        and(
          eq(careLoops.id, id),
          eq(careLoops.status, params.expectedStatus),
          eq(careLoops.version, params.expectedVersion)
        )
      )
      .returning();
    return row ?? null;
  }

  /** Single writer only (care-loop-state.ts). CAS replace of `details`. */
  async patchDetailsCas(
    id: string,
    expectedVersion: number,
    details: Record<string, unknown>,
    at: Date
  ): Promise<CareLoop | null> {
    const [row] = await db
      .update(careLoops)
      .set({ details, version: sql`${careLoops.version} + 1`, updatedAt: at })
      .where(and(eq(careLoops.id, id), eq(careLoops.version, expectedVersion)))
      .returning();
    return row ?? null;
  }

  /**
   * Single writer only (care-loop-state.ts). Atomic append to `attempts` (no
   * version check: an attempt log entry is additive and never lost to a race),
   * optionally moving `next_check_at` and linking a coordinator request.
   */
  async appendAttempt(
    id: string,
    attempt: CareLoopAttempt,
    opts: { nextCheckAt?: Date | null; coordinatorRequestId?: string | null; at: Date }
  ): Promise<CareLoop | null> {
    const patch: Record<string, unknown> = {
      attempts: sql`${careLoops.attempts} || ${JSON.stringify([attempt])}::jsonb`,
      updatedAt: opts.at,
    };
    if (opts.nextCheckAt !== undefined) patch.nextCheckAt = opts.nextCheckAt;
    if (opts.coordinatorRequestId !== undefined) patch.coordinatorRequestId = opts.coordinatorRequestId;
    const [row] = await db.update(careLoops).set(patch).where(eq(careLoops.id, id)).returning();
    return row ?? null;
  }

  /** Single writer only (care-loop-state.ts). */
  async incrementPatientAsks(id: string, at: Date): Promise<CareLoop | null> {
    const [row] = await db
      .update(careLoops)
      .set({ patientAsks: sql`${careLoops.patientAsks} + 1`, updatedAt: at })
      .where(eq(careLoops.id, id))
      .returning();
    return row ?? null;
  }
}

export const careLoopRepository = new CareLoopRepository();
