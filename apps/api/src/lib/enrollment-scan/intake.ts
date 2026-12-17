/**
 * Enrollment scan: receive one page (sniff, prepare, read, save) (PLAN section 3.6). Owner: Agent B.
 *
 * Reads the store through ports.scanStore; every write goes through state.ts
 * (the one writer). The image buffer is never stored and never logged; log
 * lines carry ids, codes, counts, byte sizes and durations only.
 */
import { createHash } from 'node:crypto';
import type {
  EnrollmentScanPageRow,
  EnrollmentScanPorts,
  EnrollmentScanRow,
  PageErrorCode,
  ScanErrorCode,
  ScanOutcome,
  ScanPageView,
  ScanView,
} from '../../../../../packages/triage/src/enrollment-scan/types';
import {
  OPEN_FOR_EXPIRY,
  activePagesInOrder,
  pageQuality,
} from '../../../../../packages/triage/src/enrollment-scan/state-rules';
import {
  addPage,
  completePageRead,
  expireScan,
  failPageRead,
} from '../../../../../packages/triage/src/enrollment-scan/state';
import { sniffImageType, type SniffedImageType } from '../discharge-photos/image-prep';
import { resolveEnrollmentScanPorts } from './ports';
import { buildPageView, buildScanView } from './view';

const CLIENT_PAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const READ_RETRY_DELAY_MS = 1000;
const PREP_ERROR_CODES: readonly PageErrorCode[] = ['unsupported_type', 'heic_unsupported', 'corrupt'];

const MIME_BY_TYPE: Record<Exclude<SniffedImageType, 'unknown' | 'gif'>, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
};

type PageOutcome = ScanOutcome<{ page: ScanPageView; scan: ScanView; duplicate: boolean }>;

function fail(status: number, code: ScanErrorCode): { ok: false; status: number; code: ScanErrorCode } {
  return { ok: false, status, code };
}

function statusForConflict(code: ScanErrorCode): number {
  if (code === 'NOT_FOUND') return 404;
  if (code === 'SCAN_EXPIRED') return 410;
  if (code === 'BAD_REQUEST') return 400;
  return 409;
}

function errorCodeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function isRetryable(error: unknown): boolean {
  if (errorCodeOf(error) === 'model_timeout') return true;
  return Boolean(error && typeof error === 'object' && (error as { retryable?: unknown }).retryable === true);
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/** The scan expired by the clock but the sweep has not run yet. */
function expiredByClock(scan: EnrollmentScanRow, now: Date): boolean {
  return (
    (OPEN_FOR_EXPIRY as readonly string[]).includes(scan.status) && scan.expiresAt.getTime() <= now.getTime()
  );
}

/** The page and scan views as the browser sees them now (fresh reads). */
async function currentViews(
  ports: EnrollmentScanPorts,
  scanId: string,
  pageId: string,
  fallbackScan: EnrollmentScanRow,
  fallbackPage: EnrollmentScanPageRow
): Promise<{ page: ScanPageView; scan: ScanView }> {
  const scan = (await ports.scanStore.findScanById(scanId)) ?? fallbackScan;
  const pages = await ports.scanStore.listPages(scanId);
  const page = pages.find((p) => p.id === pageId) ?? fallbackPage;
  const index = activePagesInOrder(pages).findIndex((p) => p.id === page.id);
  return { page: buildPageView(page, index >= 0 ? index + 1 : 0), scan: buildScanView(scan, pages) };
}

export async function receivePage(
  input: {
    scanId: string;
    userId: string;
    file: { buffer: Buffer; mimetype: string; size: number };
    clientPageId: string;
    replacesPageId?: string;
  },
  portOverrides?: Partial<EnrollmentScanPorts>
): Promise<PageOutcome> {
  const ports = resolveEnrollmentScanPorts(portOverrides);
  const store = ports.scanStore;
  const startedAt = ports.now();

  // 1. The scan, owned by this user and not expired.
  const scan = await store.findScanById(input.scanId);
  if (!scan || scan.createdByUserId !== input.userId) return fail(404, 'NOT_FOUND');
  if (scan.status === 'expired') return fail(410, 'SCAN_EXPIRED');
  if (expiredByClock(scan, startedAt)) {
    await expireScan(store, { scan, now: ports.now() });
    ports.log.info('expired', { scanId: scan.id });
    return fail(410, 'SCAN_EXPIRED');
  }

  // 2. The browser's page id.
  if (typeof input.clientPageId !== 'string' || !CLIENT_PAGE_ID_RE.test(input.clientPageId)) {
    return fail(400, 'BAD_REQUEST');
  }

  // 3. A retry of a page already received: answer with it, change nothing.
  const existing = await store.findPageByClientId(scan.id, input.clientPageId);
  if (existing) {
    const views = await currentViews(ports, scan.id, existing.id, scan, existing);
    ports.log.info('page_duplicate', { scanId: scan.id, pageId: existing.id, status: existing.status });
    return { ok: true, value: { ...views, duplicate: true } };
  }

  // 4. The type from the bytes, never the declared type.
  const sniffed = sniffImageType(input.file.buffer);
  if (sniffed === 'unknown' || sniffed === 'gif') return fail(415, 'UNSUPPORTED_TYPE');
  const contentType = MIME_BY_TYPE[sniffed];
  const byteSize = input.file.size;

  // 5. The page row (the one writer checks the limits and the scan status).
  const added = await addPage(store, {
    scan,
    clientPageId: input.clientPageId,
    ...(input.replacesPageId ? { replacesPageId: input.replacesPageId } : {}),
    contentType,
    byteSize,
    now: ports.now(),
  });
  if (!added.ok) return fail(statusForConflict(added.code), added.code);
  if (added.value.duplicate) {
    const views = await currentViews(ports, scan.id, added.value.page.id, added.value.scan, added.value.page);
    ports.log.info('page_duplicate', { scanId: scan.id, pageId: added.value.page.id, status: added.value.page.status });
    return { ok: true, value: { ...views, duplicate: true } };
  }
  const pageRow = added.value.page;

  const finishFailed = async (errorCode: PageErrorCode, errorName?: string): Promise<PageOutcome> => {
    const failed = await failPageRead(store, { pageId: pageRow.id, errorCode, now: ports.now() });
    const views = await currentViews(ports, scan.id, pageRow.id, added.value.scan, failed ?? pageRow);
    ports.log.warn('page_failed', {
      scanId: scan.id,
      pageId: pageRow.id,
      errorCode,
      ...(errorName ? { errorName } : {}),
      byteSize,
      durationMs: ports.now().getTime() - startedAt.getTime(),
    });
    return { ok: true, value: { ...views, duplicate: false } };
  };

  // 6. Prepare the image (upright, resized, metadata stripped).
  let prepared: { buffer: Buffer; contentType: string };
  try {
    prepared = await ports.prepareImage({ buffer: input.file.buffer, contentType });
  } catch (error) {
    const code = errorCodeOf(error);
    const errorCode: PageErrorCode = PREP_ERROR_CODES.includes(code as PageErrorCode)
      ? (code as PageErrorCode)
      : 'corrupt';
    return finishFailed(errorCode, errorNameOf(error));
  }

  // 7. Read it; one retry after a second on a timeout or a retryable error.
  let read;
  try {
    read = await ports.readPage(prepared);
  } catch (first) {
    if (!isRetryable(first)) {
      return finishFailed(errorCodeOf(first) === 'model_timeout' ? 'model_timeout' : 'model_error', errorNameOf(first));
    }
    await delay(READ_RETRY_DELAY_MS);
    try {
      read = await ports.readPage(prepared);
    } catch (second) {
      return finishFailed(
        errorCodeOf(second) === 'model_timeout' ? 'model_timeout' : 'model_error',
        errorNameOf(second)
      );
    }
  }

  // 8. Save the read. null: the page was removed while it was being read.
  const sha256 = createHash('sha256').update(prepared.buffer).digest('hex');
  const saved = await completePageRead(store, { pageId: pageRow.id, read, sha256, now: ports.now() });

  // 9. The views and one log line.
  const views = await currentViews(ports, scan.id, pageRow.id, added.value.scan, saved ?? pageRow);
  const finalRow = (await store.findPageById(pageRow.id)) ?? saved ?? pageRow;
  ports.log.info('page_read', {
    scanId: scan.id,
    pageId: pageRow.id,
    status: finalRow.status,
    quality: pageQuality(finalRow),
    byteSize,
    durationMs: ports.now().getTime() - startedAt.getTime(),
    ...(read.model ? { model: read.model } : {}),
    dropped: saved === null,
  });
  return { ok: true, value: { ...views, duplicate: false } };
}
