/**
 * An in-memory SymptomCheckStore with the database's rules: the two partial
 * unique indexes (one open check per patient and family, one asking check per
 * patient), compare-and-set on status and version, version + 1 on updates and
 * never on touch or claims. Used by the state, runner and sweep tests and by
 * phase 2's simulation. Reads order the way the repository does.
 */
import { randomUUID } from 'node:crypto';

import type { CheckStatus, NewSymptomCheckRow, SymptomCheckRow, SymptomCheckStore } from './store';

const OPEN: CheckStatus[] = ['asking', 'unresolved'];

function fill(row: NewSymptomCheckRow): SymptomCheckRow {
  const now = row.createdAt ?? new Date();
  return {
    id: row.id ?? randomUUID(),
    patientId: row.patientId,
    organizationId: row.organizationId ?? null,
    channel: row.channel,
    conversationKey: row.conversationKey,
    transcriptId: row.transcriptId ?? null,
    episodeKey: row.episodeKey,
    family: row.family,
    lane: row.lane,
    setting: row.setting ?? 'at_home',
    identityVerified: row.identityVerified ?? false,
    status: row.status ?? 'asking',
    decision: row.decision ?? null,
    rule: row.rule ?? null,
    answers: row.answers ?? {},
    asked: row.asked ?? [],
    reasked: row.reasked ?? [],
    held: row.held ?? [],
    pagedFor: row.pagedFor ?? [],
    questionsAsked: row.questionsAsked ?? 0,
    reasks: row.reasks ?? 0,
    unansweredReplies: row.unansweredReplies ?? 0,
    pendingQuestion: row.pendingQuestion ?? null,
    openingWords: row.openingWords ?? null,
    answerDueAt: row.answerDueAt ?? null,
    lastSeenAt: row.lastSeenAt ?? null,
    decidedAt: row.decidedAt ?? null,
    unresolvedReason: row.unresolvedReason ?? null,
    escalateAfter: row.escalateAfter ?? null,
    escalationClaimedAt: row.escalationClaimedAt ?? null,
    escalationId: row.escalationId ?? null,
    escalationLevel: row.escalationLevel ?? null,
    observationId: row.observationId ?? null,
    unresolvedTextAt: row.unresolvedTextAt ?? null,
    closeReason: row.closeReason ?? null,
    configVersion: row.configVersion,
    version: row.version ?? 1,
    createdAt: now,
    updatedAt: row.updatedAt ?? now,
  };
}

const t = (d: Date | null | undefined) => (d ? d.getTime() : 0);

export class MemorySymptomCheckStore implements SymptomCheckStore {
  readonly rows = new Map<string, SymptomCheckRow>();
  /** Test seam: make the next write throw (a database error). */
  failNextWrite = false;

  private violates(candidate: SymptomCheckRow): boolean {
    for (const other of this.rows.values()) {
      if (other.id === candidate.id || other.patientId !== candidate.patientId) continue;
      if (OPEN.includes(candidate.status as CheckStatus) && OPEN.includes(other.status as CheckStatus) && other.family === candidate.family) return true;
      if (candidate.status === 'asking' && other.status === 'asking') return true;
    }
    return false;
  }

