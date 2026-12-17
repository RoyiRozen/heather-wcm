/**
 * Live call supervision tables (0125, FEATURE_LIVE_CALL_SUPERVISION). The real
 * CallSupervisionStore (packages/triage/src/call-supervision/store.ts).
 *
 * ONE WRITER: packages/triage/src/call-supervision/state.ts is the only module
 * that may call the write methods below. The grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every write is a single statement:
 *   - inserts: ON CONFLICT DO NOTHING (the unique and partial unique indexes)
 *     → null;
 *   - state changes: UPDATE ... WHERE id AND <state> IN (...) AND version
 *     RETURNING, version + 1 in SQL; the answer and timeout writes carry the
 *     deadline comparison in the same statement, so exactly one wins;
 *   - claims: WHERE <column> IS NULL (routing re-claims a stale claim);
 *     touches and claims never bump version;
 *   - turns: a revision-gated upsert (a stale or duplicate turn is not applied).
 * Unknown (or non-uuid) ids return null and never throw. Nothing here logs.
 */
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, max, ne, notInArray, or, sql } from 'drizzle-orm';
import {
  callSupervisionCalls,
  callSupervisionEvents,
  callSupervisionHandoffs,
  callSupervisionQuestions,
  callSupervisionTurns,
  db,
  type CallSupervisionCallRow,
  type CallSupervisionEventRow,
  type CallSupervisionHandoffRow,
  type CallSupervisionQuestionRow,
  type CallSupervisionTurnRow,
  type NewCallSupervisionCallRow,
  type NewCallSupervisionEventRow,
  type NewCallSupervisionHandoffRow,
  type NewCallSupervisionQuestionRow,
  type NewCallSupervisionTurnRow,
  type SupervisedCallLifecycle,
} from '../db';

// A storage file never imports packages/triage, so these lists are restated;
// they must match packages/common/src/call-supervision/types.ts.
const TERMINAL: SupervisedCallLifecycle[] = ['completed', 'no_answer', 'busy', 'failed', 'canceled'];
type QuestionState = 'pending' | 'answered' | 'expired' | 'cancelled';
type HandoffState = 'awaiting_acknowledgement' | 'acknowledged' | 'closed';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const calls = callSupervisionCalls;
const turns = callSupervisionTurns;
const questions = callSupervisionQuestions;
const handoffs = callSupervisionHandoffs;
const events = callSupervisionEvents;

function isUuid(id: string): boolean {
  return typeof id === 'string' && UUID_RE.test(id);
}

function without<T extends object>(patch: T, keys: readonly string[]): T {
  const out = { ...patch } as Record<string, unknown>;
  for (const key of keys) delete out[key];
  return out as T;
}

const IMMUTABLE = ['id', 'organizationId', 'patientId', 'callId', 'version', 'createdAt'] as const;

export type SupervisionTurnUpsert = NewCallSupervisionTurnRow & {
  callId: string;
  turnKey: string;
  cursor: number;
  revision: number;
  finalizedAt: Date;
};

export class CallSupervisionRepository {
  // ───────────────────────────────────────── writes (state.ts ONLY)

  async insertSupervisedCall(row: NewCallSupervisionCallRow): Promise<CallSupervisionCallRow | null> {
    const [inserted] = await db.insert(calls).values(row).onConflictDoNothing().returning();
    return inserted ?? null;
  }

  async updateSupervisedCallCas(
    id: string,
    expect: { lifecycles: readonly SupervisedCallLifecycle[]; version: number },
    patch: Partial<NewCallSupervisionCallRow>
  ): Promise<CallSupervisionCallRow | null> {
    if (!isUuid(id) || expect.lifecycles.length === 0) return null;
    const [row] = await db
      .update(calls)
      .set({ ...without(patch, IMMUTABLE), version: sql`${calls.version} + 1`, updatedAt: patch.updatedAt ?? new Date() })
      .where(and(eq(calls.id, id), inArray(calls.lifecycle, [...expect.lifecycles]), eq(calls.version, expect.version)))
      .returning();
    return row ?? null;
  }

