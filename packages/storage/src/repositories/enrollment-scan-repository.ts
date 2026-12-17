/**
 * Enrollment scans (0119, ENROLLMENT_SCAN). Owner: Agent A.
 *
 * ONE WRITER: packages/triage/src/enrollment-scan/state.ts is the only module
 * that may call the write methods below (insertScan, updateScanCas,
 * clearScanPhi, insertPage, updatePageCas). The grep test in
 * scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every write is a single statement:
 *   - scans: `UPDATE ... WHERE id AND status IN (...) [AND version] RETURNING *`
 *     with `version = version + 1` computed in SQL;
 *   - pages: `UPDATE ... WHERE id AND status IN (...) RETURNING *`;
 *   - insertPage: `ON CONFLICT (scan_id, client_page_id) DO NOTHING`, then the
 *     existing row is selected;
 *   - clearScanPhi: one data-modifying CTE over both tables (no db.transaction,
 *     which the pg-proxy test driver refuses).
 * Reads order the way packages/triage/src/enrollment-scan/memory-ports.ts does.
 * Unknown (or non-uuid) ids return null and never throw. Nothing here logs
 * page text or extracted values.
 */
import { and, asc, count, eq, inArray, lte, sql } from 'drizzle-orm';
import {
  db,
  enrollmentScanPages,
  enrollmentScans,
  type EnrollmentScan,
  type EnrollmentScanPage,
  type NewEnrollmentScan,
  type NewEnrollmentScanPage,
} from '../db';

// A storage file never imports packages/triage, so the status lists are
// restated here; they must match state-rules.ts (OPEN_FOR_EXPIRY, CLOSED).
type ScanStatus = 'open' | 'extracting' | 'extracted' | 'failed' | 'attaching' | 'attached' | 'discarded' | 'expired';
type PageStatus = 'reading' | 'read' | 'failed' | 'removed';

