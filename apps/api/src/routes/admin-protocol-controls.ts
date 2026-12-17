/**
 * Admin → Protocol controls: the kill switch for outbound calls and texts.
 *
 * Two layers, both admin-only (requireAuth + requireAdmin; admins are
 * platform-level, cross-org by design):
 *
 * 1. GLOBAL OUTREACH HOLD — the one-press "Stop all calls & texts" button.
 *    POST /stop-all sets `outreach_hold` in systemSettings; every automated
 *    outbound path (protocol touchpoints, manual "call now", campaign
 *    interventions, near-term callbacks — see packages/storage/src/lib/
 *    outreach-hold.ts) refuses to dial or text while it is set. Protocol rows
 *    are NOT touched, so POST /resume-all restores everything exactly as it was.
 *
 * 2. PER-PROTOCOL STATUS — selective / per-org / permanent controls. Every
 *    automated call/SMS is a scheduled touchpoint on a `patient_protocols` row
 *    and only 'active' protocols fire (findDueTouchpoints + executeProtocol
 *    Sequence both check). POST /pause, /resume, /cancel take an optional
 *    organizationId and/or an explicit protocolIds list (from GET /protocols).
 *    The ids a bulk pause flipped are kept in systemSettings
 *    (`protocol_bulk_pause`) so the default resume restores exactly those and
 *    leaves protocols a clinician paused individually alone. Cancel is
 *    irreversible (pending touchpoints cancelled) and needs a typed phrase.
 *
 * Handlers are exported so the route test can call them with fake req/res
 * (this repo has no HTTP harness; see care-settings.test.ts).
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAdmin, requireAuth } from '../middleware/auth';
import {
  patientProtocolRepository,
  type BulkProtocolFilter,
  type BulkProtocolSummary,
} from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import {
  clearOutreachHold,
  getOutreachHold,
  setOutreachHold,
  type OutreachHold,
} from '../../../../packages/storage/src/lib/outreach-hold';
import { patientOutreachStopRepository } from '../../../../packages/storage/src/repositories/patient-outreach-stop-repository';
import {
  normalizeOutreachStopReason,
  stopPatientOutreach,
  toOutreachStopView,
  type OutreachStopWarning,
} from '../lib/patient-outreach-stop';

const logger = createLogger('admin-protocol-controls');
const router = express.Router();

/** systemSettings key holding the bulk-pause ledger. */
export const BULK_PAUSE_SETTING_KEY = 'protocol_bulk_pause';

/** The admin must type this exact phrase to bulk-cancel. */
export const CANCEL_CONFIRMATION_PHRASE = 'CANCEL ALL PROTOCOLS';

/** Upper bound on an explicit protocolIds selection (UI multi-select). */
export const MAX_SELECTED_PROTOCOLS = 2000;

/** Upper bound on one "Stop all outreach" for selected patients (runs one patient at a time). */
export const MAX_OUTREACH_STOP_PATIENTS = 200;

const DEFAULT_PAUSE_REASON = 'Paused by admin (bulk protocol controls)';
const DEFAULT_CANCEL_REASON = 'Cancelled by admin (bulk protocol controls)';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BulkAction = 'pause' | 'resume' | 'cancel' | 'stop_all' | 'resume_all';

export interface BulkActionLogEntry {
  action: BulkAction;
  at: string;
  byUserId: string | null;
  byName: string | null;
  organizationId: string | null;
  count: number;
  reason?: string;
}

/** Shape stored (JSON) under BULK_PAUSE_SETTING_KEY. */
export interface BulkPauseRecord {
  /** Protocol ids flipped active→paused by bulk pauses and not yet bulk-resumed/cancelled. */
  ids: string[];
  lastAction: BulkActionLogEntry | null;
}

const EMPTY_RECORD: BulkPauseRecord = { ids: [], lastAction: null };

