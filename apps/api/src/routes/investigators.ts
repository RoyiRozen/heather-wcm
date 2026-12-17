/**
 * Investigators + weekly investigator reports (FEATURE_WEEKLY_INVESTIGATOR_REPORT).
 *
 * Admin console -> "Investigators". Every route is admin only and the whole
 * router 404s while the flag is off. People are soft-deleted so past
 * deliveries keep pointing at a row. There is no audit table, so every change
 * is logged with the acting user (as admin-protocol-controls.ts does); logs
 * carry ids, never an e-mail body or patient detail.
 *
 * Run and delivery status are changed only through the sender
 * (reporting/investigator-report-sender.ts); this file only reads runs.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import type {
  InvestigatorPatientGroup,
  NewStudyInvestigator,
  StudyInvestigatorRole,
} from '../../../../packages/storage/src/db';
import {
  normalizeInvestigatorEmail,
  studyInvestigatorRepository,
} from '../../../../packages/storage/src/repositories/study-investigator-repository';
import { investigatorReportRepository } from '../../../../packages/storage/src/repositories/investigator-report-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { buildRunNowWithDatabase } from '../reporting/investigator-report-runtime';
import {
  EMAIL_RE,
  emailDomainAllowed,
  investigatorReportStatus,
  patientLabelSettingKey,
  readInvestigatorReportConfig,
  renderRunPreview,
  sendInvestigatorTestEmail,
  sendRunNow,
  sendingGate,
} from '../reporting/investigator-report-sender';

const logger = createLogger('investigators-routes');
const router = express.Router();

export const INVESTIGATOR_ROLES = ['principal_investigator', 'co_investigator'] as const satisfies readonly StudyInvestigatorRole[];
export const INVESTIGATOR_PATIENT_GROUPS = ['all', 'ed', 'ctp'] as const satisfies readonly InvestigatorPatientGroup[];
export const MAX_ACTIVE_INVESTIGATORS_PER_ORG = 25;
export const DUPLICATE_EMAIL_ERROR = 'This email is already on the list.';
export const FULL_NAME_GATE_ERROR = "Full names are available after the email provider's BAA is confirmed.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type InvestigatorFields = Pick<NewStudyInvestigator, 'name' | 'email' | 'role' | 'patientGroup' | 'receivesWeeklyReport'>;
type ParseResult = { ok: true; value: Partial<InvestigatorFields> } | { ok: false; error: string };

/** Validate an investigator body. `allowedDomains` = INVESTIGATOR_EMAIL_ALLOWED_DOMAINS (empty = any). */
export function parseInvestigatorBody(
  body: unknown,
  opts: { partial?: boolean; allowedDomains?: readonly string[] } = {}
): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const input = body as Record<string, unknown>;
  const value: Partial<InvestigatorFields> = {};
  const required = !opts.partial;

  if (!('name' in input)) {
    if (required) return { ok: false, error: 'Name is required' };
  } else if (typeof input.name !== 'string') {
    return { ok: false, error: 'Name must be text' };
  } else {
    const name = input.name.replace(/\s+/g, ' ').trim();
    if (!name) return { ok: false, error: 'Name is required' };
    if (name.length > 120) return { ok: false, error: 'Name must be at most 120 characters' };
    value.name = name;
  }

  if (!('email' in input)) {
    if (required) return { ok: false, error: "Investigator's email is required" };
  } else if (typeof input.email !== 'string') {
    return { ok: false, error: "Investigator's email must be text" };
  } else {
    const email = normalizeInvestigatorEmail(input.email);
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return { ok: false, error: "Enter a valid email address for the investigator's email" };
    }
    const domains = opts.allowedDomains ?? [];
    if (domains.length && !emailDomainAllowed(email, domains)) {
      return { ok: false, error: `Use the investigator's hospital email. Allowed domains: ${domains.join(', ')}` };
    }
    value.email = email;
  }

  if (!('role' in input)) {
    if (required) return { ok: false, error: 'Role is required' };
  } else if (typeof input.role !== 'string' || !(INVESTIGATOR_ROLES as readonly string[]).includes(input.role)) {
    return { ok: false, error: `Role must be one of ${INVESTIGATOR_ROLES.join(', ')}` };
  } else {
    value.role = input.role as StudyInvestigatorRole;
  }

  if ('patientGroup' in input) {
    if (typeof input.patientGroup !== 'string' || !(INVESTIGATOR_PATIENT_GROUPS as readonly string[]).includes(input.patientGroup)) {
      return { ok: false, error: `Patients must be one of ${INVESTIGATOR_PATIENT_GROUPS.join(', ')}` };
    }
    value.patientGroup = input.patientGroup as InvestigatorPatientGroup;
  } else if (required) {
    value.patientGroup = 'all';
  }

  if ('receivesWeeklyReport' in input) {
    if (typeof input.receivesWeeklyReport !== 'boolean') {
      return { ok: false, error: 'receivesWeeklyReport must be true or false' };
    }
    value.receivesWeeklyReport = input.receivesWeeklyReport;
  } else if (required) {
    value.receivesWeeklyReport = true;
  }

  return { ok: true, value };
}

