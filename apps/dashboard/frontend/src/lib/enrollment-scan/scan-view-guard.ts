/**
 * Run-time shape check for the enrollment scan views the server sends.
 *
 * The browser cannot import the server types, so `api/enrollment-scans.ts`
 * mirrors them by hand and runs every response through `parseScanView`. This
 * checks every field the enrollment page reads (the nested result included,
 * when it is not null) and throws `EnrollmentScanShapeError` naming the first
 * bad path, for example `scan.pages[2].status`.
 *
 * Imports types only, so it runs in Node tests without loading `api.ts`.
 * The allowed-value tables are `Record<Union, true>` so the compiler fails if
 * a mirrored union gains or loses a member.
 */
import type {
  EdDiagnosisKey,
  LeftOutSection,
  PageErrorCode,
  PageIssue,
  PageQuality,
  PageStatus,
  ProtocolTileId,
  ScanNoticeCode,
  ScanPageView,
  ScanResult,
  ScanSource,
  ScanSourceKey,
  ScanStatus,
  ScanView,
} from '../../api/enrollment-scans';

export class EnrollmentScanShapeError extends Error {
  readonly path: string;
  constructor(path: string, expected: string) {
    super(`Unexpected enrollment scan response at ${path}: expected ${expected}`);
    this.name = 'EnrollmentScanShapeError';
    this.path = path;
  }
}

const SCAN_STATUS: Record<ScanStatus, true> = {
  open: true, extracting: true, extracted: true, failed: true,
  attaching: true, attached: true, discarded: true, expired: true,
};
const PAGE_STATUS: Record<PageStatus, true> = { reading: true, read: true, failed: true, removed: true };
const SCAN_SOURCE: Record<ScanSource, true> = { camera: true, upload: true, paste: true, mixed: true };
const PAGE_QUALITY: Record<PageQuality, true> = { good: true, retake: true, not_paperwork: true, unreadable: true };
const PAGE_ERROR: Record<PageErrorCode, true> = {
  unsupported_type: true, heic_unsupported: true, corrupt: true, too_large: true,
  model_error: true, model_timeout: true, interrupted: true,
};
const PAGE_ISSUE: Record<PageIssue, true> = {
  blurry: true, cut_off: true, glare: true, too_dark: true, too_far: true, rotated: true, handwriting: true,
};
const SOURCE_KEY: Record<ScanSourceKey, true> = {
  name: true, mrn: true, dob: true, sex: true, admissionDate: true, dischargeDate: true, diagnosis: true,
  medications: true, followUps: true, warningSigns: true, allergies: true, hospital: true, attending: true,
  weight: true, fluidLimit: true, sodiumLimit: true, ejectionFraction: true, nyhaClass: true, instructions: true,
};
const LEFT_OUT_SECTION: Record<LeftOutSection, true> = {
  medication: true, follow_up: true, warning_sign: true, allergy: true, diagnosis: true, instruction: true,
  name: true, mrn: true, hospital: true, attending: true, discharge_date: true, weight: true, limit: true,
};
const LEFT_OUT_REASON: Record<'not_on_pages' | 'suspicious', true> = { not_on_pages: true, suspicious: true };
const NOTICE_CODE: Record<ScanNoticeCode, true> = {
  truncated: true, mixed_papers: true, typed_name_mismatch: true, dob_ambiguous: true, dob_conflict: true,
  sex_conflict: true, admission_conflict: true, suspicious_lines: true, retake_pages_used: true,
  pages_skipped: true, llm_unavailable: true,
};
const PROTOCOL_TILE: Record<ProtocolTileId, true> = { edp: true, ctp: true };
const ED_DIAGNOSIS: Record<EdDiagnosisKey, true> = {
  abdominal_pain_normal_workup: true, chest_pain_normal_workup: true, infection_antibiotics: true,
};
const LANGUAGE: Record<ScanResult['language'], true> = { en: true, es: true, other: true };
const SEX: Record<'female' | 'male', true> = { female: true, male: true };
const TYPED_NAME: Record<'matched' | 'mismatch' | 'unknown', true> = { matched: true, mismatch: true, unknown: true };

type Rec = Record<string, unknown>;

function fail(path: string, expected: string): never {
  throw new EnrollmentScanShapeError(path, expected);
}

function obj(value: unknown, path: string): Rec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'an object');
  return value as Rec;
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, 'a string');
  return value;
}

function strOrNull(value: unknown, path: string): string | null {
  if (value === null) return null;
  return str(value, path);
}

function num(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a number');
  return value;
}

