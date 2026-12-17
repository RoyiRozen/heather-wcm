/**
 * Live call supervision store (migration 0125): row types and the port the one
 * writer (state.ts), the live session, the routes and the sweep use. The real
 * store is packages/storage/src/repositories/call-supervision-repository.ts;
 * tests and the simulation use memory-store.ts (same rules).
 *
 * Write methods carry feature-unique names so ONE_WRITER_RULES can pin them
 * to state.ts. Every state change is ONE compare-and-set statement; claims are
 * `WHERE <column> IS NULL` (with a stale re-claim where a side effect follows).
 * Media touches never bump version (a live call refreshes them every few
 * seconds and must not make a human's write fail).
 */
import type {
  CallSupervisionCallRow,
  CallSupervisionEventRow,
  CallSupervisionHandoffRow,
  CallSupervisionQuestionRow,
  CallSupervisionTurnRow,
  NewCallSupervisionCallRow,
  NewCallSupervisionEventRow,
  NewCallSupervisionHandoffRow,
  NewCallSupervisionQuestionRow,
  NewCallSupervisionTurnRow,
} from '../../../storage/src/schema';
import type { CallLifecycle, HandoffState, QuestionState } from './types';

export type {
  CallSupervisionCallRow,
  CallSupervisionEventRow,
  CallSupervisionHandoffRow,
  CallSupervisionQuestionRow,
  CallSupervisionTurnRow,
  NewCallSupervisionCallRow,
  NewCallSupervisionEventRow,
  NewCallSupervisionHandoffRow,
  NewCallSupervisionQuestionRow,
  NewCallSupervisionTurnRow,
};

/** A turn write: the hub always supplies these. */
export type SupervisionTurnWrite = NewCallSupervisionTurnRow & {
  callId: string;
  turnKey: string;
  cursor: number;
  revision: number;
  finalizedAt: Date;
};

