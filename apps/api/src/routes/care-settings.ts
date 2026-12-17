/**
 * Care-settings routes — the site care map (Laura's units, Wave 3).
 *
 * The care map is the fixed menu of destinations an organization can route an
 * escalation to WITHIN its severity band: same-day PCP, house visit, clinic,
 * SNF evaluation, ED, 911. Configuration only — nothing consumes it until
 * FEATURE_DISPOSITION_ROUTING is on, so this surface is safe to ship dark.
 *
 * Gating (mirrors admin.ts): every write is requireAuth + requireAdmin with
 * organizationId as an explicit path param (admins are platform-level, cross-
 * org by design). Reads are requireAuth + resolveOrgScope so a scoped care-team
 * user can see (not edit) their own org's map. `er_911` can never be
 * deactivated or deleted — the repository enforces it and this layer maps the
 * guard error to 400.
 *
 * Handlers are exported so the route test can call them with fake req/res
 * (this repo has no HTTP harness; see clinician-feedback.test.ts).
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import {
  careSettingRepository,
  CareSettingGuardError,
  CARE_SETTING_TYPES,
  type CareSettingUpdate,
} from '../../../../packages/storage/src/repositories/care-setting-repository';
import type { CareSettingType } from '../../../../packages/storage/src/db';

const logger = createLogger('care-settings-routes');
const router = express.Router();

const CHANNELS = new Set(['phone', 'sms', 'dashboard', 'page']);

/** Human labels for the fixed menu; the UI renders these when no site label is set. */
export const CARE_SETTING_TYPE_LABELS: Record<CareSettingType, string> = {
  pcp_same_day: 'Same-day PCP slot',
  house_visit: 'House visit / mobile team',
  clinic: 'Clinic visit',
  snf_eval: 'SNF evaluation',
  ed: 'Emergency department',
  er_911: '911 / emergency',
};

export function isCareSettingType(value: unknown): value is CareSettingType {
  return typeof value === 'string' && (CARE_SETTING_TYPES as readonly string[]).includes(value);
}

/**
 * Validate + normalize a care-setting write body. Returns either the update
 * payload or a single error string (the response convention is `{ error }`).
 * Exported for unit tests.
 */
export function parseCareSettingBody(
  body: unknown
): { ok: true; update: CareSettingUpdate } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Request body is required' };
  const b = body as Record<string, unknown>;
  const update: CareSettingUpdate = {};

  const str = (key: string, max: number): string | null | undefined | { error: string } => {
    if (!(key in b)) return undefined;
    const value = b[key];
    if (value === null || value === '') return null;
    if (typeof value !== 'string') return { error: `${key} must be a string` };
    const trimmed = value.trim();
    if (trimmed.length > max) return { error: `${key} must be at most ${max} characters` };
    return trimmed;
  };

  for (const [key, max] of [
    ['label', 120],
    ['contactName', 120],
    ['contactValue', 200],
    ['criteriaNotes', 4000],
  ] as const) {
    const parsed = str(key, max);
    if (parsed && typeof parsed === 'object') return { ok: false, error: parsed.error };
    if (parsed !== undefined) (update as Record<string, unknown>)[key] = parsed;
  }

  if ('contactChannel' in b) {
    const value = b.contactChannel;
    if (value === null || value === '') update.contactChannel = null;
    else if (typeof value === 'string' && CHANNELS.has(value)) {
      update.contactChannel = value as CareSettingUpdate['contactChannel'];
    } else return { ok: false, error: 'contactChannel must be one of phone, sms, dashboard, page' };
  }

  if ('isActive' in b) {
    if (typeof b.isActive !== 'boolean') return { ok: false, error: 'isActive must be a boolean' };
    update.isActive = b.isActive;
  }

  if ('sortOrder' in b) {
    const n = Number(b.sortOrder);
    if (!Number.isInteger(n) || n < 0 || n > 1000) return { ok: false, error: 'sortOrder must be an integer 0–1000' };
    update.sortOrder = n;
  }

  if ('availabilityHours' in b) {
    const value = b.availabilityHours;
    if (value === null) update.availabilityHours = {};
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      update.availabilityHours = value as Record<string, unknown>;
    } else return { ok: false, error: 'availabilityHours must be an object' };
  }

  return { ok: true, update };
}

