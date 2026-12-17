/**
 * Enrollment scan (ENROLLMENT_SCAN, on by default): every shared type, constant,
 * code and port interface. Builders import from here and never redefine these.
 *
 * Pure: nothing runs on import. The row types come from the drizzle tables in
 * packages/storage/src/schema.ts (migration 0119).
 */
import type {
  EnrollmentScan,
  EnrollmentScanPage,
  NewEnrollmentScan,
  NewEnrollmentScanPage,
  PageIssue,
  PageLegibility,
} from '../../../storage/src/schema';
import type { PageRead } from '../discharge-photos/types';
import type {
  DischargeAutofillSuggestions,
  DischargePatientMatch,
  DischargeSummaryParsed,
} from '../../../../apps/api/src/lib/discharge-parser';
import { PAGE_READ_TIMEOUT_MS, PAGE_TEXT_CAP_CHARS } from '../discharge-photos/types';

export type { DischargeAutofillSuggestions, DischargePatientMatch, DischargeSummaryParsed, PageIssue, PageLegibility, PageRead };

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

export const SCAN_LIMITS = {
  maxPages: 10,
  maxUploadsPerScan: 30,
  maxPageBytes: 8 * 1024 * 1024,
  pageTextCapChars: PAGE_TEXT_CAP_CHARS,
  modelTextCapChars: 40_000,
  ttlMs: 12 * 60 * 60 * 1000,
  pageReadTimeoutMs: PAGE_READ_TIMEOUT_MS,
  extractTimeoutMs: 120_000,
  demographicsTimeoutMs: 20_000,
  staleReadingMs: 2 * 60 * 1000,
  staleExtractingMs: 5 * 60 * 1000,
  staleAttachingMs: 5 * 60 * 1000,
  sweepBatch: 50,
} as const;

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

/** Stored in enrollment_scans.result and returned to the browser. Holds PHI. */
export interface ScanResult {
  version: 1;
  builtAt: string;                         // ISO
  pageCount: number;                       // active pages when the extraction ran
  usedPages: number[];                     // page numbers whose text was used
  truncated: boolean;
  language: 'en' | 'es' | 'other';
  suggestions: DischargeAutofillSuggestions; // built from the CHECKED parse only
  matches: DischargePatientMatch[];        // org-scoped (PLAN section 3.13)
  extractionWarnings: string[];            // the parser's own warnings, as the preview shows today
  unparseableMedications: string[];
  demographics: ScanDemographics;
  sources: Partial<Record<ScanSourceKey, number[]>>;
  leftOut: ScanLeftOut[];
  identity: ScanIdentity;
  hints: ScanHints;
  notices: ScanNotice[];
}

export interface ScanModels { read?: string[]; extract?: string; demographics?: string }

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

export type ScanOutcome<T> = { ok: true; value: T } | { ok: false; status: number; code: ScanErrorCode };

/** Sections of the form the nurse changed after the scan filled them (or filled when the scan had nothing). */
export interface ScanEditedSections {
  followUps?: boolean;     // form field followUpAppointments
  medications?: boolean;   // medicationsInput
  warningSigns?: boolean;  // warningSymptoms
  allergies?: boolean;     // allergies
  diagnosis?: boolean;     // diagnosis
}

// ============================================================================
// Rows and the store
// ============================================================================

export type EnrollmentScanRow = EnrollmentScan;
export type EnrollmentScanPageRow = EnrollmentScanPage;
export type NewEnrollmentScanRow = NewEnrollmentScan;
export type NewEnrollmentScanPageRow = NewEnrollmentScanPage;

/**
 * Exactly the repository methods (PLAN section 3.5). The five writes are called
 * only from state.ts (grep-enforced). Unknown ids return null, never throw.
 */
export interface ScanStore {
  insertScan(row: NewEnrollmentScan): Promise<EnrollmentScan>;
  updateScanCas(
    id: string,
    expect: { status: ScanStatus | readonly ScanStatus[]; version?: number },
    patch: Partial<NewEnrollmentScan>
  ): Promise<EnrollmentScan | null>;
  clearScanPhi(scanId: string, now: Date): Promise<void>;
  insertPage(row: NewEnrollmentScanPage): Promise<{ page: EnrollmentScanPage; inserted: boolean }>;
  updatePageCas(
    id: string,
    expect: { status: PageStatus | readonly PageStatus[] },
    patch: Partial<NewEnrollmentScanPage>
  ): Promise<EnrollmentScanPage | null>;

  findScanById(id: string): Promise<EnrollmentScan | null>;
  findPageById(id: string): Promise<EnrollmentScanPage | null>;
  findPageByClientId(scanId: string, clientPageId: string): Promise<EnrollmentScanPage | null>;
  /** Every row of the scan, ordered by position, createdAt, id. */
  listPages(scanId: string): Promise<EnrollmentScanPage[]>;
  countPages(scanId: string): Promise<{ active: number; total: number }>;
  /** 0 when the scan has no pages. */
  maxPosition(scanId: string): Promise<number>;
  listExpirable(now: Date, limit: number): Promise<EnrollmentScan[]>;
  listStaleExtracting(before: Date, limit: number): Promise<EnrollmentScan[]>;
  listStaleAttaching(before: Date, limit: number): Promise<EnrollmentScan[]>;
  listStaleReadingPages(before: Date, limit: number): Promise<EnrollmentScanPage[]>;
  listClosedWithPhi(limit: number): Promise<EnrollmentScan[]>;
}

// ============================================================================
// Ports (apps/api/src/lib/enrollment-scan/ports.ts implements this)
// ============================================================================

export type ScanLogFields = Record<string, string | number | boolean | null>;

export interface ScanPatient {
  id: string;
  organizationId: string | null;
  [key: string]: unknown;
}

export interface EnrollmentScanPorts {
  scanStore: ScanStore;  // the repository object itself: never a wrapper (the grep test)
  now(): Date;
  chat(req: {
    feature: 'enrollment_scan_read' | 'enrollment_scan_demographics';
    model?: string;
    messages: unknown[];
    maxTokens: number;
    temperature?: number;
    jsonObject?: boolean;
    timeoutMs: number;
  }): Promise<{ text: string; model: string }>;
  prepareImage(input: { buffer: Buffer; contentType: string }): Promise<{ buffer: Buffer; contentType: string }>;
  readPage(image: { buffer: Buffer; contentType: string }): Promise<PageRead>;
  parseText(
    rawText: string,
    warnings: string[]
  ): Promise<{ parsed: DischargeSummaryParsed; llm: { patientName?: string; mrn?: string } | null }>;
  buildSuggestions(parsed: DischargeSummaryParsed): DischargeAutofillSuggestions;
  collectUnparseable(parsed: DischargeSummaryParsed): string[];
  findMatches(parsed: DischargeSummaryParsed, orgIds: string[] | undefined): Promise<DischargePatientMatch[]>;
  findPatient(id: string): Promise<ScanPatient | null>;
  applyToPatient(input: {
    patientId: string;
    parsed: DischargeSummaryParsed;
    suggestions: DischargeAutofillSuggestions;
  }): Promise<void>;
  /**
   * PAPER_FACTS: the paper-facts reading pass over the joined pages (one model
   * call plus at most one length retry). Null on any error, timeout or empty
   * reply; never throws. The page check runs on its `raw` afterwards.
   */
  extractPaperFacts(pageTexts: string[]): Promise<{ raw: unknown; model: string } | null>;
  log: {
    info(event: string, fields?: ScanLogFields): void;
    warn(event: string, fields?: ScanLogFields): void;
    error(event: string, fields?: ScanLogFields): void;
  };
}
