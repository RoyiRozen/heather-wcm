/**
 * Enrollment scan routes, mounted at /api/enrollment-scans (PLAN section 3.12).
 * Owner: Agent C (Wave 0 wrote /status and the gate).
 *
 *   GET    /status                       { enabled, maxPages, maxPageBytes }
 *   POST   /                             create a scan
 *   GET    /:scanId                      the scan view
 *   POST   /:scanId/pages                one page photo (multipart, memory only)
 *   DELETE /:scanId/pages/:pageId        remove a page
 *   POST   /:scanId/extract              read the papers as a whole
 *   POST   /:scanId/attach               save to the new patient's record
 *   DELETE /:scanId                      discard
 *
 * ENROLLMENT_SCAN=false: everything except /status answers 404 DISABLED.
 * A scan is visible to its creator only (admins included): another user's scan,
 * a missing scan and an id that is not a uuid are all 404 NOT_FOUND. A scan
 * found past expires_at that is not closed is expired first, then 410.
 *
 * The page photo lives in memory for this one request (multer memory storage)
 * and is never stored or logged. Error bodies are { error, code }. Every
 * response carries Cache-Control: no-store. Logs carry ids, counts and codes only.
 */
import express from 'express';
import multer from 'multer';
import type { NextFunction, Request, Response } from 'express';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import { createRateLimiter } from '../middleware/rate-limit';
import { isEnrollmentScanEnabled } from '../../../../packages/triage/src/enrollment-scan/settings';
import {
  SCAN_LIMITS,
  type EnrollmentScanPorts,
  type EnrollmentScanRow,
  type ScanEditedSections,
  type ScanErrorCode,
  type ScanOutcome,
  type ScanSource,
} from '../../../../packages/triage/src/enrollment-scan/types';
import { OPEN_FOR_EXPIRY } from '../../../../packages/triage/src/enrollment-scan/state-rules';
import { createScan, expireScan, removePage } from '../../../../packages/triage/src/enrollment-scan/state';
import { resolveEnrollmentScanPorts } from '../lib/enrollment-scan/ports';
import { buildScanView } from '../lib/enrollment-scan/view';
import { receivePage } from '../lib/enrollment-scan/intake';
import { extractScan } from '../lib/enrollment-scan/extract';
import { attachScanToPatient, discardScanForUser } from '../lib/enrollment-scan/attach';

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES: readonly ScanSource[] = ['camera', 'upload', 'paste', 'mixed'];
const TYPED_NAME_MAX = 80;
const EDITED_KEYS: ReadonlyArray<keyof ScanEditedSections> = [
  'followUps',
  'medications',
  'warningSigns',
  'allergies',
  'diagnosis',
];

const ERROR_MESSAGES: Record<ScanErrorCode, string> = {
  DISABLED: 'Not found',
  NOT_FOUND: 'Scan not found.',
  BAD_REQUEST: 'The request is not valid.',
  SCAN_CLOSED: 'This scan is closed.',
  SCAN_BUSY: 'This scan is busy. Try again in a moment.',
  SCAN_EXPIRED: 'This scan has expired.',
  PAGE_LIMIT: 'This scan already has the most pages allowed.',
  UPLOAD_LIMIT: 'Too many photos were sent for this scan.',
  PAGE_TOO_LARGE: 'This photo is too large.',
  UNSUPPORTED_TYPE: 'This file type is not supported.',
  PAGES_STILL_READING: 'Some pages are still being read.',
  NO_READABLE_PAGES: 'No page could be read.',
  EXTRACT_FAILED: 'The papers could not be read. Try again.',
  PATIENT_NOT_FOUND: 'Patient not found.',
  MIXED_PAPERS: 'These papers may belong to more than one patient.',
  ATTACH_FAILED: 'The papers could not be saved to the record. Try again.',
};

const SERVER_ERROR = 'Something went wrong. Try again.';

