/**
 * Heather action ledger storage (0105 ADD-A1, FEATURE_ED_TRANSITIONS).
 *
 * `insert` is used ONLY by packages/triage/src/heather-actions.ts
 * `recordHeatherAction` (the single insert path). Never call `insert` from a
 * route or any other module — go through `recordHeatherAction` /
 * `proposeAction` so kind/actor/outcome validation and the handoff invariants
 * (a non-empty `proposedAction` and a listed `reason`) are enforced in one
 * place.
 */
import { and, desc, asc, eq, gte, isNull, isNotNull, lte } from 'drizzle-orm';
import {
  db,
  heatherActions,
  patients,
  type HeatherAction,
  type HeatherActionKind,
  type HeatherActionOutcome,
  type HeatherActionRefType,
  type NewHeatherAction,
} from '../db';

class HeatherActionRepository {
  /** THE single insert path. Only packages/triage/src/heather-actions.ts may call this. */
  async insert(data: NewHeatherAction): Promise<HeatherAction> {
    const [row] = await db.insert(heatherActions).values(data).returning();
    return row;
  }

  async getById(id: string): Promise<HeatherAction | undefined> {
    const [row] = await db.select().from(heatherActions).where(eq(heatherActions.id, id)).limit(1);
    return row;
  }

  async listForPatient(
    patientId: string,
    range?: { from?: Date; to?: Date }
  ): Promise<HeatherAction[]> {
    const conditions = [eq(heatherActions.patientId, patientId)];
    if (range?.from) conditions.push(gte(heatherActions.at, range.from));
    if (range?.to) conditions.push(lte(heatherActions.at, range.to));
    return db
      .select()
      .from(heatherActions)
      .where(and(...conditions))
      .orderBy(asc(heatherActions.at));
  }

  /** Open handoffs (kind=handoff, promise not yet kept) for patients in an org. */
  async listOpenHandoffsForOrg(orgId: string): Promise<HeatherAction[]> {
    return db
      .select({
        id: heatherActions.id,
        patientId: heatherActions.patientId,
        transcriptId: heatherActions.transcriptId,
        at: heatherActions.at,
        kind: heatherActions.kind,
        actor: heatherActions.actor,
        summary: heatherActions.summary,
        refType: heatherActions.refType,
        refId: heatherActions.refId,
        outcome: heatherActions.outcome,
        verification: heatherActions.verification,
        reason: heatherActions.reason,
        proposedAction: heatherActions.proposedAction,
        promisedToPatientAt: heatherActions.promisedToPatientAt,
        promiseKeptAt: heatherActions.promiseKeptAt,
        approvalRequired: heatherActions.approvalRequired,
        approvedAt: heatherActions.approvedAt,
        approvedByUserId: heatherActions.approvedByUserId,
        executedAt: heatherActions.executedAt,
        executionRef: heatherActions.executionRef,
        execution: heatherActions.execution,
        actorType: heatherActions.actorType,
        activityType: heatherActions.activityType,
        startedAt: heatherActions.startedAt,
        endedAt: heatherActions.endedAt,
        linkedTurnRefs: heatherActions.linkedTurnRefs,
        consentFlags: heatherActions.consentFlags,
        createdAt: heatherActions.createdAt,
      })
      .from(heatherActions)
      .innerJoin(patients, eq(heatherActions.patientId, patients.id))
      .where(
        and(
          eq(heatherActions.kind, 'handoff' as HeatherActionKind),
          isNull(heatherActions.promiseKeptAt),
          eq(patients.organizationId, orgId)
        )
      )
      .orderBy(asc(heatherActions.at));
  }

  /** Rows awaiting a one-tap approval (G7) for patients in an org. */
  async listAwaitingApprovalForOrg(orgId: string): Promise<HeatherAction[]> {
    return db
      .select({
        id: heatherActions.id,
        patientId: heatherActions.patientId,
        transcriptId: heatherActions.transcriptId,
        at: heatherActions.at,
        kind: heatherActions.kind,
        actor: heatherActions.actor,
        summary: heatherActions.summary,
        refType: heatherActions.refType,
        refId: heatherActions.refId,
        outcome: heatherActions.outcome,
        verification: heatherActions.verification,
        reason: heatherActions.reason,
        proposedAction: heatherActions.proposedAction,
        promisedToPatientAt: heatherActions.promisedToPatientAt,
        promiseKeptAt: heatherActions.promiseKeptAt,
        approvalRequired: heatherActions.approvalRequired,
        approvedAt: heatherActions.approvedAt,
        approvedByUserId: heatherActions.approvedByUserId,
        executedAt: heatherActions.executedAt,
        executionRef: heatherActions.executionRef,
        execution: heatherActions.execution,
        actorType: heatherActions.actorType,
        activityType: heatherActions.activityType,
        startedAt: heatherActions.startedAt,
        endedAt: heatherActions.endedAt,
        linkedTurnRefs: heatherActions.linkedTurnRefs,
        consentFlags: heatherActions.consentFlags,
        createdAt: heatherActions.createdAt,
      })
      .from(heatherActions)
      .innerJoin(patients, eq(heatherActions.patientId, patients.id))
      .where(
        and(
          eq(heatherActions.approvalRequired, true),
          eq(heatherActions.outcome, 'awaiting_approval' as HeatherActionOutcome),
          eq(patients.organizationId, orgId)
        )
      )
      .orderBy(asc(heatherActions.at));
  }

  /** Every action linked to one ref, newest first (care-loop proposals and ledger lines). */
  async listByRef(refType: HeatherActionRefType, refId: string): Promise<HeatherAction[]> {
    return db
      .select()
      .from(heatherActions)
      .where(and(eq(heatherActions.refType, refType), eq(heatherActions.refId, refId)))
      .orderBy(desc(heatherActions.at));
  }