export interface CallSupervisionStore {
  // ── writes: packages/triage/src/call-supervision/state.ts ONLY ──
  /** Insert; null when (work_item_type, work_item_id, attempt_number) exists. */
  insertSupervisedCall(row: NewCallSupervisionCallRow): Promise<CallSupervisionCallRow | null>;
  /** WHERE id AND lifecycle IN (...) AND version; version + 1. */
  updateSupervisedCallCas(
    id: string,
    expect: { lifecycles: readonly CallLifecycle[]; version: number },
    patch: Partial<NewCallSupervisionCallRow>
  ): Promise<CallSupervisionCallRow | null>;
  /** media_last_seen_at only; WHERE lifecycle is not terminal AND media_state = 'connected'; never bumps version. */
  touchSupervisedCallMedia(id: string, at: Date): Promise<CallSupervisionCallRow | null>;
  /** Insert, or replace when the stored revision is lower; null when not applied (stale or duplicate). */
  upsertSupervisionTurn(row: SupervisionTurnWrite): Promise<CallSupervisionTurnRow | null>;
  /** Insert; null when a pending question exists for the call or the sequence is taken. */
  insertSupervisionQuestion(row: NewCallSupervisionQuestionRow): Promise<CallSupervisionQuestionRow | null>;
  /** WHERE id AND state IN (...) AND version; version + 1. */
  updateSupervisionQuestionCas(
    id: string,
    expect: { states: readonly QuestionState[]; version: number },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null>;
  /** The answer write: WHERE id AND state = 'pending' AND deadline_at > now AND version AND the call's actions_frozen_at IS NULL; version + 1. */
  answerSupervisionQuestionCas(
    id: string,
    expect: { version: number; now: Date },
    patch: Partial<NewCallSupervisionQuestionRow>
  ): Promise<CallSupervisionQuestionRow | null>;
  /** The timeout write: WHERE id AND state = 'pending' AND deadline_at <= now; version + 1. */
  expireSupervisionQuestionCas(id: string, now: Date): Promise<CallSupervisionQuestionRow | null>;
  /** Hand the answer or fallback to the live call once: WHERE delivered_at IS NULL AND state IN ('answered','expired') AND the call's actions_frozen_at IS NULL. */
  claimSupervisionQuestionDeliveryCas(id: string, at: Date, kind: 'answer' | 'fallback'): Promise<CallSupervisionQuestionRow | null>;
  /** The line that relayed it (evidence, a transcript position): WHERE relay_position IS NULL. */
  setSupervisionQuestionRelayCas(id: string, position: number): Promise<CallSupervisionQuestionRow | null>;
  /** Claim routing to the owner: unrouted, expired or cancelled, claim free or older than staleBefore. */
  claimSupervisionQuestionRoutingCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionQuestionRow | null>;
  /** Record the routed pending item: WHERE routed_pending_item_id IS NULL. */
  completeSupervisionQuestionRoutingCas(id: string, pendingItemId: string, at: Date): Promise<CallSupervisionQuestionRow | null>;
  /** Insert; null when the call already has a handoff. */
  insertSupervisionHandoff(row: NewCallSupervisionHandoffRow): Promise<CallSupervisionHandoffRow | null>;
  /** WHERE id AND state IN (...) AND version; version + 1. */
  updateSupervisionHandoffCas(
    id: string,
    expect: { states: readonly HandoffState[]; version: number },
    patch: Partial<NewCallSupervisionHandoffRow>
  ): Promise<CallSupervisionHandoffRow | null>;
  /** Claim creating the one follow-up item: no item yet, not closed, claim free or older than staleBefore. Never bumps version. */
  claimSupervisionHandoffFollowUpCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null>;
  /** Record the follow-up item: WHERE follow_up_pending_item_id IS NULL (a losing worker can never overwrite it). Never bumps version. */
  completeSupervisionHandoffFollowUpCas(id: string, pendingItemId: string, at: Date): Promise<CallSupervisionHandoffRow | null>;
  /** Claim notifying the owner: not notified, claim free or older than staleBefore. Never bumps version. */
  claimSupervisionHandoffNotifyCas(id: string, now: Date, staleBefore: Date): Promise<CallSupervisionHandoffRow | null>;
  /** The bell was saved: WHERE notified_at IS NULL. Never bumps version. */
  completeSupervisionHandoffNotifyCas(id: string, at: Date): Promise<CallSupervisionHandoffRow | null>;
  /** Audit evidence (ids and codes only). */
  insertSupervisionEvent(row: NewCallSupervisionEventRow): Promise<void>;
  /**
   * Delete the call's turns and clear Heather's free-text report; mark the
   * transcript purged. WHERE transcript_state <> 'purged'; version + 1.
   */
  purgeSupervisionTranscriptCas(callId: string, at: Date): Promise<{ call: CallSupervisionCallRow; turnsDeleted: number } | null>;

  // ── reads ──
  findSupervisedCallById(id: string): Promise<CallSupervisionCallRow | null>;
  findSupervisedCallByCallSid(callSid: string): Promise<CallSupervisionCallRow | null>;
  findLatestSupervisedCallForWorkItem(workItemType: string, workItemId: string): Promise<CallSupervisionCallRow | null>;
  /** Newest first. */
  listSupervisedCallsForPatient(patientId: string, limit: number): Promise<CallSupervisionCallRow[]>;
  maxSupervisionTurnCursor(callId: string): Promise<number>;
  /** Highest conversation position saved for the call (0 when none): seeds a re-attached stream. */
  maxSupervisionTurnPosition(callId: string): Promise<number>;
  /** cursor > afterCursor, ascending, at most limit. */
  listSupervisionTurns(callId: string, afterCursor: number, limit: number): Promise<CallSupervisionTurnRow[]>;
  findSupervisionQuestionById(id: string): Promise<CallSupervisionQuestionRow | null>;
  /** By sequence. */
  listSupervisionQuestionsForCall(callId: string): Promise<CallSupervisionQuestionRow[]>;
  /** Pending questions whose deadline passed, oldest deadline first. */
  listDueSupervisionQuestions(now: Date, limit: number): Promise<CallSupervisionQuestionRow[]>;
  /** Expired or cancelled questions not yet routed whose claim is free or older than staleBefore. */
  listUnroutedSupervisionQuestions(staleBefore: Date, limit: number): Promise<CallSupervisionQuestionRow[]>;
  findSupervisionHandoffById(id: string): Promise<CallSupervisionHandoffRow | null>;
  findSupervisionHandoffByCallId(callId: string): Promise<CallSupervisionHandoffRow | null>;
  /** Not yet notified, and the notify claim is free or older than staleBefore. */
  listUnnotifiedSupervisionHandoffs(staleBefore: Date, limit: number): Promise<CallSupervisionHandoffRow[]>;
  /**
   * Calls the sweep still has to reconcile: lifecycle not terminal AND no
   * observed outcome yet (a call finalized as "not confirmed" is done, so it
   * can never crowd newer calls out of the batch), oldest update first.
   */
  listOpenSupervisedCalls(limit: number): Promise<CallSupervisionCallRow[]>;
  /** Terminal calls, or calls with an observed outcome, that have no handoff yet. */
  listSupervisedCallsNeedingHandoff(limit: number): Promise<CallSupervisionCallRow[]>;
  /**
   * Calls that are over (terminal, or finalized as "not confirmed") whose end
   * (ended_at, else observed_outcome_at, else updated_at) is before
   * `endedBefore` and whose transcript is not purged.
   */
  listPurgeableSupervisedCalls(endedBefore: Date, limit: number): Promise<CallSupervisionCallRow[]>;
  /** Oldest first, at most limit. */
  listSupervisionEventsForCall(callId: string, limit: number): Promise<CallSupervisionEventRow[]>;
}