const createLimiter = createRateLimiter({ name: 'enrollment_scan_create', max: 60, windowSeconds: 3600 });
const pageLimiter = createRateLimiter({ name: 'enrollment_scan_page', max: 150, windowSeconds: 3600 });
const extractLimiter = createRateLimiter({ name: 'enrollment_scan_extract', max: 60, windowSeconds: 3600 });

const pageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SCAN_LIMITS.maxPageBytes, files: 1 },
}).single('page');

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

function sendError(res: Response, status: number, code: ScanErrorCode): void {
  res.status(status).json({ error: ERROR_MESSAGES[code], code });
}

function sendOutcomeError(res: Response, outcome: { status: number; code: ScanErrorCode }): void {
  sendError(res, outcome.status, outcome.code);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function ports(): EnrollmentScanPorts {
  return resolveEnrollmentScanPorts();
}

/**
 * The caller's own scan, not expired. Answers 404 or 410 itself and returns null.
 * A scan past expires_at that is not closed is expired through state.ts first.
 */
async function loadOwnScan(
  req: Request,
  res: Response,
  p: EnrollmentScanPorts
): Promise<EnrollmentScanRow | null> {
  const scanId = req.params.scanId;
  if (!isUuid(scanId)) {
    sendError(res, 404, 'NOT_FOUND');
    return null;
  }
  const scan = await p.scanStore.findScanById(scanId);
  if (!scan || scan.createdByUserId !== req.user?.id) {
    sendError(res, 404, 'NOT_FOUND');
    return null;
  }
  const now = p.now();
  if (
    (OPEN_FOR_EXPIRY as readonly string[]).includes(scan.status) &&
    new Date(scan.expiresAt).getTime() <= now.getTime()
  ) {
    const expired = await expireScan(p.scanStore, { scan, now });
    if (expired) p.log.info('expired', { scanId: scan.id, status: expired.status });
    sendError(res, 410, 'SCAN_EXPIRED');
    return null;
  }
  if (scan.status === 'expired') {
    sendError(res, 410, 'SCAN_EXPIRED');
    return null;
  }
  return scan;
}

/** Multer, with its errors answered inside this router (413 or 400), never the global handler. */
export function pageUploadMiddleware(req: Request, res: Response, next: NextFunction): void {
  pageUpload(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError && (error as { code?: unknown }).code === 'LIMIT_FILE_SIZE') {
      sendError(res, 413, 'PAGE_TOO_LARGE');
      return;
    }
    sendError(res, 400, 'BAD_REQUEST');
  });
}

export function statusHandler(_req: Request, res: Response): void {
  res.json({
    enabled: isEnrollmentScanEnabled(),
    maxPages: SCAN_LIMITS.maxPages,
    maxPageBytes: SCAN_LIMITS.maxPageBytes,
  });
}

export function enrollmentScanGate(_req: Request, res: Response, next: NextFunction): void {
  if (!isEnrollmentScanEnabled()) {
    res.status(404).json({ error: 'Not found', code: 'DISABLED' });
    return;
  }
  next();
}

/** POST / : { source? } -> 201 { scan } */
export async function createScanHandler(req: Request, res: Response): Promise<void> {
  try {
    const raw = (req.body ?? {}) as { source?: unknown };
    let source: ScanSource = 'camera';
    if (raw.source !== undefined) {
      if (typeof raw.source !== 'string' || !(SOURCES as readonly string[]).includes(raw.source)) {
        sendError(res, 400, 'BAD_REQUEST');
        return;
      }
      source = raw.source as ScanSource;
    }
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const orgIds = req.orgScope?.organizationIds;
    const organizationId = Array.isArray(orgIds) && orgIds.length === 1 ? orgIds[0] : null;
    const p = ports();
    const scan = await createScan(p.scanStore, { createdByUserId: userId, organizationId, source, now: p.now() });
    p.log.info('scan_created', { scanId: scan.id, userId, organizationId, source });
    res.status(201).json({ scan: buildScanView(scan, []) });
  } catch (error) {
    ports().log.error('scan_create_failed', { errorName: errorName(error) });
    res.status(500).json({ error: SERVER_ERROR });
  }
}

