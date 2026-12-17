/**
 * patient_conversation_summaries (0124, FEATURE_PATIENT_SUMMARY). The real
 * PatientSummaryStore (packages/triage/src/patient-summary/store.ts).
 *
 * ONE WRITER: packages/triage/src/patient-summary/state.ts is the only module
 * that may call the write methods below (insertPatientSummary,
 * updatePatientSummaryCas, setPatientSummaryDeliveryCas). The grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every write is a single statement: insert ON CONFLICT (transcript) DO
 * NOTHING → null; updates WHERE id AND status IN (...) [AND version]
 * RETURNING, version + 1 in SQL; delivery WHERE twilio_sid AND
 * delivery_status IN (...), no version bump. Unknown or non-uuid ids return
 * null and never throw. Nothing here logs summary text.
 */
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { db, patientConversationSummaries, type NewPatientSummaryRow, type PatientSummaryRow } from '../db';

// A storage file never imports packages/triage, so the lists are restated; they
// must match packages/triage/src/patient-summary/store.ts.
type SummaryStatus =
  | 'queued'
  | 'drafting'
  | 'needs_review'
  | 'ready'
  | 'approved'
  | 'sending'
  | 'sent'
  | 'send_failed'
  | 'dismissed'
  | 'expired'
  | 'skipped'
  | 'failed'
  | 'superseded';
type DeliveryStatus = 'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed';