function orgVisible(req: Request, organizationId: string): boolean {
  const scope = scopeOrgIds(req);
  return scope === undefined || scope.includes(organizationId);
}

/**
 * GET /api/care-settings/:organizationId
 * Full menu for the org: every setting type, with the stored row when one
 * exists (so the UI can render the fixed list with enable toggles).
 */
export async function listCareSettingsHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId } = req.params;
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    if (!orgVisible(req, organizationId)) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }
    const rows = await careSettingRepository.listByOrganization(organizationId);
    const byType = new Map(rows.map((r) => [r.settingType, r]));
    const menu = CARE_SETTING_TYPES.map((settingType) => ({
      settingType,
      defaultLabel: CARE_SETTING_TYPE_LABELS[settingType],
      locked: settingType === 'er_911',
      setting: byType.get(settingType) ?? null,
    }));
    res.json({ organizationId, menu, settings: rows });
  } catch (error) {
    logger.error('Error listing care settings', error);
    res.status(500).json({ error: 'Failed to list care settings' });
  }
}

/**
 * PUT /api/care-settings/:organizationId/:settingType
 * Upsert one menu entry (admin). Body: label, contactName, contactChannel,
 * contactValue, availabilityHours, criteriaNotes, isActive, sortOrder.
 */
export async function upsertCareSettingHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId, settingType } = req.params;
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    if (!isCareSettingType(settingType)) {
      res.status(400).json({ error: `settingType must be one of ${CARE_SETTING_TYPES.join(', ')}` });
      return;
    }
    const parsed = parseCareSettingBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const setting = await careSettingRepository.upsertByType(organizationId, settingType, parsed.update);
    res.json({ setting });
  } catch (error) {
    if (error instanceof CareSettingGuardError) {
      res.status(400).json({ error: error.message });
      return;
    }
    logger.error('Error upserting care setting', error);
    res.status(500).json({ error: 'Failed to save care setting' });
  }
}

/**
 * PATCH /api/care-settings/:organizationId/:settingType/active
 * Enable/disable one entry (admin). Body: { isActive: boolean }. er_911 → 400.
 */
export async function setCareSettingActiveHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId, settingType } = req.params;
    if (!organizationId || !isCareSettingType(settingType)) {
      res.status(400).json({ error: 'organizationId and a valid settingType are required' });
      return;
    }
    const isActive = (req.body as { isActive?: unknown } | undefined)?.isActive;
    if (typeof isActive !== 'boolean') {
      res.status(400).json({ error: 'isActive (boolean) is required' });
      return;
    }
    const setting = await careSettingRepository.upsertByType(organizationId, settingType, { isActive });
    res.json({ setting });
  } catch (error) {
    if (error instanceof CareSettingGuardError) {
      res.status(400).json({ error: error.message });
      return;
    }
    logger.error('Error toggling care setting', error);
    res.status(500).json({ error: 'Failed to update care setting' });
  }
}

/**
 * DELETE /api/care-settings/:organizationId/:settingType
 * Remove one entry (admin). er_911 → 400.
 */
export async function deleteCareSettingHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId, settingType } = req.params;
    if (!organizationId || !isCareSettingType(settingType)) {
      res.status(400).json({ error: 'organizationId and a valid settingType are required' });
      return;
    }
    const existing = await careSettingRepository.findByOrganizationAndType(organizationId, settingType);
    if (!existing) {
      res.status(404).json({ error: 'Care setting not found' });
      return;
    }
    await careSettingRepository.delete(existing.id);
    res.json({ success: true });
  } catch (error) {
    if (error instanceof CareSettingGuardError) {
      res.status(400).json({ error: error.message });
      return;
    }
    logger.error('Error deleting care setting', error);
    res.status(500).json({ error: 'Failed to delete care setting' });
  }
}

router.get('/:organizationId', requireAuth, resolveOrgScope, listCareSettingsHandler);
router.put('/:organizationId/:settingType', requireAuth, requireAdmin, upsertCareSettingHandler);
router.patch('/:organizationId/:settingType/active', requireAuth, requireAdmin, setCareSettingActiveHandler);
router.delete('/:organizationId/:settingType', requireAuth, requireAdmin, deleteCareSettingHandler);

export { router as careSettingsRoutes };