/** GET /:scanId -> { scan } */
export async function getScanHandler(req: Request, res: Response): Promise<void> {
  try {
    const p = ports();
    const scan = await loadOwnScan(req, res, p);
    if (!scan) return;
    const pages = await p.scanStore.listPages(scan.id);
    res.json({ scan: buildScanView(scan, pages) });
  } catch (error) {
    ports().log.error('scan_get_failed', { errorName: errorName(error) });
    res.status(500).json({ error: SERVER_ERROR });
  }
}

/** POST /:scanId/pages (multipart: page, clientPageId, replacesPageId?) -> { page, scan, duplicate } */
export async function uploadPageHandler(req: Request & { file?: Express.Multer.File }, res: Response): Promise<void> {
  try {
    const scanId = req.params.scanId;
    if (!isUuid(scanId)) {
      sendError(res, 404, 'NOT_FOUND');
      return;
    }
    const file = req.file;
    const body = (req.body ?? {}) as { clientPageId?: unknown; replacesPageId?: unknown };
    if (!file || !file.buffer || typeof body.clientPageId !== 'string') {
      sendError(res, 400, 'BAD_REQUEST');
      return;
    }
    let replacesPageId: string | undefined;
    if (body.replacesPageId !== undefined && body.replacesPageId !== '') {
      if (!isUuid(body.replacesPageId)) {
        sendError(res, 400, 'BAD_REQUEST');
        return;
      }
      replacesPageId = body.replacesPageId;
    }
    const outcome = await receivePage({
      scanId,
      userId: req.user?.id ?? '',
      file: { buffer: file.buffer, mimetype: file.mimetype, size: file.size },
      clientPageId: body.clientPageId,
      ...(replacesPageId ? { replacesPageId } : {}),
    });
    if (!outcome.ok) {
      sendOutcomeError(res, outcome);
      return;
    }
    res.json(outcome.value);
  } catch (error) {
    ports().log.error('page_upload_failed', { errorName: errorName(error) });
    res.status(500).json({ error: SERVER_ERROR });
  }
}

/** DELETE /:scanId/pages/:pageId -> { scan } */
export async function removePageHandler(req: Request, res: Response): Promise<void> {
  try {
    const p = ports();
    const scan = await loadOwnScan(req, res, p);
    if (!scan) return;
    const pageId = req.params.pageId;
    if (!isUuid(pageId)) {
      sendError(res, 404, 'NOT_FOUND');
      return;
    }
    const outcome = await removePage(p.scanStore, { scan, pageId, now: p.now() });
    if (!outcome.ok) {
      sendError(res, outcome.code === 'NOT_FOUND' ? 404 : 409, outcome.code);
      return;
    }
    p.log.info('page_removed', { scanId: scan.id, pageId });
    const pages = await p.scanStore.listPages(scan.id);
    res.json({ scan: buildScanView(outcome.value.scan, pages) });
  } catch (error) {
    ports().log.error('page_remove_failed', { errorName: errorName(error) });
    res.status(500).json({ error: SERVER_ERROR });
  }
}

function typedName(value: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length > TYPED_NAME_MAX) return { ok: false };
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