export async function readBulkPauseRecord(): Promise<BulkPauseRecord> {
  const raw = await systemSettingsRepository.get(BULK_PAUSE_SETTING_KEY);
  if (!raw) return { ...EMPTY_RECORD, ids: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<BulkPauseRecord>;
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((id): id is string => typeof id === 'string')
      : [];
    const lastAction =
      parsed.lastAction && typeof parsed.lastAction === 'object' ? parsed.lastAction : null;
    return { ids, lastAction };
  } catch (error) {
    logger.error('Corrupt bulk-pause record; treating as empty', error);
    return { ...EMPTY_RECORD, ids: [] };
  }
}

async function writeBulkPauseRecord(record: BulkPauseRecord, userId?: string): Promise<void> {
  await systemSettingsRepository.set(BULK_PAUSE_SETTING_KEY, JSON.stringify(record), userId);
}

/**
 * Validate the optional scope. `organizationId` (query or body; blank = every
 * organization) and `protocolIds` (body; explicit selection from the admin
 * list — must be a non-empty array of UUIDs when present).
 */
export function parseBulkFilter(
  source: unknown
): { ok: true; filter: BulkProtocolFilter } | { ok: false; error: string } {
  const src = source && typeof source === 'object' ? (source as Record<string, unknown>) : {};
  const filter: BulkProtocolFilter = {};

  const org = src.organizationId;
  if (org !== undefined && org !== null && org !== '') {
    if (typeof org !== 'string' || !UUID_RE.test(org)) {
      return { ok: false, error: 'organizationId must be a UUID' };
    }
    filter.organizationId = org;
  }

  const ids = src.protocolIds;
  if (ids !== undefined && ids !== null) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { ok: false, error: 'protocolIds must be a non-empty array of protocol ids' };
    }
    if (ids.length > MAX_SELECTED_PROTOCOLS) {
      return { ok: false, error: `Select at most ${MAX_SELECTED_PROTOCOLS} protocols at once` };
    }
    if (!ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) {
      return { ok: false, error: 'protocolIds must contain only UUIDs' };
    }
    filter.protocolIds = Array.from(new Set(ids as string[]));
  }

  return { ok: true, filter };
}

function normalizeReason(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, 500);
}

function actor(req: Request): { byUserId: string | null; byName: string | null } {
  return { byUserId: req.user?.id ?? null, byName: req.user?.name ?? req.user?.email ?? null };
}

/**
 * Summary payload = live counts + how many of the recorded bulk-paused ids are
 * still paused within the requested scope (what a default resume would restore).
 */
async function buildSummary(
  filter: BulkProtocolFilter
): Promise<
  BulkProtocolSummary & {
    bulkPaused: number;
    lastAction: BulkActionLogEntry | null;
    /** Global outreach hold (Stop all); null = outreach running. */
    hold: OutreachHold | null;
  }
> {
  // Summary counts are org-scoped only; an explicit selection never narrows them.
  const countFilter: BulkProtocolFilter = { organizationId: filter.organizationId };
  const [summary, record, hold] = await Promise.all([
    patientProtocolRepository.getBulkControlSummary(countFilter),
    readBulkPauseRecord(),
    getOutreachHold(),
  ]);
  const bulkPaused =
    record.ids.length === 0
      ? 0
      : await patientProtocolRepository.countPausedAmong(record.ids, countFilter);
  return { ...summary, bulkPaused, lastAction: record.lastAction, hold };
}

// ---------------------------------------------------------------------------
// Handlers (exported for tests)
// ---------------------------------------------------------------------------

/** GET /api/admin/protocol-controls/summary?organizationId= */
export async function getProtocolControlsSummaryHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.query);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    res.json(await buildSummary(parsed.filter));
  } catch (error) {
    logger.error('Failed to load protocol-controls summary', error);
    res.status(500).json({ error: 'Failed to load protocol summary' });
  }
}

/** GET /api/admin/protocol-controls/hold — the global hold alone (cheap poll). */
export async function getOutreachHoldHandler(_req: Request, res: Response) {
  try {
    res.json({ hold: await getOutreachHold() });
  } catch (error) {
    logger.error('Failed to read outreach hold', error);
    res.status(500).json({ error: 'Failed to read outreach hold' });
  }
}

/**
 * POST /api/admin/protocol-controls/stop-all  { reason? }
 * ONE PRESS: set the global outreach hold. Idempotent — pressing again while
 * held keeps the original `since`/actor so the audit trail shows who stopped it.
 */
