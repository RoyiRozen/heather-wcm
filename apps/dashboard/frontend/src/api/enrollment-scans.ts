/**
 * Enrollment scan client (ENROLLMENT_SCAN kill switch, on by default).
 *
 * The nurse photographs the discharge papers on the enrollment page; the
 * server reads each page, extracts the form values, and attaches the result to
 * the new patient at enrollment. Mirrors `apps/api/src/routes/enrollment-scans.ts`
 * and the views built in `apps/api/src/lib/enrollment-scan/view.ts`.
 *
 * The frontend cannot import server files, so the types below are copied by
 * hand from `packages/triage/src/enrollment-scan/types.ts` and every scan that
 * comes back is checked at run time by `parseScanView`. Every route except
 * /status answers 404 (`DISABLED`) with the kill switch off.
 *
 * Page photos travel only in request bodies; nothing here stores them.
 */
import { api, apiFetch } from '../api';
import type { DischargePatientMatch, DischargeSummarySuggestions } from '../api';
import { parseScanPageView, parseScanView } from '../lib/enrollment-scan/scan-view-guard';

// ---------------------------------------------------------------------------
// Types (copied from packages/triage/src/enrollment-scan/types.ts)
// ---------------------------------------------------------------------------

export const SCAN_STATUSES = ['open', 'extracting', 'extracted', 'failed', 'attaching', 'attached', 'discarded', 'expired'] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];
export const PAGE_STATUSES = ['reading', 'read', 'failed', 'removed'] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];
export type ScanSource = 'camera' | 'upload' | 'paste' | 'mixed';
export type PageQuality = 'good' | 'retake' | 'not_paperwork' | 'unreadable';
export type PageErrorCode =
  | 'unsupported_type' | 'heic_unsupported' | 'corrupt' | 'too_large'
  | 'model_error' | 'model_timeout' | 'interrupted';
export type ScanErrorCode =
  | 'DISABLED' | 'NOT_FOUND' | 'BAD_REQUEST' | 'SCAN_CLOSED' | 'SCAN_BUSY' | 'SCAN_EXPIRED'
  | 'PAGE_LIMIT' | 'UPLOAD_LIMIT' | 'PAGE_TOO_LARGE' | 'UNSUPPORTED_TYPE'
  | 'PAGES_STILL_READING' | 'NO_READABLE_PAGES' | 'EXTRACT_FAILED'
  | 'PATIENT_NOT_FOUND' | 'MIXED_PAPERS' | 'ATTACH_FAILED';

/** Copied from `PageIssue` in packages/storage/src/schema.ts. */
export type PageIssue = 'blurry' | 'cut_off' | 'glare' | 'too_dark' | 'too_far' | 'rotated' | 'handwriting';

export type EdDiagnosisKey = 'abdominal_pain_normal_workup' | 'chest_pain_normal_workup' | 'infection_antibiotics';
export type ProtocolTileId = 'edp' | 'ctp';

/** Which part of the papers filled a group of form fields (the browser maps these to fields). */
export type ScanSourceKey =
  | 'name' | 'mrn' | 'dob' | 'sex' | 'admissionDate' | 'dischargeDate' | 'diagnosis'
  | 'medications' | 'followUps' | 'warningSigns' | 'allergies' | 'hospital' | 'attending'
  | 'weight' | 'fluidLimit' | 'sodiumLimit' | 'ejectionFraction' | 'nyhaClass' | 'instructions';

export type LeftOutSection =
  | 'medication' | 'follow_up' | 'warning_sign' | 'allergy' | 'diagnosis' | 'instruction'
  | 'name' | 'mrn' | 'hospital' | 'attending' | 'discharge_date' | 'weight' | 'limit';
export interface ScanLeftOut { section: LeftOutSection; reason: 'not_on_pages' | 'suspicious'; count: number }

export interface ScanPhone { e164: string; display: string; page: number }
export interface ScanDemographics {
  dob: string | null;            // YYYY-MM-DD
  sex: 'female' | 'male' | null;
  admissionDate: string | null;  // YYYY-MM-DD
  phones: ScanPhone[];           // patient phone lines only, at most 2, never auto-filled
}

export interface ScanIdentityPage { page: number; name: string | null; mrn: string | null }
export interface ScanIdentity {
  mixedPapers: boolean;
  pages: ScanIdentityPage[];      // only pages that carry a patient name or MRN line
  nameOnPapers: string | null;    // the first page's patient name (staff-facing only)
  typedName: 'matched' | 'mismatch' | 'unknown' | null; // null when nothing was typed
}

export interface ScanHints { protocol: ProtocolTileId | null; edDiagnosis: EdDiagnosisKey | null }

export type ScanNoticeCode =
  | 'truncated' | 'mixed_papers' | 'typed_name_mismatch' | 'dob_ambiguous' | 'dob_conflict'
  | 'sex_conflict' | 'admission_conflict' | 'suspicious_lines' | 'retake_pages_used'
  | 'pages_skipped' | 'llm_unavailable';
export interface ScanNotice { code: ScanNoticeCode; pages?: number[]; count?: number }

/** Returned while the scan is extracted or attaching. Holds PHI: never log it or store it. */
export interface ScanResult {
  version: 1;
  builtAt: string;                         // ISO
  pageCount: number;                       // active pages when the extraction ran
  usedPages: number[];                     // page numbers whose text was used
  truncated: boolean;
  language: 'en' | 'es' | 'other';
  suggestions: DischargeSummarySuggestions; // built from the checked parse only
  matches: DischargePatientMatch[];        // org-scoped
  extractionWarnings: string[];            // the parser's own warnings, as the preview shows today
  unparseableMedications: string[];
  demographics: ScanDemographics;
  sources: Partial<Record<ScanSourceKey, number[]>>;
  leftOut: ScanLeftOut[];
  identity: ScanIdentity;
  hints: ScanHints;
  notices: ScanNotice[];
}

