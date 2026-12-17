/**
 * An in-memory CallSupervisionStore with the database's rules: the unique
 * indexes (one attempt row per work item and attempt, one turn per key and per
 * cursor, one question per sequence, ONE pending question per call, one
 * handoff per call), compare-and-set on lifecycle/state and version, version
 * + 1 on updates and never on touches or claims. Used by the state, live
 * session, sweep and route tests and by the simulation. NEVER imported by
 * production code. Ids are deterministic uuid-shaped strings so a run is
 * byte-identical.
 */
import { TERMINAL_LIFECYCLES } from './types';
import type { CallLifecycle, HandoffState, QuestionState } from './types';
import type {
  CallSupervisionCallRow,
  CallSupervisionEventRow,
  CallSupervisionHandoffRow,
  CallSupervisionQuestionRow,
  CallSupervisionStore,
  CallSupervisionTurnRow,
  NewCallSupervisionCallRow,
  NewCallSupervisionEventRow,
  NewCallSupervisionHandoffRow,
  NewCallSupervisionQuestionRow,
  SupervisionTurnWrite,
} from './store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripUndefined<T extends object>(patch: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(patch)) if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  return out;
}

const clone = <T>(row: T): T => (row === null || row === undefined ? row : (JSON.parse(JSON.stringify(row), revive) as T));

/** JSON round-trip that turns ISO strings in *At / *_at style keys back into Dates (copies on every read). */
function revive(key: string, value: unknown): unknown {
  if (typeof value === 'string' && /At$/.test(key) && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value);
  return value;
}

export interface MemoryStoreOptions {
  /** Id prefix block (kept uuid-shaped). */
  idSeed?: number;
  /** Clock used for createdAt/updatedAt defaults when a row does not carry them. */
  now?: () => Date;
}

export class MemoryCallSupervisionStore implements CallSupervisionStore {
  readonly calls = new Map<string, CallSupervisionCallRow>();
  readonly turns = new Map<string, CallSupervisionTurnRow>();
  readonly questions = new Map<string, CallSupervisionQuestionRow>();
  readonly handoffs = new Map<string, CallSupervisionHandoffRow>();
  readonly events: CallSupervisionEventRow[] = [];
  /** Test seam: make the next write throw (a database error). */
  failNextWrite = false;
  /** Test seam: count of writes, by method. */
  readonly writes: Record<string, number> = {};
  private counter: number;
  private readonly now: () => Date;

  constructor(opts: MemoryStoreOptions = {}) {
    this.counter = (opts.idSeed ?? 0) * 100_000;
    this.now = opts.now ?? (() => new Date('2026-11-08T15:00:00.000Z'));
  }

  nextId(): string {
    this.counter += 1;
    return `00000000-0000-4000-a000-${this.counter.toString(16).padStart(12, '0')}`;
  }