export async function stopAllOutreachHandler(req: Request, res: Response) {
  const who = actor(req);
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim().slice(0, 500)
    : null;
  try {
    const existing = await getOutreachHold();
    const hold = existing ?? (await setOutreachHold({ ...who, reason }));
    if (!existing) {
      const record = await readBulkPauseRecord();
      const entry: BulkActionLogEntry = {
        action: 'stop_all',
        at: hold.since,
        ...who,
        organizationId: null,
        count: 0,
        reason: reason ?? undefined,
      };
      await writeBulkPauseRecord({ ids: record.ids, lastAction: entry }, who.byUserId ?? undefined);
    }
    res.json({ hold, alreadyHeld: Boolean(existing), summary: await buildSummary({}) });
  } catch (error) {
    logger.error('Stop-all (outreach hold) failed', error);
    res.status(500).json({ error: 'Failed to stop outreach' });
  }
}

/** POST /api/admin/protocol-controls/resume-all — lift the global hold. Idempotent. */
export async function resumeAllOutreachHandler(req: Request, res: Response) {
  const who = actor(req);
  try {
    const existing = await getOutreachHold();
    if (existing) {
      await clearOutreachHold(who);
      const record = await readBulkPauseRecord();
      const entry: BulkActionLogEntry = {
        action: 'resume_all',
        at: new Date().toISOString(),
        ...who,
        organizationId: null,
        count: 0,
        reason: existing.reason ? `Lifted hold: ${existing.reason}` : 'Lifted outreach hold',
      };
      await writeBulkPauseRecord({ ids: record.ids, lastAction: entry }, who.byUserId ?? undefined);
    }
    res.json({ hold: null, wasHeld: Boolean(existing), summary: await buildSummary({}) });
  } catch (error) {
    logger.error('Resume-all (clear outreach hold) failed', error);
    res.status(500).json({ error: 'Failed to resume outreach' });
  }
}

/** GET /api/admin/protocol-controls/protocols?organizationId=&status=active|paused */
export async function listProtocolsForControlsHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.query);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const status = req.query?.status;
  if (status !== undefined && status !== 'active' && status !== 'paused') {
    res.status(400).json({ error: "status must be 'active' or 'paused'" });
    return;
  }
  try {
    const rows = await patientProtocolRepository.listForBulkControls({
      organizationId: parsed.filter.organizationId,
    });
    const filtered = status ? rows.filter((r) => r.status === status) : rows;
    res.json({ protocols: filtered, total: filtered.length });
  } catch (error) {
    logger.error('Failed to list protocols for controls', error);
    res.status(500).json({ error: 'Failed to list protocols' });
  }
}

/** POST /api/admin/protocol-controls/pause  { organizationId?, protocolIds?, reason? } */
export async function pauseAllProtocolsHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const reason = normalizeReason(req.body?.reason, DEFAULT_PAUSE_REASON);
  const who = actor(req);
  try {
    const { ids } = await patientProtocolRepository.pauseAllActive(parsed.filter);
    const record = await readBulkPauseRecord();
    const merged = Array.from(new Set([...record.ids, ...ids]));
    const entry: BulkActionLogEntry = {
      action: 'pause',
      at: new Date().toISOString(),
      ...who,
      organizationId: parsed.filter.organizationId ?? null,
      count: ids.length,
      reason,
    };
    await writeBulkPauseRecord({ ids: merged, lastAction: entry }, who.byUserId ?? undefined);
    logger.warn('ADMIN BULK PAUSE: all active protocols paused', { ...entry });
    res.json({ paused: ids.length, summary: await buildSummary(parsed.filter) });
  } catch (error) {
    logger.error('Bulk pause failed', error);
    res.status(500).json({ error: 'Failed to pause protocols' });
  }
}

