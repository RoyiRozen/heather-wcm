/**
 * Enrollment scan: the browser views (PLAN section 3.12). Owner: Agent C. Pure.
 *
 * A view never carries page text, combined_text, parsed, sha256, read_model or
 * created_by_user_id. The one PHI it may carry is `result`, and only while the
 * scan is extracted or attaching (the nurse is looking at the form it filled).
 */
import {
  activePagesInOrder,
  canExtract,
  pageQuality,
} from '../../../../../packages/triage/src/enrollment-scan/state-rules';
import {
  SCAN_LIMITS,
  type EnrollmentScanPageRow,
  type EnrollmentScanRow,
  type PageErrorCode,
  type PageStatus,
  type ScanPageView,
  type ScanResult,
  type ScanSource,
  type ScanStatus,
  type ScanView,
} from '../../../../../packages/triage/src/enrollment-scan/types';

const RESULT_VISIBLE: readonly string[] = ['extracted', 'attaching'];

export function buildPageView(page: EnrollmentScanPageRow, number: number): ScanPageView {
  return {
    id: page.id,
    clientPageId: page.clientPageId,
    number,
    status: page.status as PageStatus,
    quality: pageQuality(page),
    issues: [...(page.issues ?? [])],
    errorCode: (page.errorCode as PageErrorCode | null) ?? null,
  };
}

export function buildScanView(scan: EnrollmentScanRow, pages: EnrollmentScanPageRow[]): ScanView {
  const own = pages.filter((p) => p.scanId === scan.id);
  const active = activePagesInOrder(own);
  const result =
    RESULT_VISIBLE.includes(scan.status) && scan.result ? (structuredClone(scan.result) as unknown as ScanResult) : null;
  return {
    id: scan.id,
    status: scan.status as ScanStatus,
    version: scan.version,
    source: scan.source as ScanSource,
    pages: active.map((page, index) => buildPageView(page, index + 1)),
    limits: { maxPages: SCAN_LIMITS.maxPages, maxPageBytes: SCAN_LIMITS.maxPageBytes },
    canExtract: canExtract(scan, own),
    expiresAt: new Date(scan.expiresAt).toISOString(),
    result,
    patientId: scan.patientId ?? null,
    errorCode: scan.errorCode ?? null,
  };
}