const OPEN_FOR_EXPIRY_STATUSES: readonly ScanStatus[] = ['open', 'extracting', 'extracted', 'failed'];
const CLOSED_STATUSES: readonly ScanStatus[] = ['attached', 'discarded', 'expired'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const s = enrollmentScans;
const p = enrollmentScanPages;

function isUuid(id: string): boolean {
  return typeof id === 'string' && UUID_RE.test(id);
}

function statusList<S extends string>(status: S | readonly S[]): S[] {
  return typeof status === 'string' ? [status] : [...status];
}

/** Drop keys a CAS write never takes from the caller. */
function without<T extends object>(patch: T, keys: readonly string[]): T {
  const out = { ...patch } as Record<string, unknown>;
  for (const key of keys) delete out[key];
  return out as T;
}

export class EnrollmentScanRepository {
  // ------------------------------------------- writes (state.ts ONLY)

  async insertScan(row: NewEnrollmentScan): Promise<EnrollmentScan> {
    const [inserted] = await db.insert(s).values(row).returning();
    return inserted;
  }

  /**
   * `WHERE id AND status IN (...) [AND version = $n]`; sets
   * `version = version + 1` and `updated_at` (the patch's, else now). The
   * updated row, or null when the row is gone or the condition no longer holds.
   */
  async updateScanCas(
    id: string,
    expect: { status: ScanStatus | readonly ScanStatus[]; version?: number },
    patch: Partial<NewEnrollmentScan>
  ): Promise<EnrollmentScan | null> {
    if (!isUuid(id)) return null;
    const statuses = statusList(expect.status);
    if (statuses.length === 0) return null;
    const conditions = [eq(s.id, id), inArray(s.status, statuses)];
    if (expect.version !== undefined) conditions.push(eq(s.version, expect.version));
    const [row] = await db
      .update(s)
      .set({
        ...without(patch, ['id', 'version', 'updatedAt', 'createdAt']),
        version: sql`${s.version} + 1`,
        updatedAt: patch.updatedAt ?? new Date(),
      })
      .where(and(...conditions))
      .returning();
    return row ?? null;
  }

  /**
   * One statement, both tables: the scan's combined_text, parsed and result
   * become NULL and phi_cleared_at is stamped; every page's text becomes NULL.
   * Status, version and the non-PHI columns are never touched.
   */
  async clearScanPhi(scanId: string, now: Date): Promise<void> {
    if (!isUuid(scanId)) return;
    // Timestamps go in the way drizzle's timestamp columns send them (ISO text,
    // stored as UTC wall time in a column without time zone).
    const at = now.toISOString();
    await db.execute(sql`WITH s AS (
  UPDATE "enrollment_scans"
     SET "combined_text" = NULL, "parsed" = NULL, "result" = NULL,
         "phi_cleared_at" = ${at}::timestamp, "updated_at" = ${at}::timestamp
   WHERE "id" = ${scanId}
  RETURNING "id"
)
UPDATE "enrollment_scan_pages"
   SET "text" = NULL, "updated_at" = ${at}::timestamp
 WHERE "scan_id" = ${scanId}`);
  }

  /**
   * `INSERT ... ON CONFLICT (scan_id, client_page_id) DO NOTHING RETURNING *`;
   * when nothing was inserted, the existing row with that client page id.
   */
  async insertPage(row: NewEnrollmentScanPage): Promise<{ page: EnrollmentScanPage; inserted: boolean }> {
    const [inserted] = await db
      .insert(p)
      .values(row)
      .onConflictDoNothing({ target: [p.scanId, p.clientPageId] })
      .returning();
    if (inserted) return { page: inserted, inserted: true };
    const existing = await this.findPageByClientId(row.scanId, row.clientPageId);
    if (!existing) throw new Error('enrollment_scan_pages insert conflicted but no row was found');
    return { page: existing, inserted: false };
  }

  /** `WHERE id AND status IN (...)`; sets `updated_at` (the patch's, else now). */
  async updatePageCas(
    id: string,
    expect: { status: PageStatus | readonly PageStatus[] },
    patch: Partial<NewEnrollmentScanPage>
  ): Promise<EnrollmentScanPage | null> {
    if (!isUuid(id)) return null;
    const statuses = statusList(expect.status);
    if (statuses.length === 0) return null;
    const [row] = await db
      .update(p)
      .set({
        ...without(patch, ['id', 'scanId', 'updatedAt', 'createdAt']),
        updatedAt: patch.updatedAt ?? new Date(),
      })
      .where(and(eq(p.id, id), inArray(p.status, statuses)))
      .returning();
    return row ?? null;
  }

  // ---------------------------------------------------------------- reads

  async findScanById(id: string): Promise<EnrollmentScan | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(s).where(eq(s.id, id)).limit(1);
    return row ?? null;
  }

  async findPageById(id: string): Promise<EnrollmentScanPage | null> {
    if (!isUuid(id)) return null;
    const [row] = await db.select().from(p).where(eq(p.id, id)).limit(1);
    return row ?? null;
  }

  async findPageByClientId(scanId: string, clientPageId: string): Promise<EnrollmentScanPage | null> {
    if (!isUuid(scanId)) return null;
    const [row] = await db
      .select()
      .from(p)
      .where(and(eq(p.scanId, scanId), eq(p.clientPageId, clientPageId)))
      .limit(1);
    return row ?? null;
  }

  /** Every row of the scan (removed included), by position, created_at, id. */
  async listPages(scanId: string): Promise<EnrollmentScanPage[]> {
    if (!isUuid(scanId)) return [];
    return db
      .select()
      .from(p)
      .where(eq(p.scanId, scanId))
      .orderBy(asc(p.position), asc(p.createdAt), asc(p.id));
  }

  /** active = rows not removed; total = every row (removed and retaken ones included). */
  async countPages(scanId: string): Promise<{ active: number; total: number }> {
    if (!isUuid(scanId)) return { active: 0, total: 0 };
    const [row] = await db
      .select({
        active: sql<number>`count(*) filter (where ${p.status} <> 'removed')`,
        total: count(),
      })
      .from(p)
      .where(eq(p.scanId, scanId));
    return { active: Number(row?.active ?? 0), total: Number(row?.total ?? 0) };
  }

  /** The highest position of any row of the scan; 0 when none. */
  async maxPosition(scanId: string): Promise<number> {
    if (!isUuid(scanId)) return 0;
    const [row] = await db
      .select({ max: sql<number>`coalesce(max(${p.position}), 0)` })
      .from(p)
      .where(eq(p.scanId, scanId));
    return Number(row?.max ?? 0);
  }

  /** Status in OPEN_FOR_EXPIRY and expires_at <= now, soonest first. */
  async listExpirable(now: Date, limit: number): Promise<EnrollmentScan[]> {
    return db
      .select()
      .from(s)
      .where(and(inArray(s.status, [...OPEN_FOR_EXPIRY_STATUSES]), lte(s.expiresAt, now)))
      .orderBy(asc(s.expiresAt), asc(s.id))
      .limit(limit);
  }

  /** Status extracting and extracting_started_at <= before, oldest first. */
  async listStaleExtracting(before: Date, limit: number): Promise<EnrollmentScan[]> {
    return db
      .select()
      .from(s)
      .where(and(eq(s.status, 'extracting'), lte(s.extractingStartedAt, before)))
      .orderBy(asc(s.extractingStartedAt), asc(s.id))
      .limit(limit);
  }

  /** Status attaching and attaching_started_at <= before, oldest first. */
  async listStaleAttaching(before: Date, limit: number): Promise<EnrollmentScan[]> {
    return db
      .select()
      .from(s)
      .where(and(eq(s.status, 'attaching'), lte(s.attachingStartedAt, before)))
      .orderBy(asc(s.attachingStartedAt), asc(s.id))
      .limit(limit);
  }

  /** Pages with status reading and read_started_at <= before, oldest first. */
  async listStaleReadingPages(before: Date, limit: number): Promise<EnrollmentScanPage[]> {
    return db
      .select()
      .from(p)
      .where(and(eq(p.status, 'reading'), lte(p.readStartedAt, before)))
      .orderBy(asc(p.readStartedAt), asc(p.id))
      .limit(limit);
  }

  /** Status in CLOSED and phi_cleared_at IS NULL, oldest created first. */
  async listClosedWithPhi(limit: number): Promise<EnrollmentScan[]> {
    return db
      .select()
      .from(s)
      .where(
        and(
          inArray(s.status, [...CLOSED_STATUSES]),
          // Not yet cleared, or a page read landed after the clear.
          sql`(${s.phiClearedAt} IS NULL OR EXISTS (SELECT 1 FROM ${p} WHERE ${p.scanId} = ${s.id} AND ${p.text} IS NOT NULL AND ${p.text} <> ''))`
        )
      )
      .orderBy(asc(s.createdAt), asc(s.id))
      .limit(limit);
  }
}

export const enrollmentScanRepository = new EnrollmentScanRepository();