function int(value: unknown, path: string, min: number): number {
  const n = num(value, path);
  if (!Number.isInteger(n) || n < min) fail(path, `a whole number of at least ${min}`);
  return n;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'true or false');
  return value;
}

function oneOf<K extends string>(table: Record<K, true>, value: unknown, path: string): K {
  if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(table, value)) {
    fail(path, `one of ${Object.keys(table).join(', ')}`);
  }
  return value as K;
}

function oneOfOrNull<K extends string>(table: Record<K, true>, value: unknown, path: string): K | null {
  if (value === null) return null;
  return oneOf(table, value, path);
}

function arr(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'a list');
  return value;
}

function strList(value: unknown, path: string): string[] {
  return arr(value, path).map((item, i) => str(item, `${path}[${i}]`));
}

function pageList(value: unknown, path: string): number[] {
  return arr(value, path).map((item, i) => int(item, `${path}[${i}]`, 1));
}

function optional<T>(record: Rec, key: string, path: string, check: (value: unknown, path: string) => T): void {
  if (record[key] === undefined) return;
  check(record[key], `${path}.${key}`);
}

function optStr(record: Rec, key: string, path: string): void {
  optional(record, key, path, str);
}

function optStrList(record: Rec, key: string, path: string): void {
  optional(record, key, path, strList);
}

/** The parts of `DischargeSummarySuggestions` the form merge reads. */
function checkSuggestions(value: unknown, path: string): void {
  const s = obj(value, path);
  if (s.patient !== undefined) {
    const p = obj(s.patient, `${path}.patient`);
    for (const key of ['firstName', 'lastName', 'mrn', 'language', 'dischargeDate', 'diseasePhase', 'diagnosis',
      'baselineWeightLbs', 'baselineWeightAsOf', 'baselineWeightSource']) {
      optStr(p, key, `${path}.patient`);
    }
  }
  if (s.caseContext !== undefined) {
    const cPath = `${path}.caseContext`;
    const c = obj(s.caseContext, cPath);
    for (const key of ['firstName', 'lastName', 'diagnosis', 'diseasePhase', 'hospital', 'attending',
      'backgroundInfo', 'briefNarrative', 'dischargeInstructions', 'ejectionFraction']) {
      optStr(c, key, cPath);
    }
    for (const key of ['medications', 'medicationsToStart', 'medicationsToStop', 'allergies', 'warningSymptoms', 'followUp']) {
      optStrList(c, key, cPath);
    }
    if (c.followUpsStructured !== undefined) {
      arr(c.followUpsStructured, `${cPath}.followUpsStructured`).forEach((item, i) => {
        const fPath = `${cPath}.followUpsStructured[${i}]`;
        const f = obj(item, fPath);
        for (const key of ['provider', 'specialty', 'date', 'time', 'location', 'phone']) optStr(f, key, fPath);
      });
    }
  }
  if (s.hfProfile !== undefined) obj(s.hfProfile, `${path}.hfProfile`);
}

function checkMatches(value: unknown, path: string): void {
  arr(value, path).forEach((item, i) => {
    const mPath = `${path}[${i}]`;
    const m = obj(item, mPath);
    str(m.patientId, `${mPath}.patientId`);
    str(m.phone, `${mPath}.phone`);
    num(m.score, `${mPath}.score`);
    strList(m.reasons, `${mPath}.reasons`);
    for (const key of ['firstName', 'lastName', 'mrn', 'diseasePhase']) {
      if (m[key] !== undefined) strOrNull(m[key], `${mPath}.${key}`);
    }
    optStr(m, 'contextSummary', mPath);
  });
}

