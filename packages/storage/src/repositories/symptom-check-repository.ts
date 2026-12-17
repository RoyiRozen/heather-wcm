/**
 * symptom_checks (0121, FEATURE_SYMPTOM_CHECK). The real SymptomCheckStore.
 *
 * ONE WRITER: packages/triage/src/symptom-check/state.ts is the only module
 * that may call the write methods below (insertSymptomCheck,
 * updateSymptomCheckCas, touchSymptomCheckCas, claimSymptomCheckEscalationCas,
 * releaseSymptomCheckEscalationClaim, claimSymptomCheckTextCas). The grep test
 * in scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every write is a single statement:
 *   - insert: ON CONFLICT DO NOTHING (the partial unique indexes: one open
 *     check per patient and family, one asking check per patient) → null;
 *   - updates: UPDATE ... WHERE id AND status IN (...) [AND version] RETURNING,
 *     version + 1 in SQL;
 *   - touch and claims never bump version (a live call refreshes last_seen_at
 *     every 30 seconds; it must not make the next answer's CAS fail).
 * Unknown (or non-uuid) ids return null and never throw. Nothing here logs
 * answers or the patient's words.
 */
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { db, symptomChecks, type NewSymptomCheckRow, type SymptomCheckRow } from '../db';

// A storage file never imports packages/triage, so the status list is restated;
// it must match packages/triage/src/symptom-check/store.ts.
type CheckStatus = 'asking' | 'decided' | 'unresolved' | 'closed';
const OPEN: CheckStatus[] = ['asking', 'unresolved'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const c = symptomChecks;

function isUuid(id: string): boolean {
  return typeof id === 'string' && UUID_RE.test(id);
}

function statusList(status: CheckStatus | readonly CheckStatus[]): CheckStatus[] {
  return typeof status === 'string' ? [status] : [...status];
}

function without<T extends object>(patch: T, keys: readonly string[]): T {
  const out = { ...patch } as Record<string, unknown>;
  for (const key of keys) delete out[key];
  return out as T;
}

export class SymptomCheckRepository {
  // ------------------------------------------- writes (state.ts ONLY)

  async insertSymptomCheck(row: NewSymptomCheckRow): Promise<SymptomCheckRow | null> {
    const [inserted] = await db.insert(c).values(row).onConflictDoNothing().returning();
    return inserted ?? null;
  }

  async updateSymptomCheckCas(
    id: string,
    expect: { status: CheckStatus | readonly CheckStatus[]; version?: number },
    patch: Partial<NewSymptomCheckRow>
  ): Promise<SymptomCheckRow | null> {
    if (!isUuid(id)) return null;
    const statuses = statusList(expect.status);
    if (statuses.length === 0) return null;
    const conditions = [eq(c.id, id), inArray(c.status, statuses)];
    if (expect.version !== undefined) conditions.push(eq(c.version, expect.version));
    const [row] = await db
      .update(c)
      .set({
        ...without(patch, ['id', 'patientId', 'version', 'createdAt', 'updatedAt']),
        version: sql`${c.version} + 1`,
        updatedAt: patch.updatedAt ?? new Date(),
      })
      .where(and(...conditions))
      .returning();
    return row ?? null;
  }

  async touchSymptomCheckCas(id: string, expect: { status: CheckStatus }, lastSeenAt: Date): Promise<SymptomCheckRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(c)
      .set({ lastSeenAt })
      .where(and(eq(c.id, id), eq(c.status, expect.status)))
      .returning();
    return row ?? null;
  }

  async claimSymptomCheckEscalationCas(id: string, now: Date, staleBefore: Date): Promise<SymptomCheckRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(c)
      .set({ escalationClaimedAt: now })
      .where(
        and(
          eq(c.id, id),
          isNull(c.escalationId),
          or(isNull(c.escalationClaimedAt), lt(c.escalationClaimedAt, staleBefore))
        )
      )
      .returning();
    return row ?? null;
  }

  async releaseSymptomCheckEscalationClaim(id: string): Promise<void> {
    if (!isUuid(id)) return;
    await db.update(c).set({ escalationClaimedAt: null }).where(and(eq(c.id, id), isNull(c.escalationId)));
  }

  async claimSymptomCheckTextCas(id: string, now: Date): Promise<SymptomCheckRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db
      .update(c)
      .set({ unresolvedTextAt: now })
      .where(and(eq(c.id, id), isNull(c.unresolvedTextAt)))
      .returning();
    return row ?? null;
  }

  // ---------------------------------------------------------------- reads

  async findSymptomCheckById(id: string): Promise<SymptomCheckRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(c).where(eq(c.id, id)).limit(1);
    return row ?? null;
  }

  async listOpenSymptomChecks(patientId: string): Promise<SymptomCheckRow[]> {
    if (!isUuid(patientId)) return [];
    return db
      .select()
      .from(c)
      .where(and(eq(c.patientId, patientId), inArray(c.status, OPEN)))
      .orderBy(desc(c.createdAt));
  }

  async listRecentlyDecidedSymptomChecks(patientId: string, since: Date): Promise<SymptomCheckRow[]> {
    if (!isUuid(patientId)) return [];
    return db
      .select()
      .from(c)
      .where(and(eq(c.patientId, patientId), eq(c.status, 'decided'), gte(c.decidedAt, since)))
      .orderBy(desc(c.decidedAt));
  }

  async listAskingSymptomChecksForConversation(conversationKey: string): Promise<SymptomCheckRow[]> {
    if (!conversationKey) return [];
    return db
      .select()
      .from(c)
      .where(and(eq(c.conversationKey, conversationKey), eq(c.status, 'asking')))
      .orderBy(desc(c.createdAt));
  }

  async listDueSmsSymptomChecks(now: Date, limit: number): Promise<SymptomCheckRow[]> {
    return db
      .select()
      .from(c)
      .where(and(eq(c.status, 'asking'), eq(c.channel, 'sms'), lte(c.answerDueAt, now)))
      .orderBy(c.answerDueAt)
      .limit(limit);
  }

  async listStaleLiveSymptomChecks(before: Date, limit: number): Promise<SymptomCheckRow[]> {
    return db
      .select()
      .from(c)
      .where(
        and(
          eq(c.status, 'asking'),
          ne(c.channel, 'sms'),
          or(lt(c.lastSeenAt, before), and(isNull(c.lastSeenAt), lt(c.updatedAt, before)))
        )
      )
      .orderBy(c.updatedAt)
      .limit(limit);
  }

  async listUnescalatedSymptomChecks(now: Date, staleClaimBefore: Date, limit: number): Promise<SymptomCheckRow[]> {
    return db
      .select()
      .from(c)
      .where(
        and(
          isNull(c.escalationId),
          // R2 P1-12: an unresolved row whose page failed is retried too.
          or(inArray(c.decision, ['red', 'yellow']), eq(c.status, 'unresolved')),
          lte(c.escalateAfter, now),
          or(isNull(c.escalationClaimedAt), lt(c.escalationClaimedAt, staleClaimBefore))
        )
      )
      .orderBy(c.escalateAfter)
      .limit(limit);
  }

  async hasDrainableSymptomChecks(): Promise<boolean> {
    const rows = await db
      .select({ id: c.id })
      .from(c)
      .where(
        or(
          eq(c.status, 'asking'),
          and(isNull(c.escalationId), or(eq(c.status, 'unresolved'), and(inArray(c.decision, ['red', 'yellow']), ne(c.status, 'closed'))))
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  async listSymptomChecksForPatient(patientId: string, limit: number): Promise<SymptomCheckRow[]> {
    if (!isUuid(patientId)) return [];
    return db.select().from(c).where(eq(c.patientId, patientId)).orderBy(desc(c.createdAt)).limit(limit);
  }
}

export const symptomCheckRepository = new SymptomCheckRepository();
