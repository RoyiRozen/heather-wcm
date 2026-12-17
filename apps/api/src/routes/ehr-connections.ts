/**
 * EHR connections admin API (close the loop, C3.5; FEATURE_EHR_FHIR — off → 404
 * on everything but /status).
 *
 *   GET    /api/ehr-connections/status          { enabled }
 *   GET    /api/ehr-connections                 list (org-scoped): the key env NAME
 *                                               and whether it is set — never a value
 *   POST   /api/ehr-connections                 create (admin)
 *   PATCH  /api/ehr-connections/:id             pause/resume, write mode, polling, label (admin)
 *   POST   /api/ehr-connections/:id/test        CapabilityStatement + token (admin)
 *   POST   /api/ehr-connections/:id/ingest      { patientExternalId, encounterExternalId } (admin)
 *
 * Hard limits enforced here AND below: a private key env name must match
 * ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$; write_mode 'fhir' is accepted only for a base
 * URL host on EHR_WRITE_ALLOWED_HOSTS (vendor name never grants writes).
 */
import express from 'express';
import type { Request, Response } from 'express';

import { createLogger } from '../../../../packages/common/src/logger';
import { EHR_PRIVATE_KEY_ENV_NAME, isFhirWriteAllowed } from '../../../../packages/common/src/fhir';
import { ehrConnectionRepository } from '../../../../packages/storage/src/repositories/ehr-connection-repository';
import type { EhrConnection, NewEhrConnection } from '../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';

const logger = createLogger('ehr-connections-route');
const router = express.Router();

