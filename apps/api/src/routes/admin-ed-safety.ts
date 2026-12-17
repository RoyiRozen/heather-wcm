/**
 * Admin → ED alerts (ED pilot program 2026-10-16, PLAN 6.6.5 and 6.6.1).
 *
 * The per-org ED department roster `on_call_clinicians:<orgId>:ed`: the ONLY
 * people paged for an alert on a patient on an ED protocol (never the org or CTP
 * roster, the global list or the default number). Empty = nobody is paged and
 * the alert waits on the dashboard (OWED O3: Royi fills it). Before this route
 * no org roster had an API or a form (CODE_MAP correction 1).
 *
 * Admin-only (requireAuth + requireAdmin). Handlers are exported so the route
 * test can call them with fake req/res (no HTTP harness in this repo). Logs ids
 * and counts only, never a phone number.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import {
  ON_CALL_ROLES,
  systemSettingsRepository,
  type OnCallClinician,
} from '../../../../packages/storage/src/repositories/system-settings-repository';
import { parseEdActiveHours } from '../../../../packages/triage/src/ed-pilot/hours';
import { ED_ACTIVE_HOURS_DEFAULT } from '../../../../packages/triage/src/ed-pilot/settings';
import {
  edRosterBannerText,
  evaluateEdRosterGate,
  type EdRosterGateSnapshot,
} from '../../../../packages/triage/src/ed-pilot/ed-roster-gate';
import { loadEdRosterGateSnapshot } from '../../../../packages/triage/src/ed-pilot/ed-roster-check';

const logger = createLogger('admin-ed-safety');
const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEVELS = ['moderate', 'urgent', 'emergency'] as const;
export const MAX_ED_ROSTER_ENTRIES = 20;

/** Validate and normalize a roster from the request body. Same rules as the global roster editor. */
export function normalizeEdRoster(input: unknown): { roster: OnCallClinician[] } | { error: string } {
  if (!Array.isArray(input)) return { error: 'clinicians must be a list (empty clears the ED roster)' };
  if (input.length > MAX_ED_ROSTER_ENTRIES) return { error: `At most ${MAX_ED_ROSTER_ENTRIES} people on the ED roster` };
  const roster: OnCallClinician[] = [];
  for (const raw of input) {
    const c = (raw ?? {}) as Record<string, unknown>;
    if (typeof c.phone !== 'string' || !c.phone.trim()) return { error: 'Each person needs a phone number' };
    const phone = c.phone.replace(/[^\d+]/g, '');
    if (phone.replace(/\D/g, '').length < 10) return { error: 'Each phone number needs at least 10 digits' };
    if (c.role !== undefined && !(ON_CALL_ROLES as readonly unknown[]).includes(c.role)) {
      return { error: 'Invalid role' };
    }
    if (c.minLevel !== undefined && !(LEVELS as readonly unknown[]).includes(c.minLevel)) {
      return { error: 'Invalid paging level' };
    }
    if (c.priorityOrder !== undefined && (!Number.isInteger(c.priorityOrder) || (c.priorityOrder as number) < 0)) {
      return { error: 'priorityOrder must be a non-negative integer' };
    }
    roster.push({
      name: typeof c.name === 'string' ? c.name.trim().slice(0, 80) : '',
      phone,
      ...(c.role !== undefined ? { role: c.role as OnCallClinician['role'] } : {}),
      ...(c.minLevel !== undefined ? { minLevel: c.minLevel as OnCallClinician['minLevel'] } : {}),
      ...(c.priorityOrder !== undefined ? { priorityOrder: c.priorityOrder as number } : {}),
    });
  }
  return { roster };
}

async function knownOrgId(req: Request, res: Response): Promise<string | null> {
  const orgId = String(req.params.orgId ?? '');
  if (!UUID_RE.test(orgId)) {
    res.status(400).json({ error: 'Invalid organization id' });
    return null;
  }
  const org = await organizationRepository.getById(orgId);
  if (!org) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }
  return orgId;
}

/** GET /api/admin/ed-safety/orgs/:orgId → { clinicians, activeHours, activeHoursIsDefault } */
export async function getEdSafetySettingsHandler(req: Request, res: Response): Promise<void> {
  try {
    const orgId = await knownOrgId(req, res);
    if (!orgId) return;
    const [clinicians, rawHours] = await Promise.all([
      systemSettingsRepository.getEdOnCallCliniciansForOrg(orgId),
      systemSettingsRepository.getEdActiveHoursRaw(orgId),
    ]);
    res.json({
      organizationId: orgId,
      clinicians,
      activeHours: parseEdActiveHours(rawHours),
      activeHoursIsDefault: !rawHours?.trim(),
    });
  } catch (error) {
    logger.error('Failed to read the ED alert settings', error);
    res.status(500).json({ error: 'Failed to read the ED alert settings' });
  }
}