export interface ScanPageView {
  id: string;
  clientPageId: string;
  number: number;                 // 1-based display number among active pages
  status: PageStatus;
  quality: PageQuality | null;    // null while reading or failed
  issues: PageIssue[];
  errorCode: PageErrorCode | null;
}

export interface ScanView {
  id: string;
  status: ScanStatus;
  version: number;
  source: ScanSource;
  pages: ScanPageView[];          // active pages (not removed), in display order
  limits: { maxPages: number; maxPageBytes: number };
  canExtract: boolean;
  expiresAt: string;
  result: ScanResult | null;      // only while status is extracted or attaching
  patientId: string | null;
  errorCode: string | null;
}

/** Sections of the form the nurse changed after the scan filled them (or filled when the scan had nothing). */
export interface ScanEditedSections {
  followUps?: boolean;     // form field followUpAppointments
  medications?: boolean;   // medicationsInput
  warningSigns?: boolean;  // warningSymptoms
  allergies?: boolean;     // allergies
  diagnosis?: boolean;     // diagnosis
}

export interface EnrollmentScanStatus { enabled: boolean; maxPages: number; maxPageBytes: number }

export interface UploadedScanPage { page: ScanPageView; scan: ScanView; duplicate: boolean }

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

const BASE = '/api/enrollment-scans';
const scanPath = (scanId: string) => `${BASE}/${encodeURIComponent(scanId)}`;

/** Upload: the server may read for 30 s, wait 1 s and read again for 30 s. */
// Nov 6, 2026: two minutes per page so a slow ED connection can finish sending it.
const UPLOAD_TIMEOUT_MS = 120000;
const EXTRACT_TIMEOUT_MS = 150000;
const ATTACH_TIMEOUT_MS = 60000;

function scanFrom(body: unknown): ScanView {
  const scan = body && typeof body === 'object' ? (body as { scan?: unknown }).scan : undefined;
  return parseScanView(scan);
}

export const getEnrollmentScanStatus = () => apiFetch<EnrollmentScanStatus>(`${BASE}/status`);

export async function createEnrollmentScan(source: ScanSource): Promise<ScanView> {
  const body = await api.request<unknown>(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source }),
  });
  return scanFrom(body);
}

export async function getEnrollmentScan(scanId: string): Promise<ScanView> {
  return scanFrom(await api.request<unknown>(scanPath(scanId)));
}

export async function uploadEnrollmentScanPage(
  scanId: string,
  blob: Blob,
  opts: { clientPageId: string; replacesPageId?: string }
): Promise<UploadedScanPage> {
  const form = new FormData();
  form.append('page', blob, 'page.jpg');
  form.append('clientPageId', opts.clientPageId);
  if (opts.replacesPageId) form.append('replacesPageId', opts.replacesPageId);
  const body = await api.request<unknown>(`${scanPath(scanId)}/pages`, { method: 'POST', body: form }, UPLOAD_TIMEOUT_MS);
  const record = (body && typeof body === 'object' ? body : {}) as { page?: unknown; scan?: unknown; duplicate?: unknown };
  const scan = parseScanView(record.scan);
  const page = parseScanPageView(record.page, 'page');
  return { page, scan, duplicate: record.duplicate === true };
}

export async function removeEnrollmentScanPage(scanId: string, pageId: string): Promise<ScanView> {
  const body = await api.request<unknown>(`${scanPath(scanId)}/pages/${encodeURIComponent(pageId)}`, { method: 'DELETE' });
  return scanFrom(body);
}

export async function extractEnrollmentScan(
  scanId: string,
  typed: { typedFirstName?: string; typedLastName?: string }
): Promise<ScanView> {
  const body = await api.request<unknown>(
    `${scanPath(scanId)}/extract`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(typed ?? {}),
    },
    EXTRACT_TIMEOUT_MS
  );
  return scanFrom(body);
}

export async function attachEnrollmentScan(
  scanId: string,
  patientId: string,
  opts: { confirmSamePatient?: boolean; edited?: ScanEditedSections } = {}
): Promise<ScanView> {
  const body = await api.request<unknown>(
    `${scanPath(scanId)}/attach`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patientId, ...opts }),
    },
    ATTACH_TIMEOUT_MS
  );
  return scanFrom(body);
}

/**
 * `keepalive`: the page is going away (pagehide), so the browser finishes the
 * request after the page is gone. `api.request` passes it to fetch with the
 * same Authorization header it always adds.
 */
export async function discardEnrollmentScan(
  scanId: string,
  opts: { keepalive?: boolean } = {}
): Promise<{ discarded: true }> {
  await api.request<unknown>(scanPath(scanId), opts.keepalive ? { method: 'DELETE', keepalive: true } : { method: 'DELETE' });
  return { discarded: true };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The HTTP status and server `code` that `api.request` puts on a refused
 * request. A timeout or network error has no status (null). `api.request`
 * throws a plain `Error('Authentication required')` on a 401, so that exact
 * message gives 401.
 */
export function errorInfo(error: unknown): { status: number | null; code: string | null } {
  if (!error || typeof error !== 'object') return { status: null, code: null };
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : null;
  if (typeof record.status === 'number' && Number.isFinite(record.status)) {
    return { status: record.status, code };
  }
  if (record.message === 'Authentication required') return { status: 401, code };
  return { status: null, code };
}