function actor(req: Request): { byUserId: string | null; byName: string | null } {
  return { byUserId: req.user?.id ?? null, byName: req.user?.name ?? req.user?.email ?? null };
}

function organizationIdFrom(req: Request): string | null {
  const raw = (req.query.organizationId ?? req.body?.organizationId) as unknown;
  return typeof raw === 'string' && UUID_RE.test(raw.trim()) ? raw.trim() : null;
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === '23505';
}

/* --------------------------------------------------------------------------
 * Investigators
 * ----------------------------------------------------------------------- */

/** GET /api/investigators?organizationId=&includeRemoved=true */
export async function listInvestigatorsHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const investigators = await studyInvestigatorRepository.listForOrg(organizationId, {
      includeInactive: req.query.includeRemoved === 'true',
    });
    const last = await investigatorReportRepository.lastDeliveryByInvestigator(investigators.map((i) => i.id));
    res.json({
      organizationId,
      investigators: investigators.map((i) => {
        const d = last.get(i.id);
        return {
          ...i,
          lastDelivery: d ? { status: d.status, at: (d.sentAt ?? d.createdAt)?.toISOString?.() ?? null, skipReason: d.skipReason ?? null } : null,
        };
      }),
    });
  } catch (error) {
    logger.error('Error listing investigators', error);
    res.status(500).json({ error: 'Failed to list investigators' });
  }
}

/** POST /api/investigators  { organizationId, name, email, role, patientGroup?, receivesWeeklyReport? } */
export async function createInvestigatorHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const parsed = parseInvestigatorBody(req.body, { allowedDomains: readInvestigatorReportConfig().allowedDomains });
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const org = await organizationRepository.getById(organizationId);
    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }
    if (await studyInvestigatorRepository.findActiveByEmail(organizationId, parsed.value.email!)) {
      res.status(409).json({ error: DUPLICATE_EMAIL_ERROR });
      return;
    }
    if ((await studyInvestigatorRepository.countActive(organizationId)) >= MAX_ACTIVE_INVESTIGATORS_PER_ORG) {
      res.status(409).json({ error: `A site can have at most ${MAX_ACTIVE_INVESTIGATORS_PER_ORG} active investigators.` });
      return;
    }
    const who = actor(req);
    const investigator = await studyInvestigatorRepository.create({
      organizationId,
      ...(parsed.value as InvestigatorFields),
      createdByUserId: who.byUserId,
      updatedByUserId: who.byUserId,
    });
    logger.info('Investigator added', { organizationId, investigatorId: investigator.id, ...who });
    res.status(201).json({ investigator });
  } catch (error) {
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: DUPLICATE_EMAIL_ERROR });
      return;
    }
    logger.error('Error creating investigator', error);
    res.status(500).json({ error: 'Failed to add the investigator' });
  }
}