/** PUT /api/admin/ed-safety/orgs/:orgId/roster { clinicians: [...] } (empty list clears it). */
export async function putEdRosterHandler(req: Request, res: Response): Promise<void> {
  try {
    const orgId = await knownOrgId(req, res);
    if (!orgId) return;
    const parsed = normalizeEdRoster(req.body?.clinicians);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    await systemSettingsRepository.setEdOnCallCliniciansForOrg(orgId, parsed.roster, req.user?.id);
    logger.info('ED on-call roster updated', {
      organizationId: orgId,
      count: parsed.roster.length,
      updatedBy: req.user?.id ?? null,
    });
    res.json({ success: true, organizationId: orgId, clinicians: parsed.roster });
  } catch (error) {
    logger.error('Failed to update the ED on-call roster', error);
    res.status(500).json({ error: 'Failed to update the ED on-call roster' });
  }
}

/**
 * PUT /api/admin/ed-safety/orgs/:orgId/active-hours { start: 'HH:MM', end: 'HH:MM' }
 * (PLAN 6.6.1, OWED O4). Both empty = back to the default (9am to 9pm).
 */
export async function putEdActiveHoursHandler(req: Request, res: Response): Promise<void> {
  try {
    const orgId = await knownOrgId(req, res);
    if (!orgId) return;
    const start = typeof req.body?.start === 'string' ? req.body.start.trim() : '';
    const end = typeof req.body?.end === 'string' ? req.body.end.trim() : '';
    if (!start && !end) {
      await systemSettingsRepository.setEdActiveHoursRaw(orgId, '', req.user?.id);
      res.json({ success: true, organizationId: orgId, activeHours: { ...ED_ACTIVE_HOURS_DEFAULT }, activeHoursIsDefault: true });
      return;
    }
    const raw = JSON.stringify({ start, end });
    const parsed = parseEdActiveHours(raw);
    // The parser falls back to the default on anything invalid; refuse instead of saving that silently.
    if (parsed.start !== start.padStart(5, '0') || parsed.end !== end.padStart(5, '0')) {
      res.status(400).json({ error: 'Hours must be HH:MM, and the end after the start' });
      return;
    }
    await systemSettingsRepository.setEdActiveHoursRaw(orgId, JSON.stringify(parsed), req.user?.id);
    logger.info('ED active hours updated', { organizationId: orgId, updatedBy: req.user?.id ?? null });
    res.json({ success: true, organizationId: orgId, activeHours: parsed, activeHoursIsDefault: false });
  } catch (error) {
    logger.error('Failed to update the ED active hours', error);
    res.status(500).json({ error: 'Failed to update the ED active hours' });
  }
}

/**
 * GET /api/admin/ed-safety/roster-gate (R1 N-03): the organizations whose ED
 * alerts page nobody because their ED roster is empty, for the always-visible
 * red banner on the Admin console. Org ids, names and counts only; never a
 * phone number or patient data. `loadSnapshot` is a test seam.
 */
export function makeEdRosterGateHandler(
  loadSnapshot: () => Promise<EdRosterGateSnapshot> = () => loadEdRosterGateSnapshot()
) {
  return async function getEdRosterGateHandler(_req: Request, res: Response): Promise<void> {
    try {
      const result = evaluateEdRosterGate(await loadSnapshot());
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: result.ok,
        orgsWithEdPatients: result.orgsWithEdPatients,
        missing: result.missing.map((org) => ({ organizationId: org.organizationId, name: org.name })),
        banner: edRosterBannerText(result.missing),
      });
    } catch (error) {
      logger.error('Failed to check the ED rosters', error);
      res.status(500).json({ error: 'Failed to check the ED rosters' });
    }
  };
}

router.get('/roster-gate', requireAuth, requireAdmin, makeEdRosterGateHandler());
router.get('/orgs/:orgId', requireAuth, requireAdmin, getEdSafetySettingsHandler);
router.put('/orgs/:orgId/active-hours', requireAuth, requireAdmin, putEdActiveHoursHandler);
router.put('/orgs/:orgId/roster', requireAuth, requireAdmin, putEdRosterHandler);

export { router as adminEdSafetyRoutes };