function checkResult(value: unknown, path: string): ScanResult {
  const r = obj(value, path);
  if (r.version !== 1) fail(`${path}.version`, '1');
  str(r.builtAt, `${path}.builtAt`);
  int(r.pageCount, `${path}.pageCount`, 0);
  pageList(r.usedPages, `${path}.usedPages`);
  bool(r.truncated, `${path}.truncated`);
  oneOf(LANGUAGE, r.language, `${path}.language`);
  checkSuggestions(r.suggestions, `${path}.suggestions`);
  checkMatches(r.matches, `${path}.matches`);
  strList(r.extractionWarnings, `${path}.extractionWarnings`);
  strList(r.unparseableMedications, `${path}.unparseableMedications`);

  const dPath = `${path}.demographics`;
  const d = obj(r.demographics, dPath);
  strOrNull(d.dob, `${dPath}.dob`);
  oneOfOrNull(SEX, d.sex, `${dPath}.sex`);
  strOrNull(d.admissionDate, `${dPath}.admissionDate`);
  arr(d.phones, `${dPath}.phones`).forEach((item, i) => {
    const pPath = `${dPath}.phones[${i}]`;
    const p = obj(item, pPath);
    str(p.e164, `${pPath}.e164`);
    str(p.display, `${pPath}.display`);
    int(p.page, `${pPath}.page`, 1);
  });

  const sPath = `${path}.sources`;
  const sources = obj(r.sources, sPath);
  for (const key of Object.keys(sources)) {
    oneOf(SOURCE_KEY, key, `${sPath} key "${key}"`);
    pageList(sources[key], `${sPath}.${key}`);
  }

  arr(r.leftOut, `${path}.leftOut`).forEach((item, i) => {
    const lPath = `${path}.leftOut[${i}]`;
    const l = obj(item, lPath);
    oneOf(LEFT_OUT_SECTION, l.section, `${lPath}.section`);
    oneOf(LEFT_OUT_REASON, l.reason, `${lPath}.reason`);
    int(l.count, `${lPath}.count`, 0);
  });

  const iPath = `${path}.identity`;
  const identity = obj(r.identity, iPath);
  bool(identity.mixedPapers, `${iPath}.mixedPapers`);
  arr(identity.pages, `${iPath}.pages`).forEach((item, i) => {
    const pPath = `${iPath}.pages[${i}]`;
    const p = obj(item, pPath);
    int(p.page, `${pPath}.page`, 1);
    strOrNull(p.name, `${pPath}.name`);
    strOrNull(p.mrn, `${pPath}.mrn`);
  });
  strOrNull(identity.nameOnPapers, `${iPath}.nameOnPapers`);
  oneOfOrNull(TYPED_NAME, identity.typedName, `${iPath}.typedName`);

  const hPath = `${path}.hints`;
  const hints = obj(r.hints, hPath);
  oneOfOrNull(PROTOCOL_TILE, hints.protocol, `${hPath}.protocol`);
  oneOfOrNull(ED_DIAGNOSIS, hints.edDiagnosis, `${hPath}.edDiagnosis`);

  arr(r.notices, `${path}.notices`).forEach((item, i) => {
    const nPath = `${path}.notices[${i}]`;
    const n = obj(item, nPath);
    oneOf(NOTICE_CODE, n.code, `${nPath}.code`);
    if (n.pages !== undefined) pageList(n.pages, `${nPath}.pages`);
    if (n.count !== undefined) int(n.count, `${nPath}.count`, 0);
  });

  return r as unknown as ScanResult;
}

/** Checks one page view. `path` names it in the error (default `page`). */
export function parseScanPageView(value: unknown, path = 'page'): ScanPageView {
  const p = obj(value, path);
  str(p.id, `${path}.id`);
  str(p.clientPageId, `${path}.clientPageId`);
  int(p.number, `${path}.number`, 1);
  oneOf(PAGE_STATUS, p.status, `${path}.status`);
  oneOfOrNull(PAGE_QUALITY, p.quality, `${path}.quality`);
  arr(p.issues, `${path}.issues`).forEach((item, i) => oneOf(PAGE_ISSUE, item, `${path}.issues[${i}]`));
  oneOfOrNull(PAGE_ERROR, p.errorCode, `${path}.errorCode`);
  return p as unknown as ScanPageView;
}

/** Checks a whole scan view (pages and, when not null, the result). Errors name paths from `scan`. */
export function parseScanView(value: unknown): ScanView {
  const path = 'scan';
  const s = obj(value, path);
  str(s.id, `${path}.id`);
  oneOf(SCAN_STATUS, s.status, `${path}.status`);
  int(s.version, `${path}.version`, 0);
  oneOf(SCAN_SOURCE, s.source, `${path}.source`);
  arr(s.pages, `${path}.pages`).forEach((item, i) => parseScanPageView(item, `${path}.pages[${i}]`));
  const limits = obj(s.limits, `${path}.limits`);
  int(limits.maxPages, `${path}.limits.maxPages`, 0);
  int(limits.maxPageBytes, `${path}.limits.maxPageBytes`, 0);
  bool(s.canExtract, `${path}.canExtract`);
  str(s.expiresAt, `${path}.expiresAt`);
  if (s.result !== null) checkResult(s.result, `${path}.result`);
  strOrNull(s.patientId, `${path}.patientId`);
  strOrNull(s.errorCode, `${path}.errorCode`);
  return s as unknown as ScanView;
}