/** PATCH /api/investigators/:id */
export async function updateInvestigatorHandler(req: Request, res: Response): Promise<void> {
  try {
    const existing = await studyInvestigatorRepository.getById(req.params.id);
    if (!existing || !existing.isActive) {
      res.status(404).json({ error: 'Investigator not found' });
      return;
    }
    const parsed = parseInvestigatorBody(req.body, {
      partial: true,
      allowedDomains: readInvestigatorReportConfig().allowedDomains,
    });
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.value.email && parsed.value.email !== existing.email) {
      const clash = await studyInvestigatorRepository.findActiveByEmail(existing.organizationId, parsed.value.email);
      if (clash && clash.id !== existing.id) {
        res.status(409).json({ error: DUPLICATE_EMAIL_ERROR });
        return;
      }
    }
    const who = actor(req);
    const investigator = await studyInvestigatorRepository.update(existing.id, { ...parsed.value, updatedByUserId: who.byUserId });
    logger.info('Investigator updated', {
      organizationId: existing.organizationId,
      investigatorId: existing.id,
      fields: Object.keys(parsed.value),
      ...who,
    });
    res.json({ investigator });
  } catch (error) {
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: DUPLICATE_EMAIL_ERROR });
      return;
    }
    logger.error('Error updating investigator', error);
    res.status(500).json({ error: 'Failed to update the investigator' });
  }
}

/** DELETE /api/investigators/:id (soft delete) */
export async function removeInvestigatorHandler(req: Request, res: Response): Promise<void> {
  try {
    const existing = await studyInvestigatorRepository.getById(req.params.id);
    if (!existing || !existing.isActive) {
      res.status(404).json({ error: 'Investigator not found' });
      return;
    }
    const who = actor(req);
    const investigator = await studyInvestigatorRepository.deactivate(existing.id, who.byUserId);
    logger.info('Investigator removed', { organizationId: existing.organizationId, investigatorId: existing.id, ...who });
    res.json({ investigator });
  } catch (error) {
    logger.error('Error removing investigator', error);
    res.status(500).json({ error: 'Failed to remove the investigator' });
  }
}

/** POST /api/investigators/:id/test-email (fixed text, no patient information) */
export async function testEmailHandler(req: Request, res: Response): Promise<void> {
  try {
    const existing = await studyInvestigatorRepository.getById(req.params.id);
    if (!existing || !existing.isActive) {
      res.status(404).json({ error: 'Investigator not found' });
      return;
    }
    const result = await sendInvestigatorTestEmail({ email: existing.email });
    logger.info('Investigator test e-mail requested', {
      organizationId: existing.organizationId,
      investigatorId: existing.id,
      ok: result.ok,
      ...actor(req),
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ sent: true });
  } catch (error) {
    logger.error('Error sending investigator test e-mail', error);
    res.status(500).json({ error: 'Failed to send the test e-mail' });
  }
}

/* --------------------------------------------------------------------------
 * Settings + status
 * ----------------------------------------------------------------------- */

/** GET /api/investigators/settings?organizationId= */
export async function getSettingsHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const stored = await systemSettingsRepository.get(patientLabelSettingKey(organizationId));
    const gate = sendingGate(readInvestigatorReportConfig());
    res.json({
      organizationId,
      patientLabel: stored === 'full_name' ? 'full_name' : 'initials_id',
      fullNameAvailable: gate.allowed,
    });
  } catch (error) {
    logger.error('Error reading investigator report settings', error);
    res.status(500).json({ error: 'Failed to read settings' });
  }
}

/** PUT /api/investigators/settings?organizationId=  { patientLabel: 'initials_id' | 'full_name' } */
export async function putSettingsHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const label = req.body?.patientLabel;
    if (label !== 'initials_id' && label !== 'full_name') {
      res.status(400).json({ error: "patientLabel must be 'initials_id' or 'full_name'" });
      return;
    }
    if (label === 'full_name' && !sendingGate(readInvestigatorReportConfig()).allowed) {
      res.status(409).json({ error: FULL_NAME_GATE_ERROR });
      return;
    }
    const who = actor(req);
    await systemSettingsRepository.set(patientLabelSettingKey(organizationId), label, who.byUserId ?? undefined);
    logger.info('Investigator report patient label changed', { organizationId, patientLabel: label, ...who });
    res.json({ organizationId, patientLabel: label, fullNameAvailable: true });
  } catch (error) {
    logger.error('Error saving investigator report settings', error);
    res.status(500).json({ error: 'Failed to save settings' });
  }
}

/** GET /api/investigators/status */
export function statusHandler(_req: Request, res: Response): void {
  res.json(investigatorReportStatus(new Date()));
}

/* --------------------------------------------------------------------------
 * Reports
 * ----------------------------------------------------------------------- */