const VENDORS = new Set(['hapi_local', 'epic', 'oracle', 'smart_sandbox', 'fhir_generic']);
const AUTH_MODES = new Set(['none', 'smart_backend']);
const WRITE_MODES = new Set(['off', 'export', 'fhir']);

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Pure: validate a create/patch body. `partial` = PATCH (every field optional). */
export function parseEhrConnectionBody(
  body: unknown,
  opts: { partial: boolean; env?: NodeJS.ProcessEnv; current?: Pick<EhrConnection, 'fhirBaseUrl'> }
): Parsed<Partial<NewEhrConnection>> {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Request body is required' };
  const b = body as Record<string, unknown>;
  const env = opts.env ?? process.env;
  const out: Partial<NewEhrConnection> = {};
  const need = (key: string) => !opts.partial && !(key in b);

  for (const key of ['organizationId', 'label', 'vendor', 'fhirBaseUrl'] as const) {
    if (need(key)) return { ok: false, error: `${key} is required` };
  }
  if ('organizationId' in b) {
    if (opts.partial) return { ok: false, error: 'organizationId cannot change' };
    if (typeof b.organizationId !== 'string' || !b.organizationId) return { ok: false, error: 'organizationId must be a string' };
    out.organizationId = b.organizationId;
  }
  if ('label' in b) {
    if (typeof b.label !== 'string' || !b.label.trim() || b.label.length > 120) return { ok: false, error: 'label must be 1–120 characters' };
    out.label = b.label.trim();
  }
  if ('vendor' in b) {
    if (typeof b.vendor !== 'string' || !VENDORS.has(b.vendor)) return { ok: false, error: `vendor must be one of ${[...VENDORS].join(', ')}` };
    out.vendor = b.vendor as EhrConnection['vendor'];
  }
  if ('fhirBaseUrl' in b) {
    if (typeof b.fhirBaseUrl !== 'string') return { ok: false, error: 'fhirBaseUrl must be a string' };
    try {
      const url = new URL(b.fhirBaseUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
    } catch {
      return { ok: false, error: 'fhirBaseUrl must be an http(s) URL' };
    }
    out.fhirBaseUrl = b.fhirBaseUrl.replace(/\/+$/, '');
  }
  if ('authMode' in b) {
    if (typeof b.authMode !== 'string' || !AUTH_MODES.has(b.authMode)) return { ok: false, error: 'authMode must be none or smart_backend' };
    out.authMode = b.authMode as EhrConnection['authMode'];
  }
  for (const key of ['clientId', 'tokenUrl', 'scopes'] as const) {
    if (key in b) {
      const value = b[key];
      if (value !== null && (typeof value !== 'string' || value.length > 2000)) return { ok: false, error: `${key} must be a string` };
      out[key] = (value as string | null) || null;
    }
  }
  if ('privateKeyEnvName' in b) {
    const value = b.privateKeyEnvName;
    if (value !== null && value !== '' && (typeof value !== 'string' || !EHR_PRIVATE_KEY_ENV_NAME.test(value))) {
      return { ok: false, error: 'privateKeyEnvName must match ^EHR_[A-Z0-9_]+_PRIVATE_KEY_B64$' };
    }
    out.privateKeyEnvName = (value as string) || null;
  }
  if ('writeMode' in b) {
    if (typeof b.writeMode !== 'string' || !WRITE_MODES.has(b.writeMode)) return { ok: false, error: 'writeMode must be off, export or fhir' };
    const baseUrl = out.fhirBaseUrl ?? opts.current?.fhirBaseUrl;
    if (b.writeMode === 'fhir' && (!baseUrl || !isFhirWriteAllowed(baseUrl, env.EHR_WRITE_ALLOWED_HOSTS))) {
      return { ok: false, error: "writeMode 'fhir' is only allowed for hosts on EHR_WRITE_ALLOWED_HOSTS" };
    }
    out.writeMode = b.writeMode as EhrConnection['writeMode'];
  }
  if ('status' in b) {
    if (b.status !== 'active' && b.status !== 'paused') return { ok: false, error: 'status must be active or paused' };
    out.status = b.status;
    if (b.status === 'active') out.lastError = null;
  }
  if ('pollEnabled' in b) {
    if (typeof b.pollEnabled !== 'boolean') return { ok: false, error: 'pollEnabled must be a boolean' };
    out.pollEnabled = b.pollEnabled;
  }
  if ('pollIntervalMinutes' in b) {
    const n = Number(b.pollIntervalMinutes);
    if (!Number.isInteger(n) || n < 1 || n > 1440) return { ok: false, error: 'pollIntervalMinutes must be an integer 1–1440' };
    out.pollIntervalMinutes = n;
  }
  if ('dischargeDocTypeCodes' in b) {
    const v = b.dischargeDocTypeCodes;
    if (!Array.isArray(v) || !v.every((c) => typeof c === 'string' && c.length <= 40)) return { ok: false, error: 'dischargeDocTypeCodes must be a list of codes' };
    out.dischargeDocTypeCodes = v as string[];
  }
  // PATCH re-checks a stored 'fhir' write mode against a new base URL (patchConnectionHandler).
  return { ok: true, value: out };
}

/** What the admin UI sees: never a secret, only whether the named key is set. */
export function toConnectionView(row: EhrConnection, env: NodeJS.ProcessEnv = process.env) {
  return {
    id: row.id,
    organizationId: row.organizationId,
    label: row.label,
    vendor: row.vendor,
    fhirBaseUrl: row.fhirBaseUrl,
    authMode: row.authMode,
    clientId: row.clientId,
    privateKeyEnvName: row.privateKeyEnvName,
    privateKeySet: row.privateKeyEnvName ? Boolean(env[row.privateKeyEnvName]?.trim()) : null,
    tokenUrl: row.tokenUrl,
    scopes: row.scopes,
    writeMode: row.writeMode,
    writeAllowedHost: isFhirWriteAllowed(row.fhirBaseUrl, env.EHR_WRITE_ALLOWED_HOSTS),
    pollEnabled: row.pollEnabled,
    pollIntervalMinutes: row.pollIntervalMinutes,
    lastPolledAt: row.lastPolledAt,
    status: row.status,
    lastError: row.lastError,
  };
}

function orgVisible(req: Request, organizationId: string): boolean {
  const scope = scopeOrgIds(req);
  return scope === undefined || scope.includes(organizationId);
}

export async function listConnectionsHandler(req: Request, res: Response): Promise<void> {
  try {
    const scope = scopeOrgIds(req);
    const rows = await ehrConnectionRepository.list(scope === undefined ? null : scope);
    res.json({ connections: rows.map((row) => toConnectionView(row)) });
  } catch (error) {
    logger.error('Error listing EHR connections', error);
    res.status(500).json({ error: 'Failed to list EHR connections' });
  }
}

export async function createConnectionHandler(req: Request, res: Response): Promise<void> {
  try {
    const parsed = parseEhrConnectionBody(req.body, { partial: false });
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (!orgVisible(req, parsed.value.organizationId!)) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }
    const row = await ehrConnectionRepository.create(parsed.value as NewEhrConnection);
    res.status(201).json({ connection: toConnectionView(row) });
  } catch (error) {
    logger.error('Error creating EHR connection', error);
    res.status(500).json({ error: 'Failed to create EHR connection' });
  }
}

