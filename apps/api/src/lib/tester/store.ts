/**
 * Tester workflow: the store the one writer (state.ts) talks to, and an
 * in-memory copy for tests and the offline walk-through.
 */
import { randomUUID } from 'node:crypto';
import type {
  NewTesterCall,
  NewTesterSession,
  TesterCall,
  TesterSession,
} from '../../../../../packages/storage/src/schema';
import type { TesterCallPatch, TesterSessionPatch } from '../../../../../packages/storage/src/repositories/tester-repository';

export interface TesterStore {
  insertTesterSession(data: NewTesterSession): Promise<TesterSession>;
  getSession(id: string): Promise<TesterSession | null>;
  countSessions(): Promise<number>;
  countSessionsForPhoneSince(phone: string, since: Date): Promise<number>;
  listSessionsForPhone(phone: string, limit?: number): Promise<TesterSession[]>;
  updateTesterSessionCas(id: string, version: number, patch: TesterSessionPatch): Promise<TesterSession | null>;
  insertTesterCall(data: NewTesterCall): Promise<TesterCall>;
  getCall(id: string): Promise<TesterCall | null>;
  listCallsForSession(testerSessionId: string): Promise<TesterCall[]>;
  updateTesterCallCas(id: string, version: number, patch: TesterCallPatch): Promise<TesterCall | null>;
}

/** A store that lives in memory: same rules as the repository (compare-and-set on version). */
export function createMemoryTesterStore(now: () => Date = () => new Date()): TesterStore & {
  sessions: Map<string, TesterSession>;
  calls: Map<string, TesterCall>;
} {
  const sessions = new Map<string, TesterSession>();
  const calls = new Map<string, TesterCall>();
  return {
    sessions,
    calls,
    async insertTesterSession(data) {
      const at = now();
      const row: TesterSession = {
        id: randomUUID(),
        firstName: data.firstName,
        lastName: data.lastName ?? null,
        phone: data.phone,
        role: data.role ?? 'other',
        email: data.email ?? null,
        inviteCode: data.inviteCode ?? null,
        caseKey: data.caseKey ?? 'chest_pain_v2',
        patientId: data.patientId ?? null,
        patientProtocolId: data.patientProtocolId ?? null,
        stage: data.stage ?? 'case',
        consentVersion: data.consentVersion,
        consentedAt: data.consentedAt ?? at,
        visitorHash: data.visitorHash ?? null,
        finalFeedback: data.finalFeedback ?? {},
        version: 0,
        completedAt: null,
        createdAt: at,
        updatedAt: at,
      };
      sessions.set(row.id, row);
      return { ...row };
    },
    async getSession(id) {
      const row = sessions.get(id);
      return row ? { ...row } : null;
    },
    async countSessions() {
      return sessions.size;
    },
    async countSessionsForPhoneSince(phone, since) {
      return [...sessions.values()].filter((row) => row.phone === phone && row.createdAt >= since).length;
    },
    async listSessionsForPhone(phone, limit = 50) {
      return [...sessions.values()]
        .filter((row) => row.phone === phone)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    async updateTesterSessionCas(id, version, patch) {
      const row = sessions.get(id);
      if (!row || row.version !== version) return null;
      const next: TesterSession = { ...row, ...patch, version: version + 1, updatedAt: now() };
      sessions.set(id, next);
      return { ...next };
    },
    async insertTesterCall(data) {
      const at = now();
      const row: TesterCall = {
        id: randomUUID(),
        testerSessionId: data.testerSessionId,
        step: data.step,
        attempt: data.attempt ?? 1,
        patientId: data.patientId ?? null,
        scheduledTouchpointId: data.scheduledTouchpointId ?? null,
        streamingSessionId: data.streamingSessionId ?? null,
        callSid: data.callSid ?? null,
        transcriptId: data.transcriptId ?? null,
        status: data.status ?? 'in_progress',
        error: data.error ?? null,
        gitSha: data.gitSha ?? null,
        rubricVersion: data.rubricVersion ?? 0,
        answers: data.answers ?? {},
        verdicts: data.verdicts ?? {},
        overall: data.overall ?? null,
        turnAnnotations: data.turnAnnotations ?? [],
        wouldHaveSaidText: data.wouldHaveSaidText ?? null,
        feedbackStatus: data.feedbackStatus ?? 'none',
        feedbackCompletedAt: null,
        coachedFromCallId: data.coachedFromCallId ?? null,
        coaching: data.coaching ?? null,
        version: 0,
        createdAt: at,
        updatedAt: at,
      };
      calls.set(row.id, row);
      return { ...row };
    },
    async getCall(id) {
      const row = calls.get(id);
      return row ? { ...row } : null;
    },
    async listCallsForSession(testerSessionId) {
      return [...calls.values()]
        .filter((row) => row.testerSessionId === testerSessionId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.attempt - b.attempt)
        .map((row) => ({ ...row }));
    },
    async updateTesterCallCas(id, version, patch) {
      const row = calls.get(id);
      if (!row || row.version !== version) return null;
      const next: TesterCall = { ...row, ...patch, version: version + 1, updatedAt: now() };
      calls.set(id, next);
      return { ...next };
    },
  };
}
