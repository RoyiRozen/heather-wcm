/**
 * Enrollment scan: the ONE writer of enrollment_scans and enrollment_scan_pages
 * (PLAN section 3.4). Owner: Agent A.
 *
 * Every function takes the store first and never throws for a lost race: it
 * returns null or a conflict code.
 *
 * - Every scan write is a compare-and-set on id and an expected status (or
 *   list); the store bumps version and stamps updated_at.
 * - Only beginExtract, completeExtract, failExtract and beginAttach also check
 *   the expected version. Every other scan write checks status only, so two page
 *   uploads at the same time both succeed.
 * - Page writes are compare-and-set on id and an expected status list.
 * - "Clear PHI" is the store's clearScanPhi (both tables, one statement). If it
 *   fails after a close, the row keeps phi_cleared_at NULL and the sweep's
 *   leftover step (clearLeftoverPhi) clears it on the next pass.
 *
 * Nothing here logs, reads the clock or reads the environment.
 */
import type {
  EnrollmentScanPageRow,
  EnrollmentScanRow,
  NewEnrollmentScanRow,
  PageErrorCode,
  PageRead,
  PageStatus,
  ScanErrorCode,
  ScanModels,
  ScanResult,
  ScanSource,
  ScanStatus,
  ScanStore,
  DischargeSummaryParsed,
} from './types';
import { SCAN_LIMITS } from './types';
import {
  ACCEPTS_PAGES,
  CAN_EXTRACT_FROM,
  CLOSED,
  OPEN_FOR_EXPIRY,
  isUsablePage,
} from './state-rules';

export type StateResult<T> = { ok: true; value: T } | { ok: false; code: ScanErrorCode };

/** Page statuses a page can leave for `removed` (PAGE_EDGES). */
const REMOVABLE_PAGE: readonly PageStatus[] = ['reading', 'read', 'failed'];
/** Scan statuses discardScan accepts. */
const DISCARDABLE: readonly ScanStatus[] = ['open', 'extracted', 'failed'];

const READ_MODEL_MAX = 80;
const ERROR_CODE_MAX = 40;

function fail<T>(code: ScanErrorCode): StateResult<T> {
  return { ok: false, code };
}

function ok<T>(value: T): StateResult<T> {
  return { ok: true, value };
}

function isIn(status: string, list: readonly string[]): boolean {
  return list.includes(status);
}

/** The conflict code for a scan whose status does not allow the write. */
function conflictFor(status: string): ScanErrorCode {
  if (isIn(status, CLOSED)) return 'SCAN_CLOSED';
  return 'SCAN_BUSY';
}

/** After a lost compare-and-set: re-read and name the conflict. */
async function conflictAfterLostCas(store: ScanStore, scanId: string): Promise<ScanErrorCode> {
  const fresh = await store.findScanById(scanId);
  if (!fresh) return 'NOT_FOUND';
  return conflictFor(fresh.status);
}

/** The scan patch for "pages changed": back to open, old result cleared. */
function pagesChangedPatch(now: Date): Partial<NewEnrollmentScanRow> {
  return {
    status: 'open',
    result: null,
    parsed: null,
    combinedText: null,
    truncated: false,
    errorCode: null,
    extractedAt: null,
    updatedAt: now,
  };
}

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** Clear PHI after a close. A failure leaves phi_cleared_at NULL for the sweep. */
async function clearPhiAfterClose(store: ScanStore, closed: EnrollmentScanRow, now: Date): Promise<EnrollmentScanRow> {
  try {
    await store.clearScanPhi(closed.id, now);
  } catch {
    return closed;
  }
  const fresh = await store.findScanById(closed.id).catch(() => null);
  return (
    fresh ?? {
      ...closed,
      combinedText: null,
      parsed: null,
      result: null,
      phiClearedAt: new Date(now),
      updatedAt: new Date(now),
    }
  );
}

// ============================================================================
// Scans and pages
// ============================================================================