export async function patchConnectionHandler(req: Request, res: Response): Promise<void> {
  try {
    const row = await ehrConnectionRepository.getById(req.params.id);
    if (!row || !orgVisible(req, row.organizationId)) {
      res.status(404).json({ error: 'EHR connection not found' });
      return;
    }
    const parsed = parseEhrConnectionBody(req.body, { partial: true, current: row });
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const nextBase = parsed.value.fhirBaseUrl ?? row.fhirBaseUrl;
    const nextWrite = parsed.value.writeMode ?? row.writeMode;
    if (nextWrite === 'fhir' && !isFhirWriteAllowed(nextBase, process.env.EHR_WRITE_ALLOWED_HOSTS)) {
      res.status(400).json({ error: "writeMode 'fhir' is only allowed for hosts on EHR_WRITE_ALLOWED_HOSTS" });
      return;
    }
    const updated = await ehrConnectionRepository.update(row.id, parsed.value);
    res.json({ connection: updated ? toConnectionView(updated) : null });
  } catch (error) {
    logger.error('Error updating EHR connection', error);
    res.status(500).json({ error: 'Failed to update EHR connection' });
  }
}

export async function testConnectionHandler(req: Request, res: Response): Promise<void> {
  try {
    const row = await ehrConnectionRepository.getById(req.params.id);
    if (!row || !orgVisible(req, row.organizationId)) {
      res.status(404).json({ error: 'EHR connection not found' });
      return;
    }
    const { testEhrConnection } = await import('../lib/ehr/connection-client');
    res.json(await testEhrConnection(row.id));
  } catch (error) {
    logger.error('Error testing EHR connection', error);
    res.status(500).json({ error: 'Failed to test EHR connection' });
  }
}

export async function ingestHandler(req: Request, res: Response): Promise<void> {
  try {
    const row = await ehrConnectionRepository.getById(req.params.id);
    if (!row || !orgVisible(req, row.organizationId)) {
      res.status(404).json({ error: 'EHR connection not found' });
      return;
    }
    const { patientExternalId, encounterExternalId } = (req.body ?? {}) as Record<string, unknown>;
    const idPattern = /^(Patient\/|Encounter\/)?[A-Za-z0-9\-.]{1,64}$/;
    if (typeof patientExternalId !== 'string' || typeof encounterExternalId !== 'string' || !idPattern.test(patientExternalId) || !idPattern.test(encounterExternalId)) {
      res.status(400).json({ error: 'patientExternalId and encounterExternalId (FHIR ids) are required' });
      return;
    }
    const { ingestEncounter } = await import('../lib/ehr/ingest');
    const result = await ingestEncounter({ connectionId: row.id, patientExternalId, encounterExternalId });
    res.json({ result });
  } catch (error) {
    logger.error('Error ingesting EHR encounter', error);
    res.status(500).json({ error: 'Failed to ingest the encounter' });
  }
}

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_EHR_FHIR') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_EHR_FHIR')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

router.get('/', requireAuth, requireAdmin, resolveOrgScope, listConnectionsHandler);
router.post('/', requireAuth, requireAdmin, resolveOrgScope, createConnectionHandler);
router.patch('/:id', requireAuth, requireAdmin, resolveOrgScope, patchConnectionHandler);
router.post('/:id/test', requireAuth, requireAdmin, resolveOrgScope, testConnectionHandler);
router.post('/:id/ingest', requireAuth, requireAdmin, resolveOrgScope, ingestHandler);

export const ehrConnectionRoutes = router;
