/**
 * Organization-configured follow-up destinations (FEATURE_ED_TRANSITIONS).
 *
 * Reads are org-scoped. Writes are restricted to platform admins, matching the
 * care-settings configuration surface. Deletion is intentionally soft so
 * historical routing decisions remain explainable.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePhoneNumber } from '../../../../packages/common/src/phone';
import type {
  FollowupDestinationKind,
  FollowupDestinationSchedulingMode,
  NewFollowupDestination,
} from '../../../../packages/storage/src/db';
import { followupDestinationRepository } from '../../../../packages/storage/src/repositories/followup-destination-repository';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';

const logger = createLogger('followup-destinations-routes');
const router = express.Router();

export const FOLLOWUP_DESTINATION_KINDS = [
  'specialist_clinic',
  'pcp_clinic',
  'fqhc',
  'community_health_center',
  'financial_counseling',
  'coverage_enrollment_assister',
  'charity_pharmacy',
  'community_resource',
] as const satisfies readonly FollowupDestinationKind[];

export const FOLLOWUP_DESTINATION_SCHEDULING_MODES = [
  'coordinator_call',
  'patient_calls',
  'referral_only',
  'info_only',
] as const satisfies readonly FollowupDestinationSchedulingMode[];

const PAYER_CLASSES = ['commercial', 'medicare', 'medicaid', 'uninsured', 'unknown'] as const;

type ParseResult =
  | { ok: true; value: Partial<NewFollowupDestination> }
  | { ok: false; error: string };

export function parseFollowupDestinationBody(
  body: unknown,
  opts: { partial?: boolean } = {}
): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be an object' };
  }

  const input = body as Record<string, unknown>;
  const value: Partial<NewFollowupDestination> = {};
  const required = !opts.partial;

  if (!('kind' in input)) {
    if (required) return { ok: false, error: 'kind is required' };
  } else if (
    typeof input.kind !== 'string' ||
    !(FOLLOWUP_DESTINATION_KINDS as readonly string[]).includes(input.kind)
  ) {
    return {
      ok: false,
      error: `kind must be one of ${FOLLOWUP_DESTINATION_KINDS.join(', ')}`,
    };
  } else {
    value.kind = input.kind as FollowupDestinationKind;
  }

  if (!('schedulingMode' in input)) {
    if (required) return { ok: false, error: 'schedulingMode is required' };
  } else if (
    typeof input.schedulingMode !== 'string' ||
    !(FOLLOWUP_DESTINATION_SCHEDULING_MODES as readonly string[]).includes(input.schedulingMode)
  ) {
    return {
      ok: false,
      error: `schedulingMode must be one of ${FOLLOWUP_DESTINATION_SCHEDULING_MODES.join(', ')}`,
    };
  } else {
    value.schedulingMode = input.schedulingMode as FollowupDestinationSchedulingMode;
  }

  if (!('label' in input)) {
    if (required) return { ok: false, error: 'label is required' };
  } else if (typeof input.label !== 'string') {
    return { ok: false, error: 'label must be a string' };
  } else {
    const label = input.label.trim();
    if (!label) return { ok: false, error: 'label must be at least 1 character' };
    if (label.length > 120) return { ok: false, error: 'label must be at most 120 characters' };
    value.label = label;
  }

  if ('specialties' in input) {
    if (!Array.isArray(input.specialties)) {
      return { ok: false, error: 'specialties must be an array of strings' };
    }
    if (input.specialties.length > 20) {
      return { ok: false, error: 'specialties must contain at most 20 items' };
    }
    const specialties: string[] = [];
    for (const specialty of input.specialties) {
      if (typeof specialty !== 'string') {
        return { ok: false, error: 'specialties must contain only strings' };
      }
      const trimmed = specialty.trim();
      if (!trimmed) return { ok: false, error: 'specialties items must not be empty' };
      if (trimmed.length > 60) {
        return { ok: false, error: 'specialties items must be at most 60 characters' };
      }
      specialties.push(trimmed);
    }
    value.specialties = specialties;
  }

  if ('payerClasses' in input) {
    if (!Array.isArray(input.payerClasses)) {
      return { ok: false, error: 'payerClasses must be an array of strings' };
    }
    for (const payerClass of input.payerClasses) {
      if (typeof payerClass !== 'string' || !(PAYER_CLASSES as readonly string[]).includes(payerClass)) {
        return { ok: false, error: `payerClasses items must be one of ${PAYER_CLASSES.join(', ')}` };
      }
    }
    value.payerClasses = input.payerClasses as string[];
  }

  if ('phone' in input) {
    if (input.phone === null || input.phone === '') {
      value.phone = null;
    } else if (typeof input.phone !== 'string') {
      return { ok: false, error: 'phone must be a string' };
    } else {
      const normalized = normalizePhoneNumber(input.phone);
      if (!normalized.ok) return { ok: false, error: `phone is invalid: ${normalized.reason}` };
      value.phone = normalized.e164;
    }
  }

  for (const [field, max] of [
    ['address', 500],
    ['notes', 2000],
  ] as const) {
    if (!(field in input)) continue;
    const raw = input[field];
    if (raw === null || raw === '') {
      value[field] = null;
      continue;
    }
    if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string` };
    const trimmed = raw.trim();
    if (trimmed.length > max) return { ok: false, error: `${field} must be at most ${max} characters` };
    value[field] = trimmed;
  }

  if ('availabilityHours' in input) {
    const hours = input.availabilityHours;
    if (hours === null) value.availabilityHours = {};
    else if (hours && typeof hours === 'object' && !Array.isArray(hours)) {
      value.availabilityHours = hours as Record<string, unknown>;
    } else {
      return { ok: false, error: 'availabilityHours must be an object' };
    }
  }

  if ('priorityOrder' in input) {
    const priorityOrder = Number(input.priorityOrder);
    if (!Number.isInteger(priorityOrder) || priorityOrder < 0 || priorityOrder > 1000) {
      return { ok: false, error: 'priorityOrder must be an integer 0–1000' };
    }
    value.priorityOrder = priorityOrder;
  }

  if ('isActive' in input) {
    if (typeof input.isActive !== 'boolean') {
      return { ok: false, error: 'isActive must be a boolean' };
    }
    value.isActive = input.isActive;
  }

  return { ok: true, value };
}

function orgVisible(req: Request, organizationId: string): boolean {
  const scope = scopeOrgIds(req);
  return scope === undefined || scope.includes(organizationId);
}

export async function listFollowupDestinationsHandler(req: Request, res: Response): Promise<void> {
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
    const destinations =
      req.query.active === 'true'
        ? await followupDestinationRepository.listActiveForOrg(organizationId)
        : await followupDestinationRepository.listForOrg(organizationId);
    res.json({ organizationId, destinations });
  } catch (error) {
    logger.error('Error listing follow-up destinations', error);
    res.status(500).json({ error: 'Failed to list follow-up destinations' });
  }
}

export async function createFollowupDestinationHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId } = req.params;
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const parsed = parseFollowupDestinationBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const destination = await followupDestinationRepository.create({
      organizationId,
      ...(parsed.value as Omit<NewFollowupDestination, 'organizationId'>),
    });
    res.status(201).json({ destination });
  } catch (error) {
    logger.error('Error creating follow-up destination', error);
    res.status(500).json({ error: 'Failed to create follow-up destination' });
  }
}

export async function updateFollowupDestinationHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId, id } = req.params;
    if (!organizationId || !id) {
      res.status(400).json({ error: 'organizationId and id are required' });
      return;
    }
    const existing = await followupDestinationRepository.getById(id);
    if (!existing || existing.organizationId !== organizationId) {
      res.status(404).json({ error: 'Follow-up destination not found' });
      return;
    }
    const parsed = parseFollowupDestinationBody(req.body, { partial: true });
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const destination = await followupDestinationRepository.update(id, parsed.value);
    res.json({ destination });
  } catch (error) {
    logger.error('Error updating follow-up destination', error);
    res.status(500).json({ error: 'Failed to update follow-up destination' });
  }
}

export async function deactivateFollowupDestinationHandler(req: Request, res: Response): Promise<void> {
  try {
    const { organizationId, id } = req.params;
    if (!organizationId || !id) {
      res.status(400).json({ error: 'organizationId and id are required' });
      return;
    }
    const existing = await followupDestinationRepository.getById(id);
    if (!existing || existing.organizationId !== organizationId) {
      res.status(404).json({ error: 'Follow-up destination not found' });
      return;
    }
    const destination = await followupDestinationRepository.deactivate(id);
    res.json({ destination });
  } catch (error) {
    logger.error('Error deactivating follow-up destination', error);
    res.status(500).json({ error: 'Failed to deactivate follow-up destination' });
  }
}

router.use((_req, res, next) => {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.get('/:organizationId', requireAuth, resolveOrgScope, listFollowupDestinationsHandler);
router.post('/:organizationId', requireAuth, requireAdmin, createFollowupDestinationHandler);
router.patch('/:organizationId/:id', requireAuth, requireAdmin, updateFollowupDestinationHandler);
router.delete('/:organizationId/:id', requireAuth, requireAdmin, deactivateFollowupDestinationHandler);

export { router as followupDestinationsRoutes };