export async function createScan(
  store: ScanStore,
  i: { createdByUserId: string; organizationId: string | null; source: ScanSource; now: Date }
): Promise<EnrollmentScanRow> {
  return store.insertScan({
    createdByUserId: i.createdByUserId,
    organizationId: i.organizationId,
    source: i.source,
    status: 'open',
    version: 1,
    expiresAt: new Date(i.now.getTime() + SCAN_LIMITS.ttlMs),
    createdAt: i.now,
    updatedAt: i.now,
  });
}

export async function addPage(
  store: ScanStore,
  i: {
    scan: EnrollmentScanRow;
    clientPageId: string;
    replacesPageId?: string;
    contentType: string;
    byteSize: number;
    now: Date;
  }
): Promise<StateResult<{ page: EnrollmentScanPageRow; scan: EnrollmentScanRow; duplicate: boolean }>> {
  const scanId = i.scan.id;

  // A retry of an upload that already landed changes nothing.
  const duplicate = async (): Promise<StateResult<{
    page: EnrollmentScanPageRow;
    scan: EnrollmentScanRow;
    duplicate: boolean;
  }> | null> => {
    const existing = await store.findPageByClientId(scanId, i.clientPageId);
    if (!existing) return null;
    const scan = (await store.findScanById(scanId)) ?? i.scan;
    return ok({ page: existing, scan, duplicate: true });
  };

  const dup = await duplicate();
  if (dup) return dup;

  if (!isIn(i.scan.status, ACCEPTS_PAGES)) return fail(conflictFor(i.scan.status));

  let replaced: EnrollmentScanPageRow | null = null;
  if (i.replacesPageId !== undefined) {
    replaced = await store.findPageById(i.replacesPageId);
    if (!replaced || replaced.scanId !== scanId || replaced.status === 'removed') {
      return (await duplicate()) ?? fail('NOT_FOUND');
    }
  }

  const counts = await store.countPages(scanId);
  if (counts.total >= SCAN_LIMITS.maxUploadsPerScan) return fail('UPLOAD_LIMIT');
  if (!replaced && counts.active >= SCAN_LIMITS.maxPages) return fail('PAGE_LIMIT');

  const scan = await store.updateScanCas(scanId, { status: ACCEPTS_PAGES }, pagesChangedPatch(i.now));
  if (!scan) return fail(await conflictAfterLostCas(store, scanId));

  let position: number;
  if (replaced) {
    const removed = await store.updatePageCas(
      replaced.id,
      { status: REMOVABLE_PAGE },
      { status: 'removed', text: null, updatedAt: i.now }
    );
    if (!removed) return (await duplicate()) ?? fail('NOT_FOUND');
    position = replaced.position;
  } else {
    position = (await store.maxPosition(scanId)) + 1;
  }

  const { page, inserted } = await store.insertPage({
    scanId,
    clientPageId: i.clientPageId,
    position,
    status: 'reading',
    contentType: i.contentType,
    byteSize: i.byteSize,
    readStartedAt: i.now,
    createdAt: i.now,
    updatedAt: i.now,
  });
  return ok({ page, scan, duplicate: !inserted });
}

export async function completePageRead(
  store: ScanStore,
  i: { pageId: string; read: PageRead; sha256: string; now: Date }
): Promise<EnrollmentScanPageRow | null> {
  // A page that is not paperwork (or came back empty) holds no text: null, never
  // '', so the sweep never counts a PHI clear where there was no PHI.
  const capped = i.read.isPaperwork ? cap(i.read.text ?? '', SCAN_LIMITS.pageTextCapChars) : '';
  const text = capped.length > 0 ? capped : null;
  const written = await store.updatePageCas(
    i.pageId,
    { status: 'reading' },
    {
      status: 'read',
      isPaperwork: i.read.isPaperwork,
      legibility: i.read.legibility,
      issues: [...(i.read.issues ?? [])],
      text,
      readModel: i.read.model ? cap(i.read.model, READ_MODEL_MAX) : null,
      sha256: i.sha256,
      readAt: i.now,
      errorCode: null,
      updatedAt: i.now,
    }
  );
  // A read that lands after the scan was discarded or expired would leave page
  // text behind the PHI clear; clear it again at once (the sweep also catches
  // any closed scan whose pages still hold text).
  if (written && text !== null) {
    const scan = await store.findScanById(written.scanId);
    if (scan && isIn(scan.status, CLOSED)) {
      await store.clearScanPhi(scan.id, i.now);
      return { ...written, text: null };
    }
  }
  return written;
}