  async touchSupervisedCallMedia(id: string, at: Date): Promise<CallSupervisionCallRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(calls)
      .set({ mediaLastSeenAt: at })
      .where(and(eq(calls.id, id), notInArray(calls.lifecycle, TERMINAL), eq(calls.mediaState, 'connected')))
      .returning();
    return row ?? null;
  }

  async upsertSupervisionTurn(row: SupervisionTurnUpsert): Promise<CallSupervisionTurnRow | null> {
    if (!isUuid(row.callId)) return null;
    const [stored] = await db
      .insert(turns)
      .values(row)
      .onConflictDoUpdate({
        target: [turns.callId, turns.turnKey],
        set: {
          cursor: sql`excluded.cursor`,
          text: sql`excluded.text`,
          revision: sql`excluded.revision`,
          interrupted: sql`excluded.interrupted`,
          finalizedAt: sql`excluded.finalized_at`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`${turns.revision} < excluded.revision`,
      })
      .returning();
    return stored ?? null;
  }

  async insertSupervisionQuestion(row: NewCallSupervisionQuestionRow): Promise<CallSupervisionQuestionRow | null> {
    const [inserted] = await db.insert(questions).values(row).onConflictDoNothing().returning();
    return inserted ?? null;
  }

  async updateSupervisionQuestionCas(
    id: string,
    expect: { states: readonly QuestionState[]; version: number },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id) || expect.states.length === 0) return null;
    const [row] = await db
      .update(questions)
      .set({ ...without(patch, IMMUTABLE), version: sql`${questions.version} + 1`, updatedAt: patch.updatedAt ?? new Date() })
      .where(and(eq(questions.id, id), inArray(questions.state, [...expect.states]), eq(questions.version, expect.version)))
      .returning();
    return row ?? null;
  }

  async answerSupervisionQuestionCas(
    id: string,
    expect: { version: number; now: Date },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(questions)
      .set({ ...without(patch, IMMUTABLE), version: sql`${questions.version} + 1`, updatedAt: patch.updatedAt ?? expect.now })
      .where(
        and(
          eq(questions.id, id),
          eq(questions.state, 'pending'),
          eq(questions.version, expect.version),
          gt(questions.deadlineAt, expect.now),
          // Never on a call the care team is ending: the same statement checks it.
          sql`NOT EXISTS (SELECT 1 FROM "call_supervision_calls" AS "frozen_call" WHERE "frozen_call"."id" = "call_supervision_questions"."call_id" AND "frozen_call"."actions_frozen_at" IS NOT NULL)`
        )
      )
      .returning();
    return row ?? null;
  }

  async expireSupervisionQuestionCas(id: string, now: Date): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(questions)
      .set({ state: 'expired', expiredAt: now, version: sql`${questions.version} + 1`, updatedAt: now })
      .where(and(eq(questions.id, id), eq(questions.state, 'pending'), lte(questions.deadlineAt, now)))
      .returning();
    return row ?? null;
  }

  async claimSupervisionQuestionDeliveryCas(id: string, at: Date, kind: 'answer' | 'fallback'): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(questions)
      .set({ deliveredAt: at, deliveryKind: kind })
      .where(
        and(
          eq(questions.id, id),
          isNull(questions.deliveredAt),
          inArray(questions.state, ['answered', 'expired']),
          // Nothing is handed to a call the care team is ending (End Call froze it).
          sql`NOT EXISTS (SELECT 1 FROM "call_supervision_calls" AS "frozen_call" WHERE "frozen_call"."id" = "call_supervision_questions"."call_id" AND "frozen_call"."actions_frozen_at" IS NOT NULL)`
        )
      )
      .returning();
    return row ?? null;
  }

  async setSupervisionQuestionRelayCas(id: string, position: number): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(questions)
      .set({ relayPosition: position })
      .where(and(eq(questions.id, id), isNull(questions.relayPosition)))
      .returning();
    return row ?? null;
  }

  async claimSupervisionQuestionRoutingCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(questions)
      .set({ routedClaimedAt: now })
      .where(
        and(
          eq(questions.id, id),
          isNull(questions.routedPendingItemId),
          inArray(questions.state, ['expired', 'cancelled']),
          or(isNull(questions.routedClaimedAt), lt(questions.routedClaimedAt, staleBefore))
        )
      )
      .returning();
    return row ?? null;
  }

  async completeSupervisionQuestionRoutingCas(id: string, pendingItemId: string, at: Date): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id) || !isUuid(pendingItemId)) return null;
    const [row] = await db
      .update(questions)
      .set({ routedPendingItemId: pendingItemId, routedAt: at })
      .where(and(eq(questions.id, id), isNull(questions.routedPendingItemId)))
      .returning();
    return row ?? null;
  }

  async insertSupervisionHandoff(row: NewCallSupervisionHandoffRow): Promise<CallSupervisionHandoffRow | null> {
    const [inserted] = await db.insert(handoffs).values(row).onConflictDoNothing().returning();
    return inserted ?? null;
  }

  async updateSupervisionHandoffCas(
    id: string,
    expect: { states: readonly HandoffState[]; version: number },
    patch: Partial<NewCallSupervisionHandoffRow>
  ): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id) || expect.states.length === 0) return null;
    const [row] = await db
      .update(handoffs)
      .set({ ...without(patch, IMMUTABLE), version: sql`${handoffs.version} + 1`, updatedAt: patch.updatedAt ?? new Date() })
      .where(and(eq(handoffs.id, id), inArray(handoffs.state, [...expect.states]), eq(handoffs.version, expect.version)))
      .returning();
    return row ?? null;
  }

  async claimSupervisionHandoffFollowUpCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(handoffs)
      .set({ followUpClaimedAt: now })
      .where(
        and(
          eq(handoffs.id, id),
          isNull(handoffs.followUpPendingItemId),
          ne(handoffs.state, 'closed'),
          or(isNull(handoffs.followUpClaimedAt), lt(handoffs.followUpClaimedAt, staleBefore))
        )
      )
      .returning();
    return row ?? null;
  }

  async completeSupervisionHandoffFollowUpCas(id: string, pendingItemId: string, _at: Date): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id) || !isUuid(pendingItemId)) return null;
    const [row] = await db
      .update(handoffs)
      .set({ followUpPendingItemId: pendingItemId })
      .where(and(eq(handoffs.id, id), isNull(handoffs.followUpPendingItemId)))
      .returning();
    return row ?? null;
  }

  async claimSupervisionHandoffNotifyCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(handoffs)
      .set({ notifyClaimedAt: now })
      .where(
        and(
          eq(handoffs.id, id),
          isNull(handoffs.notifiedAt),
          or(isNull(handoffs.notifyClaimedAt), lt(handoffs.notifyClaimedAt, staleBefore))
        )
      )
      .returning();
    return row ?? null;
  }

  async completeSupervisionHandoffNotifyCas(id: string, at: Date): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(handoffs)
      .set({ notifiedAt: at })
      .where(and(eq(handoffs.id, id), isNull(handoffs.notifiedAt)))
      .returning();
    return row ?? null;
  }

  async insertSupervisionEvent(row: NewCallSupervisionEventRow): Promise<void> {
    await db.insert(events).values(row);
  }

  async purgeSupervisionTranscriptCas(callId: string, at: Date): Promise<{ call: CallSupervisionCallRow; turnsDeleted: number } | null> {
    if (!isUuid(callId)) return null;
    return db.transaction(async (tx) => {
      const [call] = await tx
        .update(calls)
        .set({ transcriptState: 'purged', transcriptPurgedAt: at, reportedOutcome: null, version: sql`${calls.version} + 1`, updatedAt: at })
        .where(and(eq(calls.id, callId), ne(calls.transcriptState, 'purged')))
        .returning();
      if (!call) return null;
      const deleted = await tx.delete(turns).where(eq(turns.callId, callId)).returning({ id: turns.id });
      return { call, turnsDeleted: deleted.length };
    });
  }

  // ───────────────────────────────────────── reads

  async findSupervisedCallById(id: string): Promise<CallSupervisionCallRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(calls).where(eq(calls.id, id)).limit(1);
    return row ?? null;
  }

  async findSupervisedCallByCallSid(callSid: string): Promise<CallSupervisionCallRow | null> {
    if (typeof callSid !== 'string' || callSid.length === 0 || callSid.length > 64) return null;
    const [row] = await db.select().from(calls).where(eq(calls.callSid, callSid)).orderBy(desc(calls.createdAt)).limit(1);
    return row ?? null;
  }

  async findLatestSupervisedCallForWorkItem(workItemType: string, workItemId: string): Promise<CallSupervisionCallRow | null> {
    if (!isUuid(workItemId)) return null;
    const [row] = await db
      .select()
      .from(calls)
      .where(and(eq(calls.workItemType, workItemType), eq(calls.workItemId, workItemId)))
      .orderBy(desc(calls.attemptNumber))
      .limit(1);
    return row ?? null;
  }

  async listSupervisedCallsForPatient(patientId: string, limit: number): Promise<CallSupervisionCallRow[]> {
    if (!isUuid(patientId)) return [];
    return db
      .select()
      .from(calls)
      .where(eq(calls.patientId, patientId))
      .orderBy(desc(calls.createdAt), desc(calls.id))
      .limit(Math.min(Math.max(limit, 1), 50));
  }

  async maxSupervisionTurnCursor(callId: string): Promise<number> {
    if (!isUuid(callId)) return 0;
    const [row] = await db.select({ value: max(turns.cursor) }).from(turns).where(eq(turns.callId, callId));
    return Number(row?.value ?? 0);
  }

  async maxSupervisionTurnPosition(callId: string): Promise<number> {
    if (!isUuid(callId)) return 0;
    const [row] = await db.select({ value: max(turns.position) }).from(turns).where(eq(turns.callId, callId));
    return Number(row?.value ?? 0);
  }

  async listSupervisionTurns(callId: string, afterCursor: number, limit: number): Promise<CallSupervisionTurnRow[]> {
    if (!isUuid(callId)) return [];
    return db
      .select()
      .from(turns)
      .where(and(eq(turns.callId, callId), gt(turns.cursor, Math.max(0, Math.floor(afterCursor)))))
      .orderBy(asc(turns.cursor))
      .limit(Math.min(Math.max(limit, 1), 500));
  }

  async findSupervisionQuestionById(id: string): Promise<CallSupervisionQuestionRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(questions).where(eq(questions.id, id)).limit(1);
    return row ?? null;
  }

  async listSupervisionQuestionsForCall(callId: string): Promise<CallSupervisionQuestionRow[]> {
    if (!isUuid(callId)) return [];
    return db.select().from(questions).where(eq(questions.callId, callId)).orderBy(asc(questions.sequence));
  }

  async listDueSupervisionQuestions(now: Date, limit: number): Promise<CallSupervisionQuestionRow[]> {
    return db
      .select()
      .from(questions)
      .where(and(eq(questions.state, 'pending'), lte(questions.deadlineAt, now)))
      .orderBy(asc(questions.deadlineAt))
      .limit(limit);
  }

  async listUnroutedSupervisionQuestions(staleBefore: Date, limit: number): Promise<CallSupervisionQuestionRow[]> {
    return db
      .select()
      .from(questions)
      .where(
        and(
          inArray(questions.state, ['expired', 'cancelled']),
          isNull(questions.routedPendingItemId),
          or(isNull(questions.routedClaimedAt), lt(questions.routedClaimedAt, staleBefore))
        )
      )
      .orderBy(asc(questions.updatedAt))
      .limit(limit);
  }

  async findSupervisionHandoffById(id: string): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(handoffs).where(eq(handoffs.id, id)).limit(1);
    return row ?? null;
  }

  async findSupervisionHandoffByCallId(callId: string): Promise<CallSupervisionHandoffRow | null> {
    if (!isUuid(callId)) return null;
    const [row] = await db.select().from(handoffs).where(eq(handoffs.callId, callId)).limit(1);
    return row ?? null;
  }

  async listUnnotifiedSupervisionHandoffs(staleBefore: Date, limit: number): Promise<CallSupervisionHandoffRow[]> {
    return db
      .select()
      .from(handoffs)
      .where(and(isNull(handoffs.notifiedAt), or(isNull(handoffs.notifyClaimedAt), lt(handoffs.notifyClaimedAt, staleBefore))))
      .orderBy(asc(handoffs.createdAt))
      .limit(limit);
  }

  async listOpenSupervisedCalls(limit: number): Promise<CallSupervisionCallRow[]> {
    return db
      .select()
      .from(calls)
      .where(and(notInArray(calls.lifecycle, TERMINAL), isNull(calls.observedOutcome)))
      .orderBy(asc(calls.updatedAt))
      .limit(limit);
  }

  async listSupervisedCallsNeedingHandoff(limit: number): Promise<CallSupervisionCallRow[]> {
    const rows = await db
      .select({ call: calls })
      .from(calls)
      .leftJoin(handoffs, eq(handoffs.callId, calls.id))
      .where(and(isNull(handoffs.id), or(inArray(calls.lifecycle, TERMINAL), sql`${calls.observedOutcome} IS NOT NULL`)))
      .orderBy(asc(calls.updatedAt))
      .limit(limit);
    return rows.map((r) => r.call);
  }

  async listPurgeableSupervisedCalls(endedBefore: Date, limit: number): Promise<CallSupervisionCallRow[]> {
    return db
      .select()
      .from(calls)
      .where(
        and(
          or(inArray(calls.lifecycle, TERMINAL), sql`${calls.observedOutcome} IS NOT NULL`),
          ne(calls.transcriptState, 'purged'),
          // Bound as the UTC ISO string every timestamp column holds (a raw Date
          // would be formatted in the process time zone and shift the cutoff).
          sql`COALESCE(${calls.endedAt}, ${calls.observedOutcomeAt}, ${calls.updatedAt}) < ${endedBefore.toISOString()}`
        )
      )
      .orderBy(asc(calls.updatedAt))
      .limit(limit);
  }

  async listSupervisionEventsForCall(callId: string, limit: number): Promise<CallSupervisionEventRow[]> {
    if (!isUuid(callId)) return [];
    return db.select().from(events).where(eq(events.callId, callId)).orderBy(asc(events.at)).limit(Math.min(Math.max(limit, 1), 500));
  }
}

export const callSupervisionRepository = new CallSupervisionRepository();