/** POST /:scanId/extract { typedFirstName?, typedLastName? } -> { scan } */
export async function extractHandler(req: Request, res: Response): Promise<void> {
  try {
    const scanId = req.params.scanId;
    if (!isUuid(scanId)) {
      sendError(res, 404, 'NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as { typedFirstName?: unknown; typedLastName?: unknown };
    const first = typedName(body.typedFirstName);
    const last = typedName(body.typedLastName);
    if (!first.ok || !last.ok) {
      sendError(res, 400, 'BAD_REQUEST');
      return;
    }
    const typed =
      first.value || last.value
        ? { ...(first.value ? { firstName: first.value } : {}), ...(last.value ? { lastName: last.value } : {}) }
        : undefined;
    const outcome = await extractScan({
      scanId,
      userId: req.user?.id ?? '',
      orgIds: scopeOrgIds(req),
      ...(typed ? { typed } : {}),
    });
    if (!outcome.ok) {
      sendOutcomeError(res, outcome);
      return;
    }
    res.json({ scan: outcome.value });
  } catch (error) {
    ports().log.error('extract_failed', { errorName: errorName(error) });
    sendError(res, 502, 'EXTRACT_FAILED');
  }
}

/** Only the known keys, each a boolean; unknown keys ignored. null when a known value is not a boolean. */
function parseEdited(value: unknown): ScanEditedSections | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const out: ScanEditedSections = {};
  for (const key of EDITED_KEYS) {
    const v = record[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') return null;
    out[key] = v;
  }
  return out;
}

/** POST /:scanId/attach { patientId, confirmSamePatient?, edited? } -> { scan } */
export async function attachHandler(req: Request, res: Response): Promise<void> {
  try {
    const scanId = req.params.scanId;
    if (!isUuid(scanId)) {
      sendError(res, 404, 'NOT_FOUND');
      return;
    }
    const body = (req.body ?? {}) as { patientId?: unknown; confirmSamePatient?: unknown; edited?: unknown };
    if (!isUuid(body.patientId)) {
      sendError(res, 400, 'BAD_REQUEST');
      return;
    }
    if (body.confirmSamePatient !== undefined && typeof body.confirmSamePatient !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST');
      return;
    }
    const edited = parseEdited(body.edited);
    if (edited === null) {
      sendError(res, 400, 'BAD_REQUEST');
      return;
    }
    const outcome: ScanOutcome<unknown> = await attachScanToPatient({
      scanId,
      userId: req.user?.id ?? '',
      patientId: body.patientId,
      orgIds: req.orgScope?.organizationIds,
      ...(body.confirmSamePatient === true ? { confirmSamePatient: true } : {}),
      ...(edited ? { edited } : {}),
    });
    if (!outcome.ok) {
      sendOutcomeError(res, outcome);
      return;
    }
    res.json({ scan: outcome.value });
  } catch (error) {
    ports().log.error('attach_failed', { errorName: errorName(error) });
    sendError(res, 500, 'ATTACH_FAILED');
  }
}

/** DELETE /:scanId -> { discarded: true } */
export async function discardHandler(req: Request, res: Response): Promise<void> {
  try {
    const scanId = req.params.scanId;
    if (!isUuid(scanId)) {
      sendError(res, 404, 'NOT_FOUND');
      return;
    }
    const outcome = await discardScanForUser({ scanId, userId: req.user?.id ?? '' });
    if (!outcome.ok) {
      sendOutcomeError(res, outcome);
      return;
    }
    res.json(outcome.value);
  } catch (error) {
    ports().log.error('discard_failed', { errorName: errorName(error) });
    res.status(500).json({ error: SERVER_ERROR });
  }
}

router.use(noStore);
router.get('/status', requireAuth, statusHandler);
router.use(requireAuth);
router.use(requireClinicalStaff);
router.use(resolveOrgScope);
router.use(enrollmentScanGate);

router.post('/', createLimiter, createScanHandler);
router.get('/:scanId', getScanHandler);
router.post('/:scanId/pages', pageLimiter, pageUploadMiddleware, uploadPageHandler);
router.delete('/:scanId/pages/:pageId', removePageHandler);
router.post('/:scanId/extract', extractLimiter, extractHandler);
router.post('/:scanId/attach', attachHandler);
router.delete('/:scanId', discardHandler);

// Any other path under this router.
router.use((_req: Request, res: Response) => {
  sendError(res, 404, 'NOT_FOUND');
});

export const enrollmentScanRoutes = router;
export default router;