export async function failPageRead(
  store: ScanStore,
  i: { pageId: string; errorCode: PageErrorCode; now: Date }
): Promise<EnrollmentScanPageRow | null> {
  return store.updatePageCas(
    i.pageId,
    { status: 'reading' },
    { status: 'failed', errorCode: i.errorCode, updatedAt: i.now }
  );
}

export async function removePage(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; pageId: string; now: Date }
): Promise<StateResult<{ scan: EnrollmentScanRow; page: EnrollmentScanPageRow }>> {
  const scanId = i.scan.id;
  if (!isIn(i.scan.status, ACCEPTS_PAGES)) return fail(conflictFor(i.scan.status));

  const target = await store.findPageById(i.pageId);
  if (!target || target.scanId !== scanId || target.status === 'removed') return fail('NOT_FOUND');

  // The scan first, so a busy or closed scan never loses a page.
  const scan = await store.updateScanCas(scanId, { status: ACCEPTS_PAGES }, pagesChangedPatch(i.now));
  if (!scan) return fail(await conflictAfterLostCas(store, scanId));

  const page = await store.updatePageCas(
    i.pageId,
    { status: REMOVABLE_PAGE },
    { status: 'removed', text: null, updatedAt: i.now }
  );
  if (!page) return fail('NOT_FOUND');
  return ok({ scan, page });
}

// ============================================================================
// Extraction
// ============================================================================

export async function beginExtract(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; pages: EnrollmentScanPageRow[]; now: Date }
): Promise<StateResult<EnrollmentScanRow>> {
  if (!isIn(i.scan.status, CAN_EXTRACT_FROM)) return fail(conflictFor(i.scan.status));
  const active = i.pages.filter((pg) => pg.scanId === i.scan.id && pg.status !== 'removed');
  if (active.some((pg) => pg.status === 'reading')) return fail('PAGES_STILL_READING');
  if (!active.some(isUsablePage)) return fail('NO_READABLE_PAGES');

  const scan = await store.updateScanCas(
    i.scan.id,
    { status: CAN_EXTRACT_FROM, version: i.scan.version },
    { status: 'extracting', extractingStartedAt: i.now, errorCode: null, updatedAt: i.now }
  );
  if (!scan) return fail(await conflictAfterLostCas(store, i.scan.id));
  return ok(scan);
}

export async function completeExtract(
  store: ScanStore,
  i: {
    scan: EnrollmentScanRow; // the row beginExtract returned (its version is checked)
    combinedText: string;
    truncated: boolean;
    parsed: Omit<DischargeSummaryParsed, 'rawText'>;
    result: ScanResult;
    models: ScanModels;
    now: Date;
  }
): Promise<EnrollmentScanRow | null> {
  return store.updateScanCas(
    i.scan.id,
    { status: 'extracting', version: i.scan.version },
    {
      status: 'extracted',
      combinedText: i.combinedText,
      truncated: i.truncated,
      parsed: i.parsed as unknown as Record<string, unknown>,
      result: i.result as unknown as Record<string, unknown>,
      models: { ...i.models },
      errorCode: null,
      extractedAt: i.now,
      updatedAt: i.now,
    }
  );
}