  async findHandoffsByRef(refType: HeatherActionRefType, refId: string): Promise<HeatherAction[]> {
    return db
      .select()
      .from(heatherActions)
      .where(
        and(
          eq(heatherActions.kind, 'handoff' as HeatherActionKind),
          eq(heatherActions.refType, refType),
          eq(heatherActions.refId, refId)
        )
      )
      .orderBy(asc(heatherActions.at));
  }

  /** Sets promise_kept_at exactly once — WHERE promise_kept_at IS NULL. */
  async setPromiseKept(id: string, at: Date): Promise<HeatherAction | undefined> {
    const [row] = await db
      .update(heatherActions)
      .set({ promiseKeptAt: at })
      .where(and(eq(heatherActions.id, id), isNull(heatherActions.promiseKeptAt)))
      .returning();
    return row;
  }

  /**
   * Handoffs where Heather told the patient a person would follow up and
   * nobody has closed it yet — the promise-at-risk sweep's candidate set.
   * Not org-scoped: the sweep is a cron pass over everything, and the
   * notification it raises carries the org on its payload.
   */
  async listOpenPromisedHandoffs(): Promise<HeatherAction[]> {
    return db
      .select()
      .from(heatherActions)
      .where(
        and(
          eq(heatherActions.kind, 'handoff' as HeatherActionKind),
          isNotNull(heatherActions.promisedToPatientAt),
          isNull(heatherActions.promiseKeptAt)
        )
      )
      .orderBy(asc(heatherActions.promisedToPatientAt));
  }

  /**
   * Sets `promise_kept_at` on every open handoff linked to one ref, in one
   * statement. `WHERE promise_kept_at IS NULL` makes it exactly-once: a
   * handoff already marked kept keeps its first stamp.
   *
   * This is the DB half of `markPromiseKept` (packages/triage/src/
   * heather-actions.ts). Storage cannot import triage, so the close paths that
   * live here — the pending-item close and the escalation review/confirm —
   * call this directly, and `markPromiseKept` calls it too. One update, one
   * rule, two entry points; there is no second close path.
   *
   * Returns the rows it stamped (empty when there was nothing open).
   */
  async setPromiseKeptByRef(
    refType: HeatherActionRefType,
    refId: string,
    at: Date = new Date()
  ): Promise<HeatherAction[]> {
    return db
      .update(heatherActions)
      .set({ promiseKeptAt: at })
      .where(
        and(
          eq(heatherActions.kind, 'handoff' as HeatherActionKind),
          eq(heatherActions.refType, refType),
          eq(heatherActions.refId, refId),
          isNull(heatherActions.promiseKeptAt)
        )
      )
      .returning();
  }

  /** CAS: only succeeds while outcome is still 'awaiting_approval'. */
  async setApproval(id: string, userId: string, at: Date): Promise<HeatherAction | undefined> {
    const [row] = await db
      .update(heatherActions)
      .set({ approvedAt: at, approvedByUserId: userId, outcome: 'approved' as HeatherActionOutcome })
      .where(
        and(
          eq(heatherActions.id, id),
          eq(heatherActions.outcome, 'awaiting_approval' as HeatherActionOutcome)
        )
      )
      .returning();
    return row;
  }

  /** CAS: only succeeds while executed_at is still null. */
  async setExecuted(
    id: string,
    ref: string,
    outcome: HeatherActionOutcome,
    at: Date
  ): Promise<HeatherAction | undefined> {
    const [row] = await db
      .update(heatherActions)
      .set({ executedAt: at, executionRef: ref, outcome })
      .where(and(eq(heatherActions.id, id), isNull(heatherActions.executedAt)))
      .returning();
    return row;
  }

  /**
   * Record what a CLAIMED execution produced (the claim is setExecuted, which
   * stamps executed_at). Only updates rows already claimed, so it can never
   * mark an unexecuted proposal done.
   */
  async setExecutionResult(
    id: string,
    ref: string,
    outcome: HeatherActionOutcome,
    execution?: Record<string, unknown>
  ): Promise<HeatherAction | undefined> {
    const [row] = await db
      .update(heatherActions)
      .set({ executionRef: ref, outcome, ...(execution ? { execution } : {}) })
      .where(and(eq(heatherActions.id, id), isNotNull(heatherActions.executedAt)))
      .returning();
    return row;
  }

  /** Approved but not yet executed — the coordinator placement sweep picks these up. */
  async listApprovedUnexecuted(): Promise<HeatherAction[]> {
    return db
      .select()
      .from(heatherActions)
      .where(
        and(
          isNotNull(heatherActions.approvedAt),
          isNull(heatherActions.executedAt)
        )
      )
      .orderBy(asc(heatherActions.approvedAt));
  }

  /** Count of actions by kind for an org within a window — feeds the pathway scoreboard's minutes-saved tile. */
  async sumByKindForOrg(
    orgId: string,
    from: Date,
    to: Date
  ): Promise<Array<{ kind: HeatherActionKind; count: number }>> {
    const rows = await db
      .select({ kind: heatherActions.kind })
      .from(heatherActions)
      .innerJoin(patients, eq(heatherActions.patientId, patients.id))
      .where(
        and(
          eq(patients.organizationId, orgId),
          gte(heatherActions.at, from),
          lte(heatherActions.at, to)
        )
      );
    const counts = new Map<HeatherActionKind, number>();
    for (const row of rows) {
      const kind = row.kind as HeatherActionKind;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    return [...counts.entries()].map(([kind, count]) => ({ kind, count }));
  }
}

export const heatherActionRepository = new HeatherActionRepository();