  private write(method: string): void {
    this.writes[method] = (this.writes[method] ?? 0) + 1;
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('database unavailable');
    }
  }

  // ── calls ──
  insertSupervisedCall = async (row: NewCallSupervisionCallRow): Promise<CallSupervisionCallRow | null> => {
    this.write('insertSupervisedCall');
    for (const other of this.calls.values()) {
      if (other.workItemType === row.workItemType && other.workItemId === row.workItemId && other.attemptNumber === (row.attemptNumber ?? 1)) return null;
    }
    const at = row.createdAt ?? this.now();
    const filled: CallSupervisionCallRow = {
      id: row.id ?? this.nextId(),
      organizationId: row.organizationId,
      patientId: row.patientId,
      workItemType: row.workItemType,
      workItemId: row.workItemId,
      workflowKey: row.workflowKey,
      workflowVersion: row.workflowVersion,
      synthetic: row.synthetic ?? false,
      attemptNumber: row.attemptNumber ?? 1,
      counterpartyLabel: row.counterpartyLabel,
      counterpartyKind: row.counterpartyKind,
      ownerUserId: row.ownerUserId ?? null,
      callSid: row.callSid ?? null,
      streamSid: row.streamSid ?? null,
      lifecycle: row.lifecycle ?? 'requested',
      lifecycleSource: row.lifecycleSource ?? null,
      mediaState: row.mediaState ?? 'not_connected',
      mediaLastSeenAt: row.mediaLastSeenAt ?? null,
      mediaEndReason: row.mediaEndReason ?? null,
      startedAt: row.startedAt ?? null,
      answeredAt: row.answeredAt ?? null,
      endedAt: row.endedAt ?? null,
      endRequestedAt: row.endRequestedAt ?? null,
      endRequestedByUserId: row.endRequestedByUserId ?? null,
      endRequestKey: row.endRequestKey ?? null,
      endReason: row.endReason ?? null,
      endAttempts: row.endAttempts ?? 0,
      endLastError: row.endLastError ?? null,
      actionsFrozenAt: row.actionsFrozenAt ?? null,
      observedOutcome: row.observedOutcome ?? null,
      observedOutcomeAt: row.observedOutcomeAt ?? null,
      reportedOutcome: row.reportedOutcome ?? null,
      reportedOutcomeAt: row.reportedOutcomeAt ?? null,
      reportedOutcomePosition: row.reportedOutcomePosition ?? null,
      outcomeEvidence: row.outcomeEvidence ?? [],
      transcriptState: row.transcriptState ?? 'live',
      transcriptPurgedAt: row.transcriptPurgedAt ?? null,
      version: row.version ?? 1,
      createdAt: at,
      updatedAt: row.updatedAt ?? at,
    };
    this.calls.set(filled.id, filled);
    return clone(filled);
  };

  updateSupervisedCallCas = async (
    id: string,
    expect: { lifecycles: readonly CallLifecycle[]; version: number },
    patch: Partial<NewCallSupervisionCallRow>
  ): Promise<CallSupervisionCallRow | null> => {
    this.write('updateSupervisedCallCas');
    const row = this.calls.get(id);
    if (!row || !expect.lifecycles.includes(row.lifecycle) || row.version !== expect.version) return null;
    const { id: _id, patientId: _p, organizationId: _o, version: _v, createdAt: _c, ...rest } = patch;
    const next = { ...row, ...stripUndefined(rest), version: row.version + 1, updatedAt: patch.updatedAt ?? this.now() } as CallSupervisionCallRow;
    this.calls.set(id, next);
    return clone(next);
  };

  touchSupervisedCallMedia = async (id: string, at: Date): Promise<CallSupervisionCallRow | null> => {
    this.write('touchSupervisedCallMedia');
    const row = this.calls.get(id);
    if (!row || TERMINAL_LIFECYCLES.includes(row.lifecycle) || row.mediaState !== 'connected') return null;
    const next = { ...row, mediaLastSeenAt: at };
    this.calls.set(id, next);
    return clone(next);
  };

  // ── turns ──
  upsertSupervisionTurn = async (row: SupervisionTurnWrite): Promise<CallSupervisionTurnRow | null> => {
    this.write('upsertSupervisionTurn');
    const existing = [...this.turns.values()].find((t) => t.callId === row.callId && t.turnKey === row.turnKey);
    const cursorTaken = [...this.turns.values()].find((t) => t.callId === row.callId && t.cursor === row.cursor && t.turnKey !== row.turnKey);
    if (cursorTaken) throw new Error('duplicate key value violates unique constraint "call_supervision_turns_cursor_uq"');
    const at = this.now();
    if (!existing) {
      const filled: CallSupervisionTurnRow = {
        id: row.id ?? this.nextId(),
        callId: row.callId,
        organizationId: row.organizationId,
        patientId: row.patientId,
        turnKey: row.turnKey,
        cursor: row.cursor,
        position: row.position,
        speaker: row.speaker,
        text: row.text,
        revision: row.revision,
        interrupted: row.interrupted ?? false,
        startedAt: row.startedAt ?? null,
        finalizedAt: row.finalizedAt,
        createdAt: at,
        updatedAt: at,
      };
      this.turns.set(filled.id, filled);
      return clone(filled);
    }
    if (existing.revision >= row.revision) return null;
    const next: CallSupervisionTurnRow = {
      ...existing,
      cursor: row.cursor,
      text: row.text,
      revision: row.revision,
      interrupted: row.interrupted ?? existing.interrupted,
      finalizedAt: row.finalizedAt,
      updatedAt: at,
    };
    this.turns.set(existing.id, next);
    return clone(next);
  };

  // ── questions ──
  insertSupervisionQuestion = async (row: NewCallSupervisionQuestionRow): Promise<CallSupervisionQuestionRow | null> => {
    this.write('insertSupervisionQuestion');
    const state = row.state ?? 'pending';
    for (const other of this.questions.values()) {
      if (other.callId !== row.callId) continue;
      if (other.sequence === row.sequence) return null;
      if (state === 'pending' && other.state === 'pending') return null;
    }
    const at = row.createdAt ?? this.now();
    const filled: CallSupervisionQuestionRow = {
      id: row.id ?? this.nextId(),
      callId: row.callId,
      organizationId: row.organizationId,
      patientId: row.patientId,
      workItemType: row.workItemType,
      workItemId: row.workItemId,
      sequence: row.sequence,
      questionType: row.questionType,
      workflowKey: row.workflowKey,
      workflowVersion: row.workflowVersion,
      responseSchema: row.responseSchema,
      ownerUserId: row.ownerUserId ?? null,
      coveragePolicy: row.coveragePolicy,
      state,
      deadlineAt: row.deadlineAt,
      askedAt: row.askedAt ?? at,
      answer: row.answer ?? null,
      answeredByUserId: row.answeredByUserId ?? null,
      answeredAt: row.answeredAt ?? null,
      answerSubmissionKey: row.answerSubmissionKey ?? null,
      expiredAt: row.expiredAt ?? null,
      cancelledAt: row.cancelledAt ?? null,
      cancelReason: row.cancelReason ?? null,
      deliveredAt: row.deliveredAt ?? null,
      deliveryKind: row.deliveryKind ?? null,
      relayPosition: row.relayPosition ?? null,
      routedClaimedAt: row.routedClaimedAt ?? null,
      routedPendingItemId: row.routedPendingItemId ?? null,
      routedAt: row.routedAt ?? null,
      version: row.version ?? 1,
      createdAt: at,
      updatedAt: row.updatedAt ?? at,
    };
    this.questions.set(filled.id, filled);
    return clone(filled);
  };

  private patchQuestion(row: CallSupervisionQuestionRow, patch: Partial<NewCallSupervisionQuestionRow>, bump: boolean): CallSupervisionQuestionRow {
    const { id: _id, callId: _c, organizationId: _o, patientId: _p, version: _v, createdAt: _cr, ...rest } = patch;
    const next = {
      ...row,
      ...stripUndefined(rest),
      version: bump ? row.version + 1 : row.version,
      updatedAt: bump ? patch.updatedAt ?? this.now() : row.updatedAt,
    } as CallSupervisionQuestionRow;
    this.questions.set(row.id, next);
    return clone(next);
  }

  updateSupervisionQuestionCas = async (
    id: string,
    expect: { states: readonly QuestionState[]; version: number },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null> => {
    this.write('updateSupervisionQuestionCas');
    const row = this.questions.get(id);
    if (!row || !expect.states.includes(row.state) || row.version !== expect.version) return null;
    return this.patchQuestion(row, patch, true);
  };

  answerSupervisionQuestionCas = async (
    id: string,
    expect: { version: number; now: Date },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null> => {
    this.write('answerSupervisionQuestionCas');
    const row = this.questions.get(id);
    if (!row || row.state !== 'pending' || row.version !== expect.version) return null;
    if (!(row.deadlineAt.getTime() > expect.now.getTime())) return null;
    // Same rule as the SQL: never on a call whose actions are frozen (End Call).
    if (this.calls.get(row.callId)?.actionsFrozenAt) return null;
    return this.patchQuestion(row, patch, true);
  };

  expireSupervisionQuestionCas = async (id: string, now: Date): Promise<CallSupervisionQuestionRow | null> => {
    this.write('expireSupervisionQuestionCas');
    const row = this.questions.get(id);
    if (!row || row.state !== 'pending' || row.deadlineAt.getTime() > now.getTime()) return null;
    return this.patchQuestion(row, { state: 'expired', expiredAt: now, updatedAt: now }, true);
  };

  claimSupervisionQuestionDeliveryCas = async (id: string, at: Date, kind: 'answer' | 'fallback'): Promise<CallSupervisionQuestionRow | null> => {
    this.write('claimSupervisionQuestionDeliveryCas');
    const row = this.questions.get(id);
    if (!row || row.deliveredAt || (row.state !== 'answered' && row.state !== 'expired')) return null;
    // Same rule as the SQL: nothing is handed to a call whose actions are frozen.
    if (this.calls.get(row.callId)?.actionsFrozenAt) return null;
    return this.patchQuestion(row, { deliveredAt: at, deliveryKind: kind }, false);
  };

  setSupervisionQuestionRelayCas = async (id: string, position: number): Promise<CallSupervisionQuestionRow | null> => {
    this.write('setSupervisionQuestionRelayCas');
    const row = this.questions.get(id);
    if (!row || row.relayPosition !== null) return null;
    return this.patchQuestion(row, { relayPosition: position }, false);
  };

  claimSupervisionQuestionRoutingCas = async (id: string, now: Date, staleBefore: Date): Promise<CallSupervisionQuestionRow | null> => {
    this.write('claimSupervisionQuestionRoutingCas');
    const row = this.questions.get(id);
    if (!row || row.routedPendingItemId || (row.state !== 'expired' && row.state !== 'cancelled')) return null;
    if (row.routedClaimedAt && row.routedClaimedAt.getTime() >= staleBefore.getTime()) return null;
    return this.patchQuestion(row, { routedClaimedAt: now }, false);
  };

  completeSupervisionQuestionRoutingCas = async (id: string, pendingItemId: string, at: Date): Promise<CallSupervisionQuestionRow | null> => {
    this.write('completeSupervisionQuestionRoutingCas');
    const row = this.questions.get(id);
    if (!row || row.routedPendingItemId) return null;
    return this.patchQuestion(row, { routedPendingItemId: pendingItemId, routedAt: at }, false);
  };

  // ── handoffs ──
  insertSupervisionHandoff = async (row: NewCallSupervisionHandoffRow): Promise<CallSupervisionHandoffRow | null> => {
    this.write('insertSupervisionHandoff');
    for (const other of this.handoffs.values()) if (other.callId === row.callId) return null;
    const at = row.createdAt ?? this.now();
    const filled: CallSupervisionHandoffRow = {
      id: row.id ?? this.nextId(),
      callId: row.callId,
      organizationId: row.organizationId,
      patientId: row.patientId,
      workItemType: row.workItemType,
      workItemId: row.workItemId,
      nextOwnerUserId: row.nextOwnerUserId ?? null,
      state: row.state ?? 'awaiting_acknowledgement',
      resolution: row.resolution ?? 'unresolved',
      unresolved: row.unresolved ?? [],
      followUpPendingItemId: row.followUpPendingItemId ?? null,
      followUpClaimedAt: row.followUpClaimedAt ?? null,
      notifyClaimedAt: row.notifyClaimedAt ?? null,
      notifiedAt: row.notifiedAt ?? null,
      acknowledgedAt: row.acknowledgedAt ?? null,
      acknowledgedByUserId: row.acknowledgedByUserId ?? null,
      closedAt: row.closedAt ?? null,
      closedByUserId: row.closedByUserId ?? null,
      closureNote: row.closureNote ?? null,
      version: row.version ?? 1,
      createdAt: at,
      updatedAt: row.updatedAt ?? at,
    };
    this.handoffs.set(filled.id, filled);
    return clone(filled);
  };

  updateSupervisionHandoffCas = async (
    id: string,
    expect: { states: readonly HandoffState[]; version: number },
    patch: Partial<NewCallSupervisionHandoffRow>
  ): Promise<CallSupervisionHandoffRow | null> => {
    this.write('updateSupervisionHandoffCas');
    const row = this.handoffs.get(id);
    if (!row || !expect.states.includes(row.state) || row.version !== expect.version) return null;
    const { id: _id, callId: _c, organizationId: _o, patientId: _p, version: _v, createdAt: _cr, ...rest } = patch;
    const next = { ...row, ...stripUndefined(rest), version: row.version + 1, updatedAt: patch.updatedAt ?? this.now() } as CallSupervisionHandoffRow;
    this.handoffs.set(id, next);
    return clone(next);
  };

  private patchHandoffClaim(id: string, patch: Partial<CallSupervisionHandoffRow>): CallSupervisionHandoffRow | null {
    const row = this.handoffs.get(id);
    if (!row) return null;
    const next = { ...row, ...patch };
    this.handoffs.set(id, next);
    return clone(next);
  }

  claimSupervisionHandoffFollowUpCas = async (id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null> => {
    this.write('claimSupervisionHandoffFollowUpCas');
    const row = this.handoffs.get(id);
    if (!row || row.followUpPendingItemId || row.state === 'closed') return null;
    if (row.followUpClaimedAt && row.followUpClaimedAt.getTime() >= staleBefore.getTime()) return null;
    return this.patchHandoffClaim(id, { followUpClaimedAt: now });
  };

  completeSupervisionHandoffFollowUpCas = async (id: string, pendingItemId: string, _at: Date): Promise<CallSupervisionHandoffRow | null> => {
    this.write('completeSupervisionHandoffFollowUpCas');
    const row = this.handoffs.get(id);
    if (!row || row.followUpPendingItemId) return null;
    return this.patchHandoffClaim(id, { followUpPendingItemId: pendingItemId });
  };

  claimSupervisionHandoffNotifyCas = async (id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null> => {
    this.write('claimSupervisionHandoffNotifyCas');
    const row = this.handoffs.get(id);
    if (!row || row.notifiedAt) return null;
    if (row.notifyClaimedAt && row.notifyClaimedAt.getTime() >= staleBefore.getTime()) return null;
    return this.patchHandoffClaim(id, { notifyClaimedAt: now });
  };

  completeSupervisionHandoffNotifyCas = async (id: string, at: Date): Promise<CallSupervisionHandoffRow | null> => {
    this.write('completeSupervisionHandoffNotifyCas');
    const row = this.handoffs.get(id);
    if (!row || row.notifiedAt) return null;
    return this.patchHandoffClaim(id, { notifiedAt: at });
  };

  insertSupervisionEvent = async (row: NewCallSupervisionEventRow): Promise<void> => {
    this.write('insertSupervisionEvent');
    this.events.push({
      id: row.id ?? this.nextId(),
      callId: row.callId ?? null,
      organizationId: row.organizationId ?? null,
      patientId: row.patientId ?? null,
      kind: row.kind,
      actorKind: row.actorKind,
      actorUserId: row.actorUserId ?? null,
      refId: row.refId ?? null,
      detail: row.detail ?? {},
      at: row.at ?? this.now(),
    });
  };

  purgeSupervisionTranscriptCas = async (callId: string, at: Date): Promise<{ call: CallSupervisionCallRow; turnsDeleted: number } | null> => {
    this.write('purgeSupervisionTranscriptCas');
    const row = this.calls.get(callId);
    if (!row || row.transcriptState === 'purged') return null;
    let turnsDeleted = 0;
    for (const [id, turn] of this.turns) {
      if (turn.callId === callId) {
        this.turns.delete(id);
        turnsDeleted += 1;
      }
    }
    const next = { ...row, transcriptState: 'purged' as const, transcriptPurgedAt: at, reportedOutcome: null, version: row.version + 1, updatedAt: at };
    this.calls.set(callId, next);
    return { call: clone(next), turnsDeleted };
  };

  // ── reads ──
  findSupervisedCallById = async (id: string): Promise<CallSupervisionCallRow | null> => (UUID.test(id) ? clone(this.calls.get(id) ?? null) : null);

  findSupervisedCallByCallSid = async (callSid: string): Promise<CallSupervisionCallRow | null> => {
    const matches = [...this.calls.values()].filter((c) => c.callSid === callSid).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return clone(matches[0] ?? null);
  };

  findLatestSupervisedCallForWorkItem = async (workItemType: string, workItemId: string): Promise<CallSupervisionCallRow | null> => {
    const matches = [...this.calls.values()]
      .filter((c) => c.workItemType === workItemType && c.workItemId === workItemId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber);
    return clone(matches[0] ?? null);
  };

  listSupervisedCallsForPatient = async (patientId: string, limit: number): Promise<CallSupervisionCallRow[]> =>
    clone(
      [...this.calls.values()]
        .filter((c) => c.patientId === patientId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
        .slice(0, limit)
    );

  maxSupervisionTurnCursor = async (callId: string): Promise<number> =>
    [...this.turns.values()].filter((t) => t.callId === callId).reduce((max, t) => Math.max(max, t.cursor), 0);

  maxSupervisionTurnPosition = async (callId: string): Promise<number> =>
    [...this.turns.values()].filter((t) => t.callId === callId).reduce((max, t) => Math.max(max, t.position), 0);

  listSupervisionTurns = async (callId: string, afterCursor: number, limit: number): Promise<CallSupervisionTurnRow[]> =>
    clone(
      [...this.turns.values()]
        .filter((t) => t.callId === callId && t.cursor > afterCursor)
        .sort((a, b) => a.cursor - b.cursor)
        .slice(0, limit)
    );

  findSupervisionQuestionById = async (id: string): Promise<CallSupervisionQuestionRow | null> =>
    UUID.test(id) ? clone(this.questions.get(id) ?? null) : null;

  listSupervisionQuestionsForCall = async (callId: string): Promise<CallSupervisionQuestionRow[]> =>
    clone([...this.questions.values()].filter((q) => q.callId === callId).sort((a, b) => a.sequence - b.sequence));

  listDueSupervisionQuestions = async (now: Date, limit: number): Promise<CallSupervisionQuestionRow[]> =>
    clone(
      [...this.questions.values()]
        .filter((q) => q.state === 'pending' && q.deadlineAt.getTime() <= now.getTime())
        .sort((a, b) => a.deadlineAt.getTime() - b.deadlineAt.getTime())
        .slice(0, limit)
    );

  listUnroutedSupervisionQuestions = async (staleBefore: Date, limit: number): Promise<CallSupervisionQuestionRow[]> =>
    clone(
      [...this.questions.values()]
        .filter(
          (q) =>
            (q.state === 'expired' || q.state === 'cancelled') &&
            !q.routedPendingItemId &&
            (!q.routedClaimedAt || q.routedClaimedAt.getTime() < staleBefore.getTime())
        )
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, limit)
    );

  findSupervisionHandoffById = async (id: string): Promise<CallSupervisionHandoffRow | null> =>
    UUID.test(id) ? clone(this.handoffs.get(id) ?? null) : null;

  findSupervisionHandoffByCallId = async (callId: string): Promise<CallSupervisionHandoffRow | null> =>
    clone([...this.handoffs.values()].find((h) => h.callId === callId) ?? null);

  listUnnotifiedSupervisionHandoffs = async (staleBefore: Date, limit: number): Promise<CallSupervisionHandoffRow[]> =>
    clone(
      [...this.handoffs.values()]
        .filter((h) => !h.notifiedAt && (!h.notifyClaimedAt || h.notifyClaimedAt.getTime() < staleBefore.getTime()))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
    );

  listOpenSupervisedCalls = async (limit: number): Promise<CallSupervisionCallRow[]> =>
    clone(
      [...this.calls.values()]
        .filter((c) => !TERMINAL_LIFECYCLES.includes(c.lifecycle) && c.observedOutcome === null)
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, limit)
    );

  listSupervisedCallsNeedingHandoff = async (limit: number): Promise<CallSupervisionCallRow[]> => {
    const withHandoff = new Set([...this.handoffs.values()].map((h) => h.callId));
    return clone(
      [...this.calls.values()]
        .filter((c) => (TERMINAL_LIFECYCLES.includes(c.lifecycle) || c.observedOutcome !== null) && !withHandoff.has(c.id))
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, limit)
    );
  };

  listPurgeableSupervisedCalls = async (endedBefore: Date, limit: number): Promise<CallSupervisionCallRow[]> =>
    clone(
      [...this.calls.values()]
        .filter(
          (c) =>
            (TERMINAL_LIFECYCLES.includes(c.lifecycle) || c.observedOutcome !== null) &&
            c.transcriptState !== 'purged' &&
            (c.endedAt ?? c.observedOutcomeAt ?? c.updatedAt).getTime() < endedBefore.getTime()
        )
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, limit)
    );

  listSupervisionEventsForCall = async (callId: string, limit: number): Promise<CallSupervisionEventRow[]> =>
    clone(
      this.events
        .filter((e) => e.callId === callId)
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .slice(0, limit)
    );
}