export async function failExtract(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; errorCode: string; now: Date }
): Promise<EnrollmentScanRow | null> {
  return store.updateScanCas(
    i.scan.id,
    { status: 'extracting', version: i.scan.version },
    { status: 'failed', errorCode: cap(i.errorCode, ERROR_CODE_MAX), updatedAt: i.now }
  );
}

// ============================================================================
// Attach, discard, expiry
// ============================================================================

export async function beginAttach(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; patientId: string; now: Date }
): Promise<StateResult<EnrollmentScanRow>> {
  if (i.scan.status !== 'extracted') return fail(conflictFor(i.scan.status));
  const scan = await store.updateScanCas(
    i.scan.id,
    { status: 'extracted', version: i.scan.version },
    { status: 'attaching', patientId: i.patientId, attachingStartedAt: i.now, updatedAt: i.now }
  );
  if (!scan) return fail(await conflictAfterLostCas(store, i.scan.id));
  return ok(scan);
}

export async function completeAttach(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<EnrollmentScanRow | null> {
  const attached = await store.updateScanCas(
    i.scan.id,
    { status: 'attaching' },
    { status: 'attached', attachedAt: i.now, updatedAt: i.now }
  );
  if (!attached) return null;
  return clearPhiAfterClose(store, attached, i.now);
}

export async function releaseAttach(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<EnrollmentScanRow | null> {
  return store.updateScanCas(
    i.scan.id,
    { status: 'attaching' },
    { status: 'extracted', patientId: null, updatedAt: i.now }
  );
}

export async function discardScan(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<StateResult<EnrollmentScanRow>> {
  if (!isIn(i.scan.status, DISCARDABLE)) return fail(conflictFor(i.scan.status));
  const discarded = await store.updateScanCas(
    i.scan.id,
    { status: DISCARDABLE },
    { status: 'discarded', closedAt: i.now, updatedAt: i.now }
  );
  if (!discarded) return fail(await conflictAfterLostCas(store, i.scan.id));
  return ok(await clearPhiAfterClose(store, discarded, i.now));
}

export async function expireScan(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<EnrollmentScanRow | null> {
  const expired = await store.updateScanCas(
    i.scan.id,
    { status: OPEN_FOR_EXPIRY },
    { status: 'expired', closedAt: i.now, updatedAt: i.now }
  );
  if (!expired) return null;
  return clearPhiAfterClose(store, expired, i.now);
}

// ============================================================================
// Sweep resets
// ============================================================================

export async function resetStaleExtracting(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<EnrollmentScanRow | null> {
  return store.updateScanCas(
    i.scan.id,
    // Version too: a fresh run that started after the sweep listed this row is never reset.
    { status: 'extracting', version: i.scan.version },
    { status: 'failed', errorCode: 'interrupted', updatedAt: i.now }
  );
}

export async function resetStaleAttaching(
  store: ScanStore,
  i: { scan: EnrollmentScanRow; now: Date }
): Promise<EnrollmentScanRow | null> {
  return store.updateScanCas(
    i.scan.id,
    // Version too: a fresh run that started after the sweep listed this row is never reset.
    { status: 'attaching', version: i.scan.version },
    { status: 'extracted', patientId: null, updatedAt: i.now }
  );
}

export async function resetStaleReading(
  store: ScanStore,
  i: { pageId: string; now: Date }
): Promise<EnrollmentScanPageRow | null> {
  return store.updatePageCas(
    i.pageId,
    { status: 'reading' },
    { status: 'failed', errorCode: 'interrupted', updatedAt: i.now }
  );
}

export async function clearLeftoverPhi(store: ScanStore, i: { scanId: string; now: Date }): Promise<void> {
  const scan = await store.findScanById(i.scanId);
  // Also re-clears a scan whose phi_cleared_at is set when a page read landed after
  // the clear (listClosedWithPhi returns those too). clearScanPhi is idempotent.
  if (!scan || !isIn(scan.status, CLOSED)) return;
  await store.clearScanPhi(scan.id, i.now);
}