/** POST /api/admin/protocol-controls/resume  { organizationId?, scope?: 'bulk' | 'all' } */
export async function resumeAllProtocolsHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const scopeRaw = req.body?.scope;
  if (scopeRaw !== undefined && scopeRaw !== 'bulk' && scopeRaw !== 'all') {
    res.status(400).json({ error: "scope must be 'bulk' or 'all'" });
    return;
  }
  // An explicit selection is the scope; the ledger only narrows org/all resumes.
  const scope: 'bulk' | 'all' = scopeRaw === 'all' || parsed.filter.protocolIds ? 'all' : 'bulk';
  const who = actor(req);
  try {
    const record = await readBulkPauseRecord();
    const { ids } = await patientProtocolRepository.resumeAllPaused({
      ...parsed.filter,
      ...(scope === 'bulk' ? { onlyIds: record.ids } : {}),
    });
    const resumed = new Set(ids);
    const entry: BulkActionLogEntry = {
      action: 'resume',
      at: new Date().toISOString(),
      ...who,
      organizationId: parsed.filter.organizationId ?? null,
      count: ids.length,
      reason: parsed.filter.protocolIds
        ? 'Resumed selected protocols'
        : scope === 'all'
          ? 'Resumed every paused protocol'
          : 'Resumed bulk-paused protocols',
    };
    await writeBulkPauseRecord(
      { ids: record.ids.filter((id) => !resumed.has(id)), lastAction: entry },
      who.byUserId ?? undefined
    );
    logger.warn('ADMIN BULK RESUME: protocols resumed', { ...entry, scope });
    res.json({ resumed: ids.length, scope, summary: await buildSummary(parsed.filter) });
  } catch (error) {
    logger.error('Bulk resume failed', error);
    res.status(500).json({ error: 'Failed to resume protocols' });
  }
}

/**
 * POST /api/admin/protocol-controls/cancel
 *   { organizationId?, reason?, confirmation }            — every active+paused protocol (typed phrase)
 *   { protocolIds, reason?, confirm: true }               — selected protocols only
 */
export async function cancelAllProtocolsHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  if (parsed.filter.protocolIds) {
    if (req.body?.confirm !== true) {
      res.status(400).json({ error: 'Set confirm: true to cancel the selected protocols. This cannot be undone.' });
      return;
    }
  } else if (req.body?.confirmation !== CANCEL_CONFIRMATION_PHRASE) {
    res.status(400).json({
      error: `Type "${CANCEL_CONFIRMATION_PHRASE}" to confirm. This cancels every active and paused protocol and cannot be undone.`,
    });
    return;
  }
  const reason = normalizeReason(req.body?.reason, DEFAULT_CANCEL_REASON);
  const who = actor(req);
  try {
    const result = await patientProtocolRepository.cancelAll(reason, parsed.filter);
    const record = await readBulkPauseRecord();
    const cancelled = new Set(result.ids);
    const entry: BulkActionLogEntry = {
      action: 'cancel',
      at: new Date().toISOString(),
      ...who,
      organizationId: parsed.filter.organizationId ?? null,
      count: result.ids.length,
      reason,
    };
    await writeBulkPauseRecord(
      { ids: record.ids.filter((id) => !cancelled.has(id)), lastAction: entry },
      who.byUserId ?? undefined
    );
    logger.warn('ADMIN BULK CANCEL: protocols cancelled', {
      ...entry,
      touchpointsCancelled: result.touchpointsCancelled,
      patientsReset: result.patientsReset,
    });
    res.json({
      cancelled: result.ids.length,
      touchpointsCancelled: result.touchpointsCancelled,
      patientsReset: result.patientsReset,
      summary: await buildSummary(parsed.filter),
    });
  } catch (error) {
    logger.error('Bulk cancel failed', error);
    res.status(500).json({ error: 'Failed to cancel protocols' });
  }
}

/**
 * GET /api/admin/protocol-controls/stopped-patients?organizationId=
 * Patients whose outreach an admin stopped (open stops only), newest first,
 * so they can be found and allowed again. They have no live protocol, so the
 * protocol list above never shows them.
 */
export async function listStoppedPatientsHandler(req: Request, res: Response) {
  const parsed = parseBulkFilter(req.query);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const rows = await patientOutreachStopRepository.listOpen({
      organizationId: parsed.filter.organizationId,
    });
    res.json({
      patients: rows.map((row) => ({
        patientId: row.patient.id,
        firstName: row.patient.firstName,
        lastName: row.patient.lastName,
        organizationId: row.patient.organizationId,
        stop: toOutreachStopView(row.stop),
      })),
      total: rows.length,
    });
  } catch (error) {
    logger.error('Failed to list stopped patients', error);
    res.status(500).json({ error: 'Failed to list stopped patients' });
  }
}