  private maybeFail(): void {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('database unavailable');
    }
  }

  insertSymptomCheck = async (row: NewSymptomCheckRow): Promise<SymptomCheckRow | null> => {
    this.maybeFail();
    const filled = fill(row);
    if (this.violates(filled)) return null;
    this.rows.set(filled.id, filled);
    return { ...filled };
  };

  updateSymptomCheckCas = async (
    id: string,
    expect: { status: CheckStatus | readonly CheckStatus[]; version?: number },
    patch: Partial<NewSymptomCheckRow>
  ): Promise<SymptomCheckRow | null> => {
    this.maybeFail();
    const row = this.rows.get(id);
    if (!row) return null;
    const statuses = typeof expect.status === 'string' ? [expect.status] : expect.status;
    if (!statuses.includes(row.status as CheckStatus)) return null;
    if (expect.version !== undefined && row.version !== expect.version) return null;
    const { id: _id, patientId: _p, version: _v, createdAt: _c, ...rest } = patch;
    const next = { ...row, ...rest, version: row.version + 1, updatedAt: patch.updatedAt ?? new Date() } as SymptomCheckRow;
    if (this.violates(next)) throw new Error('duplicate key value violates unique constraint');
    this.rows.set(id, next);
    return { ...next };
  };

  touchSymptomCheckCas = async (id: string, expect: { status: CheckStatus }, lastSeenAt: Date): Promise<SymptomCheckRow | null> => {
    this.maybeFail();
    const row = this.rows.get(id);
    if (!row || row.status !== expect.status) return null;
    const next = { ...row, lastSeenAt };
    this.rows.set(id, next);
    return { ...next };
  };

  claimSymptomCheckEscalationCas = async (id: string, now: Date, staleBefore: Date): Promise<SymptomCheckRow | null> => {
    this.maybeFail();
    const row = this.rows.get(id);
    if (!row || row.escalationId) return null;
    if (row.escalationClaimedAt && row.escalationClaimedAt.getTime() >= staleBefore.getTime()) return null;
    const next = { ...row, escalationClaimedAt: now };
    this.rows.set(id, next);
    return { ...next };
  };

  releaseSymptomCheckEscalationClaim = async (id: string): Promise<void> => {
    const row = this.rows.get(id);
    if (row && !row.escalationId) this.rows.set(id, { ...row, escalationClaimedAt: null });
  };

  claimSymptomCheckTextCas = async (id: string, now: Date): Promise<SymptomCheckRow | null> => {
    this.maybeFail();
    const row = this.rows.get(id);
    if (!row || row.unresolvedTextAt) return null;
    const next = { ...row, unresolvedTextAt: now };
    this.rows.set(id, next);
    return { ...next };
  };

  findSymptomCheckById = async (id: string): Promise<SymptomCheckRow | null> => {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  };

  listOpenSymptomChecks = async (patientId: string): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter((r) => r.patientId === patientId && OPEN.includes(r.status as CheckStatus))
      .sort((a, b) => t(b.createdAt) - t(a.createdAt))
      .map((r) => ({ ...r }));

  listRecentlyDecidedSymptomChecks = async (patientId: string, since: Date): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter((r) => r.patientId === patientId && r.status === 'decided' && t(r.decidedAt) >= since.getTime())
      .sort((a, b) => t(b.decidedAt) - t(a.decidedAt))
      .map((r) => ({ ...r }));

  listAskingSymptomChecksForConversation = async (conversationKey: string): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()].filter((r) => r.conversationKey === conversationKey && r.status === 'asking').map((r) => ({ ...r }));

  listDueSmsSymptomChecks = async (now: Date, limit: number): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter((r) => r.status === 'asking' && r.channel === 'sms' && r.answerDueAt && r.answerDueAt.getTime() <= now.getTime())
      .sort((a, b) => t(a.answerDueAt) - t(b.answerDueAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));

  listStaleLiveSymptomChecks = async (before: Date, limit: number): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter(
        (r) =>
          r.status === 'asking' &&
          r.channel !== 'sms' &&
          ((r.lastSeenAt && r.lastSeenAt.getTime() < before.getTime()) || (!r.lastSeenAt && t(r.updatedAt) < before.getTime()))
      )
      .slice(0, limit)
      .map((r) => ({ ...r }));

  listUnescalatedSymptomChecks = async (now: Date, staleClaimBefore: Date, limit: number): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter(
        (r) =>
          !r.escalationId &&
          (r.decision === 'red' || r.decision === 'yellow' || r.status === 'unresolved') &&
          r.escalateAfter !== null &&
          r.escalateAfter.getTime() <= now.getTime() &&
          (!r.escalationClaimedAt || r.escalationClaimedAt.getTime() < staleClaimBefore.getTime())
      )
      .sort((a, b) => t(a.escalateAfter) - t(b.escalateAfter))
      .slice(0, limit)
      .map((r) => ({ ...r }));

  hasDrainableSymptomChecks = async (): Promise<boolean> =>
    [...this.rows.values()].some(
      (r) =>
        r.status === 'asking' ||
        (!r.escalationId && (r.status === 'unresolved' || ((r.decision === 'red' || r.decision === 'yellow') && r.status !== 'closed')))
    );

  listSymptomChecksForPatient = async (patientId: string, limit: number): Promise<SymptomCheckRow[]> =>
    [...this.rows.values()]
      .filter((r) => r.patientId === patientId)
      .sort((a, b) => t(b.createdAt) - t(a.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
}