/** GET /api/investigators/reports?organizationId= : the last 12 runs. */
export async function listReportsHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    const runs = await investigatorReportRepository.listRuns(organizationId, 12);
    res.json({
      organizationId,
      reports: runs.map((r) => ({
        id: r.id,
        patientGroup: r.patientGroup,
        weekStart: r.weekStart,
        weekEnd: r.weekEnd,
        timezone: r.timezone,
        status: r.status,
        heldReason: r.heldReason,
        patientCount: r.patientCount,
        sent: r.deliveries.sent,
        failed: r.deliveries.failed,
        skipped: r.deliveries.skipped,
        pending: r.deliveries.queued + r.deliveries.sending,
        sentAt: r.sentAt,
        builtAt: r.builtAt,
      })),
    });
  } catch (error) {
    logger.error('Error listing investigator reports', error);
    res.status(500).json({ error: 'Failed to list reports' });
  }
}

/** POST /api/investigators/reports/build  { organizationId, patientGroup } */
export async function buildReportHandler(req: Request, res: Response): Promise<void> {
  try {
    const organizationId = organizationIdFrom(req);
    const group = req.body?.patientGroup ?? 'all';
    if (!organizationId) {
      res.status(400).json({ error: 'organizationId is required' });
      return;
    }
    if (!(INVESTIGATOR_PATIENT_GROUPS as readonly string[]).includes(group)) {
      res.status(400).json({ error: `patientGroup must be one of ${INVESTIGATOR_PATIENT_GROUPS.join(', ')}` });
      return;
    }
    const result = await buildRunNowWithDatabase({ organizationId, group });
    logger.info('Investigator report build requested', { organizationId, group, ok: result.ok, ...actor(req) });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    const { snapshot: _snapshot, ...run } = result.value;
    res.json({ report: run });
  } catch (error) {
    logger.error('Error building investigator report', error);
    res.status(500).json({ error: 'Failed to build the report' });
  }
}

/** GET /api/investigators/reports/:runId/preview : the e-mail HTML from the stored snapshot. */
export async function previewReportHandler(req: Request, res: Response): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const preview = await renderRunPreview(req.params.runId);
    if (!preview) {
      res.status(404).json({ error: 'Report not found or not built yet' });
      return;
    }
    res.json(preview);
  } catch (error) {
    logger.error('Error rendering investigator report preview', error);
    res.status(500).json({ error: 'Failed to render the preview' });
  }
}

/** POST /api/investigators/reports/:runId/send : recipients without a successful delivery, same gates. */
export async function sendReportHandler(req: Request, res: Response): Promise<void> {
  try {
    const result = await sendRunNow({ runId: req.params.runId });
    logger.info('Investigator report send requested', { runId: req.params.runId, ok: result.ok, ...actor(req) });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, ...(result.heldReason ? { heldReason: result.heldReason } : {}) });
      return;
    }
    res.json({ result: result.value });
  } catch (error) {
    logger.error('Error sending investigator report', error);
    res.status(500).json({ error: 'Failed to send the report' });
  }
}

router.use((_req, res, next) => {
  if (!isFeatureEnabled('FEATURE_WEEKLY_INVESTIGATOR_REPORT')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.get('/status', requireAuth, requireAdmin, statusHandler);
router.get('/settings', requireAuth, requireAdmin, getSettingsHandler);
router.put('/settings', requireAuth, requireAdmin, putSettingsHandler);
router.get('/reports', requireAuth, requireAdmin, listReportsHandler);
router.post('/reports/build', requireAuth, requireAdmin, buildReportHandler);
router.get('/reports/:runId/preview', requireAuth, requireAdmin, previewReportHandler);
router.post('/reports/:runId/send', requireAuth, requireAdmin, sendReportHandler);
router.get('/', requireAuth, requireAdmin, listInvestigatorsHandler);
router.post('/', requireAuth, requireAdmin, createInvestigatorHandler);
router.patch('/:id', requireAuth, requireAdmin, updateInvestigatorHandler);
router.delete('/:id', requireAuth, requireAdmin, removeInvestigatorHandler);
router.post('/:id/test-email', requireAuth, requireAdmin, testEmailHandler);

export { router as investigatorsRoutes };