const SUPERSEDABLE: SummaryStatus[] = ['queued', 'drafting', 'needs_review', 'ready'];
const SENDABLE: SummaryStatus[] = ['ready', 'approved'];
const EXPIRING: SummaryStatus[] = ['needs_review', 'ready', 'approved'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const s = patientConversationSummaries;

function isUuid(id: string): boolean {
  return typeof id === 'string' && UUID_RE.test(id);
}

function without<T extends object>(patch: T, keys: readonly string[]): T {
  const out = { ...patch } as Record<string, unknown>;
  for (const key of keys) delete out[key];
  return out as T;
}

export class PatientSummaryRepository {
  // ------------------------------------------- writes (state.ts ONLY)

  async insertPatientSummary(row: NewPatientSummaryRow): Promise<PatientSummaryRow | null> {
    const [inserted] = await db.insert(s).values(row).onConflictDoNothing().returning();
    return inserted ?? null;
  }

  async updatePatientSummaryCas(
    id: string,
    expect: { status: SummaryStatus | readonly SummaryStatus[]; version?: number },
    patch: Partial<NewPatientSummaryRow>
  ): Promise<PatientSummaryRow | null> {
    if (!isUuid(id)) return null;
    const statuses = typeof expect.status === 'string' ? [expect.status] : [...expect.status];
    if (statuses.length === 0) return null;
    const conditions: SQL[] = [eq(s.id, id), inArray(s.status, statuses)];
    if (expect.version !== undefined) conditions.push(eq(s.version, expect.version));
    const [row] = await db
      .update(s)
      .set({
        ...without(patch, ['id', 'patientId', 'transcriptId', 'version', 'createdAt', 'updatedAt']),
        version: sql`${s.version} + 1`,
        updatedAt: patch.updatedAt ?? new Date(),
      })
      .where(and(...conditions))
      .returning();
    return row ?? null;
  }

  async setPatientSummaryDeliveryCas(
    twilioSid: string,
    from: readonly (DeliveryStatus | null)[],
    to: DeliveryStatus,
    at: Date
  ): Promise<PatientSummaryRow | null> {
    if (!twilioSid || from.length === 0) return null;
    const named = from.filter((f): f is DeliveryStatus => f !== null);
    const statusCond =
      from.includes(null) && named.length > 0
        ? or(isNull(s.deliveryStatus), inArray(s.deliveryStatus, named))
        : from.includes(null)
          ? isNull(s.deliveryStatus)
          : inArray(s.deliveryStatus, named);
    const [row] = await db
      .update(s)
      .set({ deliveryStatus: to, deliveryUpdatedAt: at })
      .where(and(eq(s.twilioSid, twilioSid), statusCond))
      .returning();
    return row ?? null;
  }

  // ---------------------------------------------------------------- reads

  async findPatientSummaryById(id: string): Promise<PatientSummaryRow | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(s).where(eq(s.id, id)).limit(1);
    return row ?? null;
  }

  async findPatientSummaryByTranscriptId(transcriptId: string): Promise<PatientSummaryRow | null> {
    if (!isUuid(transcriptId)) return null;
    const [row] = await db.select().from(s).where(eq(s.transcriptId, transcriptId)).limit(1);
    return row ?? null;
  }

  async listDuePatientSummaryDrafts(now: Date, staleBefore: Date, limit: number): Promise<PatientSummaryRow[]> {
    return db
      .select()
      .from(s)
      .where(
        or(
          and(eq(s.status, 'queued'), lte(s.eligibleAt, now)),
          and(eq(s.status, 'drafting'), or(isNull(s.claimedAt), lt(s.claimedAt, staleBefore)))
        )
      )
      .orderBy(asc(s.createdAt))
      .limit(limit);
  }

  async listSendablePatientSummaries(limit: number): Promise<PatientSummaryRow[]> {
    return db.select().from(s).where(inArray(s.status, SENDABLE)).orderBy(asc(s.createdAt)).limit(limit);
  }

  async listExpiredPatientSummaries(now: Date, limit: number): Promise<PatientSummaryRow[]> {
    return db
      .select()
      .from(s)
      .where(and(inArray(s.status, EXPIRING), lte(s.expiresAt, now)))
      .orderBy(asc(s.createdAt))
      .limit(limit);
  }

  async listStaleSendingPatientSummaries(before: Date, limit: number): Promise<PatientSummaryRow[]> {
    return db
      .select()
      .from(s)
      .where(and(eq(s.status, 'sending'), or(isNull(s.sendClaimedAt), lt(s.sendClaimedAt, before))))
      .orderBy(asc(s.createdAt))
      .limit(limit);
  }

  async listSupersedablePatientSummaries(patientId: string): Promise<PatientSummaryRow[]> {
    if (!isUuid(patientId)) return [];
    return db
      .select()
      .from(s)
      .where(and(eq(s.patientId, patientId), inArray(s.status, SUPERSEDABLE)))
      .orderBy(asc(s.createdAt));
  }

  async listPatientSummariesForPatient(patientId: string, limit: number): Promise<PatientSummaryRow[]> {
    if (!isUuid(patientId)) return [];
    return db.select().from(s).where(eq(s.patientId, patientId)).orderBy(desc(s.createdAt)).limit(limit);
  }

  async listPatientSummariesByStatus(
    statuses: readonly SummaryStatus[],
    organizationIds: readonly string[] | null,
    limit: number
  ): Promise<PatientSummaryRow[]> {
    if (statuses.length === 0) return [];
    const conditions: SQL[] = [inArray(s.status, [...statuses])];
    if (organizationIds !== null) {
      const ids = organizationIds.filter(isUuid);
      if (ids.length === 0) return [];
      conditions.push(inArray(s.organizationId, ids));
    }
    return db
      .select()
      .from(s)
      .where(and(...conditions))
      .orderBy(desc(s.createdAt))
      .limit(limit);
  }

  async findLatestSentPatientSummary(patientId: string, since: Date): Promise<PatientSummaryRow | null> {
    if (!isUuid(patientId)) return null;
    const [row] = await db
      .select()
      .from(s)
      .where(and(eq(s.patientId, patientId), eq(s.status, 'sent'), gte(s.sentAt, since)))
      .orderBy(desc(s.sentAt))
      .limit(1);
    return row ?? null;
  }
}

export const patientSummaryRepository = new PatientSummaryRepository();