/**
 * POST /api/admin/protocol-controls/patients/stop-outreach
 *   { patientIds, reason?, confirm: true }
 * "Stop all outreach" for the patients ticked in the list: the same per-patient
 * stop as the patient profile, run for each patient in turn. One patient's
 * failure is reported for that patient and never stops the others.
 */
export async function stopOutreachForPatientsHandler(req: Request, res: Response) {
  const ids = req.body?.patientIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: 'patientIds must be a non-empty array of patient ids' });
    return;
  }
  if (ids.length > MAX_OUTREACH_STOP_PATIENTS) {
    res.status(400).json({ error: `Select at most ${MAX_OUTREACH_STOP_PATIENTS} patients at once` });
    return;
  }
  if (!ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) {
    res.status(400).json({ error: 'patientIds must contain only UUIDs' });
    return;
  }
  if (req.body?.confirm !== true) {
    res.status(400).json({
      error: 'Set confirm: true to stop all outreach for the selected patients. Their protocols are cancelled.',
    });
    return;
  }
  const reason = normalizeOutreachStopReason(req.body?.reason);
  const who = actor(req);
  const patientIds = Array.from(new Set(ids as string[]));

  const results: Array<{
    patientId: string;
    status: number;
    alreadyStopped?: boolean;
    cancelledProtocols?: number;
    warnings?: OutreachStopWarning[];
    error?: string;
  }> = [];
  for (const patientId of patientIds) {
    try {
      const result = await stopPatientOutreach({
        patientId,
        reason,
        actor: { userId: who.byUserId, name: who.byName },
      });
      const body = result.body as {
        alreadyStopped?: boolean;
        cancelledProtocolIds?: string[];
        warnings?: OutreachStopWarning[];
        error?: string;
      };
      results.push({
        patientId,
        status: result.status,
        alreadyStopped: body.alreadyStopped,
        cancelledProtocols: body.cancelledProtocolIds?.length ?? 0,
        warnings: body.warnings ?? [],
        ...(body.error ? { error: body.error } : {}),
      });
    } catch (error) {
      logger.error('Outreach stop failed for one selected patient', {
        patientId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      results.push({ patientId, status: 500, error: 'Failed to stop outreach for this patient' });
    }
  }

  const stopped = results.filter((r) => r.status === 201 || r.status === 200).length;
  logger.warn('ADMIN OUTREACH STOP: selected patients', {
    ...who,
    requested: patientIds.length,
    stopped,
    failed: patientIds.length - stopped,
  });
  try {
    res.json({ stopped, failed: patientIds.length - stopped, results, summary: await buildSummary({}) });
  } catch (error) {
    // The stops are already in place; only the refreshed counts failed.
    logger.error('Outreach stop: summary after the stop failed', error);
    res.json({ stopped, failed: patientIds.length - stopped, results, summary: null });
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

router.get('/summary', requireAuth, requireAdmin, getProtocolControlsSummaryHandler);
router.get('/hold', requireAuth, requireAdmin, getOutreachHoldHandler);
router.post('/stop-all', requireAuth, requireAdmin, stopAllOutreachHandler);
router.post('/resume-all', requireAuth, requireAdmin, resumeAllOutreachHandler);
router.get('/protocols', requireAuth, requireAdmin, listProtocolsForControlsHandler);
router.post('/pause', requireAuth, requireAdmin, pauseAllProtocolsHandler);
router.post('/resume', requireAuth, requireAdmin, resumeAllProtocolsHandler);
router.post('/cancel', requireAuth, requireAdmin, cancelAllProtocolsHandler);
router.get('/stopped-patients', requireAuth, requireAdmin, listStoppedPatientsHandler);
router.post('/patients/stop-outreach', requireAuth, requireAdmin, stopOutreachForPatientsHandler);

export { router as adminProtocolControlsRoutes };
