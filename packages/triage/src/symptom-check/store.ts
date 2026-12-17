/**
 * The symptom_checks store (migration 0121): row types and the port the one
 * writer (state.ts) and the runner use. The real store is
 * packages/storage/src/repositories/symptom-check-repository.ts; tests use
 * memory-store.ts. Pure types and the status edges.
 */
import type { NewSymptomCheckRow, SymptomCheckRow } from '../../../storage/src/schema';

export type { NewSymptomCheckRow, SymptomCheckRow };

export const CHECK_STATUSES = ['asking', 'decided', 'unresolved', 'closed'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

/**
 * Allowed status edges. asking → asking advances the check; unresolved →
 * asking is a late answer; decided → decided links an escalation or an
 * observation or appends a page; closed is terminal.
 */
export const CHECK_EDGES: Record<CheckStatus, readonly CheckStatus[]> = {
  asking: ['asking', 'decided', 'unresolved', 'closed'],
  unresolved: ['unresolved', 'asking', 'decided', 'closed'],
  decided: ['decided', 'closed'],
  closed: [],
};

export const OPEN_STATUSES: readonly CheckStatus[] = ['asking', 'unresolved'];

export function canTransitionCheck(from: string, to: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(CHECK_EDGES, from)) return false;
  return (CHECK_EDGES[from as CheckStatus] as readonly string[]).includes(to);
}

export interface SymptomCheckStore {
  // ── writes: packages/triage/src/symptom-check/state.ts ONLY ──
  /** Insert; null when a partial unique index refuses it (an open or asking check exists). */
  insertSymptomCheck(row: NewSymptomCheckRow): Promise<SymptomCheckRow | null>;
  /** WHERE id AND status IN (...) [AND version]; version + 1 and updated_at in SQL. */
  updateSymptomCheckCas(
    id: string,
    expect: { status: CheckStatus | readonly CheckStatus[]; version?: number },
    patch: Partial<NewSymptomCheckRow>
  ): Promise<SymptomCheckRow | null>;
  /** last_seen_at only; WHERE id AND status; never bumps version (a live call refreshes it). */
  touchSymptomCheckCas(id: string, expect: { status: CheckStatus }, lastSeenAt: Date): Promise<SymptomCheckRow | null>;
  /** Claim the escalation of a decided row: WHERE escalation_id IS NULL AND (no claim OR a stale one). */
  claimSymptomCheckEscalationCas(id: string, now: Date, staleBefore: Date): Promise<SymptomCheckRow | null>;
  releaseSymptomCheckEscalationClaim(id: string): Promise<void>;
  /** Claim the one unresolved text: WHERE unresolved_text_at IS NULL. */
  claimSymptomCheckTextCas(id: string, now: Date): Promise<SymptomCheckRow | null>;

  // ── reads ──
  findSymptomCheckById(id: string): Promise<SymptomCheckRow | null>;
  /** asking or unresolved checks of a patient, newest first. */
  listOpenSymptomChecks(patientId: string): Promise<SymptomCheckRow[]>;
  /** Checks of a patient decided at or after `since`, newest first. */
  listRecentlyDecidedSymptomChecks(patientId: string, since: Date): Promise<SymptomCheckRow[]>;
  /** asking checks of one conversation (call end). */
  listAskingSymptomChecksForConversation(conversationKey: string): Promise<SymptomCheckRow[]>;
  /** Text checks still asking whose answer is due. */
  listDueSmsSymptomChecks(now: Date, limit: number): Promise<SymptomCheckRow[]>;
  /** Call and web checks still asking whose live session stopped refreshing them. */
  listStaleLiveSymptomChecks(before: Date, limit: number): Promise<SymptomCheckRow[]>;
  /** Decided RED or YELLOW rows, and unresolved rows, with no escalation whose time has come (claim free or stale). */
  listUnescalatedSymptomChecks(now: Date, staleClaimBefore: Date, limit: number): Promise<SymptomCheckRow[]>;
  /** Any row the sweep still owes something (asking, or no escalation yet where one is due): the drain mode's check (R2 P1-15). */
  hasDrainableSymptomChecks(): Promise<boolean>;
  /** A patient's checks, newest first (the profile view). */
  listSymptomChecksForPatient(patientId: string, limit: number): Promise<SymptomCheckRow[]>;
}
